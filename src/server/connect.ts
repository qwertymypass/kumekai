import { createHash, randomInt } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { createToken, revokeByToken, type AgentKind } from './catalog/tokens.js';
import type { Db } from './db.js';
import { rateLimiter } from './ingest/limits.js';

// и из src/server, и из dist/server папка плагина лежит в корне
const PLUGIN = new URL('../../plugin/', import.meta.url);
const CODE_MS = 10 * 60_000;
const MAX_CODES = 100;
// код вводят руками, поэтому он короткий и без похожих знаков; подбор сдерживает предел попыток
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
const TRIES_PER_MINUTE = 20;

const NAMES = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
} satisfies Partial<Record<AgentKind, string>>;
const KINDS = Object.keys(NAMES) as (keyof typeof NAMES)[];

/** Регистр, дефис и пробелы при вводе не важны. */
const plain = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Одноразовые коды для команды подключения. Живут в памяти: перезапуск сервиса их гасит. */
export class ConnectCodes {
  private codes = new Map<string, number>();
  constructor(private now: () => Date) {}

  create(): string {
    const time = this.now().getTime();
    for (const [code, expires] of this.codes) if (expires <= time) this.codes.delete(code);
    if (this.codes.size >= MAX_CODES) this.codes.delete(this.codes.keys().next().value!);
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    this.codes.set(code, time + CODE_MS);
    return `${code.slice(0, 4)}-${code.slice(4)}`;
  }

  /** Проверка перед выбором агентов: код остаётся действующим. */
  valid(typed: string): boolean {
    const expires = this.codes.get(plain(typed));
    return expires !== undefined && expires > this.now().getTime();
  }

  use(code: string): boolean {
    const valid = this.valid(code);
    this.codes.delete(plain(code));
    return valid;
  }
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const connectCommands = (publicUrl: string, code: string) => {
  const curl = `curl -fsSL ${quoted(`${publicUrl}/install`)} | sh`;
  return {
    code,
    command: curl,
    // npm 12 без флага не берёт пакеты по ссылке; прежние версии флаг не замечают
    npx: `npx -y --allow-remote=all ${publicUrl}/kumekai.tgz`,
    quick: `${curl} -s -- --code ${code} --yes`,
  };
};

const script = (publicUrl: string) => `#!/bin/sh
# Подключает агентов на этом компьютере к Kumekai: MCP и скилы.
# Что изменится, покажет: curl -fsSL ${publicUrl}/install | sh -s -- --dry-run --yes
set -eu
main() {
  if ! command -v node >/dev/null 2>&1; then
    echo 'Нужен Node.js 20 или новее: https://nodejs.org' >&2
    exit 1
  fi
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  curl -fsSL ${quoted(`${publicUrl}/kumekai.tgz`)} | tar -xzf - -C "$dir"
  # при запуске через curl | sh ввод занят скриптом, поэтому ответы читаются с терминала
  if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
    node "$dir/package/setup.mjs" "$@" </dev/tty
  else
    node "$dir/package/setup.mjs" "$@"
  fi
}
# функция целиком: оборванная загрузка ничего не выполнит
main "$@"
`;

function tar(files: { name: string; data: Buffer }[]): Buffer {
  const blocks = files.flatMap(({ name, data }) => {
    const header = Buffer.alloc(512);
    const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, '0')}\0`;
    header.write(name, 0, 100);
    header.write(octal(name.endsWith('.mjs') ? 0o755 : 0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(data.length, 12), 124);
    header.write(octal(0, 12), 136);
    // сумма считается так, будто на её месте пробелы
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\x0000', 257, 'latin1');
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** Пакет npm с установщиком и скилами. Адрес этого сервиса уже внутри. */
async function packPlugin(publicUrl: string): Promise<Buffer> {
  const names = (await readdir(PLUGIN, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.name.startsWith('README') && !entry.name.startsWith('.'))
    .map((entry) => `${entry.parentPath}/${entry.name}`.slice(decodeURIComponent(PLUGIN.pathname).length).replace(/^\/+/, ''))
    .sort();
  const files = await Promise.all(
    names.map(async (name) => ({ name: `package/${name}`, data: await readFile(new URL(name, PLUGIN)) })),
  );
  const hash = createHash('sha256');
  for (const { name, data } of files) hash.update(name).update(data);
  const manifest = {
    name: 'kumekai',
    version: `0.1.0-${hash.digest('hex').slice(0, 12)}`,
    type: 'module',
    license: 'MIT',
    bin: { kumekai: 'setup.mjs' },
    kumekai: { url: publicUrl },
  };
  return gzipSync(tar([{ name: 'package/package.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) }, ...files]));
}

const exchange = z.strictObject({
  code: z.string().max(100),
  agents: z.array(z.enum(KINDS)).min(1).max(KINDS.length),
  // прежние токены этого компьютера: новые их заменяют
  previous: z.array(z.string().max(200)).max(20).default([]),
});

/** Команда подключения агентов: скрипт, пакет и обмен кода на токены. */
export const connectRoutes: FastifyPluginAsync<{
  db: Db;
  codes: ConnectCodes;
  publicUrl: string;
  now: () => Date;
}> = async (app, { db, codes, publicUrl, now }) => {
  const allow = rateLimiter(TRIES_PER_MINUTE);
  const pack = await packPlugin(publicUrl);

  app.get('/install', (_request, reply) =>
    reply.header('content-type', 'text/plain; charset=utf-8').header('cache-control', 'no-cache').send(script(publicUrl)),
  );
  app.get('/kumekai.tgz', (_request, reply) =>
    reply.header('content-type', 'application/gzip').header('cache-control', 'no-cache').send(pack),
  );

  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'POST') return;
    reply.header('cache-control', 'no-store');
    if (!allow(request.ip, now().getTime())) return reply.code(429).send({ error: 'rate_limited' });
  });

  app.post('/api/connect/check', { bodyLimit: 1024 }, async (request, reply) => {
    const { data } = exchange.pick({ code: true }).safeParse(request.body);
    if (!data) return reply.code(400).send({ error: 'bad_request' });
    if (!codes.valid(data.code)) return reply.code(401).send({ error: 'bad_code' });
    return { ok: true };
  });

  app.post('/api/connect', { bodyLimit: 16 * 1024 }, async (request, reply) => {
    const { data } = exchange.safeParse(request.body);
    if (!data) return reply.code(400).send({ error: 'bad_request' });
    if (!codes.use(data.code)) return reply.code(401).send({ error: 'bad_code' });
    const tokens: Record<string, string> = {};
    for (const kind of new Set(data.agents)) {
      tokens[kind] = (await createToken(db, { name: NAMES[kind], kind, scope: 'write' })).token;
    }
    for (const token of data.previous) await revokeByToken(db, token);
    return { tokens };
  });
};
