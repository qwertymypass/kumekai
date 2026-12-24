import type { Project } from '../catalog/projects.js';
import { personSql } from '../people/store.js';
import type { Field, Filter, Resolved } from './types.js';

/** Добавляет значение в параметры запроса и возвращает его место: $1, $2… */
export type Add = (value: unknown) => string;

export const adder =
  (params: unknown[]): Add =>
  (value) =>
    `$${params.push(value)}`;

/**
 * Свойство события текстом. Имя идёт указателем JSON (RFC 6901): путь с «$» или точкой в имени
 * DuckDB разобрал бы по-своему.
 */
const propSql = (name: string, add: Add) =>
  `(props ->> ${add(`/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`)}::text)`;

/** Номер отрезка для времени column: 0 до первой границы, дальше с 1. Поиск делением пополам. */
export function bucketSql(column: string, bounds: Date[], add: Add): string {
  const marks = bounds.map((at) => `${add(at)}::timestamptz`);
  const find = (from: number, to: number): string => {
    if (from === to) return String(from);
    const middle = (from + to) >> 1;
    return `case when ${column} < ${marks[middle]} then ${find(from, middle)} else ${find(middle + 1, to)} end`;
  };
  return `(${find(0, marks.length)})`;
}

/** Поле события из eventsCte. Имя свойства тоже идёт параметром. */
export function fieldSql(field: Field, add: Add): string {
  // остальные поля это столбцы с теми же именами; список проверен схемой
  return field.startsWith('props.') ? propSql(field.slice('props.'.length), add) : field;
}

/** Условие по столбцам eventsCte. Значения сравниваются как текст. */
export function filterSql({ field, op, value }: Filter, add: Add): string {
  const column = fieldSql(field, add);
  if (op === 'in') return `${column} = any(${add((value as string[]).map(String))}::text[])`;
  const wanted = `${add(String(value))}::text`;
  if (op === 'contains') return `strpos(${column}, ${wanted}) > 0`;
  // neq оставляет и события без этого поля
  return op === 'neq' ? `${column} is distinct from ${wanted}` : `${column} = ${wanted}`;
}

/**
 * Запрос событий проекта за отрезок: столбцы events, человек (person), его источник (source)
 * и есть ли аккаунт (account). Вставляется как `with ev as (…)`; свои параметры вызывающий
 * дописывает в конец params.
 */
export function eventsCte(
  project: Pick<Project, 'id'>,
  period: Resolved,
  filters: Filter[] = [],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [project.id, period.from, period.to];
  const add = adder(params);
  const where = filters.map((filter) => filterSql(filter, add));
  // источник у человека один: от самого раннего из его посетителей
  const sources = `
    select distinct on (person) person, source
    from (
      select coalesce('u:' || u.user_id, 'v:' || v.visitor_id::text) as person,
             v.source, v.first_seen, v.visitor_id
      from visitors v
      left join visitor_users u on u.project_id = v.project_id and u.visitor_id = v.visitor_id
      where v.project_id = $1::uuid
    ) as known
    order by person, first_seen, visitor_id`;
  const sql = `
    select * from (
      select e.id, e.name, e.ts, e.visitor_id, e.session_id, e.user_id, e.path, e.device,
             e.browser, e.props,
             ${personSql()} as person,
             coalesce(s.source, 'Неизвестно') as source,
             case when ${personSql()} like 'u:%' then 'yes' else 'no' end as account
      from events e
      left join visitor_users vu on vu.project_id = e.project_id and vu.visitor_id = e.visitor_id
      left join (${sources}) as s on s.person = ${personSql()}
      where e.project_id = $1::uuid and e.ts >= $2::timestamptz and e.ts < $3::timestamptz
    ) as found
    ${where.length ? `where ${where.join(' and ')}` : ''}`;
  return { sql, params };
}

export const MAX_GROUPS = 10;
export const OTHER_KEY = 'Другое';
/** Ключ группы для события без значения. */
export const MISSING_KEY = 'Не указано';

/**
 * Общая часть разбивок: MAX_GROUPS самых больших ключей и один ключ «Другое» на остальные.
 * from это CTE со столбцом key, size это агрегат размера группы по её строкам. Даёт CTE sizes
 * (key, size) и top (key). Строки с ними не соединяются: принадлежность проверяется через
 * `key in (select key from top)`.
 */
export function topGroups(add: Add, from: string, size: string) {
  const other = `${add(OTHER_KEY)}::text`;
  const limit = `${add(MAX_GROUPS)}::int`;
  const keys = '(select count(*) from sizes)';
  // значение «Другое» из самих данных при обрезке идёт в конец очереди и сливается с остатком
  const isOther = `(key = ${other} and ${keys} > ${limit})`;
  return {
    ctes: `sizes as materialized (select key, ${size} as size from ${from} group by key),
      top as materialized (
        select key from sizes order by ${isOther}, size desc, key limit ${limit}
      )`,
    other,
    /** Ключ, под которым показывается строка с этим key. */
    groupKey: `case when key in (select key from top) then key else ${other} end`,
    truncated: `${keys} > ${limit}`,
    /** Порядок строк результата: по убыванию total, «Другое» после обрезки последним. */
    order: `${isOther}, total desc, key`,
  };
}
