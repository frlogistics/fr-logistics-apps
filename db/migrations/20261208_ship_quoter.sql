-- 2026-12-08 · Shipping Quoter (ship-quote.html + netlify/functions/ship-quote.js)
--
-- ALREADY APPLIED to project rijbschnchjiuggrhfrx on 2026-12-08 (migration
-- "ship_quoter_tables"). Kept here for the record. Additive only: three new
-- tables, nothing existing is touched. Safe to re-run (IF NOT EXISTS / DROP IF
-- EXISTS everywhere).
--
--   fr_client_cartons       the client's master cartons ("SKU = box"): one row per
--                           carton type with real dims and weight. Parcel rates are
--                           requested with these, one package per carton.
--   fr_client_ship_profiles per-client quoting profile: markup override for quotes
--                           (null = fr_clients.shipping_markup) and the prep rules
--                           per order mode (parcel, LTL, pickup in boxes, pickup on
--                           a pallet, buyer's own carrier). No row = the quoter
--                           builds the rules from the client's contract rates
--                           (fr_clients.rate_overrides > fr_client_rates > DEFAULT
--                           row > fr_service_catalog).
--   ship_quotes             saved shipping quotes: orders + extras as JSON, totals as
--                           columns, status draft → sent → approved → ordered, and the
--                           ShipStation orders created from it (ss_orders).
--
-- Access: RLS on, only service_role (the Netlify function) reads or writes.

create table if not exists public.fr_client_cartons (
  id                 uuid primary key default gen_random_uuid(),
  client_id          uuid not null references public.fr_clients(id) on delete cascade,
  code               text not null,                         -- carton SKU on orders, e.g. LUMI-1KG-CJ12
  label              text not null,                         -- full name, e.g. "Caja 1 kg · 12 u"
  short_label        text,                                  -- name used in client emails, e.g. "1 kg"
  units_per_carton   integer check (units_per_carton is null or units_per_carton > 0),
  product_sku        text,
  length_in          numeric(7,2) not null check (length_in > 0),
  width_in           numeric(7,2) not null check (width_in > 0),
  height_in          numeric(7,2) not null check (height_in > 0),
  weight_lb          numeric(8,2) not null check (weight_lb > 0),
  cartons_per_pallet integer check (cartons_per_pallet is null or cartons_per_pallet > 0),
  active             boolean not null default true,
  notes              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint fr_client_cartons_client_code_key unique (client_id, code)
);
create index if not exists fr_client_cartons_client_idx on public.fr_client_cartons (client_id);

create table if not exists public.fr_client_ship_profiles (
  client_id        uuid primary key references public.fr_clients(id) on delete cascade,
  markup_pct       numeric(6,2) check (markup_pct is null or (markup_pct >= 0 and markup_pct <= 200)),
  prep             jsonb not null default '{}'::jsonb,
  quote_valid_days integer not null default 7 check (quote_valid_days between 1 and 90),
  pallet_tare_lb   numeric(7,2) not null default 45 check (pallet_tare_lb >= 0),
  notes            text,
  updated_by       text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists public.ship_quotes (
  id              uuid primary key default gen_random_uuid(),
  quote_code      text not null,
  client_id       uuid not null references public.fr_clients(id),
  client_code     text,
  status          text not null default 'draft',
  lang            text not null default 'ES',
  markup_pct      numeric(6,2) not null,
  reference       text,
  valid_until     date,
  orders          jsonb not null default '[]'::jsonb,
  extras          jsonb not null default '[]'::jsonb,
  meta            jsonb not null default '{}'::jsonb,       -- subject, greeting, intro, email toggles
  order_count     integer not null default 0,
  shipping_cost   numeric(12,2) not null default 0,         -- carrier cost (what FR pays)
  shipping_billed numeric(12,2) not null default 0,         -- carrier cost + markup
  prep_total      numeric(12,2) not null default 0,
  extras_total    numeric(12,2) not null default 0,
  grand_total     numeric(12,2) not null default 0,
  ss_orders       jsonb,                                    -- orders created in ShipStation
  created_by      text,
  updated_by      text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  sent_at         timestamptz,
  approved_at     timestamptz,
  ordered_at      timestamptz,
  constraint ship_quotes_quote_code_key unique (quote_code),
  constraint ship_quotes_status_chk check (status in ('draft','sent','approved','ordered','expired','cancelled')),
  constraint ship_quotes_lang_chk check (lang in ('ES','EN')),
  constraint ship_quotes_markup_chk check (markup_pct >= 0 and markup_pct <= 200)
);
create index if not exists ship_quotes_client_idx on public.ship_quotes (client_id, created_at desc);
create index if not exists ship_quotes_status_idx on public.ship_quotes (status);

-- updated_at (existing helper public.set_updated_at)
drop trigger if exists fr_client_cartons_set_updated_at on public.fr_client_cartons;
create trigger fr_client_cartons_set_updated_at before update on public.fr_client_cartons
  for each row execute function public.set_updated_at();
drop trigger if exists fr_client_ship_profiles_set_updated_at on public.fr_client_ship_profiles;
create trigger fr_client_ship_profiles_set_updated_at before update on public.fr_client_ship_profiles
  for each row execute function public.set_updated_at();
drop trigger if exists ship_quotes_set_updated_at on public.ship_quotes;
create trigger ship_quotes_set_updated_at before update on public.ship_quotes
  for each row execute function public.set_updated_at();

-- RLS: service_role only
alter table public.fr_client_cartons       enable row level security;
alter table public.fr_client_ship_profiles enable row level security;
alter table public.ship_quotes             enable row level security;

drop policy if exists fr_client_cartons_service on public.fr_client_cartons;
create policy fr_client_cartons_service on public.fr_client_cartons
  for all to service_role using (true) with check (true);
drop policy if exists fr_client_ship_profiles_service on public.fr_client_ship_profiles;
create policy fr_client_ship_profiles_service on public.fr_client_ship_profiles
  for all to service_role using (true) with check (true);
drop policy if exists ship_quotes_service on public.ship_quotes;
create policy ship_quotes_service on public.ship_quotes
  for all to service_role using (true) with check (true);

revoke all on public.fr_client_cartons, public.fr_client_ship_profiles, public.ship_quotes from anon, authenticated;

comment on table public.fr_client_cartons is
  'Shipping Quoter: client master cartons (SKU = box) with real dims/weight. One package per carton when rating.';
comment on table public.fr_client_ship_profiles is
  'Shipping Quoter: per-client markup override for quotes and prep rules per order mode (parcel, ltl, pickup_cartons, pickup_pallet, buyer_carrier).';
comment on table public.ship_quotes is
  'Shipping Quoter: saved shipping quotes (orders/extras JSON, totals, status draft→sent→approved→ordered, ShipStation orders created).';
