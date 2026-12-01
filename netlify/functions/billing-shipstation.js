// netlify/functions/billing-shipstation.js
// Mode 1 (store): filter shipments by storeId from stores list
// Mode 2 (cf1):   get orders modified within/after the period, filter by
//                 advancedOptions.customField1 client-side, then cross-reference
//                 with period shipments by orderId
//
// billed_orders (Sprint 1):
// When client_id is provided, queries billed_orders table and excludes order_ids
// already invoiced (see "Labels-only mid-month invoices" below for the scope split). Also returns orderIds array so the frontend can pass them
// back to billing-mark-invoiced for tracking.
//
// Pick & Pack weight tiers (2026-06-17):
// Each unbilled shipment is classified by total billable weight (normalized to
// pounds) into Small / Standard / Oversized. The function returns the per-tier
// order counts (ppSmall, ppStandard, ppOversized) so billing-generator can bill
// Pick & Pack at the correct tier rate. Thresholds mirror billing-rates
// FUL_PP1.tiers.thresholds (small_max 1.50 lb, standard_max 3.00 lb). Weight
// missing / 0 → Small (never overcharge on missing data).
//
// order_number (2026-09-21):
// Every entry of orderIds now also carries order_number (ShipStation's
// orderNumber, e.g. "NM-USA-09-p1"). Billing.html uses it to match a B2B /
// wholesale order logged in the Services Log (B2B_RETAIL with that order number
// as reference_id) and take it OUT of the per-order Pick & Pack tier count, so
// the same order is not billed both as P&P and as B2B. Purely additive — callers
// that ignore the field are unaffected.
//
// Multi-store clients (2026-09-30):
// Mode 1 now accepts `stores` — a pipe-separated list ("A|B|C") — in addition
// to the single `store`. Billing.html sends the client's primary store_name
// PLUS every name in fr_clients.aliases, so a client that sells on several
// ShipStation stores (e.g. A&V Products: A&VProducts-AMZ / -Wal / -ETSY) is
// billed for all of them. Before this, only store_name was queried and a
// Walmart shipment of A&V came out as $0.00 with "Store not found".
// Names that match no store are simply ignored. `store` alone keeps working
// exactly as before. The response adds `storesMatched` ({storeName: count})
// and each orderIds entry carries `store`, both purely additive.
//
// CF1 order window (2026-10-29):
// Mode 2 used to fetch EVERY shipped order of the account (no date filter) and
// fetchAllPages caps at 10 pages × 500 = 5,000 orders. Once the account passed
// that many shipped orders, the newest ones fell outside the batch, no CF1
// match was found for the period and the function returned count: 0 (MXS
// Overseas, Oct 16–31 2026). Now the orders query is bounded by
// modifyDateStart = period start (any order shipped inside the period changed
// status — and therefore modifyDate — inside the period), sorted by ModifyDate
// DESC, with the page cap raised to 20. The shipments query is unchanged.
// A `cf1Window` block is added to the response for diagnostics.
//
// Labels-only mid-month invoices (2026-11-30):
// billed_orders.billing_scope tells WHAT was invoiced for an order:
//   'full'   → label + Pick & Pack (every legacy row; the default)
//   'labels' → only the shipping label (day-15 run); Pick & Pack still pending
// Each shipment of the period is now split in two independent flags:
//   needs_label = order not in billed_orders at all
//   needs_pp    = order not in billed_orders, OR its row is scope 'labels'
// carrierCost / count only add needs_label orders (a label is never billed
// twice); the P&P tiers count needs_pp orders, so the month-end run charges
// Pick & Pack for the orders whose label went out on the 15th. orderIds now
// carries every order with ANY pending charge, with both flags, so
// billing-mark-invoiced can insert new rows or promote 'labels' → 'full'.
// Response adds labelOnlyBilled {count} and ppPendingFromMidMonth.
// If the billing_scope column does not exist yet, every row reads as 'full'
// (identical to the previous behavior).
//
// Order-number list from a ShipStation CSV (2026-12-01):
// Mode 0 (`orders`): the caller sends the exact ShipStation order numbers to
// bill — taken from a ShipStation Shipments CSV export — as a pipe-separated
// `orders` query param or as {orders:[...]} in a POST body. Used when a
// client's orders were shipped without Custom Field 1 (The SalesStart
// Official, Nov 2026) so Mode 2 finds nothing. The function matches the
// period's shipments by orderNumber (voided labels ignored), so carrier cost
// and weight still come from ShipStation — never from the CSV. Orders already
// in billed_orders under ANOTHER client are left out and reported in
// `billedOtherClient`; order numbers with no shipment in the period are
// reported in `notFound`. Response shape is otherwise the same as Mode 1.
//
// WHY client-side filter on orders (not shipments):
// - ShipStation /orders?customField1= API filter does NOT work
// - shipments.advancedOptions.customField1 is captured at label-creation time
// - orders.advancedOptions.customField1 reflects CURRENT state after retroactive tagging

const SS = 'https://ssapi.shipstation.com';
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

// ─── Pick & Pack weight tier thresholds (pounds) ────────────────────────────
// Keep in sync with billing-rates.js PP_TIER.thresholds.
const PP_THRESHOLDS = { small_max: 1.50, standard_max: 3.00 };

// Page caps for ShipStation list endpoints (pageSize=500 each).
const MAX_PAGES_SHIPMENTS = 10;   // unchanged
const MAX_PAGES_ORDERS    = 20;   // raised from 10 (2026-10-29)

// Normalize a ShipStation weight object { value, units } to pounds.
// ShipStation units are one of: 'pounds', 'ounces', 'grams'. Anything missing
// or unparseable returns 0 (→ classified as Small downstream).
function weightToLb(weight) {
  if (!weight || weight.value == null) return 0;
  const v = Number(weight.value);
  if (!Number.isFinite(v) || v <= 0) return 0;
  switch (String(weight.units || '').toLowerCase()) {
    case 'ounces': return v / 16;
    case 'grams':  return v / 453.59237;
    case 'pounds':
    default:       return v;   // assume pounds if unit absent
  }
}

// Classify a shipment's weight (lb) into a P&P tier key.
function ppTierOf(weightLb) {
  const w = Number(weightLb);
  if (!Number.isFinite(w) || w <= 0)   return 'small';
  if (w <= PP_THRESHOLDS.small_max)    return 'small';
  if (w <= PP_THRESHOLDS.standard_max) return 'standard';
  return 'oversized';
}

// Given a list of shipments, return per-tier order counts.
function tallyTiers(shipments) {
  const t = { ppSmall: 0, ppStandard: 0, ppOversized: 0 };
  for (const s of shipments) {
    const lb = weightToLb(s.weight);
    const tier = ppTierOf(lb);
    if (tier === 'small')          t.ppSmall++;
    else if (tier === 'standard')  t.ppStandard++;
    else                           t.ppOversized++;
  }
  return t;
}

async function ssGet(url, auth) {
  const r = await fetch(url, { headers: auth });
  if (!r.ok) throw new Error(`SS ${r.status}: ${await r.text()}`);
  return r.json();
}

async function fetchAllPages(url, auth, maxPages = MAX_PAGES_SHIPMENTS) {
  let page = 1, pages = 1, out = [];
  do {
    const sep = url.includes('?') ? '&' : '?';
    const d   = await ssGet(`${url}${sep}pageSize=500&page=${page}`, auth);
    out   = out.concat(d.shipments || d.orders || []);
    pages = d.pages || 1;
    page++;
  } while (page <= pages && page <= maxPages);
  return { items: out, pages, truncated: pages > maxPages };
}

// Fetch billed orders for a client from Supabase.
// Returns Map<order_id, scope> where scope is 'full' | 'labels'.
// Falls back to selecting only order_id (all 'full') if billing_scope does not
// exist yet, and to an empty Map if Supabase is unreachable — never blocks billing.
async function getBilledOrders(clientId) {
  const out = new Map();
  if (!clientId || !SUPABASE_URL || !SUPABASE_KEY) return out;
  const headers = { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` };
  const base = `${SUPABASE_URL}/rest/v1/billed_orders?client_id=eq.${clientId}`;
  try {
    let r = await fetch(`${base}&select=order_id,billing_scope`, { headers });
    if (!r.ok) {
      // Column missing (migration not applied yet) → legacy select
      r = await fetch(`${base}&select=order_id`, { headers });
      if (!r.ok) { console.warn(`billed_orders fetch failed: ${r.status}`); return out; }
    }
    const rows = await r.json();
    rows.forEach(x => out.set(String(x.order_id), x.billing_scope === 'labels' ? 'labels' : 'full'));
    return out;
  } catch (err) {
    console.warn(`billed_orders query error: ${err.message}`);
    return out;
  }
}

// Order ids already billed under a client OTHER than clientId (Mode 0 guard).
// Returns Map<order_id, client_code>. Never blocks billing on error.
async function getBilledOtherClients(orderIds, clientId) {
  const out = new Map();
  const ids = [...new Set(orderIds.map(String).filter(x => /^\d+$/.test(x)))];
  if (!ids.length || !SUPABASE_URL || !SUPABASE_KEY) return out;
  const headers = { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` };
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      let url = `${SUPABASE_URL}/rest/v1/billed_orders?select=order_id,client_code,client_id&order_id=in.(${chunk.join(',')})`;
      if (clientId) url += `&client_id=neq.${clientId}`;
      const r = await fetch(url, { headers });
      if (!r.ok) { console.warn(`billed_orders (other clients) fetch failed: ${r.status}`); return out; }
      (await r.json()).forEach(x => out.set(String(x.order_id), x.client_code || x.client_id || '?'));
    }
  } catch (err) {
    console.warn(`billed_orders (other clients) error: ${err.message}`);
  }
  return out;
}

// Split a list of shipments into the pieces billing needs.
function splitPending(shipments, billedMap) {
  const withFlags = shipments.map(s => {
    const scope = billedMap.get(String(s.orderId));      // undefined | 'full' | 'labels'
    return { s, needs_label: !scope, needs_pp: !scope || scope === 'labels', scope };
  });
  const labelPending = withFlags.filter(x => x.needs_label).map(x => x.s);
  const ppPending    = withFlags.filter(x => x.needs_pp).map(x => x.s);
  const pending      = withFlags.filter(x => x.needs_label || x.needs_pp);
  const fullyBilled  = withFlags.filter(x => x.scope === 'full').map(x => x.s);
  const labelsOnly   = withFlags.filter(x => x.scope === 'labels').map(x => x.s);
  return { labelPending, ppPending, pending, fullyBilled, labelsOnly };
}

function orderIdEntry(x, withStore) {
  const s = x.s;
  const e = {
    order_id:     String(s.orderId),
    order_number: s.orderNumber || '',
    carrier_cost: round(s.shipmentCost || 0),
    weight_lb:    round(weightToLb(s.weight)),
    pp_tier:      ppTierOf(weightToLb(s.weight)),
    needs_label:  x.needs_label,
    needs_pp:     x.needs_pp,
  };
  if (withStore) e.store = s._store || '';
  return e;
}

exports.handler = async (event) => {
  const h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: h, body: '' };

  const key = process.env.SS_API_KEY;
  const sec = process.env.SS_API_SECRET;
  if (!key || !sec) return { statusCode: 500, headers: h, body: JSON.stringify({ error: 'SS credentials missing' }) };

  const auth     = { 'Authorization': `Basic ${Buffer.from(`${key}:${sec}`).toString('base64')}` };
  const p        = event.queryStringParameters || {};
  const start    = (p.start || '').trim();
  const end      = (p.end   || '').trim();
  const store    = (p.store || '').trim();
  const cf1      = (p.cf1   || '').trim();
  const clientId = (p.client_id || '').trim();

  // Store patterns: primary `store` + every entry of `stores` (pipe-separated),
  // trimmed, lowercased, de-duplicated. Capped at 20 names.
  const storePatterns = [...new Set(
    [store, ...String(p.stores || '').split('|')]
      .map(s => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  )].slice(0, 20);

  // Mode 0 order numbers: query `orders` (pipe-separated) and/or POST {orders:[]}
  let bodyOrders = [];
  if (event.httpMethod === 'POST' && event.body) {
    try {
      const b = JSON.parse(event.body);
      if (Array.isArray(b.orders)) bodyOrders = b.orders;
    } catch (_) { /* ignore bad body */ }
  }
  const orderNums = [...new Set(
    [...String(p.orders || '').split('|'), ...bodyOrders]
      .map(x => String(x == null ? '' : x).trim())
      .filter(Boolean)
  )].slice(0, 2000);

  if (!start || !end)                  return { statusCode: 400, headers: h, body: JSON.stringify({ error: 'start and end required' }) };
  if (!storePatterns.length && !cf1 && !orderNums.length) return { statusCode: 400, headers: h, body: JSON.stringify({ error: 'store, cf1 or orders required' }) };

  try {
    // Fetch shipments + stores list + billed orders set in parallel
    const [shipRes, storeList, billedMap] = await Promise.all([
      fetchAllPages(`${SS}/shipments?shipDateStart=${start}&shipDateEnd=${end}`, auth, MAX_PAGES_SHIPMENTS),
      ssGet(`${SS}/stores?showInactive=false`, auth).catch(() => []),
      getBilledOrders(clientId),
    ]);
    const allShipments = shipRes.items;

    // Build storeId → storeName map
    const storeMap = {};
    (Array.isArray(storeList) ? storeList : []).forEach(s => {
      storeMap[s.storeId] = (s.storeName || '').toLowerCase();
    });

    // Resolve storeName for each shipment
    const enriched = allShipments.map(s => ({
      ...s,
      _store: (s.storeName || storeMap[s.advancedOptions?.storeId] || '').toLowerCase(),
    }));

    const allStoreNames = [...new Set(enriched.map(s => s._store).filter(Boolean))].sort();

    // ══ MODE 0: explicit order numbers (ShipStation CSV) ═══════════════════
    if (orderNums.length) {
      const key     = v => String(v == null ? '' : v).trim().toLowerCase();
      const want    = new Set(orderNums.map(key));
      const matched = enriched.filter(s => !s.voided && want.has(key(s.orderNumber)));
      const found   = new Set(matched.map(s => key(s.orderNumber)));
      const notFound = orderNums.filter(n => !found.has(key(n)));

      const other    = await getBilledOtherClients(matched.map(s => s.orderId), clientId);
      const eligible = matched.filter(s => !other.has(String(s.orderId)));
      const billedOtherClient = matched
        .filter(s => other.has(String(s.orderId)))
        .map(s => ({ order_number: s.orderNumber || '', order_id: String(s.orderId), client: other.get(String(s.orderId)) }));

      const sp    = splitPending(eligible, billedMap);
      const tiers = tallyTiers(sp.ppPending);

      return {
        statusCode: 200,
        headers: h,
        body: JSON.stringify({
          mode:            'orders',
          ordersRequested: orderNums.length,
          ordersMatched:   found.size,
          notFound,
          billedOtherClient,
          count:       sp.labelPending.length,
          ppCount:     sp.ppPending.length,
          totalCount:  enriched.length,
          carrierCost: round(sp.labelPending.reduce((sum, x) => sum + (x.shipmentCost || 0), 0)),
          storeNames:  allStoreNames,
          ppSmall:     tiers.ppSmall,
          ppStandard:  tiers.ppStandard,
          ppOversized: tiers.ppOversized,
          ppPendingFromMidMonth: sp.labelsOnly.length,
          orderIds: sp.pending.map(x => orderIdEntry(x, true)),
          billed: {
            count:       sp.fullyBilled.length,
            carrierCost: round(sp.fullyBilled.reduce((sum, x) => sum + (x.shipmentCost || 0), 0)),
          },
          labelOnlyBilled: {
            count:       sp.labelsOnly.length,
            carrierCost: round(sp.labelsOnly.reduce((sum, x) => sum + (x.shipmentCost || 0), 0)),
          },
          shipmentsTruncated: shipRes.truncated,
        })
      };
    }

    // ══ MODE 1: Store filter ═══════════════════════════════════════════════
    if (storePatterns.length) {
      const patSet     = new Set(storePatterns);
      const allMatched = enriched.filter(s => patSet.has(s._store));
      const sp         = splitPending(allMatched, billedMap);
      const tiers      = tallyTiers(sp.ppPending);

      // Label-pending shipments per matched store (for the status line in the UI)
      const storesMatched = {};
      sp.labelPending.forEach(s => { storesMatched[s._store] = (storesMatched[s._store] || 0) + 1; });

      return {
        statusCode: 200,
        headers: h,
        body: JSON.stringify({
          mode:          'store',
          store,
          storesQueried: storePatterns,
          storesMatched,
          count:         sp.labelPending.length,
          ppCount:       sp.ppPending.length,
          totalCount:    enriched.length,
          carrierCost:   round(sp.labelPending.reduce((s, x) => s + (x.shipmentCost || 0), 0)),
          storeMatched:  allMatched.length > 0,
          storeNames:    allStoreNames,
          // Pick & Pack weight-tier order counts (P&P-pending orders)
          ppSmall:      tiers.ppSmall,
          ppStandard:   tiers.ppStandard,
          ppOversized:  tiers.ppOversized,
          ppPendingFromMidMonth: sp.labelsOnly.length,
          // every order with any pending charge, flagged
          orderIds: sp.pending.map(x => orderIdEntry(x, true)),
          billed: {
            count:       sp.fullyBilled.length,
            carrierCost: round(sp.fullyBilled.reduce((s, x) => s + (x.shipmentCost || 0), 0)),
          },
          labelOnlyBilled: {
            count:       sp.labelsOnly.length,
            carrierCost: round(sp.labelsOnly.reduce((s, x) => s + (x.shipmentCost || 0), 0)),
          },
        })
      };
    }

    // ══ MODE 2: Custom Field 1 filter ══════════════════════════════════════
    // Only orders modified on/after the period start can have been shipped
    // inside the period (shipping changes orderStatus → modifyDate). Bounding
    // the query this way keeps the batch small and immune to the account's
    // total order count. Sorted newest-first so a truncated batch still holds
    // the period's orders.
    const ordersUrl =
      `${SS}/orders?orderStatus=shipped` +
      `&modifyDateStart=${encodeURIComponent(start)}` +
      `&sortBy=ModifyDate&sortDir=DESC`;
    const ordRes    = await fetchAllPages(ordersUrl, auth, MAX_PAGES_ORDERS);
    const allOrders = ordRes.items;
    const cf1Lower  = cf1.toLowerCase();

    const matchedOrders = allOrders.filter(o =>
      (o.advancedOptions?.customField1 || '').toLowerCase() === cf1Lower
    );

    const cf1Window = {
      modifyDateStart: start,
      ordersFetched:   allOrders.length,
      ordersPages:     ordRes.pages,
      ordersTruncated: ordRes.truncated,
    };

    if (matchedOrders.length === 0) {
      return {
        statusCode: 200,
        headers: h,
        body: JSON.stringify({
          mode:        'cf1',
          cf1,
          count:       0,
          ppCount:     0,
          carrierCost: 0,
          totalCount:  enriched.length,
          storeNames:  allStoreNames,
          ppSmall:     0,
          ppStandard:  0,
          ppOversized: 0,
          orderIds:    [],
          billed:      { count: 0, carrierCost: 0 },
          cf1Window,
          note:        `No shipped orders modified since ${start} with Custom Field 1 = "${cf1}". Tag orders in ShipStation.`,
        })
      };
    }

    const orderIdSet       = new Set(matchedOrders.map(o => o.orderId));
    const matchedShipments = enriched.filter(s => orderIdSet.has(s.orderId));
    const sp               = splitPending(matchedShipments, billedMap);
    const tiers            = tallyTiers(sp.ppPending);

    return {
      statusCode: 200,
      headers: h,
      body: JSON.stringify({
        mode:         'cf1',
        cf1,
        count:        sp.labelPending.length,
        ppCount:      sp.ppPending.length,
        ordersTagged: matchedOrders.length,
        totalCount:   enriched.length,
        carrierCost:  round(sp.labelPending.reduce((sum, s) => sum + (s.shipmentCost || 0), 0)),
        storeNames:   allStoreNames,
        // Pick & Pack weight-tier order counts (P&P-pending orders)
        ppSmall:      tiers.ppSmall,
        ppStandard:   tiers.ppStandard,
        ppOversized:  tiers.ppOversized,
        ppPendingFromMidMonth: sp.labelsOnly.length,
        orderIds: sp.pending.map(x => orderIdEntry(x, false)),
        billed: {
          count:       sp.fullyBilled.length,
          carrierCost: round(sp.fullyBilled.reduce((s, x) => s + (x.shipmentCost || 0), 0)),
        },
        labelOnlyBilled: {
          count:       sp.labelsOnly.length,
          carrierCost: round(sp.labelsOnly.reduce((s, x) => s + (x.shipmentCost || 0), 0)),
        },
        cf1Window,
      })
    };

  } catch (err) {
    return { statusCode: 500, headers: h, body: JSON.stringify({ error: err.message }) };
  }
};

function round(n) { return Math.round(n * 100) / 100; }
