-- 19-dec-2026 — Outbound manifests print on the office Brother through the print queue.
-- New job kind only; existing kinds and rows are untouched.
alter table public.wh_print_jobs drop constraint wh_print_jobs_kind_check;
alter table public.wh_print_jobs add constraint wh_print_jobs_kind_check
  check (kind = any (array['container_label','inbound_label','pallet_label','release_label','dropship_label','manifest_doc','test']::text[]));
