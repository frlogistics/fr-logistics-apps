// netlify/functions/frm-rma.js
// RMA inspection — backend for rma.html (FR Mobile tile "RMA").
//
// Until 15-dic-2026 an RMA package was received and scanned onto the client's
// returns pallet as a whole package, with no verdict anywhere. This adds the
// inspection step between the two, per UNIT:
//
//   OK + SKU in the client's inventory -> back into a bin; +qty in SkuVault
//                                         (inventory/addItem, automatic)
//   OK + no SKU / no inventory service -> RMA pallet, marked OK (ok_no_sku)
//   Not OK (reason + photo)            -> RMA pallet of the SAME client
//   Empty box                          -> recorded with photos, nothing placed
//
// Decisions by Jose (15-dic-2026, on the three recommended defaults):
// OK-without-SKU goes to the pallet marked OK; opened-but-complete is RMA with
// its own reason; the SkuVault +1 is automatic when the bin is scanned, with a
// switch (wh_rma_config.sv_push_enabled) to stop it without a deploy.
//
// ── RULES THIS FILE PROTECTS ──────────────────────────────────────────────
//  1. ADD, never SET. addItem adds to a bin; setItemQuantities (Stock Count)
//     would overwrite it from a 2-hour-old mirror and undo recent picks.
//  2. One push per unit, ever. The item row is the claim: it is written with
//     sv_status='sending' BEFORE the call, and a retry only takes rows in
//     'pending' or 'failed'. A row left in 'sending' (timeout, crash) means
//     "unknown — check SkuVault", and the handheld never retries it.
//  3. A pallet only takes packages of its own client, and a package lives on
//     one pallet (decided on the normalised tracking, so the raw GS1 scan and
//     the clean number are the same package).
//  4. Not OK needs a photo of the problem; closing needs the package photos.
//     Those photos are the client's evidence with Amazon.
//
// GET  ?action=home                                  open inspections, today's closed, SkuVault attention
// GET  ?action=lookup&tracking=                      package + client + slip + inspection + open pallets
// GET  ?action=resolve_sku&code=&client_id=          scanned barcode -> merchant SKU (+ owner, bins)
// POST {action:'open', tracking, operator}
// POST {action:'photo', inspection_id, kind:'package'|'slip'|'item', data_url, operator}
// POST {action:'add_item', inspection_id, line_uid, verdict, reason?, note?, sku?, code_scanned?,
//       sku_source?, title?, qty, location_code? | pallet_id?, photo_urls?, matches_slip?, operator}
// POST {action:'void_item', item_id, operator}
// POST {action:'retry_push', item_id | all:true, operator}
// POST {action:'close' | 'reopen' | 'void_inspection', inspection_id, operator}
// POST {action:'create_pallet', inspection_id, operator}
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_KEY, SKUVAULT_TENANT_TOKEN ("tenant|user"
// or tenant alone + SKUVAULT_USER_TOKEN), SKUVAULT_WAREHOUSE_ID (optional).
// All already exist — no new env vars.

const ALLOWED_ORIGINS = [
  'https://apps.fr-logistics.net',
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
];

const BUCKET = 'shipment-photos';
const SV_API = 'https://app.skuvault.com/api';
const SV_TIMEOUT_MS = 8000;          // Netlify cuts sync functions at 10 s
const MAX_PHOTO_BYTES = 4.5 * 1024 * 1024;

const REASON_LABELS = {
  packaging_damaged: 'Packaging damaged',
  product_damaged:   'Product damaged',
  used:              'Used',
  opened_complete:   'Opened - complete',
  incomplete:        'Incomplete / missing parts',
  wrong_item:        'Wrong item',
  other:             'Other',
  empty_box:         'Empty box',
  ok_no_sku:         'OK - not stocked here',
};
const RMA_REASONS = new Set(['packaging_damaged', 'product_damaged', 'used', 'opened_complete',
                             'incomplete', 'wrong_item', 'other']);

// ── pure helpers (exported for tests) ───────────────────────────────────────

// Same normalisation as frm-lookup.js / portal-inbound.js and the SQL
// fr_norm_tracking(): raw GS1 USPS -> 22 digits, 1Z/TBA uppercased.
function normalizeTracking(raw) {
  const t = String(raw || '').replace(/[\s()\u001d\u001e-]/g, '').toUpperCase();
  if (!t) return '';
  const routed = t.match(/^420(?:\d{5}|\d{9})(9[2-5]\d{20})$/);
  if (routed) return routed[1];
  if (/^96\d{32}$/.test(t)) return t.slice(-12);
  return t;
}

// The pallet id printed on the label (and encoded in its QR). Accepts the code
// alone or inside any longer scanned text.
function cleanPalletId(v) {
  const m = String(v || '').toUpperCase().match(/FRP-\d{8}-\d{6}-[A-Z0-9]{4}/);
  return m ? m[0] : null;
}

function genPalletId(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const rnd = Math.random().toString(16).slice(2, 6).toUpperCase().padEnd(4, '0');
  return `FRP-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
       + `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${rnd}`;
}

const normText = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Mirror of SQL fr_rma_pallet_matches(). Handheld pallets carry only the
// client TEXT ("MXS_OVER · MXS Overseas Ltd" or the company alone).
function palletBelongsTo(pallet, client) {
  if (!pallet || !client) return false;
  if (pallet.client_id) return pallet.client_id === client.client_id;
  if (String(pallet.client_code || '').trim()) {
    return String(pallet.client_code).trim().toUpperCase() === String(client.client_code || '').trim().toUpperCase();
  }
  const hay = normText(pallet.client);
  const code = normText(client.client_code);
  const company = normText(client.company || client.client);
  return (code.length >= 4 && hay.includes(code)) || (company.length >= 4 && hay.includes(company));
}

const cleanLineUid = (v) => (/^[A-Za-z0-9_-]{6,64}$/.test(String(v || '')) ? String(v) : null);
const cleanLocation = (v) => {
  const s = String(v || '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9 _-]{1,23}$/.test(s) ? s : null;
};
const cleanCode = (v) => {
  const s = String(v || '').replace(/[\u0000-\u001f]/g, '').trim();
  return s && s.length <= 80 ? s : null;
};
const sameCode = (a, b) => {
  const n = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();
  return !!n(a) && n(a) === n(b);
};

// Decide where a unit goes from what the handheld sent. Returns
// { ok:true, destination, reason } or { ok:false, error, message }.
function classifyLine(b, ctx = {}) {
  const verdict = String(b.verdict || '');
  const reason = b.reason ? String(b.reason) : null;
  if (verdict === 'ok') {
    if (reason === 'ok_no_sku' || !b.sku || ctx.noInventoryService) {
      if (!cleanPalletId(b.pallet_id)) {
        return { ok: false, error: 'PALLET_REQUIRED',
                 message: 'This unit is OK but cannot be stocked here — scan the RMA pallet.' };
      }
      return { ok: true, destination: 'pallet', reason: 'ok_no_sku' };
    }
    if (!cleanLocation(b.location_code)) {
      return { ok: false, error: 'LOCATION_REQUIRED', message: 'Scan the bin where you put it.' };
    }
    return { ok: true, destination: 'inventory', reason: null };
  }
  if (verdict === 'rma') {
    if (reason === 'empty_box') return { ok: true, destination: 'none', reason: 'empty_box' };
    if (!RMA_REASONS.has(reason)) {
      return { ok: false, error: 'REASON_REQUIRED', message: 'Pick why it is not OK.' };
    }
    if (reason === 'other' && !String(b.note || '').trim()) {
      return { ok: false, error: 'NOTE_REQUIRED', message: '"Other" needs a short note.' };
    }
    if (!cleanPalletId(b.pallet_id)) {
      return { ok: false, error: 'PALLET_REQUIRED', message: 'Scan the RMA pallet.' };
    }
    return { ok: true, destination: 'pallet', reason };
  }
  return { ok: false, error: 'VERDICT_REQUIRED', message: 'OK or Not OK?' };
}

// What the pallet line says about this package — the client reads it in the
// pallet CSV, so it names the units and why each one is there.
function pkgNote(items) {
  const parts = (items || [])
    .filter((i) => !i.voided_at && i.destination === 'pallet')
    .map((i) => `${i.sku || i.code_scanned || 'item'} x${i.qty} ${REASON_LABELS[i.reason] || i.reason || ''}`.trim());
  return ('RMA: ' + parts.join('; ')).slice(0, 200);
}

function svTokens(env = process.env) {
  const t = env.SKUVAULT_TENANT_TOKEN || '';
  if (t.includes('|')) {
    const [TenantToken, UserToken] = t.split('|');
    return { TenantToken, UserToken };
  }
  return { TenantToken: t, UserToken: env.SKUVAULT_USER_TOKEN || '' };
}

// addItem answers {"AddItemStatus":"Success"} when it worked.
function svAccepted(res) {
  if (!res || !res.ok) return false;
  const b = res.body || {};
  if (b.AddItemStatus !== undefined) return String(b.AddItemStatus) === 'Success';
  const errs = b.Errors || b.errors;
  if (Array.isArray(errs) && errs.filter(Boolean).length) return false;
  const st = String(b.Status || b.status || '');
  return !/err|fail|invalid/i.test(st);
}

function svErrorText(res) {
  if (!res) return 'no response';
  const b = res.body || {};
  const errs = b.Errors || b.errors;
  if (Array.isArray(errs) && errs.length) {
    return errs.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('; ').slice(0, 400);
  }
  if (b.AddItemStatus) return `SkuVault: ${b.AddItemStatus}`;
  if (b.Status || b.status) return `http ${res.status} · ${b.Status || b.status}`;
  return `http ${res.status}${b.raw ? ' · ' + String(b.raw).slice(0, 200) : ''}`;
}

const svNote = (insp) =>
  `FR RMA ${normalizeTracking(insp.tracking) || insp.tracking}${insp.ra_number ? ' · RA ' + insp.ra_number : ''}`.slice(0, 120);

function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) return null;
  const bytes = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) return null;
  return { contentType: m[1] === 'image/jpg' ? 'image/jpeg' : m[1], bytes };
}

const safeKey = (s) => String(s || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);

// Midnight in Miami, as an ISO instant (for "closed today").
function miamiMidnightIso(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const sinceMidnight = (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000;
  return new Date(now.getTime() - sinceMidnight - now.getMilliseconds()).toISOString();
}

// ── handler ─────────────────────────────────────────────────────────────────

let _svWarehouseId = null;

exports.handler = async (event) => {
  const origin = (event.headers && (event.headers.origin || event.headers.Origin)) || '';
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  const headers = {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  };
  const res = (code, obj) => ({ statusCode: code, headers, body: JSON.stringify(obj) });
  const fail = (code, error, message, extra = {}) => res(code, { ok: false, error, message, ...extra });
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return fail(500, 'NOT_CONFIGURED', 'Supabase not configured');
  const SB = SUPABASE_URL.replace(/\/+$/, '');
  const PHOTO_PREFIX = `${SB}/storage/v1/object/public/${BUCKET}/`;

  const enc = encodeURIComponent;
  const sb = async (path, opts = {}) => {
    const r = await fetch(`${SB}/rest/v1/${path}`, {
      ...opts,
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        ...(opts.headers || {}),
      },
    });
    const t = await r.text();
    if (!r.ok) {
      const e = new Error(`Supabase ${r.status}: ${t.slice(0, 500)}`);
      e.status = r.status; e.body = t;
      throw e;
    }
    return t ? JSON.parse(t) : null;
  };
  const rpc = (fn, args) => sb(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
  const patch = (path, body) =>
    sb(path, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(body) });
  const one = async (path) => { const r = await sb(path); return r && r[0] ? r[0] : null; };

  const getConfig = async () =>
    (await one('wh_rma_config?id=eq.1&select=*')) ||
    { sv_push_enabled: false, sv_reason: 'RMA Restock', min_package_photos: 1 };
  const getInspection = (id) => one(`wh_rma_inspections?id=eq.${enc(id)}&select=*`);
  const activeItems = (inspectionId) =>
    sb(`wh_rma_items?inspection_id=eq.${enc(inspectionId)}&voided_at=is.null&select=*&order=created_at.asc`);
  const lookup = (tracking) => rpc('fr_rma_lookup', { p_tracking: tracking });

  // ── SkuVault ─────────────────────────────────────────────────────────────
  const svCall = async (path, payload) => {
    const tok = svTokens();
    if (!tok.TenantToken || !tok.UserToken) throw new Error('SkuVault tokens missing (SKUVAULT_TENANT_TOKEN)');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SV_TIMEOUT_MS);
    try {
      const r = await fetch(`${SV_API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ...tok, ...payload }),
        signal: ctrl.signal,
      });
      const text = await r.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 800) }; }
      return { ok: r.ok, status: r.status, body };
    } finally {
      clearTimeout(timer);
    }
  };
  const svWarehouseId = async () => {
    if (_svWarehouseId) return _svWarehouseId;
    if (process.env.SKUVAULT_WAREHOUSE_ID) return (_svWarehouseId = Number(process.env.SKUVAULT_WAREHOUSE_ID));
    const r = await svCall('/inventory/getWarehouses', {});
    const list = (r.body && (r.body.Warehouses || r.body.warehouses)) || [];
    if (!r.ok || list.length !== 1) {
      throw new Error(`cannot resolve SkuVault warehouse (http ${r.status}, ${list.length} warehouses)`);
    }
    return (_svWarehouseId = Number(list[0].Id ?? list[0].id));
  };

  // The row is already in 'sending' when this runs (written that way, or
  // claimed by retry). Records the outcome; a timeout stays 'sending'.
  const pushItem = async (item, insp, cfg) => {
    let r = null; let error = null; let unknown = false;
    try {
      const warehouseId = await svWarehouseId();
      r = await svCall('/inventory/addItem', {
        Sku: item.sku, WarehouseId: warehouseId, LocationCode: item.location_code,
        Quantity: item.qty, Reason: cfg.sv_reason || 'RMA Restock', Note: svNote(insp),
      });
      if (!svAccepted(r)) error = svErrorText(r);
    } catch (e) {
      if (e && e.name === 'AbortError') unknown = true;
      error = unknown ? 'TIMEOUT: SkuVault did not answer — check its history before retrying'
                      : String((e && e.message) || e).slice(0, 400);
    }
    const upd = unknown
      ? { sv_error: error, sv_attempts: (item.sv_attempts || 0) + 1 }
      : {
          sv_status: error ? 'failed' : 'ok',
          sv_error: error,
          sv_response: r ? r.body : null,
          sv_attempts: (item.sv_attempts || 0) + 1,
          sv_pushed_at: error ? null : new Date().toISOString(),
        };
    const [row] = await patch(`wh_rma_items?id=eq.${enc(item.id)}`, upd).catch(() => [null]);
    const status = unknown ? 'sending' : (error ? 'failed' : 'ok');
    return { status, error, item: row || { ...item, ...upd } };
  };

  try {
    const qs = event.queryStringParameters || {};
    let body = {};
    if (event.httpMethod === 'POST') {
      try { body = JSON.parse(event.body || '{}'); }
      catch { return fail(400, 'BAD_JSON', 'Invalid JSON body'); }
    } else if (event.httpMethod !== 'GET') {
      return fail(405, 'METHOD', 'Method not allowed');
    }
    const action = (event.httpMethod === 'GET' ? qs.action : body.action) || '';
    const operator = String(body.operator || '').trim().slice(0, 60) || null;

    // ── READS ─────────────────────────────────────────────────────────────
    if (action === 'home') {
      const since = miamiMidnightIso();
      const [open, closed, attention, cfg] = await Promise.all([
        sb('v_wh_rma_inspection_summary?status=eq.open&order=opened_at.desc&limit=40&select=*'),
        sb(`v_wh_rma_inspection_summary?status=eq.closed&closed_at=gte.${enc(since)}&order=closed_at.desc&limit=40&select=*`),
        sb('wh_rma_items?voided_at=is.null&sv_status=in.(pending,failed,sending)'
           + '&select=id,inspection_id,sku,qty,location_code,sv_status,sv_error,created_at&order=created_at.desc&limit=50'),
        getConfig(),
      ]);
      return res(200, { ok: true, open: open || [], closed_today: closed || [],
                        sv_attention: attention || [], config: cfg });
    }

    if (action === 'lookup') {
      const tracking = cleanCode(qs.tracking || qs.q);
      if (!tracking) return fail(400, 'TRACKING_REQUIRED', 'Scan the package tracking.');
      return res(200, { ok: true, ...(await lookup(tracking)) });
    }

    // Scanned product -> merchant SKU. Same ladder as Boxes / Stock Count; the
    // "remembered" step looks at earlier RMA units confirmed by hand.
    if (action === 'resolve_sku') {
      const code = cleanCode(qs.code);
      if (!code) return fail(400, 'CODE_REQUIRED', 'Scan the product barcode.');
      const clientId = qs.client_id || null;

      let sku = null; let source = null; let confirmedBy = null;
      const hit = await one(`wh_fnsku_map?code=eq.${enc(code)}&select=sku`);
      if (hit && hit.sku) { sku = hit.sku; source = 'map'; }
      if (!sku) {
        const asSku = await one(`wh_fnsku_map?sku=eq.${enc(code)}&select=sku`);
        if (asSku && asSku.sku) { sku = asSku.sku; source = 'scanned_sku'; }
      }
      if (!sku) {
        const owned = await one(`wh_sku_clients?sku=eq.${enc(code)}&select=sku`);
        if (owned && owned.sku) { sku = owned.sku; source = 'scanned_sku'; }
      }
      if (!sku) {
        try {
          const prior = await sb(`wh_rma_items?code_scanned=eq.${enc(code)}&sku=not.is.null&voided_at=is.null`
                                 + '&select=sku,created_by,created_at&order=created_at.desc&limit=5');
          const good = (prior || []).find((r) => r.sku && !sameCode(r.sku, code));
          if (good) { sku = good.sku; source = 'memory'; confirmedBy = good.created_by || null; }
        } catch { /* memory is an accelerator, never a reason to fail a scan */ }
      }
      if (!sku) {
        let suggestions = [];
        try {
          const like = await sb(`wh_fnsku_map?sku=ilike.*${enc(code)}*&select=sku&limit=5`);
          suggestions = [...new Set((like || []).map((r) => r.sku))];
        } catch { /* nicety only */ }
        return res(200, { ok: true, code, sku: null, source: null, mapped: false, suggestions });
      }

      const [owner, locations] = await Promise.all([
        one(`wh_sku_clients?sku=eq.${enc(sku)}&select=client,client_id,client_code`).catch(() => null),
        sb(`inventory_by_location?sku=eq.${enc(sku)}&quantity=gt.0&select=location_code,quantity`
           + '&order=quantity.desc&limit=5').catch(() => []),
      ]);
      // null = we do not know who owns it (not synced yet); false = someone else.
      const ownerOk = owner && owner.client_id && clientId ? owner.client_id === clientId : null;
      return res(200, {
        ok: true, code, sku, source, mapped: true, confirmed_by: confirmedBy,
        owner: owner ? { client: owner.client, client_id: owner.client_id, client_code: owner.client_code } : null,
        owner_ok: ownerOk,
        locations: locations || [],
      });
    }

    if (event.httpMethod !== 'POST') return fail(400, 'UNKNOWN_ACTION', `Unknown action "${action}"`);

    // ── WRITES ────────────────────────────────────────────────────────────
    if (action === 'open') {
      const tracking = cleanCode(body.tracking);
      if (!tracking) return fail(400, 'TRACKING_REQUIRED', 'Scan the package tracking.');
      let L = await lookup(tracking);
      if (!L || !L.found) {
        return fail(404, 'NOT_RECEIVED',
          'This package is not in the Receiving log. Receive it first (Receiving, type RMA).', { lookup: L });
      }
      if (L.inspection) return res(200, { ok: true, existing: true, ...L });

      const ship = L.shipment || {};
      const client = L.client || {};
      try {
        await sb('wh_rma_inspections', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify([{
            shipment_id: ship.id,
            tracking: ship.tracking,
            client_id: client.id || ship.client_id || null,
            client: client.company || ship.client || null,
            client_code: client.client_code || null,
            ra_number: (L.slip && L.slip.ra_number) || null,
            opened_by: operator,
          }]),
        });
      } catch (e) {
        // Two handhelds opening the same box at once: the unique index lets one
        // through; the other simply joins it.
        if (!(e.status === 409 || /23505|duplicate key/.test(e.body || ''))) throw e;
      }
      L = await lookup(ship.tracking);
      return res(200, { ok: true, existing: false, ...L });
    }

    if (action === 'photo') {
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');
      if (insp.status !== 'open') return fail(409, 'NOT_OPEN', `This inspection is ${insp.status}.`);
      const kind = ['package', 'slip', 'item'].includes(body.kind) ? body.kind : 'package';
      const img = parseDataUrl(body.data_url);
      if (!img) return fail(400, 'BAD_PHOTO', 'The photo could not be read (JPEG/PNG, max 4.5 MB).');

      const ext = img.contentType === 'image/png' ? 'png' : img.contentType === 'image/webp' ? 'webp' : 'jpg';
      const path = `${safeKey(insp.tracking)}/rma_${kind}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.${ext}`;
      const up = await fetch(`${SB}/storage/v1/object/${BUCKET}/${path}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
                   'Content-Type': img.contentType, 'x-upsert': 'true' },
        body: img.bytes,
      });
      if (!up.ok) return fail(502, 'UPLOAD_FAILED', `Storage ${up.status}: ${(await up.text()).slice(0, 200)}`);
      const url = `${PHOTO_PREFIX}${path}`;

      const r = await rpc('fr_rma_append_photos', {
        p_inspection_id: insp.id, p_urls: [url], p_to_inspection: kind !== 'item',
      });
      return res(200, {
        ok: true, url, kind, tracking: insp.tracking,
        inspection_photo_urls: (r && r.inspection_photo_urls) || insp.photo_urls || [],
      });
    }

    if (action === 'add_item') {
      const lineUid = cleanLineUid(body.line_uid);
      if (!lineUid) return fail(400, 'BAD_LINE_UID', 'Missing line id — reload the page.');
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');

      // A retry of a unit already saved returns that unit — never a second one.
      const dup = await one(`wh_rma_items?inspection_id=eq.${enc(insp.id)}&line_uid=eq.${enc(lineUid)}&select=*`);
      if (dup) return res(200, { ok: true, duplicate: true, item: dup, sv: { status: dup.sv_status, error: dup.sv_error } });

      if (insp.status !== 'open') return fail(409, 'NOT_OPEN', `This inspection is ${insp.status}. Reopen it first.`);

      // Missing means 1; anything sent is taken literally (a 0 must not turn into 1).
      const qty = (body.qty === undefined || body.qty === null || body.qty === '') ? 1 : Number(body.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 999) return fail(400, 'BAD_QTY', 'Quantity must be 1-999.');

      const client = insp.client_id
        ? await one(`fr_clients?id=eq.${enc(insp.client_id)}&select=id,company,name,client_code,receiving_mode`)
        : null;
      const noInventoryService = !!client && client.receiving_mode === 'receipt_only';

      const sku = body.sku ? String(body.sku).trim().slice(0, 120) : null;
      const line = classifyLine({ ...body, sku }, { noInventoryService });
      if (!line.ok) return fail(400, line.error, line.message);

      const photos = (Array.isArray(body.photo_urls) ? body.photo_urls : [])
        .map(String).filter((u) => u.startsWith(PHOTO_PREFIX)).slice(0, 6);
      if (line.destination === 'pallet' && line.reason !== 'ok_no_sku' && !photos.length) {
        return fail(400, 'PHOTO_REQUIRED', 'Take a photo of the problem first.');
      }
      if (line.reason === 'empty_box' && !photos.length && !(insp.photo_urls || []).length) {
        return fail(400, 'PHOTO_REQUIRED', 'Photograph the empty box first.');
      }

      const cfg = await getConfig();
      const row = {
        inspection_id: insp.id,
        line_uid: lineUid,
        code_scanned: cleanCode(body.code_scanned),
        sku: line.destination === 'inventory' ? sku : (sku || null),
        sku_source: body.sku_source ? String(body.sku_source).slice(0, 20) : (sku ? 'manual' : 'none'),
        title: body.title ? String(body.title).slice(0, 200) : null,
        qty,
        verdict: body.verdict,
        reason: line.reason,
        note: body.note ? String(body.note).trim().slice(0, 300) : null,
        destination: line.destination,
        location_code: null,
        pallet_id: null,
        photo_urls: photos,
        matches_slip: typeof body.matches_slip === 'boolean' ? body.matches_slip : null,
        sv_status: 'n/a',
        created_by: operator,
      };

      // ── back into a bin
      if (line.destination === 'inventory') {
        const loc = cleanLocation(body.location_code);
        const locRow = await one(`wh_locations?location_code=eq.${enc(loc)}&select=location_code,is_storage`);
        if (!locRow) return fail(400, 'BAD_LOCATION', `${loc} is not a warehouse location.`);
        if (!locRow.is_storage) return fail(400, 'NOT_STORAGE', `${loc} is a work area, not a storage bin.`);

        const owner = await one(`wh_sku_clients?sku=eq.${enc(sku)}&select=client,client_id`).catch(() => null);
        if (owner && owner.client_id && insp.client_id && owner.client_id !== insp.client_id) {
          return fail(409, 'SKU_OTHER_CLIENT',
            `${sku} belongs to ${owner.client || 'another client'}, not to ${insp.client}. Do not stock it — set it aside and tell the office.`);
        }
        row.location_code = locRow.location_code;
        row.sv_status = cfg.sv_push_enabled ? 'sending' : 'pending';
      }

      // ── onto the client's RMA pallet
      let placed = null;
      if (line.destination === 'pallet') {
        const palletId = cleanPalletId(body.pallet_id);
        const pallet = await one(`pallets?pallet_id=eq.${enc(palletId)}&select=pallet_id,client,client_id,client_code,status,app_source`);
        if (!pallet) return fail(404, 'PALLET_NOT_FOUND', `Pallet ${palletId} does not exist.`);
        if ((pallet.status || 'OPEN') !== 'OPEN') {
          return fail(409, 'PALLET_NOT_OPEN', `Pallet ${palletId} is ${pallet.status} — use an open one.`);
        }
        if (!palletBelongsTo(pallet, { client_id: insp.client_id, client_code: insp.client_code, company: insp.client })) {
          return fail(409, 'PALLET_OTHER_CLIENT',
            `Pallet ${palletId} is for ${pallet.client || 'another client'}, not ${insp.client}.`);
        }
        row.pallet_id = palletId;
        const items = (await activeItems(insp.id)) || [];
        placed = await rpc('fr_rma_place_on_pallet', {
          p_pallet_id: palletId, p_tracking: insp.tracking, p_notes: pkgNote([...items, row]),
        });
        if (!placed || !placed.ok) {
          const err = (placed && placed.error) || 'PALLET_ERROR';
          const msg = err === 'PACKAGE_ON_OTHER_PALLET'
            ? `This package is already on pallet ${placed.pallet_id}. Put the unit there.`
            : err === 'PALLET_NOT_OPEN' ? `Pallet ${palletId} is not open.` : `Pallet error: ${err}`;
          return fail(409, err, msg, { pallet_id: placed && placed.pallet_id });
        }
      }

      let saved;
      try {
        [saved] = await sb('wh_rma_items', {
          method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify([row]),
        });
      } catch (e) {
        if (e.status === 409 || /23505|duplicate key/.test(e.body || '')) {
          const again = await one(`wh_rma_items?inspection_id=eq.${enc(insp.id)}&line_uid=eq.${enc(lineUid)}&select=*`);
          if (again) return res(200, { ok: true, duplicate: true, item: again, sv: { status: again.sv_status } });
        }
        throw e;
      }

      let sv = { status: saved.sv_status };
      if (saved.destination === 'inventory' && saved.sv_status === 'sending') {
        const p = await pushItem(saved, insp, cfg);
        saved = p.item; sv = { status: p.status, error: p.error };
      } else if (saved.sv_status === 'pending') {
        sv = { status: 'pending', error: 'SkuVault push is switched off — it will go when turned on.' };
      }

      await sb(`wh_rma_inspections?id=eq.${enc(insp.id)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ updated_at: new Date().toISOString() }),
      }).catch(() => {});
      return res(200, { ok: true, item: saved, sv, pallet: placed });
    }

    if (action === 'void_item') {
      const item = await one(`wh_rma_items?id=eq.${enc(body.item_id)}&select=*`);
      if (!item) return fail(404, 'NOT_FOUND', 'Unit not found.');
      if (item.voided_at) return res(200, { ok: true, already: true });
      const insp = await getInspection(item.inspection_id);
      if (!insp || insp.status !== 'open') return fail(409, 'NOT_OPEN', 'Reopen the inspection first.');
      if (['ok', 'sending'].includes(item.sv_status)) {
        return fail(409, 'ALREADY_IN_SKUVAULT',
          'This unit was already added to SkuVault. Fix it in SkuVault first, then ask the office to void it.');
      }
      await patch(`wh_rma_items?id=eq.${enc(item.id)}&voided_at=is.null`, {
        voided_at: new Date().toISOString(), voided_by: operator,
      });

      let pallet = null;
      if (item.destination === 'pallet' && item.pallet_id) {
        const rest = ((await activeItems(insp.id)) || [])
          .filter((i) => i.destination === 'pallet' && i.pallet_id === item.pallet_id);
        pallet = rest.length
          ? await rpc('fr_rma_place_on_pallet', { p_pallet_id: item.pallet_id, p_tracking: insp.tracking, p_notes: pkgNote(rest) })
          : await rpc('fr_rma_remove_from_pallet', { p_pallet_id: item.pallet_id, p_tracking: insp.tracking });
      }
      return res(200, { ok: true, pallet,
        pallet_cleanup: pallet && pallet.ok === false ? 'manual' : 'done' });
    }

    if (action === 'retry_push') {
      const cfg = await getConfig();
      if (!cfg.sv_push_enabled) return fail(409, 'PUSH_DISABLED', 'SkuVault push is switched off (wh_rma_config).');
      const filter = body.all
        ? 'voided_at=is.null&destination=eq.inventory&sv_status=in.(pending,failed)'
        : `id=eq.${enc(body.item_id)}&voided_at=is.null&destination=eq.inventory&sv_status=in.(pending,failed)`;
      const candidates = (await sb(`wh_rma_items?${filter}&select=id&order=created_at.asc&limit=20`)) || [];
      const results = [];
      for (const c of candidates) {
        // Claim first: only a row still pending/failed moves to 'sending', so
        // two retries at once cannot both push.
        const claimed = await patch(`wh_rma_items?id=eq.${enc(c.id)}&sv_status=in.(pending,failed)`, { sv_status: 'sending' });
        if (!claimed || !claimed[0]) { results.push({ id: c.id, status: 'skipped' }); continue; }
        const insp = await getInspection(claimed[0].inspection_id);
        const p = await pushItem(claimed[0], insp || { tracking: '' }, cfg);
        results.push({ id: c.id, status: p.status, error: p.error });
      }
      return res(200, { ok: true, results });
    }

    if (action === 'close') {
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');
      if (insp.status === 'closed') return res(200, { ok: true, already: true });
      if (insp.status !== 'open') return fail(409, 'NOT_OPEN', `This inspection is ${insp.status}.`);
      const cfg = await getConfig();
      const items = (await activeItems(insp.id)) || [];
      if (!items.length) return fail(409, 'NO_UNITS', 'Inspect at least one unit (or mark the box empty).');
      const minPhotos = Number(cfg.min_package_photos || 0);
      if ((insp.photo_urls || []).length < minPhotos) {
        return fail(409, 'PHOTOS_REQUIRED', `Take ${minPhotos} package photo${minPhotos > 1 ? 's' : ''} before closing.`);
      }
      await patch(`wh_rma_inspections?id=eq.${enc(insp.id)}&status=eq.open`, {
        status: 'closed', closed_at: new Date().toISOString(), closed_by: operator, updated_at: new Date().toISOString(),
      });
      const summary = await one(`v_wh_rma_inspection_summary?id=eq.${enc(insp.id)}&select=*`);
      return res(200, { ok: true, summary });
    }

    if (action === 'reopen') {
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');
      if (insp.status !== 'closed') return fail(409, 'NOT_CLOSED', `This inspection is ${insp.status}.`);
      await patch(`wh_rma_inspections?id=eq.${enc(insp.id)}&status=eq.closed`, {
        status: 'open', closed_at: null, closed_by: null, updated_at: new Date().toISOString(),
        notes: `${insp.notes ? insp.notes + ' | ' : ''}reopened by ${operator || '?'} ${new Date().toISOString().slice(0, 16)}`.slice(0, 500),
      });
      return res(200, { ok: true, ...(await lookup(insp.tracking)) });
    }

    if (action === 'void_inspection') {
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');
      if (insp.status !== 'open') return fail(409, 'NOT_OPEN', `This inspection is ${insp.status}.`);
      const items = (await activeItems(insp.id)) || [];
      if (items.length) return fail(409, 'HAS_UNITS', 'Remove its units first.');
      await patch(`wh_rma_inspections?id=eq.${enc(insp.id)}&status=eq.open`, {
        status: 'void', voided_at: new Date().toISOString(), voided_by: operator, updated_at: new Date().toISOString(),
      });
      return res(200, { ok: true });
    }

    if (action === 'create_pallet') {
      const insp = await getInspection(body.inspection_id);
      if (!insp) return fail(404, 'NOT_FOUND', 'Inspection not found.');
      if (!insp.client_id) return fail(409, 'NO_CLIENT', 'This package has no client — fix it in Receiving first.');
      const client = await one(`fr_clients?id=eq.${enc(insp.client_id)}&select=id,company,name,client_code`);
      const company = (client && (client.company || client.name)) || insp.client || '';
      const code = (client && client.client_code) || insp.client_code || '';
      const [row] = await sb('pallets', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify([{
          pallet_id: genPalletId(), client: code ? `${code} · ${company}` : company,
          client_id: insp.client_id, client_code: code || null, status: 'OPEN', packages: [],
          app_source: 'pallets', footprint: 'STANDARD_40x48', updated_at: new Date().toISOString(),
        }]),
      });
      return res(200, { ok: true, pallet: { pallet_id: row.pallet_id, client: row.client, status: row.status, count: 0 } });
    }

    return fail(400, 'UNKNOWN_ACTION', `Unknown action "${action}"`);
  } catch (e) {
    console.error('[frm-rma]', e && e.message);
    return fail(e.status && e.status < 500 ? e.status : 500, 'SERVER_ERROR', String((e && e.message) || e).slice(0, 400));
  }
};

module.exports.__test = {
  normalizeTracking, cleanPalletId, genPalletId, palletBelongsTo, classifyLine, pkgNote,
  svTokens, svAccepted, svErrorText, svNote, parseDataUrl, cleanLineUid, cleanLocation,
  cleanCode, miamiMidnightIso, REASON_LABELS, RMA_REASONS,
};
