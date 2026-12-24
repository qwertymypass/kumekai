import { isVisitorRef } from '../query/refs.js';
import { parseQuery, QueryError, type Query } from '../query/types.js';

export type Block = { name: string; query: Query; hidden: boolean };
export type Ref = { block: string; key: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/;
const NAME = /^[\p{L}\p{N}_-]+$/u;
const REF = /\{\{([^{}]*)\}\}/g;
// в обратных кавычках ссылка заменяется вместе с ними
const REF_IN_BODY = /(`?)\{\{([^{}]*)\}\}(`?)/g;

type Segment = { line: number; info: string | null; text: string };

/** Делит текст на обычные куски (info = null) и блоки кода. */
function segments(body: string): Segment[] {
  const result: Segment[] = [];
  let text: string[] = [];
  let start = 1;
  let open: { mark: string; info: string } | null = null;
  const flush = (next: number) => {
    if (text.length > 0 || open) {
      result.push({ line: start, info: open?.info ?? null, text: text.join('\n') });
    }
    text = [];
    start = next;
  };
  const lines = body.split(/\r?\n/);
  lines.forEach((line, i) => {
    const fence = FENCE.exec(line);
    if (!open && fence) {
      flush(i + 1);
      open = { mark: fence[1]!, info: fence[2]!.trim() };
    } else if (open && fence && fence[2] === '' && fence[1]!.startsWith(open.mark)) {
      flush(i + 2);
      open = null;
    } else {
      text.push(line);
    }
  });
  if (open) throw new QueryError(`Строка ${start}: блок кода не закрыт`);
  flush(0);
  return result;
}

function parseRef(raw: string): Ref | null {
  const at = raw.indexOf('.');
  const block = raw.slice(0, at).trim();
  const key = raw.slice(at + 1).trim();
  return at > 0 && NAME.test(block) && key ? { block, key } : null;
}

/** Ссылки обычного текста: заголовка, сути или куска между блоками кода. */
export function refsIn(text: string, where: (line: number) => string): Ref[] {
  return text.split('\n').flatMap((line, i) =>
    [...line.matchAll(REF)].map((match) => {
      const ref = parseRef(match[1]!);
      if (!ref) throw new QueryError(`${where(i)}: ссылка ${match[0]} должна иметь вид {{блок.ключ}}`);
      return ref;
    }),
  );
}

const MONTH = '(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)';
// то, что числом о данных не является
const NOT_DATA = [
  /`[^`\n]*`/g,
  /\{\{[^{}]*\}\}/g,
  /\]\([^)\s]*\)|https?:\/\/\S+/g,
  /^\s*(?:>\s*)*\d+[.)](?=\s)/gm,
  /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?/g,
  new RegExp(`\\d{1,2}(?:\\s*[–—-]\\s*\\d{1,2})?\\s+${MONTH}(?:\\s+20\\d\\d)?`, 'gi'),
  /\b\d+(?:\.\d+){2,}/g,
  /\b\d{1,2}:\d{2}\b(?!:)/g,
  /(?<![\d.,])20[2-3]\d(?![\d%]|[.,]\d|\s?%)/g,
];
// цифры внутри слова и пути (utm2, /lesson/3) не считаются
const NUMBER = /(?<![\p{L}\p{N}_/])\d+(?:[ \u00a0\u202f]\d{3}(?!\d))*(?:[.,]\d+)?(?:\s?(?:%|п\.\s?п\.))?/gu;

/** Числа, вписанные руками: источника у них нет. */
export function looseNumbersIn(text: string): string[] {
  const rest = NOT_DATA.reduce((left, pattern) => left.replace(pattern, ' · '), text);
  return [...new Set([...rest.matchAll(NUMBER)].map((match) => match[0]))];
}

/** Разбирает текст отчёта. Ошибка называет строку. */
export function parseReport(body: string): { blocks: Block[]; refs: Ref[]; looseNumbers: string[] } {
  const blocks: Block[] = [];
  const refs: Ref[] = [];
  const plain: string[] = [];
  for (const { line, info, text } of segments(body)) {
    if (info === null) {
      refs.push(...refsIn(text, (i) => `Строка ${line + i}`));
      plain.push(text);
      continue;
    }
    const [kind, name, flag, ...extra] = info.split(/\s+/);
    if (kind !== 'query') continue;
    const fail = (message: string) => new QueryError(`Строка ${line}: ${message}`);
    if (!name || !NAME.test(name)) {
      throw fail('у блока query нужно имя из букв, цифр, «_» и «-», например ```query voronka');
    }
    if (extra.length > 0 || (flag !== undefined && flag !== 'hidden')) {
      throw fail('после имени блока можно написать только hidden');
    }
    if (blocks.some((block) => block.name === name)) throw fail(`имя «${name}» уже занято`);
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch (error) {
      throw fail(`в блоке «${name}» неверный JSON: ${(error as Error).message}`);
    }
    try {
      blocks.push({ name, query: parseQuery(input), hidden: flag === 'hidden' });
    } catch (error) {
      throw error instanceof QueryError ? fail(`блок «${name}». ${error.message}`) : error;
    }
  }
  return { blocks, refs, looseNumbers: looseNumbersIn(plain.join('\n')) };
}

export type RefTexts = Record<string, Record<string, string>>;
export type RenderOptions = {
  /** Оставить {{ссылку}} там, где значение прислали посетители. */
  keepVisitorText?: boolean;
};

const lookup = (refs: RefTexts, raw: string, { keepVisitorText }: RenderOptions) => {
  const ref = parseRef(raw);
  if (!ref || (keepVisitorText && isVisitorRef(ref.key))) return undefined;
  const block = Object.hasOwn(refs, ref.block) ? refs[ref.block]! : {};
  if (!Object.hasOwn(block, ref.key)) return undefined;
  // перевод строки в значении разорвал бы абзац или таблицу
  const text = block[ref.key]!.replace(/\s*[\r\n]+\s*/g, ' ');
  return { text, visitor: isVisitorRef(ref.key) };
};

/** Подставляет числа в заголовок или суть: это простой текст, не Markdown. */
export const renderLine = (text: string, refs: RefTexts, opts: RenderOptions = {}) =>
  text.replace(REF, (all, raw: string) => lookup(refs, raw, opts)?.text ?? all);

/**
 * Подставляет числа в текст отчёта, не трогая блоки кода. Текст посетителей экранируется:
 * разметка и HTML в нём остаются буквами.
 */
export function renderBody(body: string, refs: RefTexts, opts: RenderOptions = {}): string {
  let inside: string | null = null;
  return body
    .split(/\r?\n/)
    .map((line) => {
      const fence = FENCE.exec(line);
      if (inside !== null) {
        if (fence && fence[2] === '' && fence[1]!.startsWith(inside)) inside = null;
        return line;
      }
      if (fence) {
        inside = fence[1]!;
        return line;
      }
      return line.replace(REF_IN_BODY, (all, before: string, raw: string, after: string) => {
        const value = lookup(refs, raw, opts);
        if (!value) return all;
        if (!value.visitor) return `${before}${value.text}${after}`;
        if (before && after) return `\`${value.text.replaceAll('`', "'")}\``;
        return `${before}${value.text.replace(/[!-/:-@[-`{-~]/g, '\\$&')}${after}`;
      });
    })
    .join('\n');
}
