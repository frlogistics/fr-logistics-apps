// netlify/functions/billing-kpis.js
// PURPOSE: Billing KPI board (billing-kpis.html) — what was invoiced, what was
// dispatched and what FR actually kept, for any period.
//
// GET ?start=YYYY-MM-DD&end=YYYY-MM-DD
//
// An invoice belongs to the period that contains its period_end (the service
// month), not the day it was generated: November invoices generated on Dec 1
// still count as November. Voided / cancelled runs are ignored.
//
// Revenue categories are derived from line_items_json ids:
//   fulfillment  pick_pack_*
//   casillero    drop_shipment, ds_*
//   labels       shipping_label_*            (billed amount, carrier cost incl.)
//   storage      storage_*
//   receiving    inbound_*, sku_intake, receiving*
//   returns      return_proc, returns_combined, removal_order, refurb
//   prep         FBA prep / value-added: labeling, boxing, kitting, bags, wrap,
//                repack, shipment plans, QC, supplies
//   outbound     B2B outbound: outbound_*, carrier_pickup, retail_dist, xdock_*, order_consol
//   other        everything else (disposal, WMS, custom charges, credits…)
//   minimum      total_usd − sum(lines) when > 0 (top-up to the monthly minimum)
//
// Carrier cost = sum(billed_orders.carrier_cost) of the run → label margin and
// "FR revenue" (total − carrier cost) are exact for ShipStation-labelled orders.
// Runs that billed labels but have no billed_orders rows (older invoices,
// manual label lines) are excluded from the margin and their label amount is
// returned as kpis.labelsUntracked — so FR revenue may be overstated by up to
// that carrier cost.
//
// Response:
// { range, prevRange, kpis, prev, byCategory, byClient[], invoices[], trend[] }

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

const CATS = ['fulfillment', 'casillero', 'labels', 'storage', 'receiving', 'returns', 'prep', 'outbound', 'other', 'minimum'];

const PREP_IDS = new Set(['labeling', 'boxing', 'kitting', 'poly_bag', 'bubble_wrap', 'complex_bundle', 'amz_shipment_plan',
  'pal_repack', 'stretch_wrap', 'sorting_box', 'box_upgrade', 'supplies', 'qc', 'qc_hour', 'bundling', 'refurb_pack']);
const OUT_IDS = new Set(['carrier_pickup', 'retail_dist', 'order_consol', 'oversized_pallet']);

function sbHeaders() {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
}

async function sbSelect(path) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`Supabase ${path.split('?')[0]}: ${r.status} ${await r.text()}`);
  return r.json();
}

function catOf(id) {
  const k = String(id || '').toLowerCase();
  if (k.startsWith('pick_pack')) return 'fulfillment';
  if (k === 'drop_shipment' || k.startsWith('ds_')) return 'casillero';
  if (k.startsWith('shipping_label')) return 'labels';
  if (k.startsWith('storage')) return 'storage';
  if (k.startsWith('inbound') || k === 'sku_intake' || k.startsWith('receiving')) return 'receiving';
  if (['return_proc', 'returns_combined', 'removal_order', 'refurb'].includes(k)) return 'returns';
  if (PREP_IDS.has(k)) return 'prep';
  if (k.startsWith('outbound') || k.startsWith('xdock') || OUT_IDS.has(k)) return 'outbound';
  return 'other';
}

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2  = n => Math.round(n * 100) / 100;

function isoDate(d) { return d.toISOString().slice(0, 10); }
function parseDay(s) { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); }
function addDays(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }
function monthKey(s) { return String(s).slice(0, 7); }

// Previous period of the same shape: whole months → same number of whole
// months right before; otherwise the same number of days right before.
function previousRange(start, end) {
  const s = parseDay(start), e = parseDay(end);
  const wholeMonths = s.getUTCDate() === 1 && addDays(e, 1).getUTCDate() === 1;
  if (wholeMonths) {
    const months = (e.getUTCFullYear() - s.getUTCFullYear()) * 12 + (e.getUTCMonth() - s.getUTCMonth()) + 1;
    const ps = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() - months, 1));
    const pe = addDays(s, -1);
    return { start: isoDate(ps), end: isoDate(pe) };
  }
  const days = Math.round((e - s) / 86400000) + 1;
  return { start: isoDate(addDays(s, -days)), end: isoDate(addDays(s, -1)) };
}

function emptyKpis() {
  return {
    total: 0, frRevenue: 0, carrierCost: 0, labelsBilled: 0, labelMargin: 0, labelsUntracked: 0,
    invoices: 0, clients: 0, avgInvoice: 0,
    ssOrders: 0, ppOrders: 0, dsOrders: 0, returns: 0, inboundUnits: 0, outboundCartons: 0,
    minimumTopUp: 0, clientsAtMinimum: 0,
  };
}

// Enrich one billing run with categories and volumes.
function analyzeRun(run, carrier, ssOrders) {
  const cats = Object.fromEntries(CATS.map(c => [c, 0]));
  const vol  = { ppOrders: 0, dsOrders: 0, returns: 0, inboundUnits: 0, outboundCartons: 0 };
  const lines = Array.isArray(run.line_items_json) ? run.line_items_json : [];
  let sum = 0;
  for (const li of lines) {
    const id = String(li.id || '').toLowerCase();
    const t  = num(li.total);
    const q  = num(li.qty);
    cats[catOf(id)] += t;
    sum += t;
    if (id.startsWith('pick_pack')) vol.ppOrders += q;
    if (id === 'drop_shipment') vol.dsOrders += q;
    if (id === 'return_proc') vol.returns += q;
    if (id.startsWith('inbound')) vol.inboundUnits += q;
    if (id.startsWith('outbound_carton')) vol.outboundCartons += q;
  }
  const total = num(run.total_usd);
  const topUp = total - sum > 0.01 ? total - sum : 0;
  cats.minimum += topUp;
  return { cats, vol, total, topUp, carrier, ssOrders };
}

function aggregate(rows) {
  const k = emptyKpis();
  const byCat = Object.fromEntries(CATS.map(c => [c, 0]));
  const clients = new Set(), atMin = new Set();
  for (const x of rows) {
    k.total += x.a.total;
    k.carrierCost += x.a.carrier;
    k.labelsBilled += x.a.cats.labels;
    // Margin only where the carrier cost is known (billed_orders rows exist);
    // label charges on runs without them are reported apart as untracked.
    if (x.a.carrier > 0) k.labelMargin += x.a.cats.labels - x.a.carrier;
    else k.labelsUntracked += x.a.cats.labels;
    k.invoices += 1;
    k.ssOrders += x.a.ssOrders;
    k.ppOrders += x.a.vol.ppOrders;
    k.dsOrders += x.a.vol.dsOrders;
    k.returns += x.a.vol.returns;
    k.inboundUnits += x.a.vol.inboundUnits;
    k.outboundCartons += x.a.vol.outboundCartons;
    k.minimumTopUp += x.a.topUp;
    clients.add(x.key);
    if (x.a.topUp > 0) atMin.add(x.key);
    for (const c of CATS) byCat[c] += x.a.cats[c];
  }
  k.clients = clients.size;
  k.clientsAtMinimum = atMin.size;
  k.frRevenue = k.total - k.carrierCost;
  k.avgInvoice = k.invoices ? k.total / k.invoices : 0;
  for (const f of Object.keys(k)) k[f] = r2(k[f]);
  for (const c of CATS) byCat[c] = r2(byCat[c]);
  return { kpis: k, byCategory: byCat };
}

exports.handler = async (event) => {
  const h = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers: h, body: '' };
  if (!SB_URL || !SB_KEY) return { statusCode: 500, headers: h, body: JSON.stringify({ error: 'Supabase env missing' }) };

  const p = event.queryStringParameters || {};
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const start = (p.start || '').trim(), end = (p.end || '').trim();
  if (!re.test(start) || !re.test(end) || start > end) {
    return { statusCode: 400, headers: h, body: JSON.stringify({ error: 'start and end (YYYY-MM-DD, start ≤ end) required' }) };
  }

  try {
    const prev = previousRange(start, end);
    // Trend: 12 calendar months ending at the month of `end`
    const e = parseDay(end);
    const trendStart = isoDate(new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - 11, 1)));
    const from = [trendStart, prev.start].sort()[0];

    const [runs, clients] = await Promise.all([
      sbSelect(`billing_runs?select=id,invoice_number,client,client_id,client_code,period_start,period_end,total_usd,line_items_json,generated_at,status,invoice_scope` +
               `&period_end=gte.${from}&period_end=lte.${end}&order=period_end.asc&limit=5000`),
      sbSelect(`fr_clients?select=id,client_code,company,name&limit=2000`),
    ]);
    const live = runs.filter(r => !/void|cancel/i.test(r.status || ''));

    // Carrier cost + ShipStation orders per run
    const carrierBy = new Map(), ordersBy = new Map();
    const ids = live.map(r => r.id);
    for (let i = 0; i < ids.length; i += 150) {
      const chunk = ids.slice(i, i + 150);
      const bo = await sbSelect(`billed_orders?select=billing_id,carrier_cost&billing_id=in.(${chunk.join(',')})&limit=50000`);
      for (const b of bo) {
        carrierBy.set(b.billing_id, (carrierBy.get(b.billing_id) || 0) + num(b.carrier_cost));
        ordersBy.set(b.billing_id, (ordersBy.get(b.billing_id) || 0) + 1);
      }
    }

    const cById = new Map(clients.map(c => [c.id, c]));
    const rows = live.map(r => {
      const c = cById.get(r.client_id) || {};
      const key = r.client_code || c.client_code || r.client || r.client_id || '—';
      const name = (c.company && c.company.trim()) || (c.name && c.name.trim()) || r.client || key;
      return { r, key, name, a: analyzeRun(r, carrierBy.get(r.id) || 0, ordersBy.get(r.id) || 0) };
    });

    const inRange = (x, a, b) => x.r.period_end >= a && x.r.period_end <= b;
    const cur  = rows.filter(x => inRange(x, start, end));
    const prv  = rows.filter(x => inRange(x, prev.start, prev.end));
    const A = aggregate(cur), B = aggregate(prv);

    // By client (current period)
    const cm = new Map();
    for (const x of cur) {
      let o = cm.get(x.key);
      if (!o) {
        o = { code: x.key, name: x.name, invoices: 0, total: 0, carrierCost: 0, ssOrders: 0, ppOrders: 0, dsOrders: 0, returns: 0,
              cats: Object.fromEntries(CATS.map(c => [c, 0])) };
        cm.set(x.key, o);
      }
      o.invoices += 1; o.total += x.a.total; o.carrierCost += x.a.carrier;
      o.ssOrders += x.a.ssOrders; o.ppOrders += x.a.vol.ppOrders; o.dsOrders += x.a.vol.dsOrders; o.returns += x.a.vol.returns;
      for (const c of CATS) o.cats[c] += x.a.cats[c];
    }
    const prevByClient = new Map();
    for (const x of prv) prevByClient.set(x.key, (prevByClient.get(x.key) || 0) + x.a.total);
    const byClient = [...cm.values()].map(o => ({
      ...o,
      total: r2(o.total), carrierCost: r2(o.carrierCost), frRevenue: r2(o.total - o.carrierCost),
      share: A.kpis.total ? r2(o.total / A.kpis.total * 100) : 0,
      prevTotal: r2(prevByClient.get(o.code) || 0),
      cats: Object.fromEntries(CATS.map(c => [c, r2(o.cats[c])])),
    })).sort((a, b) => b.total - a.total);

    // Invoices (current period)
    const invoices = cur.map(x => ({
      invoice: x.r.invoice_number, code: x.key, name: x.name,
      periodStart: x.r.period_start, periodEnd: x.r.period_end, generatedAt: x.r.generated_at,
      total: r2(x.a.total), carrierCost: r2(x.a.carrier), topUp: r2(x.a.topUp), ssOrders: x.a.ssOrders,
      scope: x.r.invoice_scope || 'full',
    })).sort((a, b) => b.total - a.total);

    // 12-month trend
    const months = [];
    for (let i = 0; i < 12; i++) {
      const d = new Date(Date.UTC(e.getUTCFullYear(), e.getUTCMonth() - 11 + i, 1));
      months.push(isoDate(d).slice(0, 7));
    }
    const trend = months.map(m => {
      const g = aggregate(rows.filter(x => monthKey(x.r.period_end) === m));
      return { month: m, total: g.kpis.total, frRevenue: g.kpis.frRevenue, invoices: g.kpis.invoices,
               ssOrders: g.kpis.ssOrders, dsOrders: g.kpis.dsOrders, byCategory: g.byCategory };
    });

    return {
      statusCode: 200, headers: h,
      body: JSON.stringify({
        range: { start, end }, prevRange: prev,
        kpis: A.kpis, prev: B.kpis,
        byCategory: A.byCategory, prevByCategory: B.byCategory,
        byClient, invoices, trend,
        updatedAt: new Date().toISOString(),
      }),
    };
  } catch (err) {
    return { statusCode: 500, headers: h, body: JSON.stringify({ error: err.message }) };
  }
};
