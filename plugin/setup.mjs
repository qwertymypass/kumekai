#!/usr/bin/env node
/**
 * Подключает агентов на этом компьютере к Kumekai: MCP со своим токеном и скилы.
 * Обычно запускается командой из настроек сервиса, с одноразовым кодом:
 *   curl -fsSL https://HOST/install | sh -s -- --code КОД
 * Готовый токен берётся из AA_TOKEN или скрытого ввода: аргументы видны в списке процессов и истории.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const NAME = 'kumekai';
const SKILLS = ['analytics-setup', 'analytics-ask', 'analytics-report'];
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const AGENTS = ['claude-code', 'codex', 'antigravity', 'opencode'];
const HELP = `Подключить: возьмите команду в сервисе, «Настройки», «Подключить агентов».
Отключить: та же команда, но uninstall вместо --code и кода.

--agent ${AGENTS.join('|')}   только этот агент, можно несколько раз
--claude-dir DIR   только этот профиль Claude Code, можно несколько раз
--dry-run          показать изменения и ничего не менять
--url, --home      адрес сервиса и домашняя папка
Без кода нужен один --agent и токен: в переменной AA_TOKEN или по запросу.`;

class SetupError extends Error {}

function parseArgs(args) {
  const named = args[0] !== undefined && !args[0].startsWith('-');
  const command = named ? args[0] : 'install';
  const rest = named ? args.slice(1) : args;
  const options = { command, home: os.homedir(), agents: [], claudeDirs: [], dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const value = () => {
      const next = rest[++i];
      if (!next || next.startsWith('--')) throw new SetupError(`После ${rest[i - 1]} нужно значение`);
      return next;
    };
    if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--url') options.url = value();
    else if (rest[i] === '--code') options.code = value();
    else if (rest[i] === '--agent') options.agents.push(value());
    else if (rest[i] === '--home') options.home = path.resolve(value());
    else if (rest[i] === '--claude-dir') options.claudeDirs.push(path.resolve(value()));
    // само значение не повторяется: вместо ключа сюда могли вписать токен
    else throw new SetupError(`Неизвестный аргумент номер ${i + (named ? 2 : 1)}\n\n${HELP}`);
  }
  if (!['install', 'uninstall'].includes(command) || options.agents.some((agent) => !AGENTS.includes(agent))) {
    throw new SetupError(HELP);
  }
  options.agents = [...new Set(options.agents)];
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
    if (!process.stdin.isTTY) throw new SetupError('Нужен код: возьмите команду в сервисе, «Настройки», «Подключить агентов»');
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
  const backup = `${target}.kumekai.bak`;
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

const HEADER = /^\s*\[\s*mcp_servers\s*\.\s*"?kumekai"?\s*(?:\.[^\]]*)?\]\s*(?:#.*)?$/;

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

const antigravityHome = (home) => path.join(home, '.kumekai', 'antigravity');

/** Агенты, следы которых есть на этом компьютере. */
function findAgents(options) {
  const has = (...names) => names.some((name) => existsSync(path.join(options.home, name)));
  return AGENTS.filter((agent) => {
    if (agent === 'claude-code') return claudeProfiles(options).some((dir) => existsSync(dir));
    if (agent === 'codex') return has('.codex');
    if (agent === 'opencode') return has('.config/opencode');
    return has('.gemini/antigravity', '.gemini/antigravity-ide', '.gemini/antigravity-cli');
  });
}

/** Токены этого же сервиса, записанные прошлой установкой: сервер отзовёт их вместе с выдачей новых. */
async function previousTokens(options, url) {
  const { home, agents } = options;
  const found = new Set();
  const add = (entry) => {
    const token = /^Bearer (aa_[\w-]+)$/.exec(entry?.headers?.Authorization ?? '')?.[1];
    if (token && [entry.url, entry.serverUrl].includes(url)) found.add(token);
  };
  for (const agent of agents) {
    if (agent === 'claude-code') {
      for (const file of claudeProfiles(options).flatMap((dir) => claudeConfigs(home, dir))) {
        add((await readJson(file)).mcpServers?.[NAME]);
      }
    } else if (agent === 'opencode') {
      add((await readJson(path.join(home, '.config', 'opencode', 'opencode.json'))).mcp?.servers?.[NAME]);
    } else if (agent === 'antigravity') {
      // список плагинов читается заодно: он тоже должен быть цел
      await readJson(path.join(home, '.gemini', 'config', 'plugins.json'));
      add((await readJson(path.join(antigravityHome(home), 'mcp_config.json'))).mcpServers?.[NAME]);
    } else {
      const file = path.join(home, '.codex', 'config.toml');
      const text = existsSync(file) ? await readFile(file, 'utf8') : '';
      const section = /^\[mcp_servers\.kumekai\]\n(?:(?!\[).*\n?)*/m.exec(text)?.[0] ?? '';
      const token = /Bearer (aa_[\w-]+)/.exec(section)?.[1];
      if (token && section.includes(`url = ${JSON.stringify(url)}`)) found.add(token);
    }
  }
  return [...found];
}

async function exchangeCode(options, url) {
  // сначала читаются все настройки: сломанный файл не должен сжечь код
  const previous = await previousTokens(options, url);
  let response;
  try {
    response = await fetch(new URL('/api/connect', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: options.code, agents: options.agents, previous }),
    });
  } catch {
    throw new SetupError(`Сервис ${new URL(url).origin} не отвечает`);
  }
  if (response.status === 401) {
    throw new SetupError('Код не подошёл: он действует 10 минут и только один раз. Возьмите новую команду в настройках сервиса.');
  }
  if (!response.ok) throw new SetupError(`Сервис ответил ошибкой ${response.status}`);
  return (await response.json()).tokens;
}

async function setUp(agent, options, url, token) {
  const { home, dryRun } = options;
  const installing = options.command === 'install';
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
    const parent = path.join(home, '.kumekai');
    const plugin = antigravityHome(home);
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
            displayName: 'Kumekai',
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
}

async function main() {
  if (!URL.canParse) throw new SetupError('Нужен Node.js 20 или новее');
  const options = parseArgs(process.argv.slice(2));
  const installing = options.command === 'install';
  // в пакете, который отдаёт сервис, его адрес уже записан
  const url = installing ? mcpUrl(options.url ?? (await readJson(path.join(ROOT, 'package.json'))).kumekai?.url) : '';
  if (options.agents.length === 0) options.agents = findAgents(options);
  const { agents, dryRun, code } = options;
  if (agents.length === 0) {
    throw new SetupError(`Агенты на этом компьютере не найдены. Укажите нужного: --agent ${AGENTS.join('|')}`);
  }
  if (installing && !code && !dryRun && agents.length > 1) {
    throw new SetupError(`Найдены ${agents.join(', ')}, каждому нужен свой токен. Возьмите команду с кодом в настройках сервиса.`);
  }
  let tokens = {};
  if (installing && !dryRun) tokens = code ? await exchangeCode(options, url) : { [agents[0]]: await readToken() };
  const failed = [];
  for (const agent of agents) {
    try {
      await setUp(agent, options, url, tokens[agent] ?? 'aa_dry-run');
    } catch (error) {
      // сбой одного агента не мешает остальным: токены уже выданы всем
      console.error(`  ${messageOf(error)}`);
      failed.push(agent);
    }
  }
  if (failed.length > 0) throw new SetupError(`Не удалось: ${failed.join(', ')}`);
  if (dryRun) console.log('Проверка закончена, ничего не изменено.');
  else if (installing) console.log('Готово. Перезапустите агентов и попросите показать список проектов Kumekai.');
  else console.log('Готово. Перезапустите агентов. Сами токены отзываются в настройках сервиса.');
}

const messageOf = (error) => (error instanceof SetupError ? error.message : `Не получилось: ${error.code ?? error.name}`);

main().catch((error) => {
  console.error(messageOf(error));
  process.exitCode = 1;
});
