// netlify/functions/portal-invoices.js
// FR-Logistics Client Portal — "Invoices" tab.
//
// The client's invoices (billing_runs): FR invoice #, QuickBooks invoice #,
// period, amount, paid / open, and the lines of each one. The QuickBooks
// amount (qbo_total) wins over the generator total when both exist, because
// it is what the client was actually asked to pay.
//
// Auth contract: identical to portal-amazon.js.
//   CLIENT MODE: ?portal_user=<email> → only that client's invoices.
//   ADMIN MODE (warehouse@fr-logistics.net) with ?as_client=<uuid> → that
//   client's view. Without as_client the admin gets nothing (an all-clients
//   invoice list is not a portal feature).
//
// GET ?portal_user=…[&as_client=…] → { ok, invoices:[…], kpis }

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];
const ADMIN_EMAIL = 'warehouse@fr-logistics.net';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

// Lines with nothing to bill are noise for the client.
function cleanLines(json) {
  const list = Array.isArray(json) ? json : [];
  return list
    .filter((l) => l && Number(l.total) > 0.004)
    .map((l) => ({ name: String(l.name || l.id || ''), qty: Number(l.qty) || 0, rate: r2(l.rate), total: r2(l.total) }));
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
    if (isAdmin && !viewingAs) return json(200, { ok: true, mode: 'pick_client', invoices: [] });

    const lookup = viewingAs ? `id=eq.${enc(viewingAs)}` : `portal_user=eq.${enc(portalUser)}`;
    const rows = await sb(`fr_clients?${lookup}&select=id,company,name,billing_cadence&limit=1`);
    const client = rows && rows[0];
    if (!client) return json(200, { ok: true, mode: 'no_client', invoices: [] });

    const runs = await sb(
      `billing_runs?client_id=eq.${enc(client.id)}` +
        '&select=invoice_number,qbo_invoice_no,period_start,period_end,total_usd,qbo_total,paid_at,pay_url,generated_at,line_items_json' +
        '&order=period_end.desc&limit=100'
    );

    const invoices = (runs || []).map((r) => {
      const amount = r.qbo_total != null ? r2(r.qbo_total) : r2(r.total_usd);
      return {
        invoice_number: r.invoice_number,
        qbo_invoice_no: r.qbo_invoice_no || null,
        period_start: r.period_start,
        period_end: r.period_end,
        issued_at: r.generated_at,
        amount,
        status: r.paid_at ? 'paid' : 'open',
        paid_at: r.paid_at || null,
        pay_url: r.pay_url || null,
        lines: cleanLines(r.line_items_json),
      };
    });

    const open = invoices.filter((i) => i.status === 'open');
    const year = new Date().getFullYear();
    const kpis = {
      invoices: invoices.length,
      open_count: open.length,
      open_amount: r2(open.reduce((n, i) => n + i.amount, 0)),
      paid_this_year: r2(invoices.filter((i) => i.paid_at && new Date(i.paid_at).getFullYear() === year).reduce((n, i) => n + i.amount, 0)),
      billing_cadence: client.billing_cadence || 'monthly',
    };

    return json(200, { ok: true, invoices, kpis });
  } catch (e) {
    console.error('[portal-invoices]', e);
    return json(500, { ok: false, error: 'Could not load invoices' });
  }
};
