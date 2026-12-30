-- Class Log device claims (jetson/JETSON_CLASS_LOG_SPEC.md, WP-2).
-- Run by hand in the Supabase SQL editor (as postgres), then
-- `NOTIFY pgrst, 'reload schema';`. Every name is schema-qualified with a2.
-- Idempotent: safe to run again. Until it runs, POST/GET /class-log/claims
-- answer 503 and the phone keeps publishing as today.
-- One latest claim per date, course, section, and device. The phone reads the
-- jetson row after a block; roster-server writes with the service key.
create table if not exists a2.class_log_claims (
  date         date not null,
  course       text not null check (course in ('algebra2','apstats')),
  section      text not null check (length(section) between 1 and 16),
  device       text not null check (length(device) between 1 and 32),
  payload      jsonb not null,
  claimed_at   timestamptz not null default now(),
  primary key (date, course, section, device)
);
create index if not exists class_log_claims_date on a2.class_log_claims (date);

alter table a2.class_log_claims enable row level security;
revoke all on a2.class_log_claims from anon, authenticated;
grant all on a2.class_log_claims to service_role;
