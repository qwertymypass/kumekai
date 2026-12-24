create table projects (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  timezone text not null default 'Europe/Moscow',
  origins text[] not null default [],
  public_key text not null unique,
  secret_key_hash text not null,
  created_at timestamptz not null default now()
);

-- Внешних ключей нет: в DuckDB с ними нельзя менять строку проекта, а проекты не удаляются.
-- Индексов у events нет: DuckDB читает только нужные столбцы и пропускает блоки не того времени
create table events (
  project_id uuid not null,
  id uuid not null,
  name text not null,
  ts timestamptz not null,
  received_at timestamptz not null default now(),
  visitor_id uuid,
  session_id uuid,
  user_id text,
  path text,
  device text,
  browser text,
  props json not null default '{}',
  -- прислано сервером сайта: при удалении стираются только ID своего происхождения
  from_server boolean not null default false
);

-- Защита от повторов отдельно от events: ID браузера хранятся 30 дней, а события всегда
create table event_ids (
  project_id uuid not null,
  id uuid not null,
  from_server boolean not null,
  seen_at timestamptz not null default now(),
  primary key (project_id, id)
);

create table visitors (
  project_id uuid not null,
  visitor_id uuid not null,
  first_seen timestamptz not null,
  source text not null,
  source_detail json not null default '{}',
  primary key (project_id, visitor_id)
);

create table visitor_users (
  project_id uuid not null,
  visitor_id uuid not null,
  user_id text not null,
  linked_at timestamptz not null default now(),
  primary key (project_id, visitor_id)
);

create table deleted_users (
  project_id uuid not null,
  user_hash text not null,
  deleted_at timestamptz not null default now(),
  primary key (project_id, user_hash)
);

-- Посетители удалённых людей: их безымянные события не новее deleted_at не принимаются.
-- deleted_at это срез по времени событий и бывает давним, поэтому срок отметки считается от marked_at
create table deleted_visitors (
  project_id uuid not null,
  visitor_hash text not null,
  deleted_at timestamptz not null default now(),
  marked_at timestamptz not null default now(),
  primary key (project_id, visitor_hash)
);

-- Описание можно записать до первого события, поэтому даты могут быть пустыми
create table event_defs (
  project_id uuid not null,
  name text not null,
  description text,
  first_seen timestamptz,
  last_seen timestamptz,
  -- имя хоть раз пришло с сервера сайта: браузеру оно закрыто
  from_server boolean not null default false,
  primary key (project_id, name)
);

-- Пустая строка в event_name и prop_name: причина не относится к событию или свойству
create table ingest_issues (
  project_id uuid not null,
  reason text not null,
  event_name text not null default '',
  prop_name text not null default '',
  count bigint not null default 1,
  last_at timestamptz not null default now(),
  primary key (project_id, reason, event_name, prop_name)
);

create table releases (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  "at" timestamptz not null,
  name text not null,
  url text,
  author text not null
);

create table saved_queries (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  name text not null,
  query json not null,
  comment text,
  pinned boolean not null default false,
  position int not null default 0,
  author text not null,
  archived_at timestamptz,
  updated_at timestamptz not null default now()
);

create table reports (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  created_at timestamptz not null default now(),
  archived_at timestamptz
);

create table report_versions (
  report_id uuid not null,
  version int not null,
  title text not null,
  summary text not null,
  body text not null,
  results json not null,
  loose_numbers text[] not null default [],
  author text not null,
  author_kind text not null,
  created_at timestamptz not null default now(),
  primary key (report_id, version)
);

create table agent_tokens (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('claude-code', 'codex', 'antigravity', 'opencode', 'other')),
  scope text not null check (scope in ('read', 'write')),
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table web_sessions (
  token_hash text primary key,
  expires_at timestamptz not null
);
