// netlify/functions/portal-warehouse-orders.js
// FR-Logistics Client Portal — Fase 1, Warehouse Order Queue
// Internal (warehouse) view: lists ALL client orders across all clients,
// and exports selected pending orders to a ShipStation-format CSV,
// marking them as 'exported'.
//
// Same pattern as clients-list.js / portal-dashboard.js / portal-orders-list.js
//
// Endpoints (single function, ?action= switch):
//   GET  ?action=list&status=pending      -> orders for the queue
//   POST ?action=export  body:{order_ids:[...], exported_by:"..."}  -> CSV + mark exported
//   GET  ?action=list&status=not_in_ss -> exportadas que ShipStation NO tiene (oct-2026)
//   POST ?action=requeue body:{order_ids:[...]} -> devuelve a 'pending' una exportada
//        que NO está en ShipStation, para re-exportarla (oct-2026)
//   POST ?action=dismiss body:{order_ids:[...], note:"..."} -> da por resuelta a mano
//        una exportada que nunca va a estar en ShipStation (oct-2026)
//
// Verificación contra ShipStation (7-oct-2026): 'exported' solo significa
// "se descargó el CSV". Las columnas ss_* las escribe client-orders-ss-check.js
// consultando la API de ShipStation; client-orders-ss-alert.js (programada)
// manda correo si una orden lleva más de 2 h exportada sin aparecer.
//
// CSV defaults per client (added June 2026):
//   Two of the four fixed-per-client headers — "Custom Field 1" and
//   "Order Source" — do NOT persist in client_orders. They are injected
//   here at export time, read from fr_clients.csv_defaults. This keeps the
//   client table clean and lets the agreed value follow the client even if
//   the value changes (e.g. Order Source becomes "Shopify-FRLog" later).
//   Fallback behaviour preserves the previous defaults so other clients
//   (without csv_defaults set) keep working exactly as before:
//     - Custom Field 1 fallback → client name (was already this way)
//     - Order Source  fallback → 'FR-Logistics' (was hardcoded)

const ALLOWED_ORIGINS = [
  'https://apps.fr-logistics.net',
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
];

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const VALID_STATUSES = ['pending', 'processing', 'exported'];

// ShipStation import format — 47 columns, exact order.
const CSV_HEADERS = [
  'Order #', 'Order Date', 'Date Paid', 'Order Total', 'Amount Paid', 'Tax',
  'Shipping Paid', 'Shipping Service', 'Height(in)', 'Length(in)', 'Width(in)',
  'Weight(oz)', 'Custom Field 1', 'Custom Field 2', 'Custom Field 3', 'Order Source',
  'Notes to the Buyer', 'Notes from the Buyer', 'Internal Notes', 'Gift Message',
  'Gift Flag', 'Buyer Full Name', 'Buyer First Name', 'Buyer Last Name', 'Buyer Email',
  'Buyer Phone', 'Buyer Username', 'Recipient Full Name', 'Recipient First Name',
  'Recipient Last Name', 'Recipient Phone', 'Recipient Company', 'Address Line 1',
  'Address Line 2', 'Address Line 3', 'City', 'State', 'Postal Code', 'Country Code',
  'Item SKU', 'Item Name / Title', 'Item Quantity', 'Item Unit Price', 'Item Weight (oz)',
  'Item Options', 'Item Warehouse Location', 'Item Marketplace ID',
];

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': 'application/json',
  };
}

// CSV-escape a single value: wrap in quotes if it contains comma, quote, or newline.
function csvCell(val) {
  if (val === null || val === undefined) return '';
  const s = String(val);
  if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

// Format a timestamp as M/D/YYYY (ShipStation-friendly).
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}

// Split a full name into first / last (best effort).
function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

// Resolve a single header value from csv_defaults, with a fallback if the
// client doesn't have csv_defaults configured or doesn't override that key.
// Trims the value because csv_defaults is hand-typed at onboarding.
function defaultFor(csvDefaults, header, fallback) {
  if (csvDefaults && Object.prototype.hasOwnProperty.call(csvDefaults, header)) {
    const v = csvDefaults[header];
    if (v !== null && v !== undefined && String(v).trim() !== '') return String(v).trim();
  }
  return fallback;
}

// Build CSV rows for one order. ShipStation expects one row per item;
// order-level fields repeat on each row, item-level fields differ.
function orderToRows(order, clientName, csvDefaults) {
  const items = order.client_order_items || [];
  const { first, last } = splitName(order.recipient_name);
  const orderDate = fmtDate(order.created_at);

  // Fields that don't live in client_orders are injected here from
  // csv_defaults. Fallbacks preserve the pre-csv_defaults behaviour for
  // clients that haven't been onboarded with explicit defaults.
  //   - Custom Field 1 / Order Source: ShipStation routing/billing tags.
  //   - Buyer Email: required so ShipStation can email the tracking link
  //     to the end customer. Since FR-Logistics runs ONE shared ShipStation
  //     account across 7 clients, the "Also send to" BCC there is set to
  //     warehouse@fr-logistics.net (global). The per-client recipient HAS
  //     to ride on the order row itself, not on the account. No fallback
  //     value — if a client hasn't agreed on a Buyer Email at onboarding,
  //     better to leave it blank than to leak someone else's email.
  const customField1 = defaultFor(csvDefaults, 'Custom Field 1', clientName || '');
  const orderSource = defaultFor(csvDefaults, 'Order Source', 'FR-Logistics');
  // Buyer Email (9-dec-2026): a client that agreed a fixed tracking inbox at
  // onboarding (csv_defaults 'Buyer Email', today only MXS → their logistics
  // inbox, which is what they asked to keep) ALWAYS gets it, even if an order
  // carries an end-customer email. Clients without a fixed inbox use the end
  // customer's email when the order has one (Delivery Guard, 23-nov-2026).
  const fixedBuyerEmail = defaultFor(csvDefaults, 'Buyer Email', '');
  const buyerEmail = fixedBuyerEmail ||
    (order.recipient_email ? String(order.recipient_email).trim() : '');

  // Order-level values keyed by header name. Anything not set -> '' .
  const base = {
    'Order #': order.order_number,
    'Order Date': orderDate,
    'Date Paid': '',
    'Order Total': '',
    'Amount Paid': '',
    'Tax': '',
    'Shipping Paid': '',
    'Shipping Service': order.shipping_service || '',
    'Height(in)': '',
    'Length(in)': '',
    'Width(in)': '',
    'Weight(oz)': '',
    'Custom Field 1': customField1,
    'Custom Field 2': '',
    'Custom Field 3': '',
    'Order Source': orderSource,
    'Notes to the Buyer': order.notes_to_buyer || '',
    'Notes from the Buyer': '',
    'Internal Notes': order.internal_notes || '',
    'Gift Message': '',
    'Gift Flag': '',
    'Buyer Full Name': '',
    'Buyer First Name': '',
    'Buyer Last Name': '',
    'Buyer Email': buyerEmail,
    'Buyer Phone': '',
    'Buyer Username': '',
    'Recipient Full Name': order.recipient_name || '',
    'Recipient First Name': first,
    'Recipient Last Name': last,
    'Recipient Phone': order.recipient_phone || '',
    'Recipient Company': '',
    'Address Line 1': order.address_line1 || '',
    'Address Line 2': order.address_line2 || '',
    'Address Line 3': '',
    'City': order.city || '',
    'State': order.state || '',
    'Postal Code': order.postal_code || '',
    'Country Code': order.country_code || '',
  };

  if (items.length === 0) {
    // Order with no items still produces one row (item columns blank).
    return [CSV_HEADERS.map((h) => csvCell(base[h] !== undefined ? base[h] : '')).join(',')];
  }

  return items.map((it) => {
    const row = Object.assign({}, base, {
      'Item SKU': it.item_sku || '',
      'Item Name / Title': it.item_name || '',
      'Item Quantity': it.item_quantity != null ? it.item_quantity : '',
      'Item Unit Price': it.item_unit_price != null ? it.item_unit_price : '',
      'Item Weight (oz)': '',
      'Item Options': '',
      'Item Warehouse Location': '',
      'Item Marketplace ID': '',
    });
    return CSV_HEADERS.map((h) => csvCell(row[h] !== undefined ? row[h] : '')).join(',');
  });
}

async function sbFetch(path, opts = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      ...(opts.headers || {}),
    },
  });
  return res;
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  const headers = corsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  const action = (event.queryStringParameters || {}).action || 'list';

  // ---------- LIST: orders for the warehouse queue ----------
  if (action === 'list' && event.httpMethod === 'GET') {
    const status = (event.queryStringParameters || {}).status || 'pending';
    if (!VALID_STATUSES.includes(status) && status !== 'all' && status !== 'not_in_ss') {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid status filter' }) };
    }
    try {
      // Load all clients once, to resolve client_id -> name.
      const clientsRes = await sbFetch('fr_clients?select=id,name,company');
      if (!clientsRes.ok) {
        const t = await clientsRes.text();
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Clients lookup failed', detail: t }) };
      }
      const clients = await clientsRes.json();
      const clientById = {};
      // Identity rule: company (Company/Brand) is the canonical label;
      // the contact name is only a fallback when company is empty.
      clients.forEach((c) => { clientById[c.id] = (c.company && c.company.trim()) || c.name; });

      let query =
        'client_orders?select=id,client_id,order_number,status,recipient_name,recipient_phone,' +
        'address_line1,address_line2,city,state,postal_code,country_code,shipping_service,' +
        'notes_to_buyer,internal_notes,created_at,exported_at,exported_by,' +
        'ss_state,ss_order_id,ss_order_status,ss_checked_at,ss_alerted_at,requeue_count,' +
        'ss_dismissed_at,ss_dismissed_note,recipient_email,address_check,address_check_note,ss_shipped_at,ss_tracking_number,' +
        'client_order_items(id,item_sku,item_name,item_quantity,item_unit_price,sku_validated)' +
        '&order=created_at.desc';
      if (status === 'not_in_ss') {
        // Exportadas que la verificación NO encontró en ShipStation.
        query += '&status=eq.exported&ss_state=eq.missing';
      } else if (status !== 'all') {
        query += `&status=eq.${status}`;
      }

      const ordersRes = await sbFetch(query);
      if (!ordersRes.ok) {
        const t = await ordersRes.text();
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Orders fetch failed', detail: t }) };
      }
      const orders = await ordersRes.json();
      // Attach client_name to each order.
      orders.forEach((o) => { o.client_name = clientById[o.client_id] || '(unknown client)'; });

      return { statusCode: 200, headers, body: JSON.stringify({ orders }) };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
    }
  }

  // ---------- EXPORT: generate CSV + mark exported ----------
  if (action === 'export' && event.httpMethod === 'POST') {
    let payload;
    try {
      payload = JSON.parse(event.body || '{}');
    } catch {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON body' }) };
    }
    const orderIds = Array.isArray(payload.order_ids) ? payload.order_ids : [];
    const exportedBy = (payload.exported_by || '').trim() || 'warehouse';
    if (orderIds.length === 0) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'No order_ids provided' }) };
    }

    try {
      // Resolve client names AND csv_defaults — same single round trip as
      // before, just selecting one extra column. Anywhere we need the
      // client's agreed fixed values we read csvDefaultsById[id].
      const clientsRes = await sbFetch('fr_clients?select=id,name,company,ss_custom_field_1,csv_defaults');
      if (!clientsRes.ok) {
        const t = await clientsRes.text();
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Clients lookup failed', detail: t }) };
      }
      const clients = await clientsRes.json();
      const clientById = {};
      const csvDefaultsById = {};
      clients.forEach((c) => {
        // Billing matches ShipStation orders on fr_clients.ss_custom_field_1,
        // so that is what has to ride in Custom Field 1 — NOT the contact's
        // personal name. Falling back to `name` tagged orders "Ameer Hamza"
        // while billing looked for "The SalesStart Official", which is how a
        // month of orders went unbilled in September 2026. Same precedence as
        // the rest of the stack: billing tag > company > contact name.
        clientById[c.id] = (c.ss_custom_field_1 && String(c.ss_custom_field_1).trim())
          || (c.company && String(c.company).trim())
          || c.name;
        csvDefaultsById[c.id] = c.csv_defaults || {};
      });

      // Fetch the selected orders with items. Only 'pending' orders are exportable.
      const idList = orderIds.map((id) => `"${id}"`).join(',');
      const ordersRes = await sbFetch(
        'client_orders?select=id,client_id,order_number,status,recipient_name,recipient_phone,' +
        'address_line1,address_line2,city,state,postal_code,country_code,shipping_service,' +
        'notes_to_buyer,internal_notes,created_at,recipient_email,' +
        'client_order_items(id,item_sku,item_name,item_quantity,item_unit_price)' +
        `&id=in.(${idList})`
      );
      if (!ordersRes.ok) {
        const t = await ordersRes.text();
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Orders fetch failed', detail: t }) };
      }
      const orders = await ordersRes.json();
      if (orders.length === 0) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: 'No matching orders found' }) };
      }

      // Guard: only export orders that are still 'pending'. Skip the rest.
      const exportable = orders.filter((o) => o.status === 'pending');
      const skipped = orders.filter((o) => o.status !== 'pending').map((o) => o.order_number);
      if (exportable.length === 0) {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({ error: 'None of the selected orders are pending', skipped }),
        };
      }

      // Build CSV.
      const lines = [CSV_HEADERS.map(csvCell).join(',')];
      exportable.forEach((o) => {
        const rows = orderToRows(o, clientById[o.client_id], csvDefaultsById[o.client_id]);
        rows.forEach((r) => lines.push(r));
      });
      const csv = lines.join('\r\n');

      // Mark exportable orders as 'exported'.
      const nowIso = new Date().toISOString();
      const exportableIds = exportable.map((o) => `"${o.id}"`).join(',');
      const updateRes = await sbFetch(`client_orders?id=in.(${exportableIds})`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ status: 'exported', exported_at: nowIso, exported_by: exportedBy }),
      });
      if (!updateRes.ok) {
        const t = await updateRes.text();
        // CSV was built but the status update failed — surface clearly, do NOT return CSV
        // (returning it would risk a double-export later).
        return {
          statusCode: 502,
          headers,
          body: JSON.stringify({ error: 'Orders could not be marked exported — nothing was exported', detail: t }),
        };
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          csv,
          exported_count: exportable.length,
          exported_order_numbers: exportable.map((o) => o.order_number),
          skipped, // order numbers that were not pending and were left untouched
        }),
      };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
    }
  }

  // ---------- REQUEUE: devolver a 'pending' una orden exportada que NO está en ShipStation ----------
  // Caso de uso: se descargó el CSV, nunca se importó y el archivo se perdió.
  // Guard del lado servidor: SOLO órdenes 'exported' sin ss_order_id. Si la
  // verificación ya la encontró en ShipStation, se rechaza (re-exportarla la
  // duplicaría allá y se despacharía dos veces).
  if (action === 'requeue' && event.httpMethod === 'POST') {
    let payload;
    try {
      payload = JSON.parse(event.body || '{}');
    } catch {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON body' }) };
    }
    const orderIds = Array.isArray(payload.order_ids) ? payload.order_ids : [];
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (orderIds.length === 0 || !orderIds.every((id) => uuidRe.test(String(id)))) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'order_ids must be a non-empty list of UUIDs' }) };
    }
    try {
      const idList = orderIds.map((id) => `"${id}"`).join(',');
      const r = await sbFetch(
        `client_orders?select=id,order_number,status,ss_state,ss_order_id,requeue_count&id=in.(${idList})`
      );
      if (!r.ok) {
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Orders fetch failed', detail: await r.text() }) };
      }
      const orders = await r.json();
      const eligible = orders.filter((o) => o.status === 'exported' && o.ss_order_id == null);
      const rejected = orders
        .filter((o) => !eligible.includes(o))
        .map((o) => ({
          order_number: o.order_number,
          reason: o.ss_order_id != null ? 'ALREADY_IN_SHIPSTATION' : `STATUS_${String(o.status).toUpperCase()}`,
        }));
      if (eligible.length === 0) {
        return { statusCode: 409, headers, body: JSON.stringify({ error: 'None of the selected orders can be returned to pending', rejected }) };
      }
      const nowIso = new Date().toISOString();
      // Una fila a la vez para incrementar requeue_count de cada una.
      for (const o of eligible) {
        const u = await sbFetch(`client_orders?id=eq.${o.id}&status=eq.exported&ss_order_id=is.null`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({
            status: 'pending',
            exported_at: null,
            exported_by: null,
            ss_state: null,
            ss_checked_at: null,
            ss_alerted_at: null,
            ss_dismissed_at: null,
            ss_dismissed_note: null,
            requeued_at: nowIso,
            requeue_count: (o.requeue_count || 0) + 1,
          }),
        });
        if (!u.ok) {
          return { statusCode: 502, headers, body: JSON.stringify({ error: `Could not requeue ${o.order_number}`, detail: await u.text() }) };
        }
      }
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          requeued_count: eligible.length,
          requeued_order_numbers: eligible.map((o) => o.order_number),
          rejected,
        }),
      };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
    }
  }

  // ---------- DISMISS: dar por resuelta una orden exportada que NO está en ShipStation ----------
  // Caso real (7-oct-2026): "114-2186745-4827468 Anna" se recreó como "…Anna-1",
  // que sí se despachó; la original nunca va a aparecer en ShipStation.
  // Exige una nota (queda en ss_dismissed_note); la orden deja de verificarse
  // y de alertar. Solo órdenes 'exported' sin ss_order_id.
  if (action === 'dismiss' && event.httpMethod === 'POST') {
    let payload;
    try {
      payload = JSON.parse(event.body || '{}');
    } catch {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON body' }) };
    }
    const orderIds = Array.isArray(payload.order_ids) ? payload.order_ids : [];
    const note = String(payload.note || '').trim().slice(0, 500);
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (orderIds.length === 0 || !orderIds.every((id) => uuidRe.test(String(id)))) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'order_ids must be a non-empty list of UUIDs' }) };
    }
    if (note.length < 5) {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'A reason is required (e.g. "Replaced by order X, already shipped")' }) };
    }
    try {
      const idList = orderIds.map((id) => `"${id}"`).join(',');
      const u = await sbFetch(
        `client_orders?id=in.(${idList})&status=eq.exported&ss_order_id=is.null&select=order_number`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ ss_state: 'dismissed', ss_dismissed_at: new Date().toISOString(), ss_dismissed_note: note }),
        }
      );
      if (!u.ok) {
        return { statusCode: 502, headers, body: JSON.stringify({ error: 'Could not mark orders as resolved', detail: await u.text() }) };
      }
      const done = await u.json();
      return {
        statusCode: done.length ? 200 : 409,
        headers,
        body: JSON.stringify({
          dismissed_count: done.length,
          dismissed_order_numbers: done.map((o) => o.order_number),
          error: done.length ? undefined : 'None of the selected orders can be marked resolved (already in ShipStation or not exported)',
        }),
      };
    } catch (err) {
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
    }
  }

  return { statusCode: 400, headers, body: JSON.stringify({ error: 'Unknown action or method' }) };
};
