/** Вопросы в терминале: строка ввода и список с галочками. Без зависимостей, чтобы ставилось мгновенно. */
import { emitKeypressEvents } from 'node:readline';

export class Cancelled extends Error {}

const ESC = '\x1b[';

export function createTui({ input = process.stdin, output = process.stdout, color = !process.env.NO_COLOR } = {}) {
  const paint = (code) => (text) => (color ? `${ESC}${code}m${text}${ESC}0m` : text);
  const [bold, dim, inverse, red, green, cyan] = [1, 2, 7, 31, 32, 36].map(paint);
  const bar = dim('│');

  let drawn = 0;
  let waiting = null;
  // при вставке из буфера нажатия приходят все разом
  let queue = [];
  let checking = false;
  const onKey = (text, key) => {
    const pressed = { text: text ?? '', ...key };
    if (waiting) waiting(pressed);
    else if (!checking) queue.push(pressed);
    // во время проверки по сети нажатия не копятся, но выйти можно
    else if (pressed.ctrl && pressed.name === 'c') {
      close();
      output.write('\n');
      process.exit(130);
    }
  };
  const nextKey = () =>
    new Promise((done) => {
      if (queue.length > 0) return done(queue.shift());
      waiting = (key) => {
        waiting = null;
        done(key);
      };
    });

  emitKeypressEvents(input);
  input.on('keypress', onKey);
  input.setRawMode?.(true);
  input.resume();
  // без переноса строк: иначе длинная строка заняла бы две и перерисовка сбилась бы
  output.write(`${ESC}?25l${ESC}?7l`);

  function close() {
    input.off('keypress', onKey);
    input.setRawMode?.(false);
    input.pause();
    output.write(`${ESC}?25h${ESC}?7h`);
  }
  const draw = (lines) => {
    output.write(`${drawn > 0 ? `${ESC}${drawn}A` : ''}\r${ESC}J${lines.join('\n')}\n`);
    drawn = lines.length;
  };
  /** Вместо вопроса остаётся одна строка с ответом. */
  const settle = (label, answer) => {
    draw([`${green('◇')} ${label}  ${dim(answer)}`, bar]);
    drawn = 0;
  };
  const cancel = (label) => {
    draw([`${red('■')} ${label}`]);
    drawn = 0;
    throw new Cancelled();
  };
  const isCancel = (key) => key.name === 'escape' || (key.ctrl && (key.name === 'c' || key.name === 'd'));

  /** Строка ввода. check проверяет ответ и возвращает итог, а его ошибка видна под вводом. */
  async function text({ label, help = '', initial = '', check = (value) => value, show = (value) => value }) {
    let value = [...initial];
    let at = value.length;
    let error = '';
    let busy = false;
    const render = () => {
      // длинный ввод прокручивается, чтобы курсор оставался на экране
      const from = Math.max(0, at - Math.max(10, (output.columns ?? 80) - 6));
      const field = busy
        ? value.slice(from).join('')
        : value.slice(from, at).join('') + inverse(value[at] ?? ' ') + value.slice(at + 1).join('');
      const below = busy ? dim('проверяю…') : error ? red(error) : dim(help);
      draw([`${cyan('◆')} ${bold(label)}`, `${cyan('│')} ${field}`, `${cyan('└')} ${below}`]);
    };
    for (;;) {
      render();
      const key = await nextKey();
      if (isCancel(key)) cancel(label);
      if (key.name === 'return' || key.name === 'enter') {
        busy = checking = true;
        queue = [];
        render();
        try {
          const result = await check(value.join('').trim());
          settle(label, show(result));
          return result;
        } catch (caught) {
          error = caught.message;
        } finally {
          checking = false;
        }
        busy = false;
        continue;
      }
      error = '';
      if (key.name === 'left') at = Math.max(0, at - 1);
      else if (key.name === 'right') at = Math.min(value.length, at + 1);
      else if (key.name === 'home' || (key.ctrl && key.name === 'a')) at = 0;
      else if (key.name === 'end' || (key.ctrl && key.name === 'e')) at = value.length;
      else if (key.name === 'backspace') {
        if (at > 0) value.splice(--at, 1);
      } else if (key.name === 'delete') value.splice(at, 1);
      else if (key.ctrl && key.name === 'u') {
        value = value.slice(at);
        at = 0;
      } else if (!key.ctrl && !key.meta) {
        const typed = [...key.text].filter((char) => char >= ' ' && char !== '\x7f');
        value.splice(at, 0, ...typed);
        at += typed.length;
      }
    }
  }

  /** Список с галочками: items с полями name, detail, note, checked. Возвращает отмеченные. */
  async function pick({ label, help = '', items }) {
    const marked = items.map((item) => item.checked !== false);
    const names = Math.max(...items.map((item) => item.name.length));
    const details = Math.max(...items.map((item) => (item.detail ?? '').length));
    let at = 0;
    let error = '';
    // лишний Enter после прошлого вопроса не должен подтвердить список
    queue = [];
    for (;;) {
      draw([
        `${cyan('◆')} ${bold(label)}`,
        ...items.map((item, i) => {
          const name = item.name.padEnd(names);
          const tail = `${(item.detail ?? '').padEnd(details)}  ${item.note ?? ''}`.trimEnd();
          return `${cyan('│')} ${i === at ? cyan('›') : ' '} ${marked[i] ? green('◼') : dim('◻')} ${i === at ? bold(name) : name}  ${dim(tail)}`;
        }),
        ...(help ? [`${cyan('│')} ${dim(help)}`] : []),
        `${cyan('└')} ${error ? red(error) : dim('↑↓ перейти · пробел отметить · a все · Enter дальше · Esc выйти')}`,
      ]);
      const key = await nextKey();
      if (isCancel(key)) cancel(label);
      error = '';
      if (key.name === 'up' || key.name === 'k') at = (at + items.length - 1) % items.length;
      else if (key.name === 'down' || key.name === 'j') at = (at + 1) % items.length;
      else if (key.name === 'space') marked[at] = !marked[at];
      // та же клавиша в русской раскладке
      else if (key.name === 'a' || key.text.toLowerCase() === 'ф') marked.fill(!marked.every(Boolean));
      else if (key.name === 'return' || key.name === 'enter') {
        const chosen = items.filter((_, i) => marked[i]);
        if (chosen.length > 0) {
          settle(label, chosen.map((item) => [item.name, item.detail].filter(Boolean).join(' ')).join(', '));
          return chosen;
        }
        error = 'Отметьте пробелом хотя бы одного';
      }
    }
  }

  return {
    text,
    pick,
    close,
    title: (name, about) => output.write(`\n${bold(name)}  ${dim(about)}\n${bar}\n`),
    done: (line) => output.write(`${green('✓')} ${line}\n`),
    fail: (line) => output.write(`${red('✗')} ${line}\n`),
  };
}
