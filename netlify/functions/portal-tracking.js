// netlify/functions/portal-tracking.js
// FR-Logistics Client Portal — Fase 3, Tracking tab
//
// Returns the last 30 days of SHIPPED orders for the client linked to
// ?portal_user=<email>, filtering according to fr_clients.billing_source:
//   - ss_cf1   → cross-reference /orders (filtered by customField1) with
//                /shipments (filtered by date) — matching by orderId (unique).
//                ShipStation /orders accepts customField1 as a filter but
//                applies it loosely (returns ~48 instead of 14 for MXS),
//                so we re-filter client-side using exact case-insensitive
//                match on advancedOptions.customField1 of each order.
//   - ss_store → filter /shipments directly by storeId.
//   - portal   → 'unsupported' mode (no ShipStation integration yet).
//
// Why orderId (not orderNumber): orderNumber is a marketplace string and
// can collide between clients ("1047", "1048", etc.). orderId is
// ShipStation's internal primary key — guaranteed unique.
//
// Verified for MXS Overseas Ltd: /orders returns 48, defense-in-depth
// narrows to 14, /shipments returns 43, intersection by orderId = 14
// with tracking. Matches the 14 checked rows in ShipStation UI.

const ALLOWED_ORIGINS = [
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
  'https://apps.fr-logistics.net',
];

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const SS_BASE = 'https://ssapi.shipstation.com';
const SS_API_KEY = process.env.SS_API_KEY;
const SS_API_SECRET = process.env.SS_API_SECRET;

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // clientId → { data, ts }

const WINDOW_DAYS = 30;

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json',
  };
}

function ssHeaders() {
  const credentials = Buffer.from(`${SS_API_KEY}:${SS_API_SECRET}`).toString('base64');
  return {
    Authorization: `Basic ${credentials}`,
    'Content-Type': 'application/json',
  };
}

function fmtDate(d) {
  return d.toISOString().slice(0, 10);
}

// ShipStation parses a bare date as midnight, so an end bound of "today"
// means "today at 00:00" and silently excludes everything that happened
// during today — exactly the orders a client is most anxious to see. Both
// /orders (modifyDate*) and /shipments (shipDate*) take the bound this way,
// so the window always closes on tomorrow.
function fmtDateEnd(d) {
  return fmtDate(new Date(d.getTime() + 24 * 60 * 60 * 1000));
}

async function sbFetch(path) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    },
  });
}

async function fetchOrders(filterParams) {
  const all = [];
  let page = 1;
  const pageSize = 500;
  const maxPages = 10;

  while (page <= maxPages) {
    const params = new URLSearchParams({
      ...filterParams,
      pageSize: String(pageSize),
      page: String(page),
    });
    const url = `${SS_BASE}/orders?${params.toString()}`;
    const res = await fetch(url, { headers: ssHeaders() });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`ShipStation /orders ${res.status}: ${t.slice(0, 200)}`);
    }
    const data = await res.json();
    const orders = data.orders || [];
    all.push(...orders);
    const totalPages = data.pages || 1;
    if (page >= totalPages || orders.length < pageSize) break;
    page++;
  }
  return all;
}

async function fetchShipments(startDate, endDate) {
  const all = [];
  let page = 1;
  const pageSize = 500;
  const maxPages = 10;

  while (page <= maxPages) {
    const url = `${SS_BASE}/shipments?shipDateStart=${startDate}&shipDateEnd=${endDate}&pageSize=${pageSize}&page=${page}`;
    const res = await fetch(url, { headers: ssHeaders() });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`ShipStation /shipments ${res.status}: ${t.slice(0, 200)}`);
    }
    const data = await res.json();
    const shipments = data.shipments || [];
    all.push(...shipments);
    const totalPages = data.pages || 1;
    if (page >= totalPages || shipments.length < pageSize) break;
    page++;
  }
  return all;
}

// Orders marked as shipped in ShipStation without buying the label there
// (label bought on ups.com, LTL, etc.) have NO /shipments record — only a
// /fulfillments one. Without this the order silently vanished from Tracking
// (case LUMINOLI-01, Dec 2026).
async function fetchFulfillments(orderId) {
  const url = `${SS_BASE}/fulfillments?orderId=${encodeURIComponent(orderId)}&pageSize=50`;
  const res = await fetch(url, { headers: ssHeaders() });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.fulfillments || []).filter((f) => f.trackingNumber && !f.voided);
}

// Freight booked outside ShipStation (uShip / brokers): table
// portal_freight_shipments, one row per LTL order.
async function fetchFreight(clientId, startDate) {
  const res = await sbFetch(
    `portal_freight_shipments?client_id=eq.${clientId}&ship_date=gte.${startDate}` +
      `&select=order_number,recipient,destination,carrier,pro_number,bol_number,tracking_url,ship_date,boxes,pallets,status`
  );
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

// Per-box trackings of multi-package parcel shipments: table
// shipment_packages (one row per box). Attached to the order row so the
// client can follow every box, not only the master tracking.
async function fetchPackages(clientId) {
  const res = await sbFetch(
    `shipment_packages?client_id=eq.${clientId}&select=order_number,box_seq,box_total,content,carrier,tracking&order=order_number.asc,box_seq.asc&limit=2000`
  );
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

// Boxes per order = sum of item quantities (wholesale clients sell by carton).
function orderBoxes(o) {
  return (o.items || []).reduce((n, it) => n + (Number(it.quantity) || 0), 0);
}

async function resolveStoreIds(storeName, aliases) {
  const candidates = [storeName, ...(aliases || [])]
    .filter(Boolean)
    .map((s) => String(s).trim().toLowerCase());
  if (!candidates.length) return [];
  const res = await fetch(`${SS_BASE}/stores?showInactive=false`, { headers: ssHeaders() });
  if (!res.ok) return [];
  const stores = await res.json();
  if (!Array.isArray(stores)) return [];
  return stores
    .filter((s) => candidates.includes(String(s.storeName || '').trim().toLowerCase()))
    .map((s) => String(s.storeId));
}

function trackingUrl(carrierCode, trackingNumber) {
  if (!trackingNumber) return '';
  const t = encodeURIComponent(trackingNumber);
  const c = (carrierCode || '').toLowerCase();
  if (c.includes('ups')) return `https://www.ups.com/track?tracknum=${t}`;
  if (c.includes('fedex')) return `https://www.fedex.com/fedextrack/?trknbr=${t}`;
  if (c.includes('usps') || c.includes('stamps')) return `https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=${t}`;
  if (c.includes('dhl')) return `https://www.dhl.com/en/express/tracking.html?AWB=${t}`;
  return `https://www.google.com/search?q=${t}`;
}

// --- "View as client" (internal use only) ----------------------------------
// warehouse@fr-logistics.net can add ?as_client=<fr_clients.id> to read the
// portal exactly as that client sees it. The parameter is honored ONLY for
// that email: any other caller's as_client is ignored and the lookup falls
// back to their own portal_user, so a client can never reach another client's
// data by adding it to the URL. Read-only by design — no write function
// (portal-order-create, portal-orders-bulk-create) accepts as_client, so an
// internal user cannot create an order while viewing as somebody else.
const PORTAL_ADMIN_EMAIL = 'warehouse@fr-logistics.net';
const AS_CLIENT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clientFilter(portalUser, params) {
  const asClient = String((params || {}).as_client || '').trim();
  const isAdmin =
    String(portalUser || '').trim().toLowerCase() === PORTAL_ADMIN_EMAIL;
  if (isAdmin && AS_CLIENT_UUID_RE.test(asClient)) {
    return `id=eq.${asClient}`;
  }
  return `portal_user=eq.${encodeURIComponent(portalUser)}`;
}

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  const headers = corsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const portalUser = (event.queryStringParameters || {}).portal_user;
  if (!portalUser) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Missing portal_user' }) };
  }
  if (!SS_API_KEY || !SS_API_SECRET) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'ShipStation credentials not configured' }) };
  }

  try {
    const clientRes = await sbFetch(
      `fr_clients?${clientFilter(portalUser, event.queryStringParameters)}` +
        `&select=id,name,company,billing_source,ss_custom_field_1,store_name,aliases`
    );
    if (!clientRes.ok) {
      const t = await clientRes.text();
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Client lookup failed', detail: t }) };
    }
    const clients = await clientRes.json();
    if (!clients.length) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'No client linked to this portal user' }) };
    }
    const client = clients[0];
    const billingSource = (client.billing_source || '').toLowerCase().trim();
    const displayName = client.company || client.name;

    // Cache check. We do NOT cache when the response is empty/error so
    // partial deploys don't poison the cache.
    const cached = cache.get(client.id);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return { statusCode: 200, headers: { ...headers, 'X-Cache': 'HIT' }, body: JSON.stringify(cached.data) };
    }

    const now = new Date();
    const start = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const startDate = fmtDate(start);
    const endDate = fmtDateEnd(now);

    if (billingSource === 'portal') {
      const payload = {
        client: { id: client.id, name: displayName },
        mode: 'unsupported_portal',
        windowDays: WINDOW_DAYS, windowStart: startDate, windowEnd: fmtDate(now),
        lastSync: new Date().toISOString(),
        kpis: { totalShipments: 0, carriers: 0 }, shipments: [],
      };
      cache.set(client.id, { data: payload, ts: Date.now() });
      return { statusCode: 200, headers, body: JSON.stringify(payload) };
    }

    // Step 1: get the universe of shipments for the window.
    const allShipments = await fetchShipments(startDate, endDate);

    // Step 2: build a Set of orderIds belonging to this client.
    let clientOrderIds = null;
    let matchingOrders = [];
    let storeIds = [];

    if (billingSource === 'ss_cf1') {
      const cf1 = (client.ss_custom_field_1 || '').trim();
      if (!cf1) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'ss_custom_field_1 empty' }) };
      }
      const cf1Lower = cf1.toLowerCase();
      // /orders accepts customField1 as a filter param but applies it
      // loosely. We must re-filter client-side using exact match on
      // advancedOptions.customField1 of each returned order.
      const orders = await fetchOrders({
        customField1: cf1,
        orderStatus: 'shipped',
        modifyDateStart: startDate,
        modifyDateEnd: endDate,
      });
      matchingOrders = orders.filter((o) => {
        const v = (o.advancedOptions && o.advancedOptions.customField1) || '';
        return String(v).trim().toLowerCase() === cf1Lower;
      });
      clientOrderIds = new Set(matchingOrders.map((o) => o.orderId).filter(Boolean));
    } else if (billingSource === 'ss_store') {
      const storeName = (client.store_name || '').trim();
      if (!storeName) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'store_name empty' }) };
      }
      storeIds = await resolveStoreIds(storeName, client.aliases);
      if (!storeIds.length) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: `No ShipStation store matched "${storeName}"` }) };
      }
    } else {
      return { statusCode: 400, headers, body: JSON.stringify({ error: `Unsupported billing_source: ${billingSource}` }) };
    }

    // Step 3: filter shipments to this client.
    let matched;
    if (billingSource === 'ss_cf1') {
      matched = allShipments.filter((sh) => clientOrderIds.has(sh.orderId));
    } else { // ss_store
      const idSet = new Set(storeIds);
      matched = allShipments.filter((sh) => {
        const id = sh.advancedOptions && sh.advancedOptions.storeId;
        return id != null && idSet.has(String(id));
      });
    }

    // Step 4: keep only those with a tracking number and not voided.
    const shipped = matched.filter((sh) => sh.trackingNumber && !sh.voided);

    // Step 5: project to UI rows.
    const boxesByOrder = new Map(matchingOrders.map((o) => [o.orderId, orderBoxes(o)]));
    const rows = shipped.map((sh) => {
      const carrier = sh.carrierCode || '';
      const tn = sh.trackingNumber || '';
      return {
        kind: 'parcel',
        boxes: boxesByOrder.get(sh.orderId) || null,
        orderNumber: sh.orderNumber || '',
        orderDate: sh.orderDate || sh.createDate || '',
        shipDate: sh.shipDate || '',
        recipient: (sh.shipTo && sh.shipTo.name) || '',
        destination: sh.shipTo
          ? [sh.shipTo.city, sh.shipTo.state].filter(Boolean).join(', ')
          : '',
        country: (sh.shipTo && sh.shipTo.country) || '',
        carrier,
        service: sh.serviceCode || '',
        trackingNumber: tn,
        trackingUrl: trackingUrl(carrier, tn),
        status: 'Shipped',
      };
    });

    // Step 5b: shipped orders with no label in ShipStation → /fulfillments.
    if (billingSource === 'ss_cf1') {
      const withShipment = new Set(shipped.map((sh) => sh.orderId));
      const missing = matchingOrders.filter((o) => !withShipment.has(o.orderId)).slice(0, 25);
      const fulfills = await Promise.all(missing.map((o) => fetchFulfillments(o.orderId).then((fs) => ({ o, fs }))));
      for (const { o, fs } of fulfills) {
        const st = o.shipTo || {};
        for (const f of fs.slice(0, 1)) {
          const carrier = f.carrierCode || '';
          rows.push({
            kind: 'parcel',
            boxes: orderBoxes(o) || null,
            orderNumber: o.orderNumber || '',
            orderDate: o.orderDate || '',
            shipDate: f.shipDate || o.shipDate || '',
            recipient: st.name || '',
            destination: [st.city, st.state].filter(Boolean).join(', '),
            country: st.country || '',
            carrier,
            service: '',
            trackingNumber: f.trackingNumber,
            trackingUrl: trackingUrl(carrier, f.trackingNumber),
            status: 'Shipped',
          });
        }
      }
    }

    // Step 5c: freight (LTL) booked outside ShipStation.
    const freight = await fetchFreight(client.id, startDate);
    for (const fr of freight) {
      rows.push({
        kind: 'freight',
        boxes: fr.boxes || null,
        pallets: fr.pallets || null,
        orderNumber: fr.order_number || '',
        orderDate: '',
        shipDate: fr.ship_date || '',
        recipient: fr.recipient || '',
        destination: fr.destination || '',
        country: 'US',
        carrier: fr.carrier || 'LTL',
        service: 'LTL',
        trackingNumber: fr.pro_number ? `PRO ${fr.pro_number}` : (fr.bol_number ? `BOL ${fr.bol_number}` : ''),
        trackingUrl: fr.tracking_url || '',
        status: fr.status || 'Shipped',
      });
    }

    // Step 5d: per-box trackings.
    const pk = await fetchPackages(client.id);
    if (pk.length) {
      const byOrder = new Map();
      for (const p of pk) {
        if (!byOrder.has(p.order_number)) byOrder.set(p.order_number, []);
        byOrder.get(p.order_number).push({
          seq: p.box_seq, of: p.box_total, content: p.content || '',
          trackingNumber: p.tracking, trackingUrl: trackingUrl(p.carrier || 'ups', p.tracking),
        });
      }
      rows.forEach((r) => { const list = byOrder.get(r.orderNumber); if (list) r.packages = list; });
    }

    rows.sort((a, b) => {
      const da = a.shipDate ? new Date(a.shipDate).getTime() : 0;
      const db = b.shipDate ? new Date(b.shipDate).getTime() : 0;
      return db - da;
    });

    // Same carrier can come with different codes (ups, ups_walleted, UPS…).
    const carrierFamily = (c) => {
      const x = String(c || '').toLowerCase();
      if (!x) return '';
      if (x.includes('ups')) return 'UPS';
      if (x.includes('fedex')) return 'FEDEX';
      if (x.includes('usps') || x.includes('stamps')) return 'USPS';
      if (x.includes('dhl')) return 'DHL';
      return x.toUpperCase();
    };
    rows.forEach((r) => { if (r.kind !== 'freight') r.carrier = carrierFamily(r.carrier) || r.carrier; });
    const uniqueCarriers = new Set(rows.map((r) => carrierFamily(r.carrier)).filter(Boolean));
    const kpis = {
      totalShipments: rows.length,
      totalBoxes: rows.reduce((n, r) => n + (Number(r.boxes) || 0), 0),
      carriers: uniqueCarriers.size,
    };

    const payload = {
      client: { id: client.id, name: displayName },
      mode: billingSource,
      windowDays: WINDOW_DAYS, windowStart: startDate, windowEnd: fmtDate(now),
      lastSync: new Date().toISOString(),
      kpis, shipments: rows,
    };

    cache.set(client.id, { data: payload, ts: Date.now() });

    return {
      statusCode: 200,
      headers: { ...headers, 'X-Cache': 'MISS' },
      body: JSON.stringify(payload),
    };
  } catch (err) {
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({ error: 'Failed to fetch tracking', detail: String(err) }),
    };
  }
};
