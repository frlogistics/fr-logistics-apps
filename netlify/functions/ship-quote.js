// netlify/functions/ship-quote.js
// ─────────────────────────────────────────────────────────────────────────────
// FR-Logistics · Shipping Quoter API (2026-12-08) — backend of ship-quote.html
//
// Quotes shipping for a client's orders and keeps the quote:
//   · parcel        live rates from ShipStation API v2, ONE PACKAGE PER MASTER
//                   CARTON ("SKU = box"), all cartons of an order in a single
//                   multi-package request (UPS / FedEx support it). A carrier
//                   that returns nothing for a multi-package shipment (USPS) is
//                   re-rated per carton type with one package and multiplied —
//                   those rates come back with method 'per_box'.
//   · ltl           typed in from uShip for now. The uShip API will plug in
//                   later; its key goes to Supabase, NOT to Netlify (the site is
//                   at the 4 KB Lambda env limit).
//   · pickup_cartons / pickup_pallet / buyer_carrier   prep only, no carrier.
//
// Markup and prep rules are per client (fr_client_ship_profiles). Without a
// profile the rules are built from the client's contract rates, in this order:
// fr_clients.rate_overrides → fr_client_rates (client row) → DEFAULT row →
// fr_service_catalog. The quote math itself runs in the page; save_quote only
// re-adds the totals so a saved quote can never disagree with its own lines.
//
// When the client approves, create_orders sends the PARCEL orders to
// ShipStation (API v1 /orders/createorders) with the billing tag the Billing
// Generator matches on: advancedOptions.customField1 = fr_clients
// .ss_custom_field_1 for 'ss_cf1' clients, or the store named in
// fr_clients.store_name for 'ss_store' clients. orderKey is stable per quote
// line (fr-sq-<quote id>-<n>), so a retry updates instead of duplicating.
//
// Endpoints (staff only — auth-gate.js lets only staff sessions through and
// sets x-fr-user-email, used as the actor):
//   GET  ?action=carriers                       carriers connected in ShipStation (v2)
//   GET  ?action=client&client_id=<uuid>        client, billing tag, markup, prep
//                                               rules, cartons, recent quotes
//   GET  ?action=quote&id=<uuid>                one saved quote
//   GET  ?action=pending                        what waits for FR: portal requests to
//                                               price + accepted quotes to ship (feeds
//                                               the badge in portal.html and the list
//                                               at the top of ship-quote.html)
//   POST {action:'rates', ship_to, packages, carrier_ids}
//   POST {action:'save_carton', client_id, id?, code, label, short_label, ...}
//   POST {action:'save_profile', client_id, markup_pct, prep, quote_valid_days, pallet_tare_lb, notes}
//   POST {action:'save_quote', id?, client_id, lang, markup_pct, reference, valid_until, orders, extras, meta}
//   POST {action:'set_status', id, status}      draft · sent · approved · expired · cancelled
//   POST {action:'create_orders', id}           approved quote → ShipStation orders
//   POST {action:'mark_handled', id}            accepted quote already worked outside
//                                               (CSV, pickup…) → leaves the pending list
//
// Environment — all exist already, adds NONE:
//   SS_V2_API_KEY (rates, carriers) · SS_API_KEY + SS_API_SECRET (orders, stores)
//   SUPABASE_URL · SUPABASE_SERVICE_KEY
// Tables (migration db/migrations/20261208_ship_quoter.sql, already applied):
//   fr_client_cartons · fr_client_ship_profiles · ship_quotes
//
// Style: Functions v2 (ESM) like shipstation-return.js. Do NOT add
// `export const config = { path }` — Netlify rejects it on this site.
// Netlify cuts a synchronous function at ~10 s, so every outside call has a
// timeout and the rates fallback only runs while there is time left.
// ─────────────────────────────────────────────────────────────────────────────

const SS2 = "https://api.shipstation.com/v2";
const SS1 = "https://ssapi.shipstation.com";

// Netlify.env in production; process.env in local tests.
function env(k) {
  try {
    const n = globalThis.Netlify;
    const v = n && n.env && typeof n.env.get === "function" ? n.env.get(k) : undefined;
    if (v) return v;
  } catch { /* fall through */ }
  return (typeof process !== "undefined" && process.env && process.env[k]) || "";
}

// FR-Logistics warehouse = ship-from of every quote.
export const SHIP_FROM = {
  name: "FR-Logistics",
  company_name: "FR-Logistics Miami",
  phone: "3052403172",
  address_line1: "10893 NW 17th St",
  address_line2: "Unit 121",
  city_locality: "Miami",
  state_province: "FL",
  postal_code: "33172",
  country_code: "US",
  address_residential_indicator: "no",
};

export const MODES = ["parcel", "ltl", "pickup_cartons", "pickup_pallet", "buyer_carrier"];
export const PREP_FIELDS = ["per_order", "per_carton", "handling_per_carton", "per_pallet", "pickup_fee", "pallet_film", "pallet_supply"];
const LTL_LOCATIONS = ["Residence", "BusinessWithLoadingDockOrForklift", "BusinessWithoutLoadingDockOrForklift"];

// Catalog codes the default prep rules are built from → fr_client_rates column.
const RATE_COLS = {
  B2B_RETAIL: "retail_dist",        // order prep (Retail Distribution, per order)
  B2B_CART: "b2b_master_carton",    // per master carton
  FUL_OUT_PAL: "outbound_pallet",   // pallet out (LTL)
  FUL_PICKUP: "carrier_pickup",     // carrier pickup coordination (LTL)
  PRP_STRETCH: "stretch_wrap",      // film per pallet
  INB_CARTON: "inbound_carton",     // handling per box on a customer pickup
  INB_PALLET: "inbound_pallet",     // handling per pallet on a customer pickup
  SUP_PALLET: "pallet_supply",      // new pallet (shown as reference, 0 by default)
};

const STATUS_FLOW = {
  draft: ["sent", "approved", "cancelled"],
  sent: ["approved", "expired", "cancelled", "draft"],
  approved: ["sent", "draft", "cancelled"],
  expired: ["draft", "cancelled"],
  cancelled: ["draft"],
  ordered: [],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SE_ID_RE = /^se-\d+$/i;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

const j = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });

// ─── small utils ────────────────────────────────────────────────────────────
export const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
const clip = (s, n) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, n);
const nowIso = () => new Date().toISOString();

function posNum(x, label, max = 10000) {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0 || n > max) throw new HttpError(400, `${label} must be a number above 0`);
  return round2(n);
}
function posIntOrNull(x) {
  if (x === null || x === undefined || x === "") return null;
  const n = Math.round(Number(x));
  return Number.isFinite(n) && n > 0 ? n : null;
}
function nonNeg(x, max = 100000) {
  const n = Number(x);
  if (!Number.isFinite(n) || n < 0) return 0;
  return round2(Math.min(n, max));
}

export function miamiYYMMDD(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "2-digit", month: "2-digit", day: "2-digit",
  }).formatToParts(d);
  const g = (t) => (p.find((x) => x.type === t) || {}).value || "00";
  return g("year") + g("month") + g("day");
}

async function fetchT(url, opts = {}, ms = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } catch (e) {
    if (e && e.name === "AbortError") throw new HttpError(504, `No answer after ${Math.round(ms / 1000)} s — try again`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Supabase REST ──────────────────────────────────────────────────────────
async function sb(path, { method = "GET", body, prefer } = {}) {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_KEY");
  if (!url || !key) throw new HttpError(500, "SUPABASE env vars missing");
  const headers = { apikey: key, Authorization: `Bearer ${key}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const r = await fetchT(`${url}/rest/v1/${path}`, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  }, 8000);
  const text = await r.text();
  if (!r.ok) {
    const dup = r.status === 409 || /23505|duplicate key/.test(text);
    throw new HttpError(dup ? 409 : 500, `Supabase ${method} ${path.split("?")[0]} ${r.status}: ${text.slice(0, 300)}`, { duplicate: dup });
  }
  return text ? JSON.parse(text) : null;
}

// ─── ShipStation ────────────────────────────────────────────────────────────
function ssErrorText(d) {
  if (!d) return "";
  if (Array.isArray(d.errors) && d.errors.length) return d.errors.map((x) => x && x.message).filter(Boolean).join(" · ");
  return d.message || d.Message || d.ExceptionMessage || "";
}

async function ss2(path, { method = "GET", body, timeout = 8000 } = {}) {
  const key = env("SS_V2_API_KEY");
  if (!key) throw new HttpError(500, "SS_V2_API_KEY missing");
  const r = await fetchT(`${SS2}${path}`, {
    method,
    headers: { "API-Key": key, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }, timeout);
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 300) }; }
  if (!r.ok) {
    const e = new HttpError(r.status === 429 ? 429 : 502, `ShipStation ${r.status}: ${ssErrorText(data) || "request failed"}`);
    e.upstream = r.status;
    throw e;
  }
  return data;
}

async function ss1(path, { method = "GET", body, timeout = 8000 } = {}) {
  const k = env("SS_API_KEY");
  const s = env("SS_API_SECRET");
  if (!k || !s) throw new HttpError(500, "SS_API_KEY / SS_API_SECRET missing");
  const headers = { Authorization: "Basic " + Buffer.from(`${k}:${s}`).toString("base64") };
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetchT(`${SS1}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }, timeout);
  if (r.status === 429) throw new HttpError(429, "ShipStation rate limit — wait a minute and try again");
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { message: text.slice(0, 300) }; }
  if (!r.ok) throw new HttpError(502, `ShipStation ${r.status}: ${ssErrorText(data) || "request failed"}`);
  return data;
}

// ─── Clients, billing tag, prep rules ───────────────────────────────────────
async function getClient(id) {
  if (!UUID_RE.test(String(id || ""))) throw new HttpError(400, "client_id (uuid) required");
  const rows = await sb(`fr_clients?id=eq.${id}&select=*&limit=1`);
  const c = rows && rows[0];
  if (!c) throw new HttpError(404, "Client not found");
  return c;
}

function pickClient(c) {
  return {
    id: c.id,
    client_code: c.client_code || null,
    company: c.company || null,
    name: c.name || null,
    display: (c.company && String(c.company).trim()) || c.name || "",
    email: c.email || null,
    // 2026-12-17: recipients of the quote's Gmail draft + portal mention.
    notify_emails: Array.isArray(c.ship_notify_emails) ? c.ship_notify_emails.filter(Boolean) : [],
    has_portal: !!c.portal_user,
    lang: String(c.lang || "").toUpperCase() === "EN" ? "EN" : "ES",
    shipping_markup: c.shipping_markup == null ? null : Number(c.shipping_markup),
    billing_source: c.billing_source || null,
  };
}

// Which tag makes a ShipStation label reach the Billing Generator for this
// client (same rules as billing-generator.js / billing-shipstation.js).
export function billingTagInfo(c) {
  const source = String(c.billing_source || "").toLowerCase().trim() || null;
  const csvCf1 = c.csv_defaults && typeof c.csv_defaults === "object" ? c.csv_defaults["Custom Field 1"] : "";
  const cf1 = String(c.ss_custom_field_1 || csvCf1 || "").trim();
  const store = String(c.store_name || "").split("|")[0].trim();
  if (source === "ss_store") {
    return {
      source, store_name: store || null, custom_field_1: cf1 || null, ready: !!store,
      reason: store ? null : "This client is billed by ShipStation store, but store_name is empty in Clients.",
    };
  }
  if (source === "ss_cf1") {
    return {
      source, store_name: null, custom_field_1: cf1 || null, ready: !!cf1,
      reason: cf1 ? null : "This client is billed by Custom Field 1, but ss_custom_field_1 is empty in Clients. Orders created now would not reach the Billing Generator.",
    };
  }
  return {
    source, store_name: null, custom_field_1: cf1 || (c.company || c.name || null), ready: true, reason: null,
  };
}

async function contractRates(client) {
  const codes = Object.keys(RATE_COLS).join(",");
  const [byId, defRows, cat] = await Promise.all([
    sb(`fr_client_rates?client_id=eq.${client.id}&limit=1`),
    sb(`fr_client_rates?client_name=eq.DEFAULT&limit=1`),
    sb(`fr_service_catalog?select=service_code,default_rate&service_code=in.(${codes})`),
  ]);
  let row = byId && byId[0];
  if (!row) {
    // Older rate rows are keyed by name only.
    for (const n of [client.company, client.name].filter(Boolean)) {
      const r = await sb(`fr_client_rates?client_name=eq.${encodeURIComponent(n)}&limit=1`);
      if (r && r[0]) { row = r[0]; break; }
    }
  }
  const def = defRows && defRows[0];
  const catMap = Object.fromEntries((cat || []).map((x) => [x.service_code, Number(x.default_rate)]));
  const ovr = client.rate_overrides && typeof client.rate_overrides === "object" ? client.rate_overrides : {};
  const rates = {};
  const sources = {};
  for (const [code, col] of Object.entries(RATE_COLS)) {
    const o = ovr[code];
    if (o !== undefined && o !== null && o !== "" && Number.isFinite(Number(o))) { rates[code] = round2(o); sources[code] = "override"; continue; }
    if (row && row[col] != null) { rates[code] = round2(row[col]); sources[code] = "client"; continue; }
    if (def && def[col] != null) { rates[code] = round2(def[col]); sources[code] = "default"; continue; }
    rates[code] = round2(catMap[code] || 0); sources[code] = "catalog";
  }
  return { rates, sources, has_client_row: !!row };
}

export function defaultPrep(r) {
  return cleanPrep({
    parcel: { per_order: r.B2B_RETAIL, per_carton: r.B2B_CART },
    ltl: { per_order: r.B2B_RETAIL, per_pallet: r.FUL_OUT_PAL, pickup_fee: r.FUL_PICKUP, pallet_film: r.PRP_STRETCH },
    pickup_cartons: { per_order: r.B2B_RETAIL, per_carton: r.B2B_CART, handling_per_carton: r.INB_CARTON },
    pickup_pallet: { per_order: r.B2B_RETAIL, per_carton: r.B2B_CART, per_pallet: r.INB_PALLET },
    buyer_carrier: { per_order: r.B2B_RETAIL, per_carton: r.B2B_CART },
  });
}

export function cleanPrep(p) {
  const out = {};
  for (const m of MODES) {
    const src = (p && typeof p === "object" && p[m] && typeof p[m] === "object") ? p[m] : {};
    out[m] = {};
    for (const f of PREP_FIELDS) out[m][f] = nonNeg(src[f], 10000);
  }
  return out;
}

// Profile rules over the defaults (a field the profile does not carry keeps the default).
export function mergePrep(base, over) {
  const b = cleanPrep(base);
  if (!over || typeof over !== "object") return b;
  const out = {};
  for (const m of MODES) {
    out[m] = { ...b[m] };
    const o = over[m];
    if (o && typeof o === "object") for (const f of PREP_FIELDS) if (o[f] !== undefined && o[f] !== null && o[f] !== "") out[m][f] = nonNeg(o[f], 10000);
  }
  return out;
}

function normCarton(c) {
  return {
    id: c.id,
    code: c.code,
    label: c.label,
    short_label: c.short_label || null,
    units_per_carton: c.units_per_carton == null ? null : Number(c.units_per_carton),
    product_sku: c.product_sku || null,
    length_in: Number(c.length_in),
    width_in: Number(c.width_in),
    height_in: Number(c.height_in),
    weight_lb: Number(c.weight_lb),
    cartons_per_pallet: c.cartons_per_pallet == null ? null : Number(c.cartons_per_pallet),
    active: c.active !== false,
    notes: c.notes || null,
  };
}

// ─── GET actions ────────────────────────────────────────────────────────────
async function actionCarriers() {
  const d = await ss2("/carriers", { timeout: 8000 });
  const carriers = (d && d.carriers ? d.carriers : []).map((c) => {
    const code = String(c.carrier_code || "").toLowerCase();
    const parcel = /(ups|fedex|usps|stamps|endicia|ontrac|dhl_ecommerce)/.test(code) && !/(freight|ltl|amazon|globalpost)/.test(code);
    return {
      carrier_id: c.carrier_id,
      carrier_code: c.carrier_code || null,
      friendly_name: c.friendly_name || c.carrier_code || c.carrier_id,
      nickname: c.nickname || null,
      primary: !!c.primary,
      multi_package: !!c.has_multi_package_supporting_services,
      suggested: parcel,
      services: (c.services || [])
        .filter((s) => s.domestic !== false)
        .map((s) => ({ code: s.service_code, name: s.name, multi: !!s.is_multi_package_supported })),
    };
  });
  return j({ ok: true, carriers });
}

async function actionClient(url) {
  const client = await getClient(url.searchParams.get("client_id"));
  const id = client.id;
  const [profRows, cartons, quotes, contract] = await Promise.all([
    sb(`fr_client_ship_profiles?client_id=eq.${id}&limit=1`),
    sb(`fr_client_cartons?client_id=eq.${id}&order=active.desc,code.asc`),
    sb(`ship_quotes?client_id=eq.${id}&select=id,quote_code,status,reference,order_count,grand_total,valid_until,created_at,updated_at,created_by&order=created_at.desc&limit=30`),
    contractRates(client),
  ]);
  const profile = (profRows && profRows[0]) || null;
  const defPrep = defaultPrep(contract.rates);
  const clientMarkup = client.shipping_markup == null ? 10 : Number(client.shipping_markup);
  const profMarkup = profile && profile.markup_pct != null ? Number(profile.markup_pct) : null;
  return j({
    ok: true,
    client: pickClient(client),
    billing: billingTagInfo(client),
    markup: { client_default: clientMarkup, profile: profMarkup, effective: profMarkup != null ? profMarkup : clientMarkup },
    profile: profile ? {
      markup_pct: profMarkup,
      prep: mergePrep(defPrep, profile.prep),
      quote_valid_days: Number(profile.quote_valid_days || 7),
      pallet_tare_lb: Number(profile.pallet_tare_lb == null ? 45 : profile.pallet_tare_lb),
      notes: profile.notes || null,
      updated_at: profile.updated_at,
      updated_by: profile.updated_by || null,
    } : null,
    default_prep: defPrep,
    contract,
    cartons: (cartons || []).map(normCarton),
    quotes: quotes || [],
  });
}

async function getQuote(id) {
  if (!UUID_RE.test(String(id || ""))) throw new HttpError(400, "id (uuid) required");
  const rows = await sb(`ship_quotes?id=eq.${id}&limit=1`);
  const q = rows && rows[0];
  if (!q) throw new HttpError(404, "Quote not found");
  return q;
}

async function actionQuote(url) {
  const q = await getQuote(url.searchParams.get("id"));
  // LTL bookings already registered for the client portal (Tracking tab).
  const freight = await sb(
    `portal_freight_shipments?quote_id=eq.${q.id}&select=order_n,order_number,carrier,pro_number,bol_number,tracking_url,ship_date,created_at,created_by`
  ).catch(() => []);
  return j({ ok: true, quote: { ...q, freight: Array.isArray(freight) ? freight : [] } });
}

// ─── LTL booking → client portal (portal_freight_shipments) ─────────────────
// Freight booked in uShip never reaches ShipStation, so the client's Tracking
// tab can't see it. Registering the booking here (carrier + PRO/BOL + pickup
// date) makes portal-tracking show it with its boxes and pallets.
const FREIGHT_LINKS = {
  SEFL: "https://www.sefl.com/",
  "SOUTHEASTERN FREIGHT LINES": "https://www.sefl.com/",
  ODFL: "https://www.odfl.com/us/en/tools/trace-track-ltl-freight.html",
  "OLD DOMINION": "https://www.odfl.com/us/en/tools/trace-track-ltl-freight.html",
  ESTES: "https://www.estes-express.com/myestes/shipment-tracking/",
  SAIA: "https://www.saia.com/track",
  XPO: "https://www.xpo.com/track/",
  "R+L": "https://www2.rlcarriers.com/freight/shipping/shipment-tracing",
  "R+L CARRIERS": "https://www2.rlcarriers.com/freight/shipping/shipment-tracing",
  ABF: "https://arcb.com/tools/tracking",
  TFORCE: "https://www.tforcefreight.com/ltl/apps/Tracking",
  AAA: "https://www.aaacooper.com/Tracing",
  "AAA COOPER": "https://www.aaacooper.com/Tracing",
};

async function actionRegisterFreight(b, actor) {
  const q = await getQuote(b.quote_id);
  if (q.status === "cancelled") throw new HttpError(409, "This quote is cancelled.");
  const n = Math.round(Number(b.n));
  const ref = clip(b.ref, 50);
  const orders = Array.isArray(q.orders) ? q.orders : [];
  const o = orders.find((x) => x.n === n && (!ref || x.ref === ref)) || (ref ? orders.find((x) => x.ref === ref) : null);
  if (!o) throw new HttpError(404, "Order not found in the saved quote — save the quote first.");
  if (o.mode !== "ltl") throw new HttpError(400, "Only LTL (pallet) orders are registered as freight.");
  const carrier = clip(b.carrier, 60).toUpperCase();
  if (!carrier) throw new HttpError(400, "Carrier is required (e.g. SEFL).");
  const pro = clip(b.pro_number, 40);
  const bol = clip(b.bol_number, 40);
  if (!pro && !bol) throw new HttpError(400, "Type the PRO or the BOL number.");
  const shipDate = String(b.ship_date || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shipDate)) throw new HttpError(400, "Pickup date is required (YYYY-MM-DD).");
  const url = clip(b.tracking_url, 300);
  if (url && !/^https:\/\//i.test(url)) throw new HttpError(400, "Tracking link must start with https://");
  const boxes = (o.cartons || []).reduce((t, c) => t + (Number(c.qty) || 0), 0);
  const row = {
    client_id: q.client_id,
    client_code: q.client_code || null,
    quote_id: q.id,
    order_n: o.n,
    order_number: o.ref || `${q.quote_code}-${o.n}`,
    recipient: clip(o.name, 80) || null,
    destination: [o.city, o.state].filter(Boolean).join(", ").toUpperCase() || null,
    carrier,
    pro_number: pro || null,
    bol_number: bol || null,
    tracking_url: url || FREIGHT_LINKS[carrier] || null,
    ship_date: shipDate,
    boxes: boxes || null,
    pallets: Math.max(1, Math.round(Number(o.pallets) || 1)),
    status: "Shipped",
    notes: [o.ltl && o.ltl.reference ? `uShip quote ${o.ltl.reference}` : "", o.ltl && o.ltl.liftgate ? "liftgate" : ""].filter(Boolean).join(" · ") || null,
    created_by: actor,
  };
  const r = await sb("portal_freight_shipments?on_conflict=quote_id,order_n", {
    method: "POST", body: row, prefer: "resolution=merge-duplicates,return=representation",
  });
  return j({ ok: true, freight: r && r[0] });
}

// ─── Rates (ShipStation API v2) ─────────────────────────────────────────────
export function buildShipTo(s) {
  s = s || {};
  const country = String(s.country || "US").trim().toUpperCase();
  const zip = String(s.zip || "").trim();
  const state = String(s.state || "").trim().toUpperCase();
  const line1 = clip(s.line1, 100);
  const city = clip(s.city, 50);
  if (country !== "US") throw new HttpError(400, "FR-Logistics only ships inside the US — the country must be US.");
  if (!/^\d{5}(-\d{4})?$/.test(zip)) throw new HttpError(400, `ZIP "${zip || "(empty)"}" is not a valid US ZIP code.`);
  if (!/^[A-Z]{2}$/.test(state)) throw new HttpError(400, `State "${state || "(empty)"}" must be a 2-letter code.`);
  if (!line1 || !city) throw new HttpError(400, "Address line 1 and city are required to rate.");
  return {
    name: clip(s.name, 60) || "Recipient",
    company_name: clip(s.company, 60) || null,
    phone: clip(s.phone, 25) || null,
    address_line1: line1,
    address_line2: clip(s.line2, 100) || null,
    city_locality: city,
    state_province: state,
    postal_code: zip,
    country_code: "US",
    address_residential_indicator: s.residential === false ? "no" : "yes",
  };
}

export function normTypes(packages) {
  const list = Array.isArray(packages) ? packages : [];
  const types = list.map((p, i) => ({
    code: clip(p.code, 40) || `BOX${i + 1}`,
    qty: Math.round(Number(p.qty)),
    length: posNum(p.length, `Length of ${p.code || "box " + (i + 1)}`, 120),
    width: posNum(p.width, `Width of ${p.code || "box " + (i + 1)}`, 120),
    height: posNum(p.height, `Height of ${p.code || "box " + (i + 1)}`, 120),
    weight: posNum(p.weight, `Weight of ${p.code || "box " + (i + 1)}`, 150),
  })).filter((t) => Number.isFinite(t.qty) && t.qty > 0);
  if (!types.length) throw new HttpError(400, "Add at least one carton with a quantity.");
  const total = types.reduce((s, t) => s + t.qty, 0);
  if (total > 200) throw new HttpError(400, `${total} boxes in one order — parcel carriers take up to 200. Quote it as LTL.`);
  return types;
}

export function pkgOf(t) {
  return {
    package_code: "package",
    weight: { value: round2(t.weight), unit: "pound" },
    dimensions: { unit: "inch", length: round2(t.length), width: round2(t.width), height: round2(t.height) },
  };
}

function amt(x) {
  if (x === null || x === undefined) return 0;
  if (typeof x === "number") return x;
  const n = Number(x.amount);
  return Number.isFinite(n) ? n : 0;
}

export function isValidRate(r) {
  if (!r) return false;
  if (Array.isArray(r.error_messages) && r.error_messages.filter(Boolean).length) return false;
  if (String(r.validation_status || "").toLowerCase() === "invalid") return false;
  return amt(r.shipping_amount) > 0;
}

export function normalizeRate(r, method = "multi", mult = 1) {
  const parts = {
    shipping: amt(r.shipping_amount),
    insurance: amt(r.insurance_amount),
    confirmation: amt(r.confirmation_amount),
    other: amt(r.other_amount),
    tax: amt(r.tax_amount),
  };
  const sum = parts.shipping + parts.insurance + parts.confirmation + parts.other + parts.tax;
  const scaled = {};
  for (const k of Object.keys(parts)) scaled[k] = round2(parts[k] * mult);
  return {
    carrier_id: r.carrier_id || null,
    carrier_code: r.carrier_code || null,
    carrier: r.carrier_nickname || r.carrier_friendly_name || r.carrier_code || r.carrier_id || "",
    carrier_name: r.carrier_friendly_name || r.carrier_code || "",
    service_code: r.service_code || null,
    service: r.service_type || r.service_code || "",
    package_type: r.package_type || null,
    amount: round2(sum * mult),
    parts: scaled,
    currency: (r.shipping_amount && r.shipping_amount.currency) || "usd",
    delivery_days: r.delivery_days != null ? r.delivery_days : (r.carrier_delivery_days || null),
    estimated_delivery_date: r.estimated_delivery_date || null,
    guaranteed: !!r.guaranteed_service,
    negotiated: !!r.negotiated_rate,
    method,
    warnings: (Array.isArray(r.warning_messages) ? r.warning_messages : []).filter(Boolean).slice(0, 3),
  };
}

// perType: [{ qty, rates: [normalized one-package rates] }]. Keeps the services
// every carton type got, and adds them up box by box.
export function combinePerBox(perType) {
  if (!perType.length || perType.some((p) => !p.rates.length)) return [];
  const key = (r) => `${r.carrier_id}|${r.service_code}|${r.package_type || ""}`;
  const maps = perType.map((p) => new Map(p.rates.map((r) => [key(r), r])));
  const out = [];
  for (const [k, first] of maps[0]) {
    if (!maps.every((m) => m.has(k))) continue;
    let total = 0;
    const parts = { shipping: 0, insurance: 0, confirmation: 0, other: 0, tax: 0 };
    maps.forEach((m, i) => {
      const r = m.get(k);
      total += r.amount * perType[i].qty;
      for (const p of Object.keys(parts)) parts[p] += (r.parts[p] || 0) * perType[i].qty;
    });
    for (const p of Object.keys(parts)) parts[p] = round2(parts[p]);
    out.push({ ...first, amount: round2(total), parts, method: "per_box" });
  }
  return out;
}

async function ratesCall(carrierIds, shipTo, packages, timeout) {
  const data = await ss2("/rates", {
    method: "POST",
    timeout,
    body: {
      rate_options: { carrier_ids: carrierIds },
      shipment: { validate_address: "no_validation", ship_from: SHIP_FROM, ship_to: shipTo, packages },
    },
  });
  const rr = (data && (data.rate_response || data)) || {};
  return {
    rates: Array.isArray(rr.rates) ? rr.rates : [],
    invalid: Array.isArray(rr.invalid_rates) ? rr.invalid_rates : [],
    errors: Array.isArray(rr.errors) ? rr.errors : [],
  };
}

function collectErrors(res) {
  const out = [];
  for (const r of res.invalid || []) {
    const msg = (r.error_messages || []).filter(Boolean).join(" · ");
    if (msg) out.push({ carrier_id: r.carrier_id || null, carrier: r.carrier_friendly_name || r.carrier_code || null, message: msg });
  }
  for (const e of res.errors || []) {
    if (e && e.message) out.push({ carrier_id: e.carrier_id || null, carrier: e.carrier_name || e.carrier_code || null, message: e.message });
  }
  return out;
}

function dedupeErrors(list) {
  const seen = new Set();
  return list.filter((e) => {
    const k = `${e.carrier_id}|${e.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 12);
}

async function perBoxRates(carrierIds, shipTo, types, budgetMs) {
  const out = { rates: [], errors: [], used: [] };
  const results = await Promise.all(carrierIds.map(async (cid) => {
    try {
      const perType = await Promise.all(types.map(async (t) => {
        const r = await ratesCall([cid], shipTo, [pkgOf(t)], budgetMs);
        return { qty: t.qty, rates: r.rates.filter(isValidRate).map((x) => normalizeRate(x, "single")), errors: collectErrors(r) };
      }));
      const combined = combinePerBox(perType);
      return { cid, rates: combined, errors: combined.length ? [] : perType.flatMap((p) => p.errors) };
    } catch (e) {
      return { cid, rates: [], errors: [{ carrier_id: cid, message: e.message }] };
    }
  }));
  for (const r of results) {
    if (r.rates.length) { out.rates.push(...r.rates); out.used.push(r.cid); }
    out.errors.push(...r.errors);
  }
  return out;
}

async function actionRates(b) {
  const t0 = Date.now();
  const shipTo = buildShipTo(b.ship_to);
  const types = normTypes(b.packages);
  const carrierIds = [...new Set((Array.isArray(b.carrier_ids) ? b.carrier_ids : []).map(String))]
    .filter((x) => SE_ID_RE.test(x)).slice(0, 10);
  if (!carrierIds.length) throw new HttpError(400, "Pick at least one carrier in the Carriers section.");
  const packages = types.flatMap((t) => Array.from({ length: t.qty }, () => pkgOf(t)));
  const multi = packages.length > 1;

  let rates = [];
  let errors = [];
  let perBoxUsed = [];
  let firstError = null;
  try {
    const first = await ratesCall(carrierIds, shipTo, packages, 6500);
    rates = first.rates.filter(isValidRate).map((r) => normalizeRate(r, multi ? "multi" : "single"));
    errors = collectErrors(first);
  } catch (e) {
    // A whole-request failure on a multi-box shipment can come from one carrier
    // that does not take multi-package; the per-box pass below tells them apart.
    if (!multi) throw e;
    firstError = e;
  }

  const rated = new Set(rates.map((r) => r.carrier_id));
  const missing = carrierIds.filter((id) => !rated.has(id));
  const elapsed = Date.now() - t0;
  // Re-rate box by box only while it stays cheap: at most 10 extra calls, and
  // only with time left inside Netlify's ~10 s.
  if (multi && missing.length && missing.length * types.length <= 10 && elapsed < 5500) {
    const budget = Math.max(1500, Math.min(3500, 9000 - elapsed));
    const fb = await perBoxRates(missing, shipTo, types, budget);
    rates.push(...fb.rates);
    perBoxUsed = fb.used;
    errors.push(...fb.errors);
  }
  if (!rates.length && firstError) throw firstError;

  rates.sort((a, b2) => a.amount - b2.amount);
  const withRates = new Set(rates.map((r) => r.carrier_id));
  return j({
    ok: true,
    rates: rates.slice(0, 40),
    errors: dedupeErrors(errors.filter((e) => !e.carrier_id || !withRates.has(e.carrier_id))),
    packages: packages.length,
    residential: shipTo.address_residential_indicator === "yes",
    per_box_carriers: perBoxUsed,
    rated_at: nowIso(),
    elapsed_ms: Date.now() - t0,
  });
}

// ─── Cartons & profile ──────────────────────────────────────────────────────
async function actionSaveCarton(b) {
  if (!UUID_RE.test(String(b.client_id || ""))) throw new HttpError(400, "client_id (uuid) required");
  const code = clip(b.code, 40);
  if (!code) throw new HttpError(400, "Carton code is required (it is the SKU on the order).");
  const row = {
    client_id: b.client_id,
    code,
    label: clip(b.label, 80) || code,
    short_label: clip(b.short_label, 30) || null,
    units_per_carton: posIntOrNull(b.units_per_carton),
    product_sku: clip(b.product_sku, 60) || null,
    length_in: posNum(b.length_in, "Length (in)", 120),
    width_in: posNum(b.width_in, "Width (in)", 120),
    height_in: posNum(b.height_in, "Height (in)", 120),
    weight_lb: posNum(b.weight_lb, "Weight (lb)", 150),
    cartons_per_pallet: posIntOrNull(b.cartons_per_pallet),
    active: b.active !== false,
    notes: clip(b.notes, 300) || null,
  };
  try {
    if (b.id) {
      if (!UUID_RE.test(String(b.id))) throw new HttpError(400, "Bad carton id");
      const r = await sb(`fr_client_cartons?id=eq.${b.id}&client_id=eq.${b.client_id}`, {
        method: "PATCH", body: row, prefer: "return=representation",
      });
      if (!r || !r.length) throw new HttpError(404, "Carton not found for this client");
      return j({ ok: true, carton: normCarton(r[0]) });
    }
    const r = await sb("fr_client_cartons", { method: "POST", body: row, prefer: "return=representation" });
    return j({ ok: true, carton: normCarton(r[0]) });
  } catch (e) {
    if (e.extra && e.extra.duplicate) throw new HttpError(409, `This client already has a carton with code ${code}.`);
    throw e;
  }
}

async function actionSaveProfile(b, actor) {
  const client = await getClient(b.client_id);
  let markup = null;
  if (b.markup_pct !== null && b.markup_pct !== undefined && b.markup_pct !== "") {
    const m = Number(b.markup_pct);
    if (!Number.isFinite(m) || m < 0 || m > 200) throw new HttpError(400, "Markup must be between 0 and 200 %");
    markup = round2(m);
  }
  const days = Math.round(Number(b.quote_valid_days || 7));
  const row = {
    client_id: client.id,
    markup_pct: markup,
    prep: cleanPrep(b.prep),
    quote_valid_days: Number.isFinite(days) ? Math.min(90, Math.max(1, days)) : 7,
    pallet_tare_lb: b.pallet_tare_lb === undefined || b.pallet_tare_lb === "" ? 45 : nonNeg(b.pallet_tare_lb, 500),
    notes: clip(b.notes, 500) || null,
    updated_by: actor,
  };
  const r = await sb("fr_client_ship_profiles?on_conflict=client_id", {
    method: "POST", body: row, prefer: "resolution=merge-duplicates,return=representation",
  });
  return j({ ok: true, profile: r && r[0] });
}

// ─── Quotes ─────────────────────────────────────────────────────────────────
export function pickNextCode(base, existing) {
  const set = new Set(existing || []);
  if (!set.has(base)) return base;
  for (let i = 2; i < 100; i++) if (!set.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now() % 100000}`;
}

async function nextQuoteCode(clientCode) {
  const code = String(clientCode || "CLIENT").toUpperCase().replace(/[^A-Z0-9_]/g, "").slice(0, 12) || "CLIENT";
  const base = `SQ-${code}-${miamiYYMMDD()}`;
  const rows = await sb(`ship_quotes?select=quote_code&quote_code=like.${encodeURIComponent(base)}*`);
  return pickNextCode(base, (rows || []).map((r) => r.quote_code));
}

export function cleanOrder(o, i) {
  o = o || {};
  const mode = MODES.includes(o.mode) ? o.mode : "parcel";
  const cartons = (Array.isArray(o.cartons) ? o.cartons : []).slice(0, 20).map((c) => ({
    code: clip(c.code, 40),
    label: clip(c.label, 80),
    short: clip(c.short, 30),
    qty: Math.max(0, Math.round(num(c.qty))),
    length: nonNeg(c.length, 120),
    width: nonNeg(c.width, 120),
    height: nonNeg(c.height, 120),
    weight: nonNeg(c.weight, 150),
  })).filter((c) => c.code && c.qty > 0);
  const rate = o.rate && typeof o.rate === "object" ? {
    carrier_id: clip(o.rate.carrier_id, 20),
    carrier: clip(o.rate.carrier, 60),
    carrier_name: clip(o.rate.carrier_name, 60),
    service_code: clip(o.rate.service_code, 60),
    service: clip(o.rate.service, 80),
    amount: nonNeg(o.rate.amount),
    delivery_days: o.rate.delivery_days == null ? null : clip(o.rate.delivery_days, 10),
    method: clip(o.rate.method, 10),
    negotiated: !!o.rate.negotiated,
  } : null;
  const rates = (Array.isArray(o.rates) ? o.rates : []).slice(0, 12).map((r) => ({
    carrier_id: clip(r.carrier_id, 20), carrier: clip(r.carrier, 60), carrier_name: clip(r.carrier_name, 60),
    service_code: clip(r.service_code, 60), service: clip(r.service, 80), amount: nonNeg(r.amount),
    delivery_days: r.delivery_days == null ? null : clip(r.delivery_days, 10), method: clip(r.method, 10), negotiated: !!r.negotiated,
  }));
  const ltl = o.ltl && typeof o.ltl === "object" ? {
    provider: "uship",
    cost: nonNeg(o.ltl.cost),
    location_type: LTL_LOCATIONS.includes(o.ltl.location_type) ? o.ltl.location_type : "Residence",
    liftgate: !!o.ltl.liftgate,
    reference: clip(o.ltl.reference, 60),
  } : null;
  const prep = o.prep && typeof o.prep === "object" ? {
    total: nonNeg(o.prep.total),
    lines: (Array.isArray(o.prep.lines) ? o.prep.lines : []).slice(0, 10).map((l) => ({ key: clip(l.key, 30), amount: nonNeg(l.amount), qty: num(l.qty), rate: nonNeg(l.rate) })),
  } : { total: 0, lines: [] };
  const alt = o.alt && typeof o.alt === "object" ? { mode: MODES.includes(o.alt.mode) ? o.alt.mode : null, prep: nonNeg(o.alt.prep), total: nonNeg(o.alt.total) } : null;
  // Priced = the order has what its mode needs (a chosen rate, an LTL cost).
  const priced = mode === "parcel" ? !!(rate && rate.amount > 0) : mode === "ltl" ? !!(ltl && ltl.cost > 0) : true;
  return {
    n: i + 1,
    ref: clip(o.ref, 50),
    name: clip(o.name, 60),
    company: clip(o.company, 60),
    phone: clip(o.phone, 25),
    email: clip(o.email, 80),
    line1: clip(o.line1, 100),
    line2: clip(o.line2, 100),
    city: clip(o.city, 50),
    state: clip(o.state, 2).toUpperCase(),
    zip: clip(o.zip, 10),
    country: "US",
    residential: o.residential !== false,
    mode,
    cartons,
    boxes: cartons.reduce((s, c) => s + c.qty, 0),
    weight_lb: nonNeg(o.weight_lb, 100000),
    pallets: Math.max(0, Math.round(num(o.pallets))),
    pallet_height_in: nonNeg(o.pallet_height_in, 120),
    pallet_weight_lb: nonNeg(o.pallet_weight_lb, 100000),
    rate,
    rates,
    rated_at: clip(o.rated_at, 30) || null,
    ltl,
    prep,
    alt,
    show_alt: !!o.show_alt,
    priced,
    shipping_cost: nonNeg(o.shipping_cost),
    shipping_billed: nonNeg(o.shipping_billed),
    total: nonNeg(o.total),
    note_client: clip(o.note_client, 400),
    ask_client: clip(o.ask_client, 200),
  };
}

function cleanMeta(m) {
  m = m && typeof m === "object" ? m : {};
  return {
    subject: clip(m.subject, 160),
    greeting: clip(m.greeting, 80),
    intro: clip(m.intro, 600),
    amber: clip(m.amber, 600),
    asks: clip(m.asks, 600),
    show_markup: !!m.show_markup,
    sign_name: clip(m.sign_name, 60),
    // Prep rules and pallet tare used by this quote, so reopening it later
    // gives the same numbers even if the client's profile changed.
    rules: m.rules && typeof m.rules === "object" ? cleanPrep(m.rules) : null,
    pallet_tare_lb: m.pallet_tare_lb === undefined || m.pallet_tare_lb === null || m.pallet_tare_lb === "" ? null : nonNeg(m.pallet_tare_lb, 500),
  };
}

// Totals are recomputed from the lines; a line whose total is not its
// shipping + prep is refused, so a saved quote never disagrees with itself.
export function checkTotals(orders, extras) {
  let shipping_cost = 0, shipping_billed = 0, prep_total = 0, orders_total = 0;
  orders.forEach((o, i) => {
    const sc = round2(o.shipping_cost), sbl = round2(o.shipping_billed), pt = round2(o.prep ? o.prep.total : 0), tt = round2(o.total);
    if (Math.abs(round2(sbl + pt) - tt) > 0.011) {
      throw new HttpError(400, `Order ${i + 1}: total ${tt.toFixed(2)} is not shipping ${sbl.toFixed(2)} + prep ${pt.toFixed(2)}`);
    }
    shipping_cost += sc; shipping_billed += sbl; prep_total += pt; orders_total += tt;
  });
  const extras_total = (extras || []).reduce((s, x) => s + num(x.amount), 0);
  return {
    shipping_cost: round2(shipping_cost),
    shipping_billed: round2(shipping_billed),
    prep_total: round2(prep_total),
    extras_total: round2(extras_total),
    grand_total: round2(orders_total + extras_total),
  };
}

// ─── Waiting for FR (badge + list) ──────────────────────────────────────────
// A request counts from the moment the client sends it until FR marks it sent.
// It is recognised by created_by ("portal:<email>"), which no save touches.
// An accepted quote counts until its ShipStation orders exist, every LTL order
// has its booking (quotes without parcels), or someone marks it done.
export function isHandled(q, bookedLtl) {
  const doneAt = q.meta && q.meta.fr_handled_at;
  // Accepted again after being marked done (reopened quote) → counts again.
  if (doneAt && (!q.approved_at || Date.parse(doneAt) >= Date.parse(q.approved_at))) return true;
  const orders = Array.isArray(q.orders) ? q.orders : [];
  const ltl = orders.filter((o) => o.mode === "ltl");
  if (ltl.length && ltl.length === orders.length) return ltl.every((o) => bookedLtl.has(`${q.id}:${o.n}`));
  return false;
}

async function actionPending() {
  const cols = "id,quote_code,client_id,client_code,status,reference,order_count,grand_total,created_at,updated_at,sent_at,approved_at,meta";
  const [drafts, approved] = await Promise.all([
    sb(`ship_quotes?status=eq.draft&created_by=like.portal:*&select=${cols}&order=created_at.asc&limit=100`),
    sb(`ship_quotes?status=eq.approved&select=${cols},orders&order=approved_at.asc&limit=100`),
  ]);
  const ids = (approved || []).map((q) => q.id);
  const booked = new Set();
  if (ids.length) {
    const f = await sb(`portal_freight_shipments?quote_id=in.(${ids.join(",")})&select=quote_id,order_n`);
    (f || []).forEach((x) => booked.add(`${x.quote_id}:${x.order_n}`));
  }
  const accepted = (approved || []).filter((q) => !isHandled(q, booked));
  const all = [...(drafts || []), ...accepted];
  const names = {};
  const clientIds = [...new Set(all.map((q) => q.client_id))];
  if (clientIds.length) {
    const c = await sb(`fr_clients?id=in.(${clientIds.join(",")})&select=id,company,name`);
    (c || []).forEach((x) => { names[x.id] = x.company || x.name; });
  }
  const row = (q, since) => ({
    id: q.id, quote_code: q.quote_code, client_id: q.client_id,
    client: names[q.client_id] || q.client_code || "Client",
    reference: q.reference || null, order_count: q.order_count,
    grand_total: round2(q.grand_total), since,
    note: clip(q.meta && q.meta.request_note, 600) || null,
  });
  return j({
    ok: true,
    // A quote FR already sent and took back to draft waits since it was reopened.
    requests: (drafts || []).map((q) => row(q, q.sent_at ? q.updated_at : q.created_at)),
    accepted: accepted.map((q) => row(q, q.approved_at || q.updated_at)),
  });
}

// ─── All quotes (board in ship-quote.html, 2026-12-21) ──────────────────────
// Every quote of every client (latest 600), with a display status:
//   requested = the client's portal request FR has not priced yet
//   expired   = sent, and valid_until is past (the row itself stays 'sent')
// plus a lowercase search text with recipients / cities / refs so the page
// can filter without another round trip. FR cost and markup never matter
// here, only what the client was quoted.
export function viewStatus(q, today) {
  if (q.status === "draft") return String(q.created_by || "").startsWith("portal:") ? "requested" : "draft";
  if (q.status === "sent" && q.valid_until && q.valid_until < today) return "expired";
  return q.status;
}
async function actionList() {
  const cols = "id,quote_code,client_id,client_code,status,reference,order_count,grand_total,valid_until,created_at,updated_at,sent_at,approved_at,ordered_at,created_by,updated_by,meta,orders";
  const rows = (await sb(`ship_quotes?select=${cols}&order=created_at.desc&limit=600`)) || [];
  const ids = [...new Set(rows.map((q) => q.client_id))];
  const names = {};
  if (ids.length) {
    const c = await sb(`fr_clients?id=in.(${ids.join(",")})&select=id,company,name`);
    (c || []).forEach((x) => { names[x.id] = x.company || x.name; });
  }
  const approvedIds = rows.filter((q) => q.status === "approved").map((q) => q.id);
  const booked = new Set();
  if (approvedIds.length) {
    const f = await sb(`portal_freight_shipments?quote_id=in.(${approvedIds.join(",")})&select=quote_id,order_n`);
    (f || []).forEach((x) => booked.add(`${x.quote_id}:${x.order_n}`));
  }
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const quotes = rows.map((q) => {
    const orders = Array.isArray(q.orders) ? q.orders : [];
    const view = viewStatus(q, today);
    const meta = q.meta || {};
    const dest = orders.map((o) => [o.name || o.company, [o.city, o.state].filter(Boolean).join(", ")].filter(Boolean).join(" · "));
    const modes = [...new Set(orders.map((o) => o.mode).filter(Boolean))];
    const boxes = orders.reduce((n, o) => n + (Array.isArray(o.cartons) ? o.cartons.reduce((m, c) => m + (Number(c.qty) || 0), 0) : Number(o.boxes) || 0), 0);
    return {
      id: q.id, quote_code: q.quote_code, client_id: q.client_id,
      client: names[q.client_id] || q.client_code || "Client", client_code: q.client_code,
      status: q.status, view, reference: q.reference || "",
      order_count: q.order_count || orders.length, boxes, modes,
      grand_total: round2(q.grand_total), valid_until: q.valid_until,
      created_at: q.created_at, updated_at: q.updated_at, sent_at: q.sent_at,
      approved_at: q.approved_at, ordered_at: q.ordered_at,
      source: String(q.created_by || "").startsWith("portal:") ? "portal" : "fr",
      created_by: q.created_by || null, updated_by: q.updated_by || null,
      client_answer: meta.client_approved_by ? `accepted by ${meta.client_approved_by}` : meta.client_voided_by ? `voided by ${meta.client_voided_by}` : null,
      request_note: clip(meta.request_note, 300) || null,
      needs_action: view === "requested" || (q.status === "approved" && !isHandled(q, booked)),
      destinations: dest.slice(0, 4), more_destinations: Math.max(0, dest.length - 4),
      search: [q.quote_code, q.reference, names[q.client_id], q.client_code, ...orders.flatMap((o) => [o.ref, o.name, o.company, o.city, o.state, o.zip])]
        .filter(Boolean).join(" ").toLowerCase(),
    };
  });
  return j({ ok: true, today, quotes });
}

async function actionMarkHandled(b, actor) {
  const q = await getQuote(b.id);
  if (q.status !== "approved") throw new HttpError(409, "Only an accepted quote can be marked done.");
  const meta = { ...(q.meta || {}), fr_handled_at: nowIso(), fr_handled_by: actor };
  await sb(`ship_quotes?id=eq.${q.id}&status=eq.approved`, { method: "PATCH", body: { meta, updated_by: actor }, prefer: "return=minimal" });
  return j({ ok: true });
}

// What the portal and the pending list wrote in meta; the quoter page doesn't
// send it back, so a save must carry it over instead of erasing it.
const KEEP_META = ["requested_by", "requested_at", "request_note", "client_approved_by", "client_approved_at", "client_voided_by", "client_voided_at", "fr_handled_at", "fr_handled_by"];
export function keepMeta(cur, next) {
  const out = { ...next };
  for (const k of KEEP_META) if (cur && cur[k] != null) out[k] = cur[k];
  return out;
}

async function actionSaveQuote(b, actor) {
  const client = await getClient(b.client_id);
  const rawOrders = Array.isArray(b.orders) ? b.orders : [];
  if (!rawOrders.length) throw new HttpError(400, "Add at least one order before saving.");
  if (rawOrders.length > 100) throw new HttpError(400, "Up to 100 orders per quote.");
  const orders = rawOrders.map(cleanOrder);
  const extras = (Array.isArray(b.extras) ? b.extras : []).slice(0, 20)
    .map((x) => ({ label: clip(x && x.label, 120), amount: nonNeg(x && x.amount) }))
    .filter((x) => x.label);
  const totals = checkTotals(orders, extras);
  const m = Number(b.markup_pct);
  if (!Number.isFinite(m) || m < 0 || m > 200) throw new HttpError(400, "Markup must be between 0 and 200 %");
  const row = {
    client_id: client.id,
    client_code: client.client_code || null,
    lang: String(b.lang || "").toUpperCase() === "EN" ? "EN" : "ES",
    markup_pct: round2(m),
    reference: clip(b.reference, 60) || null,
    valid_until: /^\d{4}-\d{2}-\d{2}$/.test(String(b.valid_until || "")) ? b.valid_until : null,
    orders,
    extras,
    meta: cleanMeta(b.meta),
    order_count: orders.length,
    ...totals,
    updated_by: actor,
  };

  if (b.id) {
    const cur = await getQuote(b.id);
    if (cur.client_id !== client.id) throw new HttpError(400, "This quote belongs to another client.");
    if (cur.status === "ordered" || cur.status === "cancelled") {
      throw new HttpError(409, `This quote is ${cur.status} and can't be edited. Start a new quote instead.`);
    }
    row.meta = keepMeta(cur.meta, row.meta);
    const r = await sb(`ship_quotes?id=eq.${cur.id}`, { method: "PATCH", body: row, prefer: "return=representation" });
    return j({ ok: true, quote: r && r[0] });
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const quote_code = await nextQuoteCode(client.client_code);
    try {
      const r = await sb("ship_quotes", {
        method: "POST",
        body: { ...row, quote_code, status: "draft", created_by: actor },
        prefer: "return=representation",
      });
      return j({ ok: true, quote: r && r[0] });
    } catch (e) {
      if (e.extra && e.extra.duplicate && attempt < 3) continue;   // two saves in the same second
      throw e;
    }
  }
  throw new HttpError(500, "Could not assign a quote number");
}

async function actionSetStatus(b, actor) {
  const q = await getQuote(b.id);
  const to = String(b.status || "");
  const allowed = STATUS_FLOW[q.status] || [];
  if (!allowed.includes(to)) throw new HttpError(409, `A ${q.status} quote can't be marked ${to || "(empty)"}.`);
  if (to === "sent" || to === "approved") {
    const unpriced = (q.orders || []).filter((o) => o.priced === false).map((o) => o.n);
    if (unpriced.length) throw new HttpError(409, `Price order ${unpriced.join(", ")} first (rate or LTL cost missing).`);
  }
  const patch = { status: to, updated_by: actor };
  if (to === "sent") patch.sent_at = nowIso();
  if (to === "approved") patch.approved_at = nowIso();
  const r = await sb(`ship_quotes?id=eq.${q.id}`, { method: "PATCH", body: patch, prefer: "return=representation" });
  return j({ ok: true, quote: r && r[0] });
}

// ─── ShipStation orders (API v1) ────────────────────────────────────────────
function cartonLine(c) {
  return `${c.qty}× ${c.code} (${c.length}×${c.width}×${c.height} in, ${c.weight} lb)`;
}

export function buildV1Order(q, client, o, tag) {
  const boxes = o.cartons.reduce((s, c) => s + c.qty, 0);
  const lb = round2(o.cartons.reduce((s, c) => s + c.qty * c.weight, 0));
  const single = o.cartons.length === 1 && o.cartons[0].qty === 1 ? o.cartons[0] : null;
  const quoted = o.rate ? `${o.rate.service || o.rate.service_code} — carrier cost $${round2(o.rate.amount).toFixed(2)}${o.rate.method === "per_box" ? " (box by box)" : ""}` : "no rate";
  const notes = [
    `Shipping quote ${q.quote_code} · order ${o.n}`,
    `${boxes} box${boxes === 1 ? "" : "es"}, one package per box: ${o.cartons.map(cartonLine).join(" + ")}`,
    `Quoted: ${quoted}`,
    o.note_client ? `Note: ${o.note_client}` : "",
  ].filter(Boolean).join("\n");
  const adv = { customField2: q.quote_code, source: "FR Shipping Quoter" };
  if (tag.custom_field_1) adv.customField1 = tag.custom_field_1;
  if (tag.store_id) adv.storeId = tag.store_id;
  const order = {
    orderNumber: o.ref || `${q.quote_code}-${o.n}`,
    orderKey: `fr-sq-${q.id}-${o.n}`,
    orderDate: nowIso(),
    orderStatus: "awaiting_shipment",
    billTo: { name: client.company || client.name || "FR-Logistics client" },
    shipTo: {
      name: o.name || "Recipient",
      company: o.company || null,
      street1: o.line1,
      street2: o.line2 || null,
      city: o.city,
      state: o.state,
      postalCode: o.zip,
      country: "US",
      phone: o.phone || null,
      residential: o.residential !== false,
    },
    items: o.cartons.map((c) => ({
      lineItemKey: c.code,
      sku: c.code,
      name: c.label || c.code,
      quantity: c.qty,
      unitPrice: 0,
      weight: { value: round2(c.weight), units: "pounds" },
    })),
    weight: { value: lb, units: "pounds" },
    internalNotes: notes,
    advancedOptions: adv,
  };
  if (o.email) order.customerEmail = o.email;
  if (o.rate && o.rate.service) order.requestedShippingService = o.rate.service;
  if (single) order.dimensions = { units: "inches", length: single.length, width: single.width, height: single.height };
  return order;
}

async function resolveBillingTag(client) {
  const info = billingTagInfo(client);
  if (!info.ready) throw new HttpError(409, info.reason);
  if (info.source === "ss_store") {
    const names = String(client.store_name || "").split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const stores = await ss1("/stores?showInactive=false", { timeout: 6000 });
    const st = (Array.isArray(stores) ? stores : []).find((s) => names.includes(String(s.storeName || "").trim().toLowerCase()));
    if (!st) throw new HttpError(409, `There is no active ShipStation store named "${client.store_name}".`);
    return { custom_field_1: info.custom_field_1, store_id: st.storeId, store_name: st.storeName };
  }
  return { custom_field_1: info.custom_field_1, store_id: null, store_name: null };
}

async function actionCreateOrders(b, actor) {
  const q = await getQuote(b.id);
  if (q.status === "ordered") throw new HttpError(409, "The ShipStation orders for this quote were already created.");
  if (q.status !== "approved") throw new HttpError(409, "Mark the quote approved first (the client's written OK).");
  const parcels = (q.orders || []).filter((o) => o.mode === "parcel");
  if (!parcels.length) throw new HttpError(400, "This quote has no parcel orders — LTL and pickups don't go to ShipStation.");
  const bad = parcels.filter((o) => !o.line1 || !o.city || !o.state || !o.zip || !o.cartons || !o.cartons.length);
  if (bad.length) throw new HttpError(400, `Complete the address and cartons of order ${bad.map((o) => o.n).join(", ")} first.`);
  const client = await getClient(q.client_id);
  const tag = await resolveBillingTag(client);
  const payload = parcels.map((o) => buildV1Order(q, client, o, tag));
  const res = await ss1("/orders/createorders", { method: "POST", body: payload, timeout: 9000 });
  const results = (res && Array.isArray(res.results) ? res.results : []).map((r) => ({
    order_number: r.orderNumber, order_id: r.orderId || null, order_key: r.orderKey,
    success: !!r.success, error: r.errorMessage || null,
  }));
  const allOk = results.length === payload.length && results.every((r) => r.success);
  const patch = {
    ss_orders: { created_at: nowIso(), by: actor, custom_field_1: tag.custom_field_1 || null, store: tag.store_name || null, results },
    updated_by: actor,
  };
  if (allOk) { patch.status = "ordered"; patch.ordered_at = nowIso(); }
  const r = await sb(`ship_quotes?id=eq.${q.id}`, { method: "PATCH", body: patch, prefer: "return=representation" });
  return j({ ok: allOk, results, quote: r && r[0] }, allOk ? 200 : 207);
}

// ─── Handler ────────────────────────────────────────────────────────────────
export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const actor = req.headers.get("x-fr-user-email") || null;   // set by auth-gate.js
  try {
    if (req.method === "GET") {
      const url = new URL(req.url);
      const action = url.searchParams.get("action") || "";
      if (action === "carriers") return await actionCarriers();
      if (action === "client") return await actionClient(url);
      if (action === "quote") return await actionQuote(url);
      if (action === "pending") return await actionPending();
      if (action === "list") return await actionList();
      throw new HttpError(400, `unknown GET action: ${action || "(none)"}`);
    }
    if (req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      switch (b.action) {
        case "rates": return await actionRates(b);
        case "save_carton": return await actionSaveCarton(b);
        case "save_profile": return await actionSaveProfile(b, actor);
        case "save_quote": return await actionSaveQuote(b, actor);
        case "set_status": return await actionSetStatus(b, actor);
        case "mark_handled": return await actionMarkHandled(b, actor);
        case "create_orders": return await actionCreateOrders(b, actor);
        case "register_freight": return await actionRegisterFreight(b, actor);
        default: throw new HttpError(400, `unknown POST action: ${b.action || "(none)"}`);
      }
    }
    throw new HttpError(405, `method not allowed: ${req.method}`);
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error("[ship-quote]", e);
    return j({ error: e.message || "internal error" }, status);
  }
}
