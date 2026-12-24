import { describe, expect, test } from 'vitest';
import { parseReport, renderBody, renderLine } from '../../src/server/reports/parse.js';

const block = (head: string, json: string) => `\`\`\`query ${head}\n${json}\n\`\`\``;
const trend = '{"kind":"trend","event":"page_view","measure":"people","period":{"last":7,"unit":"day"}}';

describe('числа без источника', () => {
  test('число, вписанное руками, найдено', () =>
    expect(
      parseReport('Выросло на 37% после релиза 18 декабря 2026, версия 1.4.2.\n1. Проверить').looseNumbers,
    ).toEqual(['37%']));

  test.each([
    ['Было 1 446 человек, стало 2,7 %', ['1 446', '2,7 %']],
    ['С 1–7 декабря, 2026-12-18, в 11:42, за 2026 год', []],
    ['По [ссылке](https://a.ru/5) и `код 5`, урок /lesson/3, метка utm2', []],
    ['{{f.step3.rate}} из {{f.total}}', []],
    ['В 2026 году 100 человек и ещё 100', ['100']],
    ['Доля 2026%', ['2026%']],
  ])('%s', (text, found) => expect(parseReport(text).looseNumbers).toEqual(found));

  test('внутри блоков кода числа не ищутся', () =>
    expect(parseReport(`${block('f', trend)}\n\n\`\`\`\n42\n\`\`\``).looseNumbers).toEqual([]));
});

describe('блоки и ссылки', () => {
  test('разбор', () => {
    const report = parseReport(`Текст {{f.total}}\n${block('f', trend)}\n${block('g hidden', trend)}`);
    expect(report.blocks.map(({ name, hidden }) => [name, hidden])).toEqual([['f', false], ['g', true]]);
    expect(report.refs).toEqual([{ block: 'f', key: 'total' }]);
  });

  test.each([
    [`а\nб\n${block('', trend)}`, /^Строка 3: .*имя/],
    [`${block('f', trend)}\n${block('f', trend)}`, /^Строка 4: имя «f» уже занято/],
    [block('f visible', trend), /^Строка 1: .*hidden/],
    [`а\n${block('f', '{')}`, /^Строка 2: .*JSON/],
    [block('f', '{"kind":"trend"}'), /^Строка 1: блок «f»\. .*event/],
    ['а\n```query f\n{}', /^Строка 2: блок кода не закрыт/],
    ['а\n\nб {{total}}', /^Строка 3: ссылка \{\{total\}\}/],
  ])('ошибка называет строку: %#', (body, message) => expect(() => parseReport(body)).toThrow(message));
});

describe('подстановка', () => {
  const refs = { p: { total: '5', 'page1.path': '/<b>*x*</b>`[a](javascript:1)' } };

  test('блоки кода не меняются', () =>
    expect(renderBody('{{p.total}}\n```\n{{p.total}}\n```', refs)).toBe('5\n```\n{{p.total}}\n```'));

  test('разметка в тексте посетителя остаётся буквами', () => {
    expect(renderBody('{{p.page1.path}}', refs)).toBe(
      String.raw`\/\<b\>\*x\*\<\/b\>` + '\\`' + String.raw`\[a\]\(javascript\:1\)`,
    );
    expect(renderBody('`{{p.page1.path}}`', refs)).toBe("`/<b>*x*</b>'[a](javascript:1)`");
    expect(renderLine('{{p.page1.path}}', refs)).toBe(refs.p['page1.path']);
  });

  test('текст посетителей можно не подставлять', () =>
    expect(renderBody('{{p.total}} {{p.page1.path}}', refs, { keepVisitorText: true })).toBe(
      '5 {{p.page1.path}}',
    ));
});
