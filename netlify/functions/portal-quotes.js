// netlify/functions/portal-quotes.js
// FR-Logistics Client Portal — "Quotes" tab.
//
// Lets a wholesale client (LuminoLiss first) do in the portal what used to
// go back and forth by email:
//   1. Request a quote: paste the rows of the FR quote template (Excel) →
//      a ship_quotes DRAFT with meta.source = 'portal'. FR prices it in the
//      Shipping Quoter (ship-quote.html) exactly like any other draft.
//   2. See the quotes FR sent, with the billed amount per order (never FR's
//      carrier cost or markup).
//   3. Approve a sent quote with one click (status → approved). FR then
//      creates the orders from the quoter as usual.
//
// Auth contract: identical to portal-invoices.js. The edge gate overwrites
// portal_user (query and JSON body) with the signed-in email.
//
// GET  ?portal_user=…[&as_client=…]
//   → { ok, quotes:[…], cartons:[{code,label,short}] }
// POST { action:'request', rows:[…template rows…], note? }
//   → { ok, quote_code }
// POST { action:'approve', quote_id }
//   → { ok, status:'approved' }

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];
const ADMIN_EMAIL = 'warehouse@fr-logistics.net';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VISIBLE = ['sent', 'approved', 'ordered', 'expired', 'cancelled'];

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    Vary: 'Origin',
  };
}

class HttpError extends Error {
  constructor(code, msg) { super(msg); this.code = code; }
}

async function sb(path, opts = {}) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: opts.method || 'GET',
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(opts.prefer ? { Prefer: opts.prefer } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Supabase ${res.status}: ${text.slice(0, 200)}`);
    err.duplicate = res.status === 409 || /duplicate key/i.test(text);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

// FR is told by email when a client requests or approves a quote (Resend,
// same sender as the other alerts). A failed email never fails the request.
const NOTIFY_TO = ['josefuentes@fr-logistics.net', 'warehouse@fr-logistics.net'];
const NOTIFY_FROM = 'FR-Logistics <alerts@fr-logistics.net>';
const NOTIFY_FROM_FALLBACK = 'onboarding@resend.dev';
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function notifyFR(subject, html, from = NOTIFY_FROM) {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.warn('[portal-quotes] RESEND_API_KEY missing, no email'); return false; }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: NOTIFY_TO, subject, html }),
    });
    if (!r.ok) {
      if (from !== NOTIFY_FROM_FALLBACK) return notifyFR(subject, html, NOTIFY_FROM_FALLBACK);
      console.warn('[portal-quotes] Resend', r.status, (await r.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (e) { console.warn('[portal-quotes] email failed', e); return false; }
}

function quoterLink(clientId, quoteId) {
  return `https://apps.fr-logistics.net/ship-quote.html?client=${enc(clientId)}&quote=${enc(quoteId)}`;
}

function notifyHtml(title, client, lines, link, linkLabel) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;color:#0F172A;">
  <div style="background:#065F46;color:#fff;padding:14px 18px;font-weight:700;font-size:16px;">FR-LOGISTICS · ${esc(title)}</div>
  <div style="padding:16px 18px;border:1px solid #e2e8f0;border-top:0;font-size:14px;line-height:1.55;">
    <p style="margin:0 0 10px;"><b>${esc(client.company || client.client_code)}</b> (${esc(client.client_code || '')})</p>
    ${lines.map((l) => `<div>${l}</div>`).join('')}
    <p style="margin:16px 0 0;"><a href="${esc(link)}" style="background:#16a34a;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-weight:700;">${esc(linkLabel)}</a></p>
  </div></div>`;
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const enc = encodeURIComponent;

function miamiParts(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return { iso: p, yymmdd: p.slice(2, 4) + p.slice(5, 7) + p.slice(8, 10) };
}

async function resolveClient(portalUser, asClient) {
  const isAdmin = portalUser.toLowerCase() === ADMIN_EMAIL;
  const viewingAs = isAdmin && UUID_RE.test(String(asClient || '')) ? String(asClient) : '';
  if (isAdmin && !viewingAs) return { mode: 'pick_client' };
  const lookup = viewingAs ? `id=eq.${enc(viewingAs)}` : `portal_user=eq.${enc(portalUser)}`;
  const rows = await sb(`fr_clients?${lookup}&select=id,client_code,company,shipping_markup,lang&limit=1`);
  if (!rows || !rows[0]) return { mode: 'no_client' };
  return { client: rows[0], isAdmin };
}

// Only what the client pays — FR's carrier cost and markup never leave.
function publicQuote(q) {
  const orders = (q.orders || []).map((o) => ({
    n: o.n,
    ref: o.ref || '',
    name: o.name || '',
    company: o.company || '',
    destination: [o.city, o.state, o.zip].filter(Boolean).join(', '),
    mode: o.mode,
    cartons: (o.cartons || []).map((c) => ({ short: c.short || c.label || c.code, qty: c.qty })),
    boxes: o.boxes || 0,
    pallets: o.pallets || 0,
    service: o.mode === 'ltl' ? 'LTL freight' + (o.ltl && o.ltl.liftgate ? ' + liftgate' : '')
      : o.mode === 'pickup' ? 'Local pickup'
      : o.rate ? [o.rate.carrier_name || o.rate.carrier, o.rate.service].filter(Boolean).join(' · ') : '',
    delivery_days: o.rate && o.rate.delivery_days != null ? o.rate.delivery_days : null,
    shipping: r2(o.shipping_billed),
    prep: r2(o.prep ? o.prep.total : 0),
    total: r2(o.total),
    note: o.note_client || '',
  }));
  const portal = q.meta && q.meta.source === 'portal';
  return {
    id: q.id,
    quote_code: q.quote_code,
    status: q.status === 'draft' ? 'requested' : q.status,
    from_portal: !!portal,
    reference: q.reference || '',
    created_at: q.created_at,
    sent_at: q.sent_at,
    approved_at: q.approved_at,
    valid_until: q.valid_until,
    order_count: q.order_count,
    extras: (q.extras || []).map((x) => ({ label: x.label, amount: r2(x.amount) })),
    grand_total: q.status === 'draft' ? null : r2(q.grand_total),
    can_approve: q.status === 'sent' && (!q.valid_until || q.valid_until >= miamiParts().iso),
    // Void: a quote FR sent, or the client's own request FR has not priced yet.
    can_void: q.status === 'sent' || (q.status === 'draft' && !!portal),
    orders: q.status === 'draft' && !portal ? [] : orders,
  };
}

// Template rows (sheet "Pedidos") → quote orders. Rows sharing the same
// "Pedido" value are one order with several carton lines.
function rowsToOrders(rows, cartons) {
  const find = (box) => {
    const k = String(box || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!k) return null;
    return cartons.find((c) => [c.code, c.short_label, c.label].some((v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ') === k))
      || cartons.find((c) => k.includes(String(c.short_label || '').toLowerCase()) && c.short_label);
  };
  const groups = new Map();
  const problems = [];
  rows.slice(0, 300).forEach((r, i) => {
    const line = i + 1;
    const key = clip(r.ref, 50) || `#${line}`;
    const c = find(r.box);
    const qty = Math.round(Number(r.qty) || 0);
    if (!c) problems.push(`Row ${line}: box "${clip(r.box, 30)}" is not one of your box types.`);
    if (qty <= 0) problems.push(`Row ${line}: quantity must be a whole number above 0.`);
    if (!groups.has(key)) groups.set(key, { r, cartons: [] });
    const g = groups.get(key);
    if (c && qty > 0) {
      const ex = g.cartons.find((x) => x.code === c.code);
      if (ex) ex.qty += qty;
      else g.cartons.push({
        code: c.code, label: c.label || c.code, short: c.short_label || c.code, qty,
        length: Number(c.length_in) || 0, width: Number(c.width_in) || 0, height: Number(c.height_in) || 0, weight: Number(c.weight_lb) || 0,
      });
    }
  });
  if (groups.size > 100) problems.push('Up to 100 orders per request.');
  const orders = [];
  let n = 0;
  for (const [key, g] of groups) {
    const r = g.r;
    n += 1;
    const modeRaw = String(r.mode || '').toLowerCase();
    const mode = /ltl|pallet|freight/.test(modeRaw) ? 'ltl' : /pick|retiro|recog/.test(modeRaw) ? 'pickup' : 'parcel';
    const state = clip(r.state, 2).toUpperCase();
    const zip = clip(r.zip, 10);
    if (mode !== 'pickup') {
      if (!clip(r.line1, 100) || !clip(r.city, 50) || !/^[A-Z]{2}$/.test(state) || !/^\d{5}(-\d{4})?$/.test(zip)) {
        problems.push(`Order ${key.startsWith('#') ? n : key}: address, city, 2-letter state and ZIP are required.`);
      }
    }
    const resRaw = String(r.residential == null ? '' : r.residential).trim().toLowerCase();
    const weight = g.cartons.reduce((s, c) => s + c.qty * c.weight, 0);
    orders.push({
      n,
      ref: key.startsWith('#') ? '' : key,
      name: clip(r.name, 60),
      company: clip(r.company, 60),
      phone: clip(r.phone, 25),
      email: clip(r.email, 80),
      line1: clip(r.line1, 100),
      line2: clip(r.line2, 100),
      city: clip(r.city, 50),
      state,
      zip,
      country: 'US',
      residential: !['no', 'n', 'false', '0', 'business', 'comercial'].includes(resRaw),
      mode,
      cartons: g.cartons,
      boxes: g.cartons.reduce((s, c) => s + c.qty, 0),
      weight_lb: r2(weight),
      pallets: 0,
      pallet_height_in: 0,
      pallet_weight_lb: 0,
      rate: null,
      rates: [],
      rated_at: null,
      ltl: null,
      prep: { total: 0, lines: [] },
      alt: null,
      show_alt: false,
      priced: mode === 'pickup',
      shipping_cost: 0,
      shipping_billed: 0,
      total: 0,
      note_client: '',
      ask_client: clip(r.notes, 200),
    });
  }
  return { orders, problems };
}

async function actionRequest(client, body, actor) {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw new HttpError(400, 'Paste at least one order row from the template.');
  const cartons = await sb(`fr_client_cartons?client_id=eq.${enc(client.id)}&active=eq.true&select=code,label,short_label,length_in,width_in,height_in,weight_lb`);
  const { orders, problems } = rowsToOrders(rows, cartons || []);
  if (problems.length) throw new HttpError(400, problems.slice(0, 8).join('\n'));

  let markup = client.shipping_markup == null ? 10 : Number(client.shipping_markup);
  try {
    const prof = await sb(`fr_client_ship_profiles?client_id=eq.${enc(client.id)}&select=markup_pct&limit=1`);
    if (prof && prof[0] && prof[0].markup_pct != null) markup = Number(prof[0].markup_pct);
  } catch { /* keep client default */ }

  const { iso, yymmdd } = miamiParts();
  const code = String(client.client_code || 'CLIENT').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 12) || 'CLIENT';
  const base = `SQ-${code}-${yymmdd}`;
  const note = clip(body.note, 600);
  const row = {
    client_id: client.id,
    client_code: client.client_code || null,
    lang: String(client.lang || '').toUpperCase() === 'EN' ? 'EN' : 'ES',
    markup_pct: r2(markup),
    reference: clip(body.reference, 60) || 'Portal request',
    valid_until: null,
    orders,
    extras: [],
    meta: { source: 'portal', requested_by: actor, requested_at: new Date().toISOString(), request_note: note, subject: `Portal request ${iso}` },
    order_count: orders.length,
    shipping_cost: 0, shipping_billed: 0, prep_total: 0, extras_total: 0, grand_total: 0,
    status: 'draft',
    created_by: `portal:${actor}`,
    updated_by: `portal:${actor}`,
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await sb(`ship_quotes?select=quote_code&quote_code=like.${enc(base)}*`);
    const set = new Set((existing || []).map((x) => x.quote_code));
    let quote_code = base;
    for (let i = 2; set.has(quote_code) && i < 100; i++) quote_code = `${base}-${i}`;
    try {
      const ins = await sb('ship_quotes', { method: 'POST', body: { ...row, quote_code }, prefer: 'return=representation' });
      const id = ins && ins[0] && ins[0].id;
      const boxes = orders.reduce((n, o) => n + o.boxes, 0);
      await notifyFR(
        `Quote request ${quote_code} · ${client.company || client.client_code} · ${orders.length} order${orders.length === 1 ? '' : 's'}`,
        notifyHtml('New quote request from the portal', client, [
          `Quote <b>${esc(quote_code)}</b> · ${orders.length} order${orders.length === 1 ? '' : 's'} · ${boxes} boxes`,
          ...orders.slice(0, 15).map((o) => `&nbsp;&nbsp;${esc(o.ref || '#' + o.n)} · ${esc(o.name || o.company)} · ${esc([o.city, o.state].filter(Boolean).join(', '))} · ${esc(o.mode)} · ${o.cartons.map((c) => esc(c.qty + '× ' + c.short)).join(', ')}`),
          orders.length > 15 ? `&nbsp;&nbsp;…and ${orders.length - 15} more` : '',
          note ? `<p style="margin:10px 0 0;"><b>Client note:</b> ${esc(note)}</p>` : '',
          `<p style="margin:10px 0 0;color:#475569;font-size:12px;">Requested by ${esc(actor)}. Price it in the Shipping Quoter and mark it Sent — the client approves it in the portal.</p>`,
        ], id ? quoterLink(client.id, id) : 'https://apps.fr-logistics.net/ship-quote.html', 'Open in Shipping Quoter'),
      );
      return { ok: true, quote_code, orders: orders.length };
    } catch (e) {
      if (e.duplicate && attempt < 3) continue;
      throw e;
    }
  }
  throw new HttpError(500, 'Could not assign a quote number');
}

async function actionVoid(client, body, actor) {
  const id = String(body.quote_id || '');
  if (!UUID_RE.test(id)) throw new HttpError(400, 'Invalid quote');
  const rows = await sb(`ship_quotes?id=eq.${enc(id)}&client_id=eq.${enc(client.id)}&select=id,quote_code,status,meta,order_count,grand_total&limit=1`);
  const q = rows && rows[0];
  if (!q) throw new HttpError(404, 'Quote not found');
  if (q.status === 'cancelled') return { ok: true, status: 'cancelled' };
  const ownRequest = q.status === 'draft' && q.meta && q.meta.source === 'portal';
  if (q.status !== 'sent' && !ownRequest) throw new HttpError(409, 'This quote can no longer be voided. Contact FR-Logistics.');
  const meta = { ...(q.meta || {}), client_voided_by: actor, client_voided_at: new Date().toISOString() };
  await sb(`ship_quotes?id=eq.${enc(id)}&status=eq.${enc(q.status)}`, {
    method: 'PATCH',
    body: { status: 'cancelled', updated_by: `portal:${actor}`, meta },
    prefer: 'return=minimal',
  });
  await notifyFR(
    `VOIDED ${q.quote_code} · ${client.company || client.client_code}`,
    notifyHtml('Quote voided by the client', client, [
      `Quote <b>${esc(q.quote_code)}</b> · ${q.order_count} order${q.order_count === 1 ? '' : 's'}` +
        (q.status === 'sent' ? ` · $${r2(q.grand_total).toFixed(2)}` : ' · (request not priced yet)'),
      `<p style="margin:10px 0 0;color:#475569;font-size:12px;">Voided in the portal by ${esc(actor)}. Nothing to ship for this quote.</p>`,
    ], quoterLink(client.id, q.id), 'Open in Shipping Quoter'),
  );
  return { ok: true, status: 'cancelled' };
}

async function actionApprove(client, body, actor) {
  const id = String(body.quote_id || '');
  if (!UUID_RE.test(id)) throw new HttpError(400, 'Invalid quote');
  const rows = await sb(`ship_quotes?id=eq.${enc(id)}&client_id=eq.${enc(client.id)}&select=id,quote_code,status,valid_until,meta,order_count,grand_total&limit=1`);
  const q = rows && rows[0];
  if (!q) throw new HttpError(404, 'Quote not found');
  if (q.status === 'approved' || q.status === 'ordered') return { ok: true, status: q.status };
  if (q.status !== 'sent') throw new HttpError(409, 'Only a quote FR has sent you can be approved.');
  if (q.valid_until && q.valid_until < miamiParts().iso) throw new HttpError(409, 'This quote has expired. Ask FR-Logistics to refresh it.');
  const meta = { ...(q.meta || {}), client_approved_by: actor, client_approved_at: new Date().toISOString() };
  await sb(`ship_quotes?id=eq.${enc(id)}&status=eq.sent`, {
    method: 'PATCH',
    body: { status: 'approved', approved_at: new Date().toISOString(), updated_by: `portal:${actor}`, meta },
    prefer: 'return=minimal',
  });
  await notifyFR(
    `ACCEPTED ${q.quote_code} · ${client.company || client.client_code} · $${r2(q.grand_total).toFixed(2)}`,
    notifyHtml('Quote accepted by the client', client, [
      `Quote <b>${esc(q.quote_code)}</b> · ${q.order_count} order${q.order_count === 1 ? '' : 's'} · <b>$${r2(q.grand_total).toFixed(2)}</b>`,
      `<p style="margin:10px 0 0;color:#475569;font-size:12px;">Accepted in the portal by ${esc(actor)}. Next: create the orders from the Shipping Quoter.</p>`,
    ], quoterLink(client.id, q.id), 'Create the orders'),
  );
  return { ok: true, status: 'approved' };
}

exports.handler = async (event) => {
  const origin = event.headers?.origin || event.headers?.Origin || '';
  const json = (code, obj) => ({
    statusCode: code,
    headers: { ...cors(origin), 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  });
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors(origin), body: '' };
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return json(500, { ok: false, error: 'Supabase not configured' });

  try {
    const qs = event.queryStringParameters || {};
    let body = {};
    if (event.httpMethod === 'POST') {
      try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { ok: false, error: 'Invalid JSON' }); }
    }
    const portalUser = String(body.portal_user || qs.portal_user || '').trim();
    if (!portalUser) return json(400, { ok: false, error: 'missing portal_user' });
    // The real signed-in person (extra users map to the primary login).
    const actor = String((event.headers && (event.headers['x-fr-user-email'] || event.headers['X-Fr-User-Email'])) || portalUser).toLowerCase();
    const r = await resolveClient(portalUser, body.as_client || qs.as_client);
    if (!r.client) return json(200, { ok: true, mode: r.mode, quotes: [], cartons: [] });

    if (event.httpMethod === 'GET') {
      const [quotes, cartons] = await Promise.all([
        sb(`ship_quotes?client_id=eq.${enc(r.client.id)}` +
          `&status=in.(${VISIBLE.concat('draft').join(',')})` +
          '&select=id,quote_code,status,reference,valid_until,orders,extras,meta,order_count,grand_total,created_at,sent_at,approved_at' +
          '&order=created_at.desc&limit=40'),
        sb(`fr_client_cartons?client_id=eq.${enc(r.client.id)}&active=eq.true&select=code,label,short_label&order=code.asc`),
      ]);
      return json(200, {
        ok: true,
        // Drafts are FR's work in progress — only the client's own requests show.
        quotes: (quotes || []).filter((q) => q.status !== 'draft' || (q.meta && q.meta.source === 'portal')).map(publicQuote),
        cartons: (cartons || []).map((c) => ({ code: c.code, label: c.label, short: c.short_label })),
      });
    }
    if (event.httpMethod !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });
    if (body.action === 'request') return json(200, await actionRequest(r.client, body, actor));
    if (body.action === 'approve') return json(200, await actionApprove(r.client, body, actor));
    if (body.action === 'void') return json(200, await actionVoid(r.client, body, actor));
    return json(400, { ok: false, error: 'Unknown action' });
  } catch (e) {
    if (e instanceof HttpError) return json(e.code, { ok: false, error: e.message });
    console.error('[portal-quotes]', e);
    return json(500, { ok: false, error: 'Could not process the request' });
  }
};

exports._rowsToOrders = rowsToOrders;
exports._publicQuote = publicQuote;
