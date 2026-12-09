// netlify/functions/portal-orders-bulk-create.js
// FR-Logistics Client Portal — Fase 1, Bulk CSV Upload
//
// Accepts CSV rows in ShipStation export format (47-column standard) and
// creates orders in the client_orders / client_order_items tables.
//
// Why ShipStation format: every 3PL client (MXS, Milano, etc.) already
// exports from ShipStation in this exact column layout, and so does our
// own warehouse-orders.js when generating the file we re-import to
// ShipStation later. Using the same format end-to-end removes friction
// (no template re-typing for the client) and keeps a single canonical
// shape across the system.
//
// CSV defaults per client (added June 2026):
//   fr_clients.csv_defaults is a JSONB of agreed fixed values keyed by
//   ShipStation header name. We apply them to EVERY row right after mapping
//   and BEFORE validation, so:
//     (a) the client can't accidentally clear "Shipping Service" or
//         "Notes to the Buyer" by leaving them blank — they get the
//         contract values regardless;
//     (b) for fields that DO persist in client_orders (Shipping Service,
//         Notes to the Buyer), the agreed value lands in the DB and flows
//         to the ShipStation export.
//   Fields that DON'T persist in client_orders (Custom Field 1, Order
//   Source) are still listed in csv_defaults — they are injected at export
//   time by portal-warehouse-orders.js. We leave them in the row here so
//   the validation summary the client sees stays consistent with the
//   template.
//
// Delivery Guard (23-nov-2026):
//   * "Buyer Email" (or "Recipient Email") is now stored as
//     client_orders.recipient_email — the END CUSTOMER's email. At export it
//     replaces the csv_defaults Buyer Email, so ShipStation's customer
//     notifications (shipped / out for delivery / delivered, with the tracking
//     link where the customer can sign digitally or change the delivery) reach
//     the person who bought, not the client's logistics inbox. A value equal to
//     the client's csv_defaults Buyer Email is treated as "not given".
//   * Address Line 2 placeholders ("N/A", "House", "-", "None"…) are removed:
//     carriers read them as a unit number and flag the address.
//
// Body: { portal_user: "email", rows: [ { "Order #": "...", "Recipient Full Name": "...", ... } ] }
//
// Rows with the same "Order #" are merged into a single order with
// multiple items, just like ShipStation imports.

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const MAX_ROWS = 500;

// ---------------------------------------------------------------------------
// Internal "View as client" — WRITES (August 2026)
// ---------------------------------------------------------------------------
// The portal's read functions accept ?as_client=<fr_clients.id> so the
// warehouse account can look at the portal exactly as a client sees it.
// Writes used to refuse that parameter outright, which meant the internal
// account could not upload a CSV or key an order on a client's behalf: the
// lookup fell back to fr_clients.portal_user = warehouse@... , matched
// nothing, and returned "No client linked to this portal user".
//
// Writes now accept as_client, under stricter rules than reads:
//   * ONLY the admin email may pass it. Anybody else who sends the parameter
//     gets a flat 403 — a real client never has a reason to send it, so its
//     presence is a tamper signal, not something to silently ignore.
//   * The value must be a well-formed UUID; anything else is rejected before
//     it reaches PostgREST.
//   * The admin account with NO as_client is a hard 400 with a message that
//     says what to do, instead of the misleading "no client linked" 404.
//   * Every row written this way is stamped in internal_notes with the
//     operator and timestamp, so a misfiled order can be traced later. This
//     is the audit trail that replaces the old blanket ban (see the six WS4B
//     orders filed under the wrong client in August 2026).
const PORTAL_ADMIN_EMAIL = String(process.env.PORTAL_ADMIN_EMAIL || 'warehouse@fr-logistics.net')
  .trim()
  .toLowerCase();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPortalAdmin(portalUser) {
  return String(portalUser || '').trim().toLowerCase() === PORTAL_ADMIN_EMAIL;
}

// Decide which fr_clients row this write belongs to.
// Returns { error, status } on refusal, or { filter, onBehalf } on success.
// `filter` is the PostgREST predicate; `onBehalf` is true when the internal
// account is writing for somebody else and the row needs an audit stamp.
function resolveClientTarget(portalUser, asClient) {
  const admin = isPortalAdmin(portalUser);
  const raw = asClient === undefined || asClient === null ? '' : String(asClient).trim();

  if (raw === '') {
    if (admin) {
      return {
        status: 400,
        error: 'Internal view: pick a client in the "Viewing as" selector before submitting. ' +
               'The warehouse account is not a client itself, so an order has to be filed under one.',
      };
    }
    return { filter: `portal_user=eq.${encodeURIComponent(portalUser)}`, onBehalf: false };
  }

  if (!admin) {
    return { status: 403, error: 'Not allowed to submit on behalf of another client' };
  }
  if (!UUID_RE.test(raw)) {
    return { status: 400, error: 'Invalid as_client' };
  }
  return { filter: `id=eq.${raw}`, onBehalf: true };
}

// Text dropped into client_orders.internal_notes for on-behalf writes.
function onBehalfStamp(portalUser) {
  return `Created from the internal view by ${portalUser} on ${new Date().toISOString()}`;
}

// ShipStation header → internal DB column. Only the fields the portal cares
// about; the other 32 ShipStation columns (Order Total, Buyer info, weights,
// etc.) are ignored silently so the CSV can be uploaded as-is.
const HEADER_MAP = {
  'Order #': 'order_number',
  'Recipient Full Name': 'recipient_name',
  'Recipient Phone': 'recipient_phone',
  'Address Line 1': 'address_line1',
  'Address Line 2': 'address_line2',
  'City': 'city',
  'State': 'state',
  'Postal Code': 'postal_code',
  'Country Code': 'country_code',
  'Shipping Service': 'shipping_service',
  'Notes to the Buyer': 'notes_to_buyer',
  'Buyer Email': 'recipient_email',
  'Recipient Email': 'recipient_email',
  'Item SKU': 'item_sku',
  'Item Name / Title': 'item_name',
  'Item Quantity': 'item_quantity',
  'Item Unit Price': 'item_unit_price',
};

// Headers from csv_defaults that map to fields we actually persist in
// client_orders. The OTHERS in csv_defaults (Custom Field 1, Order Source)
// are intentionally NOT in HEADER_MAP — they're injected at export time by
// portal-warehouse-orders.js. We track them here so we know which keys are
// safe to push into the mapped row before validation.
const PERSISTED_DEFAULT_HEADERS = ['Shipping Service', 'Notes to the Buyer'];

// Required ShipStation headers — what we surface in error messages so the
// client recognises the column names from their own export.
const REQUIRED_SHIPSTATION_FIELDS = [
  'Order #',
  'Recipient Full Name',
  'Address Line 1',
  'City',
  'State',
  'Postal Code',
  'Country Code',
  'Item SKU',
  'Item Quantity',
];

// Mirror of REQUIRED_SHIPSTATION_FIELDS in DB names, used after mapping.
const REQUIRED_INTERNAL_FIELDS = REQUIRED_SHIPSTATION_FIELDS.map((h) => HEADER_MAP[h]);

// Order-level fields (apply to the whole order, not the item). The first row
// of a given order_number wins; subsequent rows for the same order_number
// are only used for their item_* fields.
const ORDER_FIELDS = [
  'recipient_name',
  'recipient_phone',
  'address_line1',
  'address_line2',
  'city',
  'state',
  'postal_code',
  'country_code',
  'shipping_service',
  'notes_to_buyer',
  'recipient_email',
];

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;
// Address Line 2 values that are not a real unit (see Delivery Guard note).
const LINE2_PLACEHOLDER_RE = /^\s*(n\/?a|none|null|house|home|no|nil|-+|\.+|0|#)\s*$/i;

// USA-only country normalisation per project decision (May 2026). When other
// countries become relevant, extend this map. Anything not recognised that's
// already 2 letters is passed through verbatim; anything else falls to
// validation as "country_code must be 2 letters".
const COUNTRY_NORMALISE = {
  'united states': 'US',
  'united states of america': 'US',
  'usa': 'US',
  'us': 'US',
};

function normaliseCountry(value) {
  if (value === undefined || value === null) return value;
  const trimmed = String(value).trim();
  if (trimmed === '') return trimmed;
  const lower = trimmed.toLowerCase();
  if (COUNTRY_NORMALISE[lower]) return COUNTRY_NORMALISE[lower];
  // Already a 2-letter code: leave as uppercase.
  if (trimmed.length === 2) return trimmed.toUpperCase();
  return trimmed; // fall through, validateRow will flag it
}

// Map a ShipStation-format row to internal field names. Unknown headers are
// dropped. If the row already uses internal field names (legacy template),
// they pass through unchanged so backward-compat is preserved.
function mapRow(rawRow) {
  const out = {};
  for (const key of Object.keys(rawRow)) {
    const internalKey = HEADER_MAP[key] || key; // unknown ShipStation → drop later
    // Only keep keys that match either a header we know about or an
    // internal field name (legacy). Avoid bringing in irrelevant junk.
    if (HEADER_MAP[key] || REQUIRED_INTERNAL_FIELDS.includes(key) || ORDER_FIELDS.includes(key) || key === 'item_sku' || key === 'item_name' || key === 'item_quantity' || key === 'item_unit_price' || key === 'order_number') {
      // Buyer Email and Recipient Email both feed recipient_email: an empty
      // one must not wipe the other.
      if (internalKey === 'recipient_email' && String(rawRow[key] == null ? '' : rawRow[key]).trim() === '' && out.recipient_email) continue;
      out[internalKey] = rawRow[key];
    }
  }
  if (out.country_code !== undefined) out.country_code = normaliseCountry(out.country_code);
  if (out.address_line2 !== undefined && out.address_line2 !== null && LINE2_PLACEHOLDER_RE.test(String(out.address_line2))) {
    out.address_line2 = '';
  }
  if (out.recipient_email !== undefined && out.recipient_email !== null) {
    out.recipient_email = String(out.recipient_email).trim().toLowerCase();
  }
  return out;
}

// Force the agreed per-client defaults onto a mapped row. Runs AFTER mapRow,
// BEFORE validateRow. Overrides whatever the client put in the CSV — that's
// the whole point: "fixed values" means fixed, not "suggested". Returns the
// same row (mutated) for caller convenience.
//
// csvDefaults is the raw fr_clients.csv_defaults JSONB; its keys are
// ShipStation headers. We only act on the keys whose internal DB column we
// actually persist (PERSISTED_DEFAULT_HEADERS). Custom Field 1 / Order
// Source are no-ops here on purpose — they live in csv_defaults so the
// frontend template can pre-fill them and so the warehouse export can read
// them at export time, but they never land in client_orders.
function applyDefaults(mappedRow, csvDefaults) {
  if (!csvDefaults || typeof csvDefaults !== 'object') return mappedRow;
  // The template pre-fills the client's own Buyer Email; that is not the end
  // customer, so it is not stored (the export falls back to it anyway).
  const defBuyer = String(csvDefaults['Buyer Email'] || '').trim().toLowerCase();
  if (defBuyer && mappedRow.recipient_email === defBuyer) mappedRow.recipient_email = '';
  for (const header of PERSISTED_DEFAULT_HEADERS) {
    const value = csvDefaults[header];
    if (value === undefined || value === null || String(value).trim() === '') continue;
    const dbCol = HEADER_MAP[header];
    if (!dbCol) continue; // defensive — would only happen if PERSISTED_DEFAULT_HEADERS got out of sync
    mappedRow[dbCol] = String(value);
  }
  return mappedRow;
}

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json',
  };
}

// Validate a single mapped row. Returns null if valid, or
// { row_index, order_number, errors }.
function validateRow(row, rowIndex) {
  const errors = [];

  for (const f of REQUIRED_INTERNAL_FIELDS) {
    if (row[f] === undefined || row[f] === null || String(row[f]).trim() === '') {
      // Surface the ShipStation column name so the client recognises it.
      const ssHeader = Object.keys(HEADER_MAP).find((k) => HEADER_MAP[k] === f) || f;
      errors.push(`Missing required field: ${ssHeader}`);
    }
  }

  if (row.country_code && String(row.country_code).trim().length !== 2) {
    errors.push('Country Code must be 2 letters (ISO Alpha-2, e.g. US, CA, MX)');
  }

  if (row.item_quantity !== undefined && row.item_quantity !== null && String(row.item_quantity).trim() !== '') {
    const qty = parseInt(row.item_quantity, 10);
    if (!Number.isInteger(qty) || qty < 1) {
      errors.push('Item Quantity must be an integer >= 1');
    }
  }

  if (row.item_unit_price !== undefined && row.item_unit_price !== null && String(row.item_unit_price).trim() !== '') {
    const price = parseFloat(row.item_unit_price);
    if (Number.isNaN(price) || price < 0) {
      errors.push('Item Unit Price must be a non-negative number');
    }
  }

  if (row.recipient_email && !EMAIL_RE.test(String(row.recipient_email))) {
    errors.push('Buyer Email is not a valid email address (leave it blank if you do not have it)');
  }

  if (row.order_number && String(row.order_number).length > 100) {
    errors.push('Order # too long (max 100 chars)');
  }

  if (errors.length === 0) return null;
  return { row_index: rowIndex, order_number: row.order_number || null, errors };
}

// Group valid rows by order_number into orders with items.
function groupRows(validRows) {
  const byOrder = {};
  const orderSequence = []; // preserve first-seen order

  for (const r of validRows) {
    const num = String(r.row.order_number).trim();
    if (!byOrder[num]) {
      const order = {};
      for (const f of ORDER_FIELDS) {
        const v = r.row[f];
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          order[f] = String(v).trim();
        }
      }
      byOrder[num] = {
        order_number: num,
        order,
        items: [],
        row_indices: [],
      };
      orderSequence.push(num);
    }
    byOrder[num].row_indices.push(r.row_index);
    const item = {
      item_sku: String(r.row.item_sku).trim(),
      item_quantity: parseInt(r.row.item_quantity, 10),
    };
    if (r.row.item_name && String(r.row.item_name).trim() !== '') {
      item.item_name = String(r.row.item_name).trim();
    }
    if (r.row.item_unit_price !== undefined && r.row.item_unit_price !== null && String(r.row.item_unit_price).trim() !== '') {
      const price = parseFloat(r.row.item_unit_price);
      if (!Number.isNaN(price)) item.item_unit_price = price;
    }
    byOrder[num].items.push(item);
  }

  return orderSequence.map((num) => byOrder[num]);
}

// Alphabetic head of an order number: "WS4B235611" → "WS", "MBL-1099" → "MBL",
// "#1099" → "". Short or numeric-only heads carry no signal.
function orderPrefix(num) {
  const m = String(num || '').trim().toUpperCase().match(/^[A-Z][A-Z0-9_-]*?(?=\d|$)/);
  const p = m ? m[0].replace(/[-_]+$/, '') : '';
  return p.length >= 2 ? p : '';
}

// Returns null when the batch is consistent with the selected client, or
// { suspected_id, suspected_label, evidence[] } when it clearly belongs to
// somebody else. "Clearly" = the other client has evidence AND the selected
// client has none; mixed signals never block (a new client, a new SKU, or a
// first upload has no history and must go through).
async function detectClientMismatch(selectedId, validRows) {
  const votes = new Map();      // client_id → { score, evidence: [] }
  let selectedHits = 0;
  const vote = (id, n, line) => {
    if (!id) return;
    if (id === selectedId) { selectedHits += n; return; }
    const v = votes.get(id) || { score: 0, evidence: [] };
    v.score += n; v.evidence.push(line); votes.set(id, v);
  };

  // (a) order-number prefixes seen before, last 180 days
  const prefixes = Array.from(new Set(validRows.map((r) => orderPrefix(r.row.order_number)).filter(Boolean)));
  const since = new Date(Date.now() - 180 * 86400000).toISOString();
  for (const p of prefixes.slice(0, 5)) {
    const res = await sbFetch(
      `client_orders?order_number=ilike.${encodeURIComponent(p + '*')}&created_at=gte.${since}` +
      `&select=client_id&limit=1000`
    );
    if (!res.ok) continue;
    const counts = {};
    for (const r of await res.json()) counts[r.client_id] = (counts[r.client_id] || 0) + 1;
    for (const [id, n] of Object.entries(counts)) {
      if (n >= 3) vote(id, n, `order numbers starting with "${p}" were filed under them ${n} times`);
    }
  }

  // (b) SKUs with a known owner in wh_sku_clients
  const skus = Array.from(new Set(validRows.map((r) => String(r.row.item_sku || '').trim()).filter(Boolean))).slice(0, 100);
  if (skus.length) {
    const list = skus.map((s) => `"${s.replace(/"/g, '\\"')}"`).join(',');
    const res = await sbFetch(`wh_sku_clients?sku=in.(${encodeURIComponent(list)})&client_id=not.is.null&select=sku,client_id`);
    if (res.ok) {
      const bySku = {};
      for (const r of await res.json()) (bySku[r.sku] = bySku[r.sku] || new Set()).add(r.client_id);
      const owned = {};
      for (const [sku, ids] of Object.entries(bySku)) {
        if (ids.has(selectedId)) { selectedHits++; continue; }
        for (const id of ids) (owned[id] = owned[id] || []).push(sku);
      }
      for (const [id, list2] of Object.entries(owned)) {
        vote(id, list2.length * 5, `SKU${list2.length > 1 ? 's' : ''} ${list2.slice(0, 4).join(', ')}${list2.length > 4 ? '…' : ''} belong${list2.length > 1 ? '' : 's'} to them`);
      }
    }
  }

  if (selectedHits > 0 || votes.size === 0) return null;
  const [bestId, best] = Array.from(votes.entries()).sort((a, b) => b[1].score - a[1].score)[0];
  const cRes = await sbFetch(`fr_clients?id=eq.${bestId}&select=company,name,client_code`);
  const c = cRes.ok ? ((await cRes.json())[0] || {}) : {};
  return {
    suspected_id: bestId,
    suspected_label: c.company || c.name || c.client_code || bestId,
    evidence: best.evidence,
  };
}

async function sbFetch(path, opts = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      ...(opts.headers || {}),
    },
  });
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  const headers = corsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  }

  const portalUser = payload.portal_user;
  if (!portalUser) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Missing portal_user' }) };
  }

  const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
  if (rawRows.length === 0) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'No rows provided' }) };
  }
  if (rawRows.length > MAX_ROWS) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: `Too many rows (max ${MAX_ROWS})` }) };
  }

  try {
    // 1. Resolve the target client — either the one linked to portal_user, or
    //    the one the internal account is explicitly filing for (as_client).
    //    csv_defaults comes back in the same round trip so we can apply them
    //    to every row before validation.
    const target = resolveClientTarget(portalUser, payload.as_client);
    if (target.error) {
      return { statusCode: target.status, headers, body: JSON.stringify({ error: target.error }) };
    }
    const clientRes = await sbFetch(
      `fr_clients?${target.filter}&select=id,name,company,csv_defaults`
    );
    if (!clientRes.ok) {
      const t = await clientRes.text();
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Client lookup failed', detail: t }) };
    }
    const clients = await clientRes.json();
    if (!clients.length) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          error: target.onBehalf
            ? 'The selected client no longer exists'
            : 'No client linked to this portal user',
        }),
      };
    }
    const client = clients[0];
    const clientLabel = client.company || client.name || client.id;
    const csvDefaults = client.csv_defaults || {};

    // 2. Map ShipStation headers → internal field names, then force the
    //    per-client defaults. Order matters: map first so the defaults land
    //    on the internal column names, then defaults overwrite whatever the
    //    client may have typed for those fields.
    const rows = rawRows.map((rawRow) => applyDefaults(mapRow(rawRow), csvDefaults));

    // 3. Validate every row. Build valid list + row_errors list.
    const validRows = [];
    const rowErrors = [];
    rows.forEach((row, i) => {
      const err = validateRow(row, i + 1); // 1-indexed for user-facing messages
      if (err) rowErrors.push(err);
      else validRows.push({ row, row_index: i + 1 });
    });

    // 4. Check for duplicate order_numbers across THIS client (existing in DB).
    if (validRows.length > 0) {
      const numbersInBatch = Array.from(new Set(validRows.map((r) => String(r.row.order_number).trim())));
      const numList = numbersInBatch.map((n) => `"${n.replace(/"/g, '\\"')}"`).join(',');
      const dupRes = await sbFetch(
        `client_orders?client_id=eq.${client.id}&order_number=in.(${numList})&select=order_number`
      );
      if (dupRes.ok) {
        const dupRows = await dupRes.json();
        const dupSet = new Set(dupRows.map((d) => d.order_number));
        if (dupSet.size > 0) {
          const stillValid = [];
          for (const r of validRows) {
            const num = String(r.row.order_number).trim();
            if (dupSet.has(num)) {
              rowErrors.push({
                row_index: r.row_index,
                order_number: num,
                errors: [`Order # already exists for this client`],
              });
            } else {
              stillValid.push(r);
            }
          }
          validRows.length = 0;
          validRows.push(...stillValid);
        }
      }
    }

    if (validRows.length === 0) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          created_count: 0,
          created_orders: [],
          row_errors: rowErrors,
          message: 'No valid rows to submit',
        }),
      };
    }

    // 4b. CLIENT-MISMATCH GUARD (9-dec-2026). The confirm dialog of August
    //     makes the operator READ the target client, but nothing checked the
    //     CONTENT. When the internal account files for somebody else, look at
    //     what the batch actually is: order-number prefixes this or another
    //     client has used before, and SKUs that belong to a client in
    //     wh_sku_clients. If the evidence points to another client and none
    //     to the selected one, stop with 409 CLIENT_MISMATCH; the portal asks
    //     again naming both clients and only resends with confirm_mismatch.
    if (target.onBehalf && payload.confirm_mismatch !== true) {
      const mismatch = await detectClientMismatch(client.id, validRows).catch((e) => {
        console.warn('[bulk-create] mismatch check skipped:', e.message);
        return null;
      });
      if (mismatch) {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            error: `These orders look like ${mismatch.suspected_label}'s, not ${clientLabel}'s.`,
            code: 'CLIENT_MISMATCH',
            selected: { id: client.id, label: clientLabel },
            suspected: { id: mismatch.suspected_id, label: mismatch.suspected_label },
            evidence: mismatch.evidence,
          }),
        };
      }
    }

    // 5. Group valid rows into orders by order_number.
    const orders = groupRows(validRows);

    // 6. Insert orders one by one, then items.
    const created = [];
    const failed = [];
    for (const grp of orders) {
      const orderRow = Object.assign(
        { client_id: client.id, order_number: grp.order_number, status: 'pending' },
        grp.order
      );
      // Audit stamp: who filed this, for whom, when. Only on internal writes.
      if (target.onBehalf) {
        orderRow.internal_notes = onBehalfStamp(portalUser) +
          (payload.confirm_mismatch === true ? ' — operator overrode a CLIENT_MISMATCH warning' : '');
      }

      const insertRes = await sbFetch('client_orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(orderRow),
      });
      if (!insertRes.ok) {
        const detail = await insertRes.text();
        failed.push({
          order_number: grp.order_number,
          row_indices: grp.row_indices,
          error: `Order insert failed: ${detail.slice(0, 200)}`,
        });
        continue;
      }
      const inserted = await insertRes.json();
      const newOrder = inserted[0];

      const itemRows = grp.items.map((it) => Object.assign(
        { order_id: newOrder.id, sku_validated: false },
        it
      ));
      const itemsRes = await sbFetch('client_order_items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(itemRows),
      });
      if (!itemsRes.ok) {
        const detail = await itemsRes.text();
        failed.push({
          order_number: grp.order_number,
          row_indices: grp.row_indices,
          error: `Order created but items insert failed: ${detail.slice(0, 200)}`,
        });
        continue;
      }
      created.push({
        order_number: newOrder.order_number,
        order_id: newOrder.id,
        item_count: grp.items.length,
        row_indices: grp.row_indices,
      });
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        created_count: created.length,
        created_orders: created,
        failed_orders: failed,
        row_errors: rowErrors,
        total_rows_received: rawRows.length,
        // Echoed back so the UI can confirm out loud WHICH client the rows
        // landed under — the cheapest guard against a misfiled batch.
        client: { id: client.id, label: clientLabel },
        on_behalf: !!target.onBehalf,
      }),
    };
  } catch (err) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Server error', detail: String(err) }) };
  }
};
