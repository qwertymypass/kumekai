#!/usr/bin/env node
/**
 * Подключает агента к сервису аналитики: MCP со своим токеном и скилы.
 *   node setup.mjs install --url https://HOST --agent claude-code|codex|antigravity|opencode
 *   node setup.mjs uninstall --agent claude-code|codex|antigravity|opencode
 * Токен берётся из AA_TOKEN или скрытого ввода: аргументы видны в списке процессов и истории.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const NAME = 'agent-analytics';
const SKILLS = ['analytics-setup', 'analytics-ask', 'analytics-report'];
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const AGENTS = ['claude-code', 'codex', 'antigravity', 'opencode'];
const HELP = `node setup.mjs install --url https://HOST --agent ${AGENTS.join('|')}
node setup.mjs uninstall --agent ${AGENTS.join('|')}
Ещё: --home DIR, --claude-dir DIR (можно несколько), --dry-run
Токен создаётся в настройках сервиса. Передайте его в переменной AA_TOKEN или введите по запросу.`;

class SetupError extends Error {}

function parseArgs([command, ...rest]) {
  const options = { command, home: os.homedir(), claudeDirs: [], dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const value = () => {
      const next = rest[++i];
      if (!next || next.startsWith('--')) throw new SetupError(`После ${rest[i - 1]} нужно значение`);
      return next;
    };
    if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--url') options.url = value();
    else if (rest[i] === '--agent') options.agent = value();
    else if (rest[i] === '--home') options.home = path.resolve(value());
    else if (rest[i] === '--claude-dir') options.claudeDirs.push(path.resolve(value()));
    // само значение не повторяется: вместо ключа сюда могли вписать токен
    else throw new SetupError(`Неизвестный аргумент номер ${i + 2}\n\n${HELP}`);
  }
  if (!['install', 'uninstall'].includes(command) || !AGENTS.includes(options.agent)) throw new SetupError(HELP);
  return options;
}

function mcpUrl(raw) {
  if (!raw || !URL.canParse(raw) || !/^https?:$/.test(new URL(raw).protocol)) {
    throw new SetupError('Нужен --url с адресом сервиса, например https://analytics.example.com');
  }
  const { origin, protocol, hostname } = new URL(raw);
  if (protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new SetupError('Без https токен ушёл бы по сети открытым текстом');
  }
  return `${origin}/mcp`;
}

async function readToken() {
  let token = process.env.AA_TOKEN;
  if (!token) {
    if (!process.stdin.isTTY) throw new SetupError('Нет токена: задайте переменную AA_TOKEN');
    process.stdout.write('Токен агента (не отображается): ');
    const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
    const input = createInterface({ input: process.stdin, output: silent, terminal: true });
    token = await new Promise((done) => input.question('', done));
    input.close();
    process.stdout.write('\n');
  }
  token = token.trim();
  if (!/^aa_[\w-]{20,}$/.test(token)) throw new SetupError('Это не похоже на токен агента: он начинается с aa_');
  return token;
}

/** Пишет через временный файл, сохраняя один раз прежний рядом. Права 600: внутри токен. */
async function writeSecret(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  // настройки бывают ссылкой в папку с дотфайлами: меняется сам файл, а не ссылка
  const target = existsSync(file) ? await realpath(file) : file;
  const backup = `${target}.agent-analytics.bak`;
  if (existsSync(target) && !existsSync(backup)) {
    await copyFile(target, backup);
    await chmod(backup, 0o600);
  }
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, target);
}

async function readJson(file) {
  if (!existsSync(file)) return {};
  const raw = await readFile(file, 'utf8');
  if (!raw.trim()) return {};
  try {
    const json = JSON.parse(raw);
    if (json && typeof json === 'object' && !Array.isArray(json)) return json;
  } catch {
    // ниже понятная ошибка: текст разбора цитирует файл
  }
  throw new SetupError(`${file}: не удалось прочитать JSON, файл не изменён`);
}
const toJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

function claudeProfiles({ home, claudeDirs }) {
  if (claudeDirs.length > 0) return claudeDirs;
  const found = readdirSync(home)
    .filter((name) => name === '.claude' || name.startsWith('.claude-'))
    .map((name) => path.join(home, name))
    .filter((dir) => {
      try {
        const has = (name) => existsSync(path.join(dir, name));
        // папки данных плагинов вроде ~/.claude-mem профилями не считаются
        return (
          statSync(dir).isDirectory() &&
          (path.basename(dir) === '.claude' ||
            has('.claude.json') ||
            (has('settings.json') && (has('projects') || has('history.jsonl'))))
        );
      } catch {
        return false;
      }
    });
  return found.length > 0 ? found : [path.join(home, '.claude')];
}

/** Файлы, где профиль Claude Code хранит серверы MCP. */
function claudeConfigs(home, dir) {
  const inner = path.join(dir, '.claude.json');
  if (dir !== path.join(home, '.claude')) return [inner];
  return [path.join(home, '.claude.json'), ...(existsSync(inner) ? [inner] : [])];
}

const HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?agent-analytics"?\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$/;

/** Убирает из config.toml раздел сервиса вместе с вложенными, остальное не трогает. */
function withoutSection(content) {
  const kept = [];
  let inside = false;
  let removed = false;
  for (const line of content.split('\n')) {
    if (/^\s*\[/.test(line)) {
      inside = HEADER.test(line);
      if (inside) {
        removed = true;
        // пустая строка перед разделом появилась вместе с ним
        if (kept.at(-1) === '') kept.pop();
      }
    }
    if (!inside) kept.push(line);
  }
  if (!removed) return content;
  const text = kept.join('\n');
  return text === '' || text.endsWith('\n') ? text : `${text}\n`;
}

function withSection(content, url, token) {
  const rest = withoutSection(content);
  const section = [
    `[mcp_servers.${NAME}]`,
    `url = ${JSON.stringify(url)}`,
    `http_headers = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }`,
    '',
  ].join('\n');
  if (!rest.trim()) return section;
  return `${rest}${rest.endsWith('\n') ? '' : '\n'}\n${section}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { home, agent, dryRun } = options;
  const installing = options.command === 'install';
  const url = installing ? mcpUrl(options.url) : '';
  const token = installing ? (dryRun ? 'aa_dry-run' : await readToken()) : '';
  const headers = { Authorization: `Bearer ${token}` };

  const act = async (text, run) => {
    if (!dryRun) await run();
    console.log(`  ${dryRun ? '(проверка) ' : ''}${text}`);
  };
  const servers = async (file, entry) => {
    const json = await readJson(file);
    // у OpenCode список лежит глубже: mcp.servers
    const [holder, key] = agent === 'opencode' ? [(json.mcp ??= {}), 'servers'] : [json, 'mcpServers'];
    const { [NAME]: old, ...others } = holder[key] ?? {};
    if (!entry && !old) return;
    // прежний порядок ключей файла сохраняется
    holder[key] = entry ? { ...others, [NAME]: entry } : others;
    if (!entry && Object.keys(others).length === 0) delete holder[key];
    await act(`${entry ? 'MCP записан в' : 'MCP убран из'} ${file}`, () => writeSecret(file, toJson(json)));
  };
  const skills = async (dir) => {
    for (const name of SKILLS) {
      const target = path.join(dir, name);
      if (installing) {
        await act(`скил ${target}`, async () => {
          await cp(path.join(ROOT, 'skills', name), target, { recursive: true });
          if (name === 'analytics-setup') {
            await cp(path.join(ROOT, 'templates'), path.join(target, 'templates'), { recursive: true });
          }
        });
      } else if (existsSync(target)) {
        await act(`удалён ${target}`, () => rm(target, { recursive: true }));
      }
    }
  };

  console.log(`${installing ? 'Подключение' : 'Отключение'}: ${agent}`);
  if (agent === 'claude-code') {
    for (const dir of claudeProfiles(options)) {
      for (const file of claudeConfigs(home, dir)) {
        await servers(file, installing && { type: 'http', url, headers });
      }
      await skills(path.join(dir, 'skills'));
    }
  } else if (agent === 'codex') {
    const file = path.join(home, '.codex', 'config.toml');
    const before = existsSync(file) ? await readFile(file, 'utf8') : '';
    const after = installing ? withSection(before, url, token) : withoutSection(before);
    if (after !== before) {
      await act(`${installing ? 'MCP записан в' : 'MCP убран из'} ${file}`, () => writeSecret(file, after));
    }
    await skills(path.join(home, '.codex', 'skills'));
  } else if (agent === 'opencode') {
    const dir = path.join(home, '.config', 'opencode');
    await servers(path.join(dir, 'opencode.json'), installing && { type: 'remote', url, headers, oauth: false });
    await skills(path.join(dir, 'skills'));
  } else {
    const parent = path.join(home, '.agent-analytics');
    const plugin = path.join(parent, 'antigravity');
    const registry = path.join(home, '.gemini', 'config', 'plugins.json');
    const json = await readJson(registry);
    const entries = Array.isArray(json.entries) ? json.entries : [];
    const others = entries.filter((entry) => entry?.path !== parent);
    if (installing) {
      await act(`плагин ${plugin}`, async () => {
        await writeSecret(path.join(plugin, 'mcp_config.json'), toJson({ mcpServers: { [NAME]: { serverUrl: url, headers } } }));
        const manifest = path.join(plugin, '.antigravity-plugin');
        await mkdir(manifest, { recursive: true });
        await writeFile(
          path.join(manifest, 'plugin.json'),
          toJson({
            $schema: 'https://antigravity.google/schemas/v1/plugin.json',
            name: NAME,
            displayName: 'Аналитика',
            version: '0.1.0',
            description: 'Аналитика сайтов для агентов',
          }),
        );
      });
      await skills(path.join(plugin, 'skills'));
    } else if (existsSync(parent)) {
      await act(`удалён ${parent}`, () => rm(parent, { recursive: true }));
    }
    if (installing || others.length !== entries.length) {
      json.entries = installing ? [...others, { path: parent, include_only: ['antigravity'] }] : others;
      await act(`${installing ? 'записан в' : 'убран из'} ${registry}`, () => writeSecret(registry, toJson(json)));
    }
  }
  console.log(installing ? 'Готово. Перезапустите агента и попросите его показать список проектов аналитики.' : 'Готово. Перезапустите агента.');
}

main().catch((error) => {
  console.error(error instanceof SetupError ? error.message : `Не получилось: ${error.code ?? error.name}`);
  process.exitCode = 1;
});
