-- 20261217_inbound_loads.sql
-- Inbound loads (17-dic-2026): a delivery of N pallets or boxes from one
-- client, received piece by piece on FR Mobile. Each piece is still ONE ROW
-- of shipments_general, so Lookup, the client portal and billing keep working
-- as before; the load only adds what a row cannot say on its own: how many
-- pieces the BOL promised, which pieces belong together, and whether the
-- count matched when the truck was done.
--
-- Piece codes are generated (LD-0007-03), so nobody has to invent trackings
-- like "07222026-Box-01" again, and the code is what the label's QR carries.

create sequence if not exists public.wh_inbound_load_seq;

create table if not exists public.wh_inbound_loads (
  id              uuid primary key default gen_random_uuid(),
  load_code       text not null unique
                  default ('LD-' || lpad(nextval('public.wh_inbound_load_seq')::text, 4, '0')),
  client          text not null,
  client_id       uuid,
  client_code     text,
  reference       text,                 -- BOL / PRO / container, as typed or scanned
  carrier         text not null default 'Other',
  type            text not null default 'Inbound (General)',
  piece_unit      text not null default 'pallet' check (piece_unit in ('pallet', 'box')),
  expected_pieces integer not null check (expected_pieces between 1 and 999),
  status          text not null default 'open' check (status in ('open', 'closed')),
  close_note      text,                 -- "19 of 20 received — 1 short"
  created_by      text,
  created_at      timestamptz not null default now(),
  closed_by       text,
  closed_at       timestamptz,
  updated_at      timestamptz not null default now()
);
alter sequence public.wh_inbound_load_seq owned by public.wh_inbound_loads.load_code;
create index if not exists wh_inbound_loads_status_idx on public.wh_inbound_loads (status, created_at desc);

alter table public.wh_inbound_loads enable row level security;
create policy wh_inbound_loads_service_only on public.wh_inbound_loads
  for all to service_role using (true) with check (true);
revoke all on public.wh_inbound_loads from anon, authenticated;
revoke all on sequence public.wh_inbound_load_seq from anon, authenticated;

-- Same client_code rule as shipments_general: derived from client_id.
create trigger trg_client_code before insert or update of client_id on public.wh_inbound_loads
  for each row execute function public.fr_sync_client_code();

-- The pieces. All nullable: every existing row stays exactly as it is.
alter table public.shipments_general
  add column if not exists load_id    uuid references public.wh_inbound_loads(id) on delete restrict,
  add column if not exists piece_no   integer,
  add column if not exists piece_unit text;
alter table public.shipments_general
  add constraint shipments_general_piece_unit_check
    check (piece_unit is null or piece_unit in ('pallet', 'box')),
  add constraint shipments_general_load_piece_check
    check ((load_id is null) = (piece_no is null));
create unique index if not exists uq_sg_load_piece
  on public.shipments_general (load_id, piece_no) where load_id is not null;

-- "Pallet 3/20 · BOL 123456 · LD-0007" — what the client portal shows as the
-- reference of each piece, and what Lookup shows on the handheld.
create or replace function public.fr_inbound_piece_note(p_unit text, p_no int, p_total int, p_ref text, p_code text)
returns text language sql immutable as $$
  select initcap(p_unit) || ' ' || p_no || '/' || p_total
         || coalesce(' · ' || nullif(btrim(p_ref), ''), '')
         || ' · ' || p_code
$$;

-- Next piece of a load, numbered under a row lock on the load: two taps or
-- two operators at the same time can never get the same number.
create or replace function public.fr_inbound_load_add_piece(p_load_id uuid, p_allow_extra boolean default false)
returns jsonb language plpgsql set search_path = public as $$
declare
  l   public.wh_inbound_loads;
  n   integer;
  trk text;
  sid uuid;
begin
  select * into l from public.wh_inbound_loads where id = p_load_id for update;
  if not found then return jsonb_build_object('error', 'LOAD_NOT_FOUND'); end if;
  if l.status <> 'open' then
    return jsonb_build_object('error', 'LOAD_CLOSED', 'load_code', l.load_code);
  end if;
  select coalesce(max(piece_no), 0) + 1 into n from public.shipments_general where load_id = l.id;
  -- Past the BOL count only when the operator confirmed it is an extra piece.
  if n > l.expected_pieces and not coalesce(p_allow_extra, false) then
    return jsonb_build_object('error', 'OVER_EXPECTED', 'next', n, 'expected', l.expected_pieces);
  end if;
  trk := l.load_code || '-' || lpad(n::text, 2, '0');
  insert into public.shipments_general
    (tracking, direction, carrier, type, client, client_id, notes, received_at, load_id, piece_no, piece_unit)
  values
    (trk, 'Inbound', l.carrier, l.type, l.client, l.client_id,
     public.fr_inbound_piece_note(l.piece_unit, n, l.expected_pieces, l.reference, l.load_code),
     now(), l.id, n, l.piece_unit)
  returning id into sid;
  update public.wh_inbound_loads set updated_at = now() where id = l.id;
  return jsonb_build_object('ok', true, 'id', sid, 'tracking', trk, 'piece_no', n,
                            'expected', l.expected_pieces, 'extra', n > l.expected_pieces,
                            'load_code', l.load_code);
end $$;

-- Undo the LAST piece (a tap too many). Never a billed piece; a label still
-- waiting in the print queue is cancelled with it.
create or replace function public.fr_inbound_load_undo_last(p_load_id uuid)
returns jsonb language plpgsql set search_path = public as $$
declare
  l public.wh_inbound_loads;
  s record;
  c integer;
begin
  select * into l from public.wh_inbound_loads where id = p_load_id for update;
  if not found then return jsonb_build_object('error', 'LOAD_NOT_FOUND'); end if;
  if l.status <> 'open' then return jsonb_build_object('error', 'LOAD_CLOSED'); end if;
  select id, tracking, piece_no, billed_at into s
    from public.shipments_general where load_id = l.id order by piece_no desc limit 1;
  if not found then return jsonb_build_object('error', 'NO_PIECES'); end if;
  if s.billed_at is not null then
    return jsonb_build_object('error', 'BILLED', 'piece_no', s.piece_no);
  end if;
  update public.wh_print_jobs
     set status = 'cancelled', error = 'Piece removed from the load', finished_at = now()
   where kind = 'inbound_label' and ref_id = s.id::text and status = 'queued';
  get diagnostics c = row_count;
  delete from public.shipments_general where id = s.id;
  update public.wh_inbound_loads set updated_at = now() where id = l.id;
  return jsonb_build_object('ok', true, 'id', s.id, 'tracking', s.tracking, 'piece_no', s.piece_no,
                            'print_cancelled', c);
end $$;

-- The BOL total was typed wrong: fix it, and fix the "N/total" of the pieces
-- already registered (labels printed before keep the old total until reprinted).
create or replace function public.fr_inbound_load_set_expected(p_load_id uuid, p_expected integer)
returns jsonb language plpgsql set search_path = public as $$
declare
  l public.wh_inbound_loads;
  n integer;
begin
  if p_expected is null or p_expected < 1 or p_expected > 999 then
    return jsonb_build_object('error', 'BAD_TOTAL');
  end if;
  select * into l from public.wh_inbound_loads where id = p_load_id for update;
  if not found then return jsonb_build_object('error', 'LOAD_NOT_FOUND'); end if;
  if l.status <> 'open' then return jsonb_build_object('error', 'LOAD_CLOSED'); end if;
  update public.wh_inbound_loads set expected_pieces = p_expected, updated_at = now() where id = l.id;
  update public.shipments_general
     set notes = regexp_replace(coalesce(notes, ''), '^(Pallet|Box) (\d+)/\d+', '\1 \2/' || p_expected)
   where load_id = l.id;
  select count(*) into n from public.shipments_general where load_id = l.id;
  return jsonb_build_object('ok', true, 'expected', p_expected, 'received', n, 'was', l.expected_pieces);
end $$;

-- Close: count what actually came off the truck against the BOL.
create or replace function public.fr_inbound_load_close(p_load_id uuid, p_by text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  l    public.wh_inbound_loads;
  n    integer;
  note text;
begin
  select * into l from public.wh_inbound_loads where id = p_load_id for update;
  if not found then return jsonb_build_object('error', 'LOAD_NOT_FOUND'); end if;
  select count(*) into n from public.shipments_general where load_id = l.id;
  if l.status = 'closed' then
    return jsonb_build_object('ok', true, 'already', true, 'received', n,
                              'expected', l.expected_pieces, 'note', l.close_note);
  end if;
  note := n || ' of ' || l.expected_pieces || ' received'
          || case when n < l.expected_pieces then ' — ' || (l.expected_pieces - n) || ' short'
                  when n > l.expected_pieces then ' — ' || (n - l.expected_pieces) || ' over'
                  else '' end;
  update public.wh_inbound_loads
     set status = 'closed', closed_at = now(), closed_by = nullif(btrim(coalesce(p_by, '')), ''),
         close_note = note, updated_at = now()
   where id = l.id;
  return jsonb_build_object('ok', true, 'received', n, 'expected', l.expected_pieces, 'note', note);
end $$;

-- Only the service role (Netlify functions) may call these.
revoke all on function public.fr_inbound_piece_note(text, int, int, text, text) from public, anon, authenticated;
revoke all on function public.fr_inbound_load_add_piece(uuid, boolean) from public, anon, authenticated;
revoke all on function public.fr_inbound_load_undo_last(uuid) from public, anon, authenticated;
revoke all on function public.fr_inbound_load_set_expected(uuid, integer) from public, anon, authenticated;
revoke all on function public.fr_inbound_load_close(uuid, text) from public, anon, authenticated;
grant execute on function public.fr_inbound_piece_note(text, int, int, text, text) to service_role;
grant execute on function public.fr_inbound_load_add_piece(uuid, boolean) to service_role;
grant execute on function public.fr_inbound_load_undo_last(uuid) to service_role;
grant execute on function public.fr_inbound_load_set_expected(uuid, integer) to service_role;
grant execute on function public.fr_inbound_load_close(uuid, text) to service_role;
