// netlify/functions/portal-storage.js
// FR-Logistics Client Portal — storage ("Estadía") for clients billed per
// pallet per day after their free days.
//
// Source: client_storage_lots (one row per lot of pallets received together).
// For every lot this returns the free-until date, the daily rate running
// today, and the storage accrued since the last invoice (billed_through) that
// will land on the next one. Waived lots are listed with $0 so the client
// sees the courtesy, not a surprise.
//
// Day rules (match how FR bills it):
//   first chargeable day = received_at + free_days
//   last chargeable day  = released_at − 1 (the day it leaves is not charged),
//                          or today while it is still here
//   accrued              = days after billed_through × pallets × rate
//
// Auth contract: identical to portal-invoices.js.
// GET ?portal_user=…[&as_client=…] → { ok, lots:[…], kpis }

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];
const ADMIN_EMAIL = 'warehouse@fr-logistics.net';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 86400000;

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    Vary: 'Origin',
  };
}

async function sb(path) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Dates are plain calendar days (YYYY-MM-DD) handled at UTC midnight.
const toMs = (d) => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
const toIso = (ms) => new Date(ms).toISOString().slice(0, 10);

function miamiToday(now = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return p; // en-CA → YYYY-MM-DD
}

function computeLot(l, today) {
  const t = toMs(today);
  const firstCharge = toMs(l.received_at) + (Number(l.free_days) || 0) * DAY;
  const released = l.released_at ? toMs(l.released_at) : null;
  const lastCharge = released != null ? released - DAY : t;
  const from = Math.max(firstCharge, l.billed_through ? toMs(l.billed_through) + DAY : firstCharge);
  const days = lastCharge >= from ? Math.round((lastCharge - from) / DAY) + 1 : 0;
  const pallets = Number(l.pallets) || 0;
  const rate = Number(l.rate_per_pallet_day) || 0;
  const inStorage = released == null || released > t;
  const charging = inStorage && t >= firstCharge;
  return {
    label: l.label,
    pallets,
    received_at: l.received_at,
    free_until: toIso(firstCharge - DAY),
    released_at: l.released_at || null,
    expected_release: l.expected_release || null,
    rate_per_pallet_day: r2(rate),
    billed_through: l.billed_through || null,
    waived: !!l.waived,
    in_storage: inStorage,
    status: !inStorage ? 'released' : l.waived ? 'waived' : charging ? 'charging' : 'free',
    accrued_days: days,
    accrued_amount: l.waived ? 0 : r2(days * pallets * rate),
    daily_now: charging && !l.waived ? r2(pallets * rate) : 0,
    note: l.note || '',
  };
}

exports.handler = async (event) => {
  const origin = event.headers?.origin || event.headers?.Origin || '';
  const json = (code, obj) => ({
    statusCode: code,
    headers: { ...cors(origin), 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  });
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: cors(origin), body: '' };
  if (event.httpMethod !== 'GET') return json(405, { ok: false, error: 'Method not allowed' });
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return json(500, { ok: false, error: 'Supabase not configured' });
  const enc = encodeURIComponent;

  try {
    const qs = event.queryStringParameters || {};
    const portalUser = String(qs.portal_user || '').trim();
    if (!portalUser) return json(400, { ok: false, error: 'missing portal_user' });
    const isAdmin = portalUser.toLowerCase() === ADMIN_EMAIL;
    const viewingAs = isAdmin && UUID_RE.test(String(qs.as_client || '')) ? String(qs.as_client) : '';
    if (isAdmin && !viewingAs) return json(200, { ok: true, mode: 'pick_client', lots: [] });

    const lookup = viewingAs ? `id=eq.${enc(viewingAs)}` : `portal_user=eq.${enc(portalUser)}`;
    const rows = await sb(`fr_clients?${lookup}&select=id&limit=1`);
    const client = rows && rows[0];
    if (!client) return json(200, { ok: true, mode: 'no_client', lots: [] });

    const today = miamiToday();
    // Lots still here, plus the ones released in the last 60 days.
    const since = toIso(toMs(today) - 60 * DAY);
    const raw = await sb(
      `client_storage_lots?client_id=eq.${enc(client.id)}&or=(released_at.is.null,released_at.gte.${since})` +
        '&select=label,pallets,received_at,released_at,expected_release,free_days,rate_per_pallet_day,billed_through,waived,note' +
        '&order=received_at.desc'
    );
    const lots = (raw || []).map((l) => computeLot(l, today));
    lots.sort((a, b) => Number(b.in_storage) - Number(a.in_storage));

    const here = lots.filter((l) => l.in_storage);
    const kpis = {
      today,
      pallets_in_storage: here.reduce((n, l) => n + l.pallets, 0),
      pallets_waived: here.filter((l) => l.waived).reduce((n, l) => n + l.pallets, 0),
      daily_now: r2(lots.reduce((n, l) => n + l.daily_now, 0)),
      accrued_unbilled: r2(lots.reduce((n, l) => n + l.accrued_amount, 0)),
    };
    return json(200, { ok: true, lots, kpis });
  } catch (e) {
    console.error('[portal-storage]', e);
    return json(500, { ok: false, error: 'Could not load storage' });
  }
};

exports._computeLot = computeLot;
