#!/usr/bin/env node
/**
 * Подключает агентов на этом компьютере к Kumekai: MCP со своим токеном и скилы.
 * В терминале спрашивает адрес сервиса, одноразовый код и агентов. То, что задано параметрами, не спрашивает:
 *   curl -fsSL https://HOST/install | sh
 *   curl -fsSL https://HOST/install | sh -s -- --code КОД --yes
 * Готовый токен берётся только из AA_TOKEN: аргументы видны в списке процессов и истории.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cancelled, createTui } from './tui.mjs';

const NAME = 'kumekai';
const SKILLS = ['analytics-setup', 'analytics-ask', 'analytics-report'];
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode' };
const AGENTS = Object.keys(NAMES);
const WHERE_CODE = '«Настройки», «Подключить агентов»';
const HELP = `Запуск без параметров спросит адрес сервиса, код и агентов.
uninstall          отключить

--url АДРЕС        адрес сервиса
--code КОД         одноразовый код: в сервисе ${WHERE_CODE}
--agent ${AGENTS.join('|')}   только этот агент, можно несколько раз
--claude-dir DIR   только этот профиль Claude Code, можно несколько раз
--yes              ничего не спрашивать, взять всех найденных агентов
--dry-run          показать изменения и ничего не менять
--home DIR         другая домашняя папка
Вместо кода можно передать готовый токен в переменной AA_TOKEN, с одним --agent.`;

class SetupError extends Error {}

function parseArgs(args) {
  const named = args[0] !== undefined && !args[0].startsWith('-');
  const command = named ? args[0] : 'install';
  const rest = named ? args.slice(1) : args;
  const options = { command, home: os.homedir(), agents: [], claudeDirs: [], dryRun: false, yes: false };
  for (let i = 0; i < rest.length; i++) {
    const value = () => {
      const next = rest[++i];
      if (!next || next.startsWith('--')) throw new SetupError(`После ${rest[i - 1]} нужно значение`);
      return next;
    };
    if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--yes') options.yes = true;
    else if (rest[i] === '--help') throw new SetupError(HELP);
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

const LOCAL = ['localhost', '127.0.0.1', '[::1]'];

/** Адрес MCP по адресу сервиса. Домен можно без https://. */
function mcpUrl(raw = '') {
  const full = /^https?:\/\//i.test(raw) ? raw : `${/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(raw) ? 'http' : 'https'}://${raw}`;
  if (!raw || /\s/.test(raw) || !URL.canParse(full)) {
    throw new SetupError('Нужен адрес сервиса, например analytics.example.com');
  }
  const { origin, protocol, hostname } = new URL(full);
  if (protocol === 'http:' && !LOCAL.includes(hostname)) {
    throw new SetupError('Без https токен ушёл бы по сети открытым текстом');
  }
  return `${origin}/mcp`;
}

function envToken() {
  const token = process.env.AA_TOKEN?.trim();
  if (!token) throw new SetupError(`Нужен --code: возьмите код в сервисе, ${WHERE_CODE}`);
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

/** Агенты, следы которых есть на этом компьютере. У Claude Code каждый профиль отдельно. */
function findTargets(options) {
  const has = (...names) => names.some((name) => existsSync(path.join(options.home, name)));
  return AGENTS.flatMap((agent) => {
    if (agent === 'claude-code') {
      return claudeProfiles(options)
        .filter((dir) => existsSync(dir))
        .map((dir) => ({ agent, dir }));
    }
    const found =
      agent === 'codex'
        ? has('.codex')
        : agent === 'opencode'
          ? has('.config/opencode')
          : has('.gemini/antigravity', '.gemini/antigravity-ide', '.gemini/antigravity-cli');
    return found ? [{ agent }] : [];
  });
}
/** То же, но для выбранных агентов, даже если их следов нет. */
const chosenTargets = (options) =>
  options.agents.flatMap((agent) =>
    agent === 'claude-code' ? claudeProfiles(options).map((dir) => ({ agent, dir })) : [{ agent }],
  );
const sameTarget = (a) => (b) => a.agent === b.agent && a.dir === b.dir;

/** Записи Kumekai в настройках агента: адрес и токен. */
async function connections({ home }, { agent, dir }) {
  const parse = (entry) => ({
    url: entry.url ?? entry.serverUrl,
    token: /^Bearer (aa_[\w-]+)$/.exec(entry.headers?.Authorization ?? '')?.[1],
  });
  let entries;
  if (agent === 'claude-code') {
    entries = await Promise.all(claudeConfigs(home, dir).map(async (file) => (await readJson(file)).mcpServers?.[NAME]));
  } else if (agent === 'opencode') {
    entries = [(await readJson(path.join(home, '.config', 'opencode', 'opencode.json'))).mcp?.servers?.[NAME]];
  } else if (agent === 'antigravity') {
    // список плагинов читается заодно: он тоже должен быть цел
    await readJson(path.join(home, '.gemini', 'config', 'plugins.json'));
    entries = [(await readJson(path.join(antigravityHome(home), 'mcp_config.json'))).mcpServers?.[NAME]];
  } else {
    const file = path.join(home, '.codex', 'config.toml');
    const text = existsSync(file) ? await readFile(file, 'utf8') : '';
    const section = /^\[mcp_servers\.kumekai\]\n(?:(?!\[).*\n?)*/m.exec(text)?.[0];
    if (!section) return [];
    return [{ url: /^url = "(.*)"$/m.exec(section)?.[1], token: /Bearer (aa_[\w-]+)/.exec(section)?.[1] }];
  }
  return entries.filter(Boolean).map(parse);
}

/** Токены этого же сервиса, записанные прошлой установкой: сервер отзовёт их вместе с выдачей новых. */
async function previousTokens(options, url) {
  const chosen = chosenTargets(options);
  const old = (await Promise.all(chosen.map((target) => connections(options, target)))).flat();
  // профили Claude Code делят один токен: если выбраны не все, у остальных он должен работать дальше
  const others = findTargets({ ...options, claudeDirs: [] }).filter((target) => !chosen.some(sameTarget(target)));
  const inUse = (await Promise.all(others.map((target) => connections(options, target).catch(() => [])))).flat();
  const kept = new Set(inUse.map((entry) => entry.token));
  return [...new Set(old.filter((entry) => entry.url === url && entry.token).map((entry) => entry.token))].filter(
    (token) => !kept.has(token),
  );
}

class BadCode extends SetupError {}

async function request(url, route, body) {
  let response;
  try {
    response = await fetch(new URL(route, url), {
      signal: AbortSignal.timeout(15_000),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new SetupError(`Сервис ${new URL(url).origin} не отвечает`);
  }
  if (response.status === 401) {
    throw new BadCode('Код не подошёл: он действует 10 минут и только один раз. Возьмите новый');
  }
  if (response.status === 429) throw new SetupError('Слишком много попыток, подождите минуту');
  return response;
}

async function exchangeCode(options, url) {
  // сначала читаются все настройки: сломанный файл не должен сжечь код
  const previous = await previousTokens(options, url);
  const response = await request(url, '/api/connect', { code: options.code, agents: options.agents, previous });
  if (!response.ok) throw new SetupError(`Сервис ответил ошибкой ${response.status}`);
  return (await response.json()).tokens;
}

const askUrl = (tui, options, initial) =>
  tui.text({
    label: 'Адрес сервиса',
    help: 'домен вашего Kumekai, например analytics.example.com',
    initial,
    show: (url) => new URL(url).origin,
    check: async (value) => {
      const response = await request(mcpUrl(value), '/api/health');
      const health = await response.json().catch(() => null);
      if (!response.ok || health?.ok !== true) throw new SetupError('По этому адресу нет Kumekai');
      // сервис мог перенаправить на основной адрес
      return mcpUrl(new URL(response.url).origin);
    },
  });

const askCode = (tui, url) =>
  tui.text({
    label: 'Одноразовый код',
    help: `в сервисе: ${WHERE_CODE}`,
    check: async (value) => {
      if (!value) throw new SetupError(`Введите код: ${WHERE_CODE}`);
      await request(url, '/api/connect/check', { code: value });
      return value;
    },
  });

/** Список найденных агентов, все отмечены. Выбор попадает в options. */
async function askTargets(tui, options) {
  const installing = options.command === 'install';
  const found = findTargets(options);
  const known = found.length > 0 || !installing;
  const items = await Promise.all(
    (known ? found : AGENTS.flatMap((agent) => chosenTargets({ ...options, agents: [agent] }))).map(async (target) => {
      const item = {
        target,
        name: NAMES[target.agent],
        detail: target.dir ? path.join('~', path.relative(options.home, target.dir)) : '',
        checked: known,
      };
      try {
        item.connected = (await connections(options, target)).length > 0;
        return { ...item, note: item.connected && installing ? 'уже подключён, обновится' : '' };
      } catch {
        return { ...item, connected: true, checked: false, note: 'файл настроек повреждён' };
      }
    }),
  );
  const offered = installing ? items : items.filter((item) => item.connected);
  if (offered.length === 0) throw new SetupError('Kumekai не подключён ни к одному агенту на этом компьютере.');
  const missing = AGENTS.filter((agent) => !found.some((target) => target.agent === agent)).map((agent) => NAMES[agent]);
  const chosen = await tui.pick({
    label: installing ? 'Куда поставить MCP и скилы' : 'Кого отключить',
    help: !installing || missing.length === 0 ? '' : known ? `не найдены: ${missing.join(', ')}` : 'агенты не найдены, отметьте нужных',
    items: offered,
  });
  options.agents = [...new Set(chosen.map((item) => item.target.agent))];
  options.claudeDirs = chosen.flatMap((item) => item.target.dir ?? []);
}

async function setUp(agent, options, url, token) {
  const { home, dryRun } = options;
  const installing = options.command === 'install';
  const headers = { Authorization: `Bearer ${token}` };

  const act = async (text, run) => {
    if (!dryRun) await run();
    if (!options.quiet) console.log(`  ${dryRun ? '(проверка) ' : ''}${text}`);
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

  if (!options.quiet) console.log(`${installing ? 'Подключение' : 'Отключение'}: ${agent}`);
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
  const { dryRun } = options;
  const terminal = process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== 'dumb';
  const tui = terminal && !options.yes ? createTui() : null;
  let url = '';
  let tokens = {};
  try {
    tui?.title('Kumekai', installing ? 'подключение агентов' : 'отключение агентов');
    if (installing) {
      // в пакете, который отдаёт сервис, его адрес уже записан
      const own = (await readJson(path.join(ROOT, 'package.json'))).kumekai?.url;
      const ask = tui && !options.url && !(own && options.code);
      url = ask ? await askUrl(tui, options, own) : mcpUrl(options.url ?? own);
    }
    const needsCode = installing && !dryRun && !process.env.AA_TOKEN;
    if (tui && needsCode) options.code ??= await askCode(tui, url);
    if (options.agents.length === 0) {
      if (tui) await askTargets(tui, options);
      else options.agents = [...new Set(findTargets(options).map((target) => target.agent))];
    }
    if (options.agents.length === 0) {
      throw new SetupError(`Агенты на этом компьютере не найдены. Укажите нужного: --agent ${AGENTS.join('|')}`);
    }
    if (installing && !dryRun) {
      if (!options.code && options.agents.length > 1) {
        throw new SetupError(`Найдены ${options.agents.join(', ')}, каждому нужен свой токен. Нужен --code: ${WHERE_CODE}`);
      }
      while (options.code && Object.keys(tokens).length === 0) {
        try {
          tokens = await exchangeCode(options, url);
        } catch (error) {
          // пока выбирали агентов, код мог истечь
          if (!tui || !(error instanceof BadCode)) throw error;
          tui.fail(error.message);
          options.code = await askCode(tui, url);
        }
      }
      if (!options.code) tokens = { [options.agents[0]]: envToken() };
    }
  } finally {
    tui?.close();
  }

  options.quiet = Boolean(tui) && !dryRun;
  const failed = [];
  for (const agent of options.agents) {
    try {
      await setUp(agent, options, url, tokens[agent] ?? 'aa_dry-run');
      if (options.quiet) tui.done(`${NAMES[agent]}: ${installing ? 'MCP и скилы установлены' : 'отключён'}`);
    } catch (error) {
      // сбой одного агента не мешает остальным: токены уже выданы всем
      if (options.quiet) tui.fail(`${NAMES[agent]}: ${messageOf(error)}`);
      else console.error(`  ${messageOf(error)}`);
      failed.push(agent);
    }
  }
  if (options.quiet) console.log();
  if (failed.length > 0) throw new SetupError(`Не удалось: ${failed.join(', ')}`);
  if (dryRun) console.log('Проверка закончена, ничего не изменено.');
  else if (installing) console.log('Готово. Перезапустите агентов и попросите показать список проектов Kumekai.');
  else console.log('Готово. Перезапустите агентов. Сами токены отзываются в настройках сервиса.');
}

const messageOf = (error) => (error instanceof SetupError ? error.message : `Не получилось: ${error.code ?? error.name}`);

main().catch((error) => {
  if (error instanceof Cancelled) {
    console.log('Отменено, ничего не изменено.');
    process.exitCode = 130;
    return;
  }
  console.error(messageOf(error));
  process.exitCode = 1;
});
