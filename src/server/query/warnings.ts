import type { Filter, Reader, Warning } from './types.js';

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

export const windowOpen = (compared: boolean): Warning => ({
  code: 'window_open',
  message:
    'Окно воронки ещё открыто: недавно вошедшие могут пройти следующие шаги.' +
    (compared
      ? ' Сравнение с прошлым периодом ненадёжно: у его людей было больше времени.'
      : ''),
});

/**
 * crossed: сколько пришедших до релиза прошли шаг уже после него. open: окно пришедших до
 * релиза ещё не закрылось, и это число может вырасти.
 */
export const releaseWindowOverlap = (crossed: number, open: boolean): Warning => ({
  code: 'release_window_overlap',
  message:
    (crossed > 0
      ? `Из пришедших до релиза прошли шаги уже после него${open ? ' пока' : ''}: ${crossed}. Эффект релиза поэтому занижен`
      : 'Пришедшие до релиза ещё могут проходить шаги после него: тогда эффект релиза окажется занижен') +
    '; меньшее windowDays это уменьшает.',
});

export const noInterval: Warning = {
  code: 'no_interval',
  message: 'Для числа событий интервал разницы не считается: события одного человека зависимы.',
};

export const groupsTruncated = (shown: number): Warning => ({
  code: 'groups_truncated',
  message: `Показаны ${shown} самых больших групп, остальные объединены в «Другое».`,
});

export const pagesTruncated = (shown: number, total: number): Warning => ({
  code: 'groups_truncated',
  message: `Показаны ${shown} самых посещаемых страниц из ${total}, остальные не вошли.`,
});

export const safariGuests: Warning = {
  code: 'safari_guests',
  message: 'Safari может забыть гостя через 7 дней, удержание гостей занижено.',
};

/** Знаменатель reachedEnd на каждую показанную страницу. */
export function smallPages(sizes: number[]): Warning[] {
  const small = sizes.filter((size) => size < SMALL).length;
  if (small === 0) return [];
  const message = `Меньше ${SMALL} людей с замером в ${small} из ${sizes.length} показанных страниц: по ним выводы ненадёжны.`;
  return [{ code: 'small_sample', message }];
}

const HISTORY_DAYS = 28;

/**
 * Кто пришёл, определяется по всей истории начального события. Если её до since, начала самого
 * раннего из сравниваемых отрезков, меньше 28 дней, давние посетители выглядят новыми.
 */
export async function arrivalsUnreliable(
  client: Reader,
  projectId: string,
  event: string,
  since: string,
): Promise<Warning[]> {
  const { rows } = await client.query(
    `select 1 from event_defs where project_id = $1 and name = $2
       and first_seen > $3::timestamptz - $4::int * interval '24 hours'`,
    [projectId, event, since, HISTORY_DAYS],
  );
  if (rows.length === 0) return [];
  const message = `Событие «${event}» собирают меньше ${HISTORY_DAYS} дней до начала периода: тех, кто приходил раньше, считают новыми.`;
  return [{ code: 'arrivals_unreliable', message }];
}

/** sizes: знаменатели долей или числа людей, по одному на каждый отрезок. */
export function smallSample(...sizes: number[]): Warning[] {
  return sizes.some((size) => size < SMALL)
    ? [{ code: 'small_sample', message: `Меньше ${SMALL} людей: выводы ненадёжны.` }]
    : [];
}

/**
 * Мелкие группы среди показанных. sizes по одному на группу: размер самой группы, а где у неё
 * несколько долей, наименьший знаменатель. Названий в тексте нет: это текст посетителей.
 */
export function smallGroups(sizes: number[], unit: 'people' | 'events'): Warning[] {
  const small = sizes.filter((size) => size < SMALL).length;
  if (small === 0) return [];
  const what = unit === 'people' ? 'людей' : 'событий';
  const message = `Выборка меньше ${SMALL} ${what} в ${small} из ${sizes.length} показанных групп: по ним выводы ненадёжны.`;
  return [{ code: 'small_sample', message }];
}

/**
 * Хватает ли данных по названным в запросе событиям: не приходило ни разу (так выглядит и
 * опечатка) или начали собирать позже since, самого раннего начала сравниваемых отрезков.
 */
export async function eventCoverage(
  client: Reader,
  projectId: string,
  events: string[],
  since: string,
): Promise<Warning[]> {
  const { rows } = await client.query<{ name: string; late: boolean }>(
    `select name, first_seen > $3 as late from event_defs
     where project_id = $1 and name = any($2) and first_seen is not null`,
    [projectId, events, since],
  );
  const late = new Map(rows.map((row) => [row.name, row.late]));
  return [...new Set(events)].flatMap((name): Warning[] => {
    if (!late.has(name)) {
      const message = `Событие «${name}» ни разу не приходило: проверьте название.`;
      return [{ code: 'event_never_seen', message }];
    }
    if (!late.get(name)) return [];
    const message = `Событие «${name}» начали собирать позже начала периода: до этого данных нет.`;
    return [{ code: 'tracking_started_late', message }];
  });
}

// у событий сервера сайта нет device и browser, а path бывает, только если сервер его прислал.
// source и account принадлежат человеку и есть всегда
const BROWSER_FIELDS = new Set(['device', 'browser', 'path']);

/**
 * Фильтры запроса и where событий, которые молча выбрасывают события сервера: по предупреждению
 * на каждое такое событие. neq не в счёт: он оставляет события без поля.
 */
export async function filterDropsServerEvents(
  client: Reader,
  projectId: string,
  filters: Filter[] = [],
  events: { event: string; where?: Filter[] }[],
): Promise<Warning[]> {
  const risky = new Map<string, Set<string>>();
  for (const { event, where = [] } of events) {
    for (const { field, op } of [...filters, ...where]) {
      if (!BROWSER_FIELDS.has(field) || op === 'neq') continue;
      risky.set(event, (risky.get(event) ?? new Set()).add(field));
    }
  }
  if (risky.size === 0) return [];
  const { rows } = await client.query<{ name: string }>(
    'select name from event_defs where project_id = $1 and name = any($2) and from_server',
    [projectId, [...risky.keys()]],
  );
  const fromServer = new Set(rows.map((row) => row.name));
  return [...risky]
    .filter(([event]) => fromServer.has(event))
    .map(([event, fields]) => ({
      code: 'filter_drops_server_events',
      message: `Событие «${event}» приходит с сервера: у таких событий нет device и browser, а path есть не всегда. Фильтр по ${[...fields].join(', ')} может их отсекать.`,
    }));
}
