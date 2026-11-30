-- 2026-11-30 · Mid-month (day-15) invoices bill ONLY shipping labels + return labels/pickups.
-- Run this in Supabase SQL Editor BEFORE deploying the new Billing.html /
-- billing-shipstation.js / billing-mark-invoiced.js. Additive only: existing
-- rows get the defaults ('full'), so history keeps behaving exactly as today.
--
-- billed_orders.billing_scope
--   'labels' = the shipping label was invoiced (mid-month run); Pick & Pack still pending
--   'full'   = label + Pick & Pack invoiced (every legacy row)
-- billed_orders.pp_billing_id = billing_runs.id of the month-end invoice that charged
--   Pick & Pack for an order whose label had been invoiced mid-month.

alter table public.billed_orders
  add column if not exists billing_scope text not null default 'full',
  add column if not exists pp_billing_id uuid null;

alter table public.billed_orders drop constraint if exists billed_orders_billing_scope_chk;
alter table public.billed_orders
  add constraint billed_orders_billing_scope_chk check (billing_scope in ('full','labels'));

alter table public.billing_runs
  add column if not exists invoice_scope text not null default 'full';

alter table public.billing_runs drop constraint if exists billing_runs_invoice_scope_chk;
alter table public.billing_runs
  add constraint billing_runs_invoice_scope_chk check (invoice_scope in ('full','labels'));

comment on column public.billed_orders.billing_scope is
  'labels = only the shipping label was invoiced (mid-month run); P&P pending. full = label + P&P invoiced.';
comment on column public.billed_orders.pp_billing_id is
  'billing_runs.id of the month-end invoice that charged Pick & Pack for an order whose label was invoiced mid-month.';
comment on column public.billing_runs.invoice_scope is
  'labels = mid-month run (shipping labels + return labels/pickups only). full = complete invoice.';
