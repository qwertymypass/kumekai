import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test } from 'vitest';

// модуль без типов: его скачивают и запускают как есть
const { createTui, Cancelled } = await import('../plugin/tui.mjs' as string);

let input: PassThrough;
let screen: string;
let tui: ReturnType<typeof createTui>;
beforeEach(() => {
  input = new PassThrough();
  screen = '';
  const output = { columns: 80, write: (text: string) => void (screen += text) };
  tui = createTui({ input, output, color: false });
});
afterEach(() => tui.close());
const press = async (...keys: string[]) => {
  for (const key of keys) {
    input.write(key);
    await new Promise((done) => setTimeout(done, 5));
  }
};
const [UP, DOWN, LEFT, BACKSPACE, ENTER] = ['\x1b[A', '\x1b[B', '\x1b[D', '\x7f', '\r'];
const items = ['Claude Code', 'Codex', 'OpenCode'].map((name) => ({ name }));
const names = async (picked: Promise<{ name: string }[]>) => (await picked).map((item) => item.name);

test('по умолчанию отмечены все, пробел снимает отметку', async () => {
  const all = names(tui.pick({ label: 'Куда', items }));
  await press(ENTER);
  expect(await all).toEqual(['Claude Code', 'Codex', 'OpenCode']);
  const some = names(tui.pick({ label: 'Куда', items }));
  await press(DOWN, ' ', UP, UP, ' ', ENTER);
  expect(await some).toEqual(['Claude Code']);
});

test('без отметок дальше не пускает, «a» и «ф» отмечают всех', async () => {
  const picked = names(tui.pick({ label: 'Куда', items }));
  await press('a', ENTER);
  expect(screen).toContain('Отметьте пробелом хотя бы одного');
  await press('ф', ENTER);
  expect(await picked).toHaveLength(3);
});

test('ввод: правка, ошибка проверки оставляет набранное', async () => {
  const check = async (value: string) => {
    if (value !== 'abcd') throw new Error('не то');
    return value.toUpperCase();
  };
  const answer = tui.text({ label: 'Код', initial: 'ab', check });
  await press('dx', BACKSPACE, ENTER);
  expect(screen).toContain('не то');
  await press(LEFT, 'c', ENTER);
  expect(await answer).toBe('ABCD');
});

test('Ctrl+C отменяет', async () => {
  const picked = tui.pick({ label: 'Куда', items });
  picked.catch(() => {});
  await press('\x03');
  await expect(picked).rejects.toBeInstanceOf(Cancelled);
});
