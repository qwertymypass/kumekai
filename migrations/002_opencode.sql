alter table agent_tokens drop constraint agent_tokens_kind_check;
alter table agent_tokens add constraint agent_tokens_kind_check
  check (kind in ('claude-code', 'codex', 'antigravity', 'opencode', 'other'));
