-- 20261215_wh_rma_module.sql
-- RMA inspection module (FR Mobile → rma.html + netlify/functions/frm-rma.js).
--
-- Until now an RMA package was received (shipments_general, type
-- 'RMA (Returns)') and scanned onto the client's returns pallet as a whole
-- package, with no verdict anywhere. This adds the inspection step between
-- the two, per UNIT:
--   OK + SKU in the client's inventory  -> back into a bin, +qty in SkuVault
--   OK + no SKU in the client's WMS     -> RMA pallet, marked OK (reason ok_no_sku)
--   Not OK (reason + photo)             -> RMA pallet of the SAME client
--   Empty box                           -> recorded with photos, nothing to place
--
-- Decisions by Jose (15-dic-2026, "ponerlo operativo ya" on the three
-- recommended defaults): OK-without-SKU goes to the pallet marked OK;
-- opened-but-complete is RMA with its own reason; the SkuVault +1 is automatic
-- when the bin is scanned, with a switch in wh_rma_config to turn it off.
--
-- Everything here is ADDITIVE: new tables, views and functions, plus two
-- expression indexes (shipments_general, pallet_packages) on the normalised
-- tracking. Nothing existing changes behaviour.

-- 1. Config (one row) ---------------------------------------------------------
create table if not exists public.wh_rma_config (
  id                 smallint primary key default 1 check (id = 1),
  sv_push_enabled    boolean  not null default true,
  sv_reason          text     not null default 'RMA Restock',  -- must exist in SkuVault (Transaction Reasons)
  min_package_photos smallint not null default 1 check (min_package_photos between 0 and 6),
  updated_at         timestamptz not null default now(),
  updated_by         text
);
insert into public.wh_rma_config (id) values (1) on conflict (id) do nothing;

-- 2. One inspection per received RMA package -----------------------------------
create table if not exists public.wh_rma_inspections (
  id           uuid primary key default gen_random_uuid(),
  -- RESTRICT on purpose: once a package has been inspected (and maybe pushed
  -- into SkuVault) it cannot be silently "un-received" from the log.
  shipment_id  uuid not null references public.shipments_general(id) on delete restrict,
  tracking     text not null,                 -- as stored in shipments_general
  client_id    uuid,
  client       text,
  client_code  text,
  ra_number    text,
  status       text not null default 'open' check (status in ('open', 'closed', 'void')),
  photo_urls   text[] not null default '{}',  -- package-level photos (label, contents, slip)
  notes        text,
  opened_by    text,
  opened_at    timestamptz not null default now(),
  closed_by    text,
  closed_at    timestamptz,
  voided_by    text,
  voided_at    timestamptz,
  updated_at   timestamptz not null default now()
);
-- a package has at most one live inspection (a voided one can be redone)
create unique index if not exists uq_wh_rma_insp_shipment
  on public.wh_rma_inspections (shipment_id) where status <> 'void';
create index if not exists ix_wh_rma_insp_status on public.wh_rma_inspections (status, opened_at desc);
create index if not exists ix_wh_rma_insp_client on public.wh_rma_inspections (client_id, opened_at desc);

-- 3. One row per inspected unit (or group of identical units) -------------------
create table if not exists public.wh_rma_items (
  id            uuid primary key default gen_random_uuid(),
  inspection_id uuid not null references public.wh_rma_inspections(id) on delete cascade,
  line_uid      text not null,               -- generated on the handheld: a retry never saves twice
  code_scanned  text,
  sku           text,                        -- merchant SKU; null = not in the client's WMS
  sku_source    text,                        -- map | scanned_sku | memory | manual | none
  title         text,
  qty           integer not null default 1 check (qty between 1 and 999),
  verdict       text not null check (verdict in ('ok', 'rma')),
  reason        text,
  note          text,
  destination   text not null check (destination in ('inventory', 'pallet', 'none')),
  location_code text,
  pallet_id     text,
  photo_urls    text[] not null default '{}',
  matches_slip  boolean,                     -- null = there was no slip to compare against
  sv_status     text not null default 'n/a'
                check (sv_status in ('n/a', 'pending', 'sending', 'ok', 'failed')),
  sv_error      text,
  sv_response   jsonb,
  sv_attempts   integer not null default 0,
  sv_pushed_at  timestamptz,
  created_by    text,
  created_at    timestamptz not null default now(),
  voided_by     text,
  voided_at     timestamptz,
  -- coalesce(..., false): a CHECK only fails on FALSE, and "reason = 'x'" with a
  -- NULL reason is NULL, which would let an OK-to-pallet line with no reason
  -- through. Every comparison on a nullable column is made null-safe.
  constraint wh_rma_items_verdict_chk check (coalesce((
       (verdict = 'ok'  and destination = 'inventory' and reason is null
                        and sku is not null and location_code is not null and pallet_id is null)
    or (verdict = 'ok'  and destination = 'pallet'    and coalesce(reason, '') = 'ok_no_sku'
                        and pallet_id is not null and location_code is null)
    or (verdict = 'rma' and destination = 'pallet'
                        and coalesce(reason, '') in ('packaging_damaged', 'product_damaged', 'used',
                                                     'opened_complete', 'incomplete', 'wrong_item', 'other')
                        and pallet_id is not null and location_code is null)
    or (verdict = 'rma' and destination = 'none'      and coalesce(reason, '') = 'empty_box'
                        and pallet_id is null and location_code is null)
  ), false)),
  constraint wh_rma_items_other_note_chk check (reason is distinct from 'other' or nullif(trim(note), '') is not null)
);
create unique index if not exists uq_wh_rma_items_uid on public.wh_rma_items (inspection_id, line_uid);
create index if not exists ix_wh_rma_items_insp on public.wh_rma_items (inspection_id, created_at);
create index if not exists ix_wh_rma_items_sv on public.wh_rma_items (sv_status)
  where sv_status in ('pending', 'sending', 'failed');
create index if not exists ix_wh_rma_items_code on public.wh_rma_items (code_scanned) where sku is not null;

-- 4. Faster tracking lookups (fr_norm_tracking is IMMUTABLE) -------------------
-- Used by fr_rma_lookup; fr_find_shipment benefits from it too.
create index if not exists idx_sg_norm_tracking on public.shipments_general (public.fr_norm_tracking(tracking));

-- 5. Same-client rule for pallets ---------------------------------------------
-- Pallets created by the handheld carry only the client TEXT
-- ("MXS_OVER · MXS Overseas Ltd", or the company alone on older rows), so the
-- match falls back to the code or the company name, punctuation ignored.
-- frm-rma.js has the same rule in palletBelongsTo() — keep both in step.
create or replace function public.fr_rma_pallet_matches(
  p_pallet_client_id uuid, p_pallet_client_code text, p_pallet_client text,
  p_client_id uuid, p_client_code text, p_company text)
returns boolean
language sql
immutable
as $function$
  select case
    when p_pallet_client_id is not null then p_pallet_client_id = p_client_id
    when nullif(trim(p_pallet_client_code), '') is not null
      then upper(trim(p_pallet_client_code)) = upper(trim(coalesce(p_client_code, '')))
    else
      (length(regexp_replace(upper(coalesce(p_client_code, '')), '[^A-Z0-9]', '', 'g')) >= 4
        and position(regexp_replace(upper(p_client_code), '[^A-Z0-9]', '', 'g')
                     in regexp_replace(upper(coalesce(p_pallet_client, '')), '[^A-Z0-9]', '', 'g')) > 0)
      or
      (length(regexp_replace(upper(coalesce(p_company, '')), '[^A-Z0-9]', '', 'g')) >= 4
        and position(regexp_replace(upper(p_company), '[^A-Z0-9]', '', 'g')
                     in regexp_replace(upper(coalesce(p_pallet_client, '')), '[^A-Z0-9]', '', 'g')) > 0)
  end
$function$;

-- 6. One call for the handheld: package + client + slip + inspection + pallets
create or replace function public.fr_rma_lookup(p_tracking text)
returns jsonb
language plpgsql
stable
set search_path to 'public'
as $function$
declare
  v_norm    text := public.fr_norm_tracking(p_tracking);
  v_cfg     jsonb;
  v_ship    record;
  v_matches integer;
  v_client  record;
  v_slip    jsonb;
  v_slip_st text;
  v_insp    jsonb;
  v_pallets jsonb;
begin
  select jsonb_build_object('sv_push_enabled', c.sv_push_enabled, 'sv_reason', c.sv_reason,
                            'min_package_photos', c.min_package_photos)
    into v_cfg from wh_rma_config c where c.id = 1;

  if v_norm is null then
    return jsonb_build_object('found', false, 'reason', 'EMPTY', 'config', v_cfg);
  end if;

  select count(*) into v_matches
  from shipments_general s
  where s.direction = 'Inbound' and public.fr_norm_tracking(s.tracking) = v_norm;

  select s.id, s.tracking, s.type, s.client, s.client_id, s.client_code, s.carrier,
         coalesce(s.received_at, s.created_at) as received_at, s.photo_urls
    into v_ship
  from shipments_general s
  where s.direction = 'Inbound' and public.fr_norm_tracking(s.tracking) = v_norm
  order by coalesce(s.received_at, s.created_at) desc
  limit 1;

  if v_ship.id is null then
    return jsonb_build_object('found', false, 'reason', 'NOT_RECEIVED',
                              'tracking_norm', v_norm, 'config', v_cfg);
  end if;

  select c.id, coalesce(nullif(c.company, ''), c.name) as company, c.client_code, c.receiving_mode
    into v_client
  from fr_clients c where c.id = v_ship.client_id;

  -- Latest readable packing slip; each expected line carries the SKU it maps to.
  select jsonb_build_object(
           'id', e.id, 'status', e.status, 'doc_type', e.doc_type, 'ra_number', e.ra_number,
           'lpn', e.lpn, 'confidence', e.confidence, 'photo_url', e.photo_url, 'created_at', e.created_at,
           'items', coalesce((
              select jsonb_agg(it || jsonb_build_object('sku', (
                       select f.sku from wh_fnsku_map f
                       where f.code in (it->>'fnsku', it->>'upc', it->>'asin', it->>'lpn')
                       limit 1)))
              from jsonb_array_elements(coalesce(e.items, '[]'::jsonb)) it), '[]'::jsonb))
    into v_slip
  from wh_slip_extractions e
  where e.shipment_id = v_ship.id and e.status in ('ok', 'low_confidence')
  order by (e.status = 'ok') desc,
           (jsonb_array_length(coalesce(e.items, '[]'::jsonb)) > 0) desc,
           e.created_at desc
  limit 1;

  select e.status into v_slip_st
  from wh_slip_extractions e where e.shipment_id = v_ship.id
  order by e.created_at desc limit 1;

  select to_jsonb(i) || jsonb_build_object('items', coalesce((
           select jsonb_agg((to_jsonb(t) - 'sv_response') order by t.created_at)
           from wh_rma_items t where t.inspection_id = i.id and t.voided_at is null), '[]'::jsonb))
    into v_insp
  from wh_rma_inspections i
  where i.shipment_id = v_ship.id and i.status <> 'void'
  limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
           'pallet_id', p.pallet_id, 'client', p.client, 'status', coalesce(p.status, 'OPEN'),
           'count', jsonb_array_length(coalesce(p.packages, '[]'::jsonb)),
           'footprint', p.footprint, 'created_at', p.created_at)
         order by p.created_at desc), '[]'::jsonb)
    into v_pallets
  from pallets p
  where coalesce(p.status, 'OPEN') = 'OPEN'
    and coalesce(p.app_source, 'pallets') = 'pallets'
    and v_client.id is not null
    and public.fr_rma_pallet_matches(p.client_id, p.client_code, p.client,
                                     v_client.id, v_client.client_code, v_client.company);

  return jsonb_build_object(
    'found', true,
    'matches', v_matches,
    'tracking_norm', v_norm,
    'shipment', jsonb_build_object(
       'id', v_ship.id, 'tracking', v_ship.tracking, 'type', v_ship.type, 'client', v_ship.client,
       'client_id', v_ship.client_id, 'carrier', v_ship.carrier, 'received_at', v_ship.received_at,
       'photo_urls', coalesce(to_jsonb(v_ship.photo_urls), '[]'::jsonb),
       'is_rma_type', (coalesce(v_ship.type, '') ilike '%rma%' or coalesce(v_ship.type, '') ilike '%return%')),
    'client', case when v_client.id is null then null else jsonb_build_object(
       'id', v_client.id, 'company', v_client.company, 'client_code', v_client.client_code,
       'receiving_mode', v_client.receiving_mode) end,
    'slip', v_slip,
    'slip_status', v_slip_st,
    -- scanned onto a pallet straight from the Pallets module (old flow)?
    'on_pallet', (select jsonb_build_object('pallet_id', pp.pallet_id, 'tracking', pp.tracking)
                  from pallet_packages pp where public.fr_norm_tracking(pp.tracking) = v_norm limit 1),
    'inspection', v_insp,
    'pallets', v_pallets,
    'config', v_cfg);
end
$function$;

-- 7. Photos: append without duplicates, keep order ------------------------------
-- Package photos go to the inspection AND to shipments_general.photo_urls (so
-- the Client Portal Inbound tab and Lookup show them). Item photos only to the
-- shipment row here; the item keeps its own copy in wh_rma_items.photo_urls.
create or replace function public.fr_rma_append_photos(
  p_inspection_id uuid, p_urls text[], p_to_inspection boolean default true)
returns jsonb
language plpgsql
set search_path to 'public'
as $function$
declare
  v_ship uuid;
  v_insp text[];
begin
  if p_urls is null or coalesce(array_length(p_urls, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'error', 'NO_URLS');
  end if;

  select shipment_id into v_ship from wh_rma_inspections where id = p_inspection_id;
  if v_ship is null then
    return jsonb_build_object('ok', false, 'error', 'NOT_FOUND');
  end if;

  if p_to_inspection then
    update wh_rma_inspections i
       set photo_urls = array(select u from unnest(coalesce(i.photo_urls, '{}') || p_urls)
                                       with ordinality x(u, n)
                              group by u order by min(n)),
           updated_at = now()
     where i.id = p_inspection_id
    returning i.photo_urls into v_insp;
  end if;

  update shipments_general s
     set photo_urls = array(select u from unnest(coalesce(s.photo_urls, '{}') || p_urls)
                                     with ordinality x(u, n)
                            group by u order by min(n))
   where s.id = v_ship;

  return jsonb_build_object('ok', true, 'inspection_photo_urls', coalesce(to_jsonb(v_insp), 'null'::jsonb));
end
$function$;

-- 8. Pallet placement, atomic ---------------------------------------------------
-- A pallet lists its packages twice (pallet_packages, the "where is it" index,
-- and pallets.packages, the array the labels and the CSV read). Doing both in
-- one transaction, with the pallet row locked, means two units saved at the
-- same moment can never lose each other's package. The same tracking can be
-- spelled raw (GS1 "(420)33172(92)…") or clean, so "already on a pallet" is
-- decided on the normalised number.
create index if not exists idx_pallet_packages_norm on public.pallet_packages (public.fr_norm_tracking(tracking));

create or replace function public.fr_rma_place_on_pallet(p_pallet_id text, p_tracking text, p_notes text)
returns jsonb
language plpgsql
set search_path to 'public'
as $function$
declare
  v_status   text;
  v_norm     text := public.fr_norm_tracking(p_tracking);
  v_other    text;
  v_existing text;
  v_notes    text := left(coalesce(p_notes, ''), 200);
begin
  if v_norm is null then
    return jsonb_build_object('ok', false, 'error', 'BAD_TRACKING');
  end if;

  select coalesce(status, 'OPEN') into v_status from pallets where pallet_id = p_pallet_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'PALLET_NOT_FOUND');
  end if;
  if v_status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'PALLET_NOT_OPEN', 'status', v_status);
  end if;

  select pp.pallet_id, pp.tracking into v_other, v_existing
  from pallet_packages pp
  where public.fr_norm_tracking(pp.tracking) = v_norm
  order by (pp.pallet_id = p_pallet_id) desc
  limit 1;

  if v_other is not null and v_other <> p_pallet_id then
    return jsonb_build_object('ok', false, 'error', 'PACKAGE_ON_OTHER_PALLET', 'pallet_id', v_other);
  end if;

  if v_existing is null then
    insert into pallet_packages (tracking, pallet_id, notes) values (p_tracking, p_pallet_id, v_notes);
    update pallets
       set packages = coalesce(packages, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
             'tracking', p_tracking,
             'addedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'notes', v_notes)),
           updated_at = now()
     where pallet_id = p_pallet_id;
  else
    update pallet_packages set notes = v_notes
     where pallet_id = p_pallet_id and tracking = v_existing;
    update pallets
       set packages = (select coalesce(jsonb_agg(
                                case when public.fr_norm_tracking(e->>'tracking') = v_norm
                                     then jsonb_set(e, '{notes}', to_jsonb(v_notes)) else e end
                                order by n), '[]'::jsonb)
                       from jsonb_array_elements(coalesce(packages, '[]'::jsonb)) with ordinality x(e, n)),
           updated_at = now()
     where pallet_id = p_pallet_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'already', v_existing is not null,
    'tracking', coalesce(v_existing, p_tracking),
    'count', (select jsonb_array_length(coalesce(packages, '[]'::jsonb)) from pallets where pallet_id = p_pallet_id));
end
$function$;

-- Undo of the above when the last unit of a package is voided. Only while the
-- pallet is still OPEN: a wrapped pallet is physical fact, not editable data.
create or replace function public.fr_rma_remove_from_pallet(p_pallet_id text, p_tracking text)
returns jsonb
language plpgsql
set search_path to 'public'
as $function$
declare
  v_status text;
  v_norm   text := public.fr_norm_tracking(p_tracking);
  v_del    integer;
begin
  select coalesce(status, 'OPEN') into v_status from pallets where pallet_id = p_pallet_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'PALLET_NOT_FOUND');
  end if;
  if v_status <> 'OPEN' then
    return jsonb_build_object('ok', false, 'error', 'PALLET_NOT_OPEN', 'status', v_status);
  end if;

  delete from pallet_packages where pallet_id = p_pallet_id and public.fr_norm_tracking(tracking) = v_norm;
  get diagnostics v_del = row_count;

  update pallets
     set packages = (select coalesce(jsonb_agg(e order by n), '[]'::jsonb)
                     from jsonb_array_elements(coalesce(packages, '[]'::jsonb)) with ordinality x(e, n)
                     where public.fr_norm_tracking(e->>'tracking') is distinct from v_norm),
         updated_at = now()
   where pallet_id = p_pallet_id;

  return jsonb_build_object('ok', true, 'removed', v_del,
    'count', (select jsonb_array_length(coalesce(packages, '[]'::jsonb)) from pallets where pallet_id = p_pallet_id));
end
$function$;

-- 9. Views ---------------------------------------------------------------------
create or replace view public.v_wh_rma_inspection_summary with (security_invoker = on) as
select i.id, i.shipment_id, i.tracking, i.client_id, i.client, i.client_code, i.ra_number, i.status,
       i.opened_by, i.opened_at, i.closed_by, i.closed_at,
       coalesce(array_length(i.photo_urls, 1), 0)                                           as package_photos,
       count(t.id) filter (where t.voided_at is null)                                      as lines,
       coalesce(sum(t.qty) filter (where t.voided_at is null and t.reason is distinct from 'empty_box'), 0)
                                                                                           as units_inspected,
       coalesce(sum(t.qty) filter (where t.voided_at is null and t.destination = 'inventory'), 0) as units_restocked,
       coalesce(sum(t.qty) filter (where t.voided_at is null and t.reason = 'ok_no_sku'), 0)       as units_ok_no_sku,
       coalesce(sum(t.qty) filter (where t.voided_at is null and t.verdict = 'rma'
                                     and t.destination = 'pallet'), 0)                     as units_rma,
       count(t.id) filter (where t.voided_at is null and t.reason = 'empty_box')           as empty_box_lines,
       count(t.id) filter (where t.voided_at is null and t.sv_status = 'failed')           as sv_failed,
       count(t.id) filter (where t.voided_at is null and t.sv_status in ('pending', 'sending')) as sv_pending
from public.wh_rma_inspections i
left join public.wh_rma_items t on t.inspection_id = i.id
group by i.id;

-- Monthly rollup per client (closed inspections), for billing RET_PROC / QC_PHOTO.
create or replace view public.v_wh_rma_monthly with (security_invoker = on) as
select s.client_id, s.client, s.client_code,
       date_trunc('month', s.closed_at at time zone 'America/New_York')::date as month,
       count(*)                     as packages_inspected,
       sum(s.units_inspected)       as units_inspected,
       sum(s.units_restocked)       as units_restocked,
       sum(s.units_ok_no_sku)       as units_ok_no_sku,
       sum(s.units_rma)             as units_rma,
       sum(s.empty_box_lines)       as empty_boxes,
       sum(s.package_photos)        as package_photos
from public.v_wh_rma_inspection_summary s
where s.status = 'closed'
group by s.client_id, s.client, s.client_code, 4;

-- 10. Security: service_role only (same rule as the rest of the wh_* layer) ----
-- Supabase grants everything on new public objects to anon/authenticated by
-- default, and functions are executable by PUBLIC: close all of it.
alter table public.wh_rma_config      enable row level security;
alter table public.wh_rma_inspections enable row level security;
alter table public.wh_rma_items       enable row level security;

drop policy if exists wh_rma_config_service_only on public.wh_rma_config;
create policy wh_rma_config_service_only on public.wh_rma_config
  for all to service_role using (true) with check (true);
drop policy if exists wh_rma_inspections_service_only on public.wh_rma_inspections;
create policy wh_rma_inspections_service_only on public.wh_rma_inspections
  for all to service_role using (true) with check (true);
drop policy if exists wh_rma_items_service_only on public.wh_rma_items;
create policy wh_rma_items_service_only on public.wh_rma_items
  for all to service_role using (true) with check (true);

revoke all on public.wh_rma_config, public.wh_rma_inspections, public.wh_rma_items
  from anon, authenticated;
revoke all on public.v_wh_rma_inspection_summary, public.v_wh_rma_monthly from anon, authenticated;
grant select on public.v_wh_rma_inspection_summary, public.v_wh_rma_monthly to service_role;

revoke all on function public.fr_rma_lookup(text) from public, anon, authenticated;
revoke all on function public.fr_rma_append_photos(uuid, text[], boolean) from public, anon, authenticated;
revoke all on function public.fr_rma_pallet_matches(uuid, text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.fr_rma_place_on_pallet(text, text, text) from public, anon, authenticated;
revoke all on function public.fr_rma_remove_from_pallet(text, text) from public, anon, authenticated;
grant execute on function public.fr_rma_lookup(text) to service_role;
grant execute on function public.fr_rma_append_photos(uuid, text[], boolean) to service_role;
grant execute on function public.fr_rma_pallet_matches(uuid, text, text, uuid, text, text) to service_role;
grant execute on function public.fr_rma_place_on_pallet(text, text, text) to service_role;
grant execute on function public.fr_rma_remove_from_pallet(text, text) to service_role;
