import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { eventId, sendServerEvent } from '../plugin/templates/server.js';

const token = `aa_${'x'.repeat(43)}`;
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aa-setup-'));
});
afterEach(() => rm(home, { recursive: true }));

const run = async (command: string, agent: string, ...extra: string[]) => {
  const args = ['plugin/setup.mjs', command, '--agent', agent, '--home', home, ...extra];
  const { stdout } = await promisify(execFile)('node', args, { env: { ...process.env, AA_TOKEN: token } });
  expect(stdout).not.toContain(token);
};
const install = (agent: string, ...extra: string[]) => run('install', agent, '--url', 'https://a.example', ...extra);
const file = (name: string) => readFile(join(home, name), 'utf8');

test('Claude Code: чужие серверы целы, повтор не дублирует, удаление возвращает прежнее', async () => {
  const before = `${JSON.stringify({ theme: 'dark', mcpServers: { tact: { url: 'x' } } }, null, 2)}\n`;
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude.json'), before);
  await install('claude-code', '--dry-run');
  expect(await file('.claude.json')).toBe(before);

  await install('claude-code');
  await install('claude-code');
  const { mcpServers } = JSON.parse(await file('.claude.json'));
  expect(Object.keys(mcpServers)).toEqual(['tact', 'kumekai']);
  expect(mcpServers['kumekai']).toEqual({
    type: 'http', url: 'https://a.example/mcp', headers: { Authorization: `Bearer ${token}` },
  });
  expect((await stat(join(home, '.claude.json'))).mode & 0o777).toBe(0o600);
  expect(await file('.claude/skills/analytics-ask/SKILL.md')).toContain('visitor_data');

  await run('uninstall', 'claude-code');
  expect(await file('.claude.json')).toBe(before);
});

test('Codex: комментарии и чужие разделы целы', async () => {
  const before = '# мои настройки\nmodel = "x"\n\n[mcp_servers.tact]\nurl = "y" # не трогать\n';
  await mkdir(join(home, '.codex'));
  await writeFile(join(home, '.codex/config.toml'), before);
  await install('codex');
  await install('codex');
  const config = await file('.codex/config.toml');
  expect(config.startsWith(before)).toBe(true);
  expect(config.match(/\[mcp_servers\.kumekai\]/g)).toHaveLength(1);
  await run('uninstall', 'codex');
  expect(await file('.codex/config.toml')).toBe(before);
});

test('Antigravity: запись в списке плагинов одна', async () => {
  await install('antigravity');
  await install('antigravity');
  expect(JSON.parse(await file('.gemini/config/plugins.json')).entries).toEqual([
    { path: join(home, '.kumekai'), include_only: ['antigravity'] },
  ]);
  await run('uninstall', 'antigravity');
  expect(JSON.parse(await file('.gemini/config/plugins.json')).entries).toEqual([]);
});

test('OpenCode: пишет в mcp.servers, старые записи целы', async () => {
  const before = `${JSON.stringify({ mcp: { tact: { type: 'remote' }, servers: { mem: {} } } }, null, 2)}\n`;
  await mkdir(join(home, '.config/opencode'), { recursive: true });
  await writeFile(join(home, '.config/opencode/opencode.json'), before);
  await install('opencode');
  const { mcp } = JSON.parse(await file('.config/opencode/opencode.json'));
  expect(Object.keys(mcp)).toEqual(['tact', 'servers']);
  expect(Object.keys(mcp.servers)).toEqual(['mem', 'kumekai']);
  await run('uninstall', 'opencode');
  expect(await file('.config/opencode/opencode.json')).toBe(before);
});

test('серверный шаблон: постоянный ID и тишина без сервиса', async () => {
  expect(eventId('payment', '2d5f-1')).toBe('7d830412-2fc5-5d76-ae41-2cbdd21f1e55');
  process.env.ANALYTICS_URL = 'http://127.0.0.1:1';
  process.env.ANALYTICS_SECRET_KEY = 'sk_x';
  await expect(sendServerEvent({ id: eventId('a', 'b'), name: 'a', userId: '1' })).resolves.toBeUndefined();
});

test('обновление одного профиля Claude Code не отзывает токен, которым пользуется другой', async () => {
  for (const dir of ['.claude', '.claude-work']) await mkdir(join(home, dir));
  await writeFile(join(home, '.claude-work/.claude.json'), '{}');
  const bodies: { previous: string[] }[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    bodies.push(JSON.parse(body));
    response.end(JSON.stringify({ tokens: { 'claude-code': `aa_${String(bodies.length).repeat(43)}` } }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const connect = (...extra: string[]) => run('install', 'claude-code', '--url', url, '--code', 'x', ...extra);
  await connect();
  await connect('--claude-dir', join(home, '.claude-work'));
  await connect();
  server.close();
  const [first, second] = ['1', '2'].map((digit) => `aa_${digit.repeat(43)}`);
  expect(bodies.map((body) => body.previous)).toEqual([[], [], expect.arrayContaining([first, second])]);
});
