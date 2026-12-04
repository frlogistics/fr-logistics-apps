-- ============================================================================
-- 20261204_wh_mail_assistant_interval.sql — run frequency for the assistant
-- ============================================================================
-- The cron fires every 15 minutes; wh_mail_assistant_config.interval_minutes
-- decides how often the worker actually runs inside the Miami window,
-- counted from start_hour. 4-dic-2026 Jose asked for every 2 hours from
-- 7 AM to 4 PM: start_hour 7, end_hour 16, interval_minutes 120
-- → runs at 7:00, 9:00, 11:00, 13:00 and 15:00, Monday to Friday.
-- ============================================================================

alter table public.wh_mail_assistant_config
  add column if not exists interval_minutes integer not null default 15
  check (interval_minutes between 15 and 720 and interval_minutes % 15 = 0);

comment on column public.wh_mail_assistant_config.interval_minutes is
  'Minutes between runs inside the Miami window, counted from start_hour (15 = every cron tick; 120 = every 2 hours: 7, 9, 11...)';
