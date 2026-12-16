// netlify/functions/portal-amazon.js
// FR-Logistics Client Portal — "Amazon" tab.
//
// The client's shipments to Amazon FBA (table fba_shipments, kind = 'fba'):
// shipment ID, fulfillment center, pallets / boxes / units, carrier, pickup
// date, status and the Amazon charges that land in their Seller Central.
// Until now all of this travelled by email.
//
// Auth contract: identical to portal-inbound.js / portal-outbound.js.
//   CLIENT MODE: ?portal_user=<email> → only that client's shipments.
//   ADMIN MODE (warehouse@fr-logistics.net): every client's shipments, or
//   exactly one client's view with ?as_client=<fr_clients.id>. as_client is
//   ignored for anybody who is not the admin email.
//
// GET ?portal_user=…[&as_client=…] → { ok, isAdmin, shipments:[…], kpis }
//
// Only client-facing columns leave this function: the internal `notes`,
// template / manifest URLs and who created the row never do.

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];
const ADMIN_EMAIL = 'warehouse@fr-logistics.net';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// fba_shipments.status → what the client reads.
const STATUS_LABEL = {
  counting: { label: 'Preparing', step: 1 },
  manifest_sent: { label: 'Shipping plan created', step: 2 },
  packing: { label: 'Ready for pickup', step: 3 },
  shipped: { label: 'Picked up · in transit to Amazon', step: 4 },
  closed: { label: 'Delivered to Amazon', step: 5 },
};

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

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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
    const allClients = isAdmin && !viewingAs;

    let client = null;
    if (!allClients) {
      const lookup = viewingAs ? `id=eq.${enc(viewingAs)}` : `portal_user=eq.${enc(portalUser)}`;
      const rows = await sb(`fr_clients?${lookup}&select=id,name,company&limit=1`);
      client = rows && rows[0];
      if (!client) return json(200, { ok: true, mode: 'no_client', isAdmin: false, shipments: [] });
    }

    const f = ['kind=eq.fba'];
    if (!allClients) f.push(`client_id=eq.${enc(client.id)}`);
    const since = new Date(Date.now() - 400 * 86400 * 1000).toISOString();
    f.push(`created_at=gte.${since}`);
    const rows = await sb(
      `fba_shipments?${f.join('&')}` +
        '&select=id,reference,status,destination,pallets,boxes,units,carrier,pickup_at,closed_at,placement_fee,carrier_fee,client_note,created_at,client:fr_clients(company,name)' +
        '&order=created_at.desc&limit=200'
    );

    const shipments = (rows || []).map((r) => {
      const st = STATUS_LABEL[r.status] || { label: r.status || '—', step: 0 };
      const placement = num(r.placement_fee);
      const carrierFee = num(r.carrier_fee);
      return {
        id: r.id,
        reference: r.reference,
        client_name: allClients ? (r.client && (r.client.company || r.client.name)) || '' : undefined,
        fulfillment_center: r.destination || '',
        pallets: num(r.pallets),
        boxes: num(r.boxes),
        units: num(r.units),
        carrier: r.carrier || '',
        pickup_at: r.pickup_at || null,
        delivered_at: r.status === 'closed' ? r.closed_at || null : null,
        status: r.status,
        status_label: st.label,
        step: st.step,
        amazon_fees: placement !== null || carrierFee !== null
          ? { placement, carrier: carrierFee, total: Math.round(((placement || 0) + (carrierFee || 0)) * 100) / 100 }
          : null,
        note: r.client_note || '',
        created_at: r.created_at,
      };
    });

    const open = shipments.filter((s) => s.step > 0 && s.step < 5);
    const kpis = {
      shipments: shipments.length,
      in_progress: open.length,
      pallets_in_progress: open.reduce((n, s) => n + (s.pallets || 0), 0),
      units_in_progress: open.reduce((n, s) => n + (s.units || 0), 0),
    };

    return json(200, { ok: true, isAdmin: allClients, shipments, kpis });
  } catch (e) {
    console.error('[portal-amazon]', e);
    return json(500, { ok: false, error: 'Could not load Amazon shipments' });
  }
};
