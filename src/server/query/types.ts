import type pg from 'pg';
import { z } from 'zod';
import type { Project } from '../catalog/projects.js';

const MAX_PERIOD_DAYS = 400;
const MAX_WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const TOO_LONG = `период не длиннее ${MAX_PERIOD_DAYS} дней`;

// нулевой символ PostgreSQL не принимает ни в одной строке
const NO_NUL = /^[^\u0000]*$/;
const text = z.string().regex(NO_NUL, 'нулевой символ недопустим');
const eventName = text.min(1).max(64);

// дальние годы не переживают перевод в моменты и обратно
const date = z.iso
  .date()
  .refine((value) => value >= '1970' && value < '3000', 'дата от 1970 до 2999 года');

export const periodSchema = z.union(
  [
    z
      .strictObject({ last: z.number().int().min(1), unit: z.enum(['day', 'week']) })
      .refine((p) => p.last * (p.unit === 'week' ? 7 : 1) <= MAX_PERIOD_DAYS, {
        path: ['last'],
        error: TOO_LONG,
      }),
    z.strictObject({ from: date, to: date }).superRefine(({ from, to }, ctx) => {
      // обе даты включительно
      const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
      if (days < 1) {
        ctx.addIssue({ code: 'custom', path: ['from'], message: 'начало позже конца' });
      } else if (days > MAX_PERIOD_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: TOO_LONG });
      }
    }),
  ],
  { error: 'ожидалось {last, unit: "day" | "week"} или {from, to} с датами ГГГГ-ММ-ДД' },
);

export type Field = 'source' | 'device' | 'browser' | 'path' | 'account' | `props.${string}`;

export const fieldSchema = z
  .string()
  .regex(
    /^(source|device|browser|path|account|props\.[^\u0000]{1,64})$/u,
    'ожидалось source, device, browser, path, account или props.<имя свойства до 64 знаков>',
  ) as unknown as z.ZodType<Field, Field>;

export const filterSchema = z
  .strictObject({
    field: fieldSchema,
    op: z.enum(['eq', 'neq', 'in', 'contains']),
    value: z.union([text, z.number(), z.boolean(), z.array(text).min(1).max(50)], {
      error: 'ожидалась строка, число, true/false или список от 1 до 50 строк (без нулевых символов)',
    }),
  })
  .superRefine(({ field, op, value }, ctx) => {
    if (field === 'account') {
      // значений всего два: всё остальное молча дало бы ноль
      if (op === 'contains') {
        const message = "для account есть только eq, neq и in со значениями 'yes' и 'no'";
        ctx.addIssue({ code: 'custom', path: ['op'], message });
        return;
      }
      if (![value].flat().every((v) => v === 'yes' || v === 'no')) {
        const message = "для account допустимы только 'yes' и 'no'";
        ctx.addIssue({ code: 'custom', path: ['value'], message });
        return;
      }
    }
    const problem =
      op === 'in'
        ? !Array.isArray(value) && 'для in нужен список от 1 до 50 строк'
        : op === 'contains'
          ? typeof value !== 'string' && 'для contains нужна строка'
          : Array.isArray(value) && `для ${op} нужно одно значение, для списка есть in`;
    if (problem) ctx.addIssue({ code: 'custom', path: ['value'], message: problem });
  });

export const stepSchema = z.strictObject({
  event: eventName,
  label: text.optional(),
  where: z.array(filterSchema).optional(),
});

export const compareSchema = z.discriminatedUnion(
  'type',
  [
    z.strictObject({ type: z.literal('previous') }),
    // days до релиза и days после
    z.strictObject({
      type: z.literal('release'),
      releaseId: z.guid(),
      days: z.number().int().min(1).max(MAX_PERIOD_DAYS),
    }),
  ],
  { error: 'ожидалось {type: "previous"} или {type: "release", releaseId, days}' },
);

const common = {
  period: periodSchema.optional(),
  filters: z.array(filterSchema).optional(),
  compare: compareSchema.optional(),
};

const trendSchema = z.strictObject({
  ...common,
  kind: z.literal('trend'),
  event: eventName,
  where: z.array(filterSchema).optional(),
  measure: z.enum(['people', 'events']),
  interval: z.enum(['day', 'week']).optional(),
  breakdown: fieldSchema.optional(),
});

const funnelSchema = z.strictObject({
  ...common,
  kind: z.literal('funnel'),
  steps: z.array(stepSchema).min(2).max(8),
  /** По умолчанию 7. */
  windowDays: z.number().int().min(1).max(MAX_WINDOW_DAYS).optional(),
  interval: z.enum(['day', 'week']).optional(),
  breakdown: fieldSchema.optional(),
});

// ячеек после нулевой: по умолчанию и не больше
export const RETENTION_COUNT = { day: { byDefault: 8, max: 90 }, week: { byDefault: 5, max: 52 } };

const retentionSchema = z
  .strictObject({
    ...common,
    kind: z.literal('retention'),
    start: stepSchema,
    back: stepSchema,
    unit: z.enum(['day', 'week']),
    count: z.number().int().min(1).optional(),
    breakdown: fieldSchema.optional(),
  })
  .superRefine(({ unit, count }, ctx) => {
    const { max } = RETENTION_COUNT[unit];
    if (count !== undefined && count > max) {
      const message = `не больше ${max} для unit: '${unit}'`;
      ctx.addIssue({ code: 'custom', path: ['count'], message });
    }
  });

const pagesSchema = z.strictObject({
  ...common,
  kind: z.literal('pages'),
  /** По умолчанию 50. */
  limit: z.number().int().min(1).max(200).optional(),
  breakdown: fieldSchema.optional(),
});

// новый вид запроса добавляется своей схемой в этот список
export const querySchema = z
  .discriminatedUnion('kind', [trendSchema, funnelSchema, retentionSchema, pagesSchema], {
    error: (issue) =>
      issue.code === 'invalid_union'
        ? 'неизвестный вид запроса, есть: trend, funnel, retention, pages'
        : undefined,
  })
  .superRefine((query, ctx) => {
    if (query.compare?.type === 'release' && query.period) {
      ctx.addIssue({
        code: 'custom',
        path: ['period'],
        message: 'при сравнении вокруг релиза период не передаётся, длину задаёт compare.days',
      });
    }
  });

export type Period = z.infer<typeof periodSchema>;
export type Filter = z.infer<typeof filterSchema>;
export type Step = z.infer<typeof stepSchema>;
export type Compare = z.infer<typeof compareSchema>;
export type Query = z.infer<typeof querySchema>;
export type TrendQuery = Extract<Query, { kind: 'trend' }>;
export type FunnelQuery = Extract<Query, { kind: 'funnel' }>;

export type RetentionQuery = Extract<Query, { kind: 'retention' }>;
export type PagesQuery = Extract<Query, { kind: 'pages' }>;

/** Ошибка, текст которой можно показать агенту или человеку. */
export class QueryError extends Error {
  override name: string = 'QueryError';
}

/** Того, на что сослались, в этом проекте нет. */
export class NotFoundError extends QueryError {
  override name = 'NotFoundError';
}

const fieldPath = (path: PropertyKey[]) =>
  path.reduce<string>(
    (at, key) => (typeof key === 'number' ? `${at}[${key}]` : at ? `${at}.${String(key)}` : String(key)),
    '',
  );

const russian = z.locales.ru().localeError;

/** Проверяет запрос. Ошибка называет путь каждого неверного поля. */
export function parseQuery(input: unknown): Query {
  const parsed = querySchema.safeParse(input, { error: russian });
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => {
    const path = fieldPath(issue.path);
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  throw new QueryError(`Неверный запрос. ${problems.join('; ')}`);
}

export type Rate = { value: number | null; num: number; den: number }; // den = 0 → value null
export type Diff = { value: number; low: number; high: number } | null;
export type Warning = {
  code:
    | 'small_sample'
    | 'period_incomplete'
    | 'window_open'
    | 'tracking_started_late'
    | 'event_never_seen'
    | 'safari_guests'
    | 'arrivals_unreliable'
    | 'filter_drops_server_events'
    | 'release_window_overlap'
    | 'no_interval'
    | 'groups_truncated';
  message: string;
};
/** ISO-моменты, to не включается. */
export type Resolved = { from: string; to: string; tz: string };
export type Base = {
  computedAt: string;
  period: Resolved;
  previous?: Resolved;
  warnings: Warning[];
};

export type TrendResult = Base & {
  kind: 'trend';
  total: number;
  points: { at: string; value: number }[];
  previousTotal?: number;
  diff?: Diff;
  groups?: { key: string; total: number }[];
};

/** rate это доля от прошлого шага, fromStart от первого. */
export type FunnelStep = { event: string; label: string; count: number; rate: Rate; fromStart: Rate };

export type FunnelResult = Base & {
  kind: 'funnel';
  windowDays: number;
  steps: FunnelStep[];
  previousSteps?: FunnelStep[];
  /** По rate каждого шага, у первого null. */
  diff?: Diff[];
  /** При interval: доля дошедших до последнего шага по дате входа. */
  points?: { at: string; rate: Rate }[];
  groups?: { key: string; steps: FunnelStep[] }[];
};

export type RetentionResult = Base & {
  kind: 'retention';
  unit: 'day' | 'week';
  /** cells[0] это первый день или неделя; null, пока срок не вышел у всей группы. */
  cohorts: { from: string; size: number; cells: (Rate | null)[] }[];
  /** По группам, у которых ячейка готова. */
  overall: (Rate | null)[];
  previousOverall?: (Rate | null)[];
  diff?: Diff[];
  groups?: { key: string; overall: (Rate | null)[] }[];
};

export type PagesResult = Base & {
  kind: 'pages';
  rows: {
    path: string;
    people: number;
    /** Доля людей с прокруткой от 90 среди людей с замером. */
    reachedEnd: Rate;
    medianSeconds: number | null;
    previousPeople?: number;
    diff?: Diff;
    groups?: { key: string; people: number }[];
  }[];
};

export type QueryResult = TrendResult | FunnelResult | RetentionResult | PagesResult;

/** Чтение базы внутри запроса: каждое обращение укладывается в остаток общего предела времени. */
export type Reader = {
  query<R extends pg.QueryResultRow>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
};

/** Всё, что нужно расчёту любого вида: транзакция, проект и уже разобранные отрезки. */
export type Scope = {
  client: Reader;
  project: Project;
  now: Date;
  period: Resolved;
  /** Есть только при сравнении. */
  previous?: Resolved;
  /** Начала отрезков и конец: по умолчанию у периода, range задаёт прошлый. */
  boundaries(interval: 'day' | 'week', range?: Resolved): Date[];
  warnings: Warning[];
};
