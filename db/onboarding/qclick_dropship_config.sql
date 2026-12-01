-- QClick LLC (Julieta Torcello) · DropShipments STOCK config
-- Run ONLY after: (1) she accepts TORC_JUL-261201, (2) her fr_clients row exists
-- (onboarding app), (3) migration 20261201_ds_stock_orders.sql is applied.
-- Replace :client_id with her fr_clients.id before running.
--
-- Email she must send, one per sale, subject exactly "DESPACHO QCLICK LLC",
-- with the Mercado Envíos label PDF attached:
--
--   Order ID: MLA-12345-2026
--   SKU: <her SkuVault SKU>
--   Cantidad: 1
--   Contenido: <short description>   (optional)

insert into dropship_client_configs
  (client_id, client_code, display_name, active, sender_emails, subject_pattern,
   parsing_rules, attachment_pattern, gmail_label_processed,
   outbound_carrier, outbound_platform, outbound_pdf_pattern,
   rate_per_package, currency, sla_hours, orphan_grace_hours,
   client_name_billing, packaging_tier, fulfillment_source, default_notes)
values
  (:client_id, 'QC', 'QClick LLC', true, array['quick.click.005@gmail.com'], 'DESPACHO QCLICK LLC',
   jsonb_build_object(
     'order_id', '^[\s>]*(?:Order|Orden|Pedido)(?:\s*ID)?\s*:\s*(\S+)',
     'sku',      '^[\s>]*SKU\s*:\s*(\S+)',
     'qty',      '^[\s>]*Cantidad\s*:\s*(\d+)',
     'content',  'Contenido[^:]*:\s*(.+?)\s*$'
   ),
   '.*\.pdf$', 'FRL/DROPSHIP/QC/PROCESSED',
   'Chilexpress', null, '(?<!\d)(?!2000)(\d{11})',
   10.00, 'USD', 24, 6,
   'QClick LLC', 'standard', 'stock',
   'Orden de stock: caja corrugada nueva + relleno; registrar IMEI si aplica');

-- And on her client record:
--   update fr_clients set services = array['Dropship','Storage'], receiving_mode = 'inventory', mmb = 100
--   where id = :client_id;
-- fr_client_rates for her: ds_consol 10.00, ds_intake 0.
