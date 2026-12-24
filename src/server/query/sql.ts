import type { Project } from '../catalog/projects.js';
import { personSql } from '../people/store.js';
import type { Field, Filter, Resolved } from './types.js';

/** Добавляет значение в параметры запроса и возвращает его место: $1, $2… */
export type Add = (value: unknown) => string;

export const adder =
  (params: unknown[]): Add =>
  (value) =>
    `$${params.push(value)}`;

/** Поле события из eventsCte. Имя свойства тоже идёт параметром. */
export function fieldSql(field: Field, add: Add): string {
  // остальные поля это столбцы с теми же именами; список проверен схемой
  return field.startsWith('props.') ? `(props ->> ${add(field.slice('props.'.length))}::text)` : field;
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
 * дописывает в конец params. Условия по name снаружи доходят до индекса.
 */
export function eventsCte(
  project: Pick<Project, 'id'>,
  period: Resolved,
  filters: Filter[] = [],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [project.id, period.from, period.to];
  const add = adder(params);
  const where = filters.map((filter) => filterSql(filter, add));
  // Источник у человека один: от самого раннего из его посетителей. Присоединение по
  // уникальному person PostgreSQL выбрасывает из плана, когда source никому не нужен
  const sources = `
    select distinct on (person) person, source
    from (
      select coalesce('u:' || u.user_id, 'v:' || v.visitor_id::text) as person,
             v.source, v.first_seen, v.visitor_id
      from visitors v
      left join visitor_users u on u.project_id = v.project_id and u.visitor_id = v.visitor_id
      where v.project_id = $1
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
      where e.project_id = $1 and e.ts >= $2 and e.ts < $3
    ) as found
    ${where.length ? `where ${where.join(' and ')}` : ''}`;
  return { sql, params };
}
