-- 20261201_ds_stock_orders.sql
-- DropShipments · STOCK orders (hybrid account: inventory in SkuVault,
-- orders arrive by email into the dropship app, never through ShipStation).
--
-- First client: QClick LLC (Julieta Torcello). Decisions by Jose, 1-dic-2026:
--   * row key for a stock order = tracking_number 'STK-<order_id>'
--   * one SKU per order (sku + qty live on the row, no lines table)
--   * stock is removed from SkuVault automatically when the order ships
--
-- Everything here is ADDITIVE. Existing rows get is_stock=false and the
-- trigger behaves exactly as before for them.

-- 1. Per-client switch ---------------------------------------------------------
alter table public.dropship_client_configs
  add column if not exists fulfillment_source text not null default 'casillero';

alter table public.dropship_client_configs
  drop constraint if exists dropship_client_configs_fulfillment_source_chk;
alter table public.dropship_client_configs
  add constraint dropship_client_configs_fulfillment_source_chk
  check (fulfillment_source in ('casillero', 'stock'));

-- 2. Stock fields on the order row -------------------------------------------
alter table public.dropshipments
  add column if not exists is_stock      boolean not null default false,
  add column if not exists sku           text,
  add column if not exists qty           integer,
  add column if not exists pick_location text,
  add column if not exists picked_at     timestamptz,
  add column if not exists picked_by     text,
  add column if not exists sv_status     text,          -- null | sending | removed | failed | restored
  add column if not exists sv_removed_at timestamptz,
  add column if not exists sv_error      text;

alter table public.dropshipments drop constraint if exists dropshipments_stock_fields_chk;
alter table public.dropshipments
  add constraint dropshipments_stock_fields_chk
  check (not is_stock or (sku is not null and qty is not null and qty > 0));

alter table public.dropshipments drop constraint if exists dropshipments_sv_status_chk;
alter table public.dropshipments
  add constraint dropshipments_sv_status_chk
  check (sv_status is null or sv_status in ('sending', 'removed', 'failed', 'restored'));

-- open stock orders per SKU (used to reserve stock at ingestion)
create index if not exists idx_dropshipments_stock_open
  on public.dropshipments (client_id, sku)
  where is_stock and status in ('pending', 'received', 'labeled', 'exception');

-- 3. SkuVault movement log ----------------------------------------------------
-- One row per call to removeItem / addItem, written BEFORE the call and
-- completed after it, so an interrupted call can be checked by hand.
create table if not exists public.ds_sv_moves (
  id            uuid primary key default gen_random_uuid(),
  dropship_id   uuid not null references public.dropshipments(id) on delete restrict,
  kind          text not null check (kind in ('remove', 'add')),
  sku           text not null,
  location_code text not null,
  qty           integer not null check (qty > 0),
  reason        text,
  status        text not null default 'sending' check (status in ('sending', 'ok', 'failed')),
  http_status   integer,
  response      jsonb,
  error         text,
  created_by    text,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index if not exists idx_ds_sv_moves_dropship on public.ds_sv_moves (dropship_id, created_at desc);

alter table public.ds_sv_moves enable row level security;
drop policy if exists ds_sv_moves_service_only on public.ds_sv_moves;
create policy ds_sv_moves_service_only on public.ds_sv_moves
  for all to service_role using (true) with check (true);
revoke all on public.ds_sv_moves from anon, authenticated;

-- 4. Billing trigger: a stock order never produces an Inbound line -----------
-- Its intake was the normal Receiving of the client's inventory, already in
-- shipments_general. The Outbound part is unchanged: one line per shipped order.
create or replace function public.fr_dropship_sync_shipments_general()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_client text;
  v_notes  text;
begin
  select coalesce(nullif(c.company,''), c.name) into v_client
  from fr_clients c where c.id = new.client_id;

  if v_client is null then
    return new;                                 -- sin ficha de cliente no se factura nada
  end if;

  -- ── ENTRADA: una fila por PAQUETE (tracking_number), no por orden ──────────
  -- Una consolidación de 3 órdenes comparte el mismo TBA: el índice único deja
  -- pasar la primera y descarta las otras dos. Así el intake se cobra 1 vez.
  -- 1-dic-2026: las órdenes de STOCK (is_stock) no tienen paquete de entrada.
  if not coalesce(new.is_stock, false)
     and new.physical_received_at is not null
     and (tg_op = 'INSERT' or old.physical_received_at is null)
     and new.tracking_number is not null then

    v_notes := 'Order: ' || coalesce(new.order_id, '—')
               || case when new.content is not null and new.content <> ''
                       then ' · ' || new.content else '' end;

    insert into shipments_general
      (tracking, direction, carrier, type, client, client_id, notes, received_at, created_at, source_id)
    values
      (new.tracking_number, 'Inbound', coalesce(new.carrier,'Amazon'), 'Inbound (Drop-Shipment)',
       v_client, new.client_id, v_notes, new.physical_received_at, new.physical_received_at, new.id)
    on conflict do nothing;
  end if;

  -- ── SALIDA: una fila por ORDEN, con el tracking del carrier de salida ──────
  -- Dispara al marcar shipped, y TAMBIÉN cuando se completa el outbound_tracking
  -- después (Link Outbound), que es el caso que se perdía en silencio.
  if new.status = 'shipped'
     and new.outbound_tracking is not null
     and (tg_op = 'INSERT'
          or old.status is distinct from 'shipped'
          or old.outbound_tracking is null) then

    insert into shipments_general
      (tracking, direction, carrier, type, client, client_id, notes, received_at, created_at, source_id)
    values
      (new.outbound_tracking, 'Outbound', coalesce(new.outbound_carrier,'MailAmericas'),
       'Outbound (Drop-Shipment)', v_client, new.client_id,
       'Order: ' || coalesce(new.order_id,'—')
         || case when new.is_stock then ' · ' || new.sku || ' ×' || new.qty else '' end,
       coalesce(new.shipped_at, now()), coalesce(new.shipped_at, now()), new.id)
    on conflict do nothing;
  end if;

  return new;
end;
$function$;
