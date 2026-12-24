import type pg from 'pg';
import type { Warning } from './types.js';

const SMALL = 100;

export const periodIncomplete: Warning = {
  code: 'period_incomplete',
  message: 'Период ещё не закончился: данные за него неполные.',
};

export const previousCut: Warning = {
  code: 'period_incomplete',
  message:
    'Период ещё не закончился: прошлый обрезан до той же длины, сравниваются равные отрезки.',
};

export const releaseCut = (days: number): Warning => ({
  code: 'period_incomplete',
  message: `После релиза прошло меньше ${days} дн.: отрезки до и после укорочены до прошедшего времени.`,
});

export const noInterval: Warning = {
  code: 'no_interval',
  message: 'Для числа событий интервал разницы не считается: события одного человека зависимы.',
};

export const groupsTruncated = (shown: number): Warning => ({
  code: 'groups_truncated',
  message: `Показаны ${shown} самых больших групп, остальные объединены в «Другое».`,
});

/** sizes: знаменатели долей или числа людей, по одному на каждый отрезок. */
export function smallSample(...sizes: number[]): Warning[] {
  return sizes.some((size) => size < SMALL)
    ? [{ code: 'small_sample', message: `Меньше ${SMALL} людей: выводы ненадёжны.` }]
    : [];
}

/** События, которые начали собирать позже since, самого раннего начала сравниваемых отрезков. */
export async function trackingStartedLate(
  client: pg.PoolClient,
  projectId: string,
  events: string[],
  since: string,
): Promise<Warning[]> {
  const { rows } = await client.query<{ name: string }>(
    `select name from event_defs where project_id = $1 and name = any($2) and first_seen > $3
     order by name`,
    [projectId, events, since],
  );
  return rows.map(({ name }) => ({
    code: 'tracking_started_late',
    message: `Событие «${name}» начали собирать позже начала периода: до этого данных нет.`,
  }));
}
