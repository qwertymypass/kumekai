import type { Diff, FunnelStep, QueryResult, Rate } from './types.js';

const NBSP = '\u00a0';

/** 1446 → «1 446» с неразрывным пробелом. */
export const formatCount = (n: number) =>
  String(Math.round(Math.abs(n)))
    .replace(/\B(?=(\d{3})+$)/g, NBSP)
    .replace(/^/, n < 0 ? '−' : '');

/** Доля в процентах: целыми, меньше 10 с одним знаком. */
function percents(share: number): string {
  const value = Math.abs(share) * 100;
  const rounded = value < 9.95 ? Math.round(value * 10) / 10 : Math.round(value);
  return String(rounded).replace('.', ',');
}

export const formatRate = (value: number) => `${percents(value)}%`;

const signed = (value: number, text: string) =>
  text === '0' ? text : `${value < 0 ? '−' : '+'}${text}`;

const countDiff = (value: number) => signed(value, formatCount(Math.abs(value)));
const rateDiff = (value: number) => `${signed(value, percents(value))}${NBSP}п.п.`;

/** Значения этих ссылок прислали посетители: это данные, а не текст сервиса или агента. */
export const isVisitorRef = (key: string) => /(^|\.)(group\d+\.key|page\d+\.path)$/.test(key);

/**
 * Готовые подписи чисел результата для ссылок {{блок.ключ}}. Ключа нет, если нет и числа:
 * доли без знаменателя, незавершённой ячейки удержания, разницы без интервала.
 */
export function refsOf(result: QueryResult): Record<string, string> {
  const refs: Record<string, string> = {};
  const rate = (key: string, value: Rate | null | undefined) => {
    if (value && value.value !== null) refs[key] = formatRate(value.value);
  };
  const diff = (key: string, value: Diff | undefined, format: (n: number) => string) => {
    if (value) refs[key] = format(value.value);
  };
  const steps = (prefix: string, list: FunnelStep[]) =>
    list.forEach((step, i) => {
      const key = `${prefix}step${i + 1}`;
      refs[`${key}.count`] = formatCount(step.count);
      if (i === 0) return;
      rate(`${key}.rate`, step.rate);
      rate(`${key}.from_start`, step.fromStart);
      refs[`${key}.lost`] = formatCount(list[i - 1]!.count - step.count);
    });
  // cell0 это сам день или неделя прихода, cell1 следующий срок
  const cells = (prefix: string, list: (Rate | null)[]) =>
    list.forEach((cell, i) => rate(`${prefix}cell${i}`, cell));

  switch (result.kind) {
    case 'trend':
      refs.total = formatCount(result.total);
      diff('total_diff', result.diff, countDiff);
      if (result.previousTotal !== undefined) refs['previous.total'] = formatCount(result.previousTotal);
      result.groups?.forEach((group, i) => {
        refs[`group${i + 1}.key`] = group.key;
        refs[`group${i + 1}.total`] = formatCount(group.total);
      });
      break;
    case 'funnel':
      steps('', result.steps);
      result.diff?.forEach((value, i) => diff(`step${i + 1}.diff`, value, rateDiff));
      if (result.previousSteps) steps('previous.', result.previousSteps);
      result.groups?.forEach((group, i) => {
        refs[`group${i + 1}.key`] = group.key;
        steps(`group${i + 1}.`, group.steps);
      });
      break;
    case 'retention':
      cells('overall.', result.overall);
      result.diff?.forEach((value, i) => diff(`overall.cell${i}.diff`, value, rateDiff));
      if (result.previousOverall) cells('previous.overall.', result.previousOverall);
      result.cohorts.forEach((cohort, i) => {
        refs[`cohort${i + 1}.size`] = formatCount(cohort.size);
        cells(`cohort${i + 1}.`, cohort.cells);
      });
      result.groups?.forEach((group, i) => {
        refs[`group${i + 1}.key`] = group.key;
        cells(`group${i + 1}.overall.`, group.overall);
      });
      break;
    case 'pages':
      result.rows.forEach((row, i) => {
        const key = `page${i + 1}`;
        refs[`${key}.path`] = row.path;
        refs[`${key}.people`] = formatCount(row.people);
        rate(`${key}.reached_end`, row.reachedEnd);
        if (row.medianSeconds !== null) refs[`${key}.seconds`] = formatCount(row.medianSeconds);
        diff(`${key}.people_diff`, row.diff, countDiff);
        if (row.previousPeople !== undefined) {
          refs[`previous.${key}.people`] = formatCount(row.previousPeople);
        }
        row.groups?.forEach((group, g) => {
          refs[`${key}.group${g + 1}.key`] = group.key;
          refs[`${key}.group${g + 1}.people`] = formatCount(group.people);
        });
      });
  }
  return refs;
}
