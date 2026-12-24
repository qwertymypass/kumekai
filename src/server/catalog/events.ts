import { tx, type Db } from '../db.js';
import { UserError } from '../errors.js';
import { EVENT_NAME, IDENTIFY } from '../ingest/schema.js';
import { NAMES_LOCK } from '../ingest/store.js';
import { personSql } from '../people/store.js';

export type EventInfo = {
  name: string;
  description: string | null;
  fromServer: boolean;
  /** За последние 30 дней. */
  people: number;
  events: number;
  firstSeen: Date | null;
  lastSeen: Date | null;
  /** Свойство → частые значения. Имена и значения прислали посетители. */
  props: Record<string, string[]>;
};

const DAYS = "interval '30 days'";
// свойства ищутся в последних событиях каждого имени, а не во всей истории
const SAMPLE = 300;
const MAX_PROPS = 40;
const MAX_VALUES = 5;

const JOIN = `left join visitor_users vu
  on vu.project_id = e.project_id and vu.visitor_id = e.visitor_id`;

/** Все известные события проекта: описанные и уже приходившие. */
export async function listEvents(db: Db, projectId: string, now: Date): Promise<EventInfo[]> {
  const [{ rows: defs }, { rows: stats }, { rows: props }] = await Promise.all([
    db.query<Omit<EventInfo, 'people' | 'events' | 'props'>>(
      `select name, description, from_server as "fromServer",
              first_seen as "firstSeen", last_seen as "lastSeen"
       from event_defs where project_id = $1 order by last_seen desc nulls last, name`,
      [projectId],
    ),
    db.query<{ name: string; people: number; events: number }>(
      `select e.name, count(*)::int as events, count(distinct ${personSql()})::int as people
       from events e ${JOIN}
       where e.project_id = $1 and e.ts > $2::timestamptz - ${DAYS}
       group by e.name`,
      [projectId, now],
    ),
    db.query<{ event: string; prop: string; examples: string[] }>(
      `with sample as (
         select d.name, s.props from event_defs d
         cross join lateral (
           select e.props from events e
           where e.project_id = d.project_id and e.name = d.name
           order by e.ts desc limit ${SAMPLE}
         ) s
         where d.project_id = $1
       ), pairs as (
         select s.name, p.key, left(p.value, 200) as value, count(*) as n
         from sample s cross join lateral jsonb_each_text(s.props) p
         group by 1, 2, 3
       ), ranked as (
         select *, row_number() over (partition by name, key order by n desc, value) as place,
                sum(n) over (partition by name, key) as total
         from pairs
       )
       select name as event, key as prop, array_agg(value order by place) as examples
       from ranked where place <= ${MAX_VALUES}
       group by name, key, total order by name, total desc, key`,
      [projectId],
    ),
  ]);
  const counts = new Map(stats.map((row) => [row.name, row]));
  return defs.map((def) => ({
    ...def,
    people: counts.get(def.name)?.people ?? 0,
    events: counts.get(def.name)?.events ?? 0,
    props: Object.fromEntries(
      props
        .filter((row) => row.event === def.name)
        .slice(0, MAX_PROPS)
        .map((row) => [row.prop, row.examples]),
    ),
  }));
}

/** Откуда пришли новые посетители за 30 дней. Названия прислали посетители. */
export async function listSources(
  db: Db,
  projectId: string,
  now: Date,
): Promise<{ source: string; visitors: number }[]> {
  const { rows } = await db.query<{ source: string; visitors: number }>(
    `select source, count(*)::int as visitors from visitors
     where project_id = $1 and first_seen > $2::timestamptz - ${DAYS}
     group by source order by visitors desc, source limit 20`,
    [projectId, now],
  );
  return rows;
}

/** Описание события. Записать его можно до того, как событие впервые придёт. */
export async function describeEvent(
  db: Db,
  projectId: string,
  name: string,
  description: string,
): Promise<void> {
  if (!EVENT_NAME.test(name) || name === IDENTIFY) {
    throw new UserError(
      `event: имя «${name}» не подходит, нужны строчные латинские буквы, цифры и «_», до 64 знаков`,
    );
  }
  await tx(db, async (client) => {
    // новые имена заводятся под той же блокировкой, что и при приёме событий
    await client.query('select pg_advisory_xact_lock($1, hashtext($2))', [NAMES_LOCK, projectId]);
    await client.query(
      `insert into event_defs (project_id, name, description) values ($1, $2, $3)
       on conflict (project_id, name) do update set description = excluded.description`,
      [projectId, name, description],
    );
  });
}

export type InstallCheck = {
  lastEvent: { name: string; at: Date } | null;
  lastHour: number;
  lastDay: number;
  issues: { reason: string; event: string; prop: string; count: number; lastAt: Date }[];
};

/** Почему событие или его часть отброшены. */
export const ISSUES: Record<string, string> = {
  origin_not_allowed: 'Этого адреса нет среди адресов сайта: добавьте его в настройках проекта',
  too_large: 'Событие больше 32 КБ',
  bad_name: 'Имя события: нужны строчные латинские буквы, цифры и «_», до 64 знаков',
  invalid_event: 'Событие не по формату: проверьте типы полей',
  reserved_name: 'Имя identify занято самим сервисом',
  bad_user_id: 'userId пуст, слишком длинный или похож на почту или телефон: передавайте внутренний номер',
  no_user: 'Серверное событие без userId',
  no_visitor: 'Событие браузера без посетителя или сессии',
  too_old: 'Событие старше 7 дней',
  email: 'Значение похоже на почту и не сохранено',
  phone: 'Значение похоже на телефон и не сохранено',
  bad_prop_name: 'Имя свойства длиннее 64 знаков',
  too_many_props: 'Больше 30 свойств, лишние не сохранены',
  server_only: 'Это имя присылает сервер сайта, браузеру оно закрыто',
  too_many_names: 'Больше 500 разных имён событий',
  deleted_user: 'Человек удалён, его события не принимаются',
};

/** Идут ли события и что отклонено. */
export async function checkInstall(db: Db, projectId: string, now: Date): Promise<InstallCheck> {
  const [{ rows: last }, { rows: counts }, { rows: issues }] = await Promise.all([
    db.query<{ name: string; at: Date }>(
      `select name, last_seen as at from event_defs
       where project_id = $1 and last_seen is not null order by last_seen desc, name limit 1`,
      [projectId],
    ),
    db.query<{ lastHour: number; lastDay: number }>(
      `select count(*) filter (where ts > $2::timestamptz - interval '1 hour')::int as "lastHour",
              count(*)::int as "lastDay"
       from events where project_id = $1 and ts > $2::timestamptz - interval '1 day'`,
      [projectId, now],
    ),
    db.query<InstallCheck['issues'][number]>(
      `select reason, event_name as event, prop_name as prop, count::int as count, last_at as "lastAt"
       from ingest_issues where project_id = $1 order by last_at desc, reason, event_name limit 50`,
      [projectId],
    ),
  ]);
  return { lastEvent: last[0] ?? null, ...counts[0]!, issues };
}
