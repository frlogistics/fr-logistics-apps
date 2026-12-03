-- ============================================================================
-- 20261203_wh_mail_assistant.sql — Warehouse Mail Assistant (3-dic-2026)
-- ============================================================================
-- Claude reads the warehouse@fr-logistics.net inbox and leaves REPLY DRAFTS
-- for the warehouse team to review and send. It never sends anything.
--
--   wh_mail_assistant_config  single row: on/off, dry_run|live, model, hours
--   wh_mail_drafts            one row per Gmail message evaluated (unique)
--   wh_mail_runs              one row per run (counts, cost, token scopes)
--   fn_wh_mail_claim()        atomic claim so two runs never process the
--                             same message twice; failed messages are retried
--                             up to 3 times; dry_run rows are re-processed
--                             once the assistant is switched to live.
--
-- All three tables: RLS on, service_role only, nothing for anon/authenticated
-- (Supabase grants every new object to anon/authenticated by default).
-- ============================================================================

create table if not exists public.wh_mail_assistant_config (
  id             smallint primary key default 1 check (id = 1),
  enabled        boolean    not null default true,
  mode           text       not null default 'dry_run' check (mode in ('dry_run','live')),
  model          text       not null default 'claude-haiku-5-5',
  max_per_run    integer    not null default 15 check (max_per_run between 1 and 50),
  lookback_days  integer    not null default 3  check (lookback_days between 1 and 14),
  start_hour     smallint   not null default 8  check (start_hour between 0 and 23),
  end_hour       smallint   not null default 18 check (end_hour between 1 and 24),
  days           smallint[] not null default '{1,2,3,4,5}',
  label_draft    text       not null default 'Borrador Claude',
  label_escalate text       not null default 'Para Jose',
  skip_senders   text[]     not null default '{}',
  notes          text,
  updated_at     timestamptz not null default now()
);
insert into public.wh_mail_assistant_config (id) values (1) on conflict (id) do nothing;

create table if not exists public.wh_mail_drafts (
  id               uuid primary key default gen_random_uuid(),
  gmail_message_id text not null unique,
  gmail_thread_id  text,
  rfc_message_id   text,
  from_email       text,
  from_name        text,
  to_emails        text,
  cc_emails        text,
  subject          text,
  received_at      timestamptz,
  client_id        uuid,
  client_code      text,
  lang             text,
  category         text,
  action           text not null default 'processing'
                   check (action in ('processing','drafted','escalated','no_reply','skipped','error','dry_run')),
  planned_action   text,
  reason           text,
  summary          text,
  confidence       numeric,
  draft_id         text,
  draft_subject    text,
  draft_html       text,
  draft_text       text,
  model            text,
  input_tokens     integer,
  output_tokens    integer,
  cost_usd         numeric(12,6),
  run_id           text,
  attempts         integer not null default 1,
  error            text,
  outcome          text check (outcome in ('pending','sent','discarded')),
  sent_message_id  text,
  sent_at          timestamptz,
  sent_text        text,
  edited           boolean,
  similarity       numeric,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists idx_wh_mail_drafts_thread  on public.wh_mail_drafts (gmail_thread_id);
create index if not exists idx_wh_mail_drafts_created on public.wh_mail_drafts (created_at desc);
create index if not exists idx_wh_mail_drafts_pending on public.wh_mail_drafts (created_at)
  where action = 'drafted' and outcome = 'pending';

create table if not exists public.wh_mail_runs (
  run_id           text primary key,
  source           text,
  mode             text,
  started_at       timestamptz not null default now(),
  finished_at      timestamptz,
  threads_seen     integer default 0,
  candidates       integer default 0,
  drafted          integer default 0,
  escalated        integer default 0,
  no_reply         integer default 0,
  skipped          integer default 0,
  dry_run          integer default 0,
  errors           integer default 0,
  feedback_checked integer default 0,
  cost_usd         numeric(12,6) default 0,
  token_scopes     text,
  note             text,
  error            text
);
create index if not exists idx_wh_mail_runs_started on public.wh_mail_runs (started_at desc);

create or replace function public.fn_wh_mail_claim(p_message_id text, p_thread_id text, p_run_id text, p_mode text)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  insert into public.wh_mail_drafts (gmail_message_id, gmail_thread_id, run_id, action, attempts)
  values (p_message_id, p_thread_id, p_run_id, 'processing', 1)
  on conflict (gmail_message_id) do nothing;
  if found then
    return true;
  end if;

  update public.wh_mail_drafts
     set action     = 'processing',
         run_id     = p_run_id,
         attempts   = case when action = 'dry_run' then 1 else attempts + 1 end,
         error      = null,
         updated_at = now()
   where gmail_message_id = p_message_id
     and (   (action = 'error'      and attempts < 3)
          or (action = 'processing' and updated_at < now() - interval '20 minutes')
          or (action = 'dry_run'    and p_mode = 'live'));
  return found;
end;
$$;

alter table public.wh_mail_assistant_config enable row level security;
alter table public.wh_mail_drafts           enable row level security;
alter table public.wh_mail_runs             enable row level security;

drop policy if exists wh_mail_assistant_config_service_only on public.wh_mail_assistant_config;
drop policy if exists wh_mail_drafts_service_only           on public.wh_mail_drafts;
drop policy if exists wh_mail_runs_service_only             on public.wh_mail_runs;
create policy wh_mail_assistant_config_service_only on public.wh_mail_assistant_config for all to service_role using (true) with check (true);
create policy wh_mail_drafts_service_only           on public.wh_mail_drafts           for all to service_role using (true) with check (true);
create policy wh_mail_runs_service_only             on public.wh_mail_runs             for all to service_role using (true) with check (true);

revoke all on public.wh_mail_assistant_config, public.wh_mail_drafts, public.wh_mail_runs from anon, authenticated;
grant  all on public.wh_mail_assistant_config, public.wh_mail_drafts, public.wh_mail_runs to service_role;

revoke execute on function public.fn_wh_mail_claim(text, text, text, text) from public, anon, authenticated;
grant  execute on function public.fn_wh_mail_claim(text, text, text, text) to service_role;
