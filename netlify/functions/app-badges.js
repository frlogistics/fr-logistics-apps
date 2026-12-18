// netlify/functions/app-badges.js
// FR-Logistics Apps Portal — the number on each app card (portal.html).
//
// GET → { ok, badges: { <key>: { n, since?, level?, title } }, errors: [] }
//
// A badge means "something here waits for FR", never a total. `since` is the
// oldest waiting item: the page colours it with the Client Orders rule
// (business hours). `level` (ok | warn | late) overrides that where hours make
// no sense (quotes, leads, pallets). Read only. STAFF ONLY: the edge gate lets
// only staff sessions reach functions that are not portal-*.
//
// Each source fails alone: a broken table hides one badge, not all of them.
// Client Orders, Return Pickups, Shipping Quoter and Email Ops are loaded by
// portal.html from their own endpoints.
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_KEY. No new variables.

const DAY = 86400000;
const enc = encodeURIComponent;
const ago = (days) => enc(new Date(Date.now() - days * DAY).toISOString());
const todayMiami = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

async function sb(path) {
  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
    signal: AbortSignal.timeout(7000),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}

const oldest = (rows, f) => rows.map(f).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0] || null;
const olderThan = (iso, days) => !!iso && Date.now() - Date.parse(iso) > days * DAY;
const list = (parts) => parts.filter(([n]) => n).map(([n, t]) => `${n} ${t}`).join(' · ');

const SOURCES = {
  // Client already decided (or let the deadline pass): FR has to act.
  async exceptions() {
    const now = enc(new Date().toISOString());
    const rows = await sb(`shipment_exceptions?or=(state.in.(decided,in_progress),and(state.eq.awaiting_client,due_at.lt.${now}))&select=state,decided_at,due_at,detected_at&limit=500`);
    const late = rows.filter((r) => r.state === 'awaiting_client').length;
    return {
      n: rows.length, since: oldest(rows, (r) => r.decided_at || r.due_at || r.detected_at),
      title: list([[rows.length - late, 'client decision(s) to carry out'], [late, 'past the client deadline']]),
    };
  },
  // Packages in the building that have not left, plus recent exceptions.
  async dropshipments() {
    const rows = await sb(`dropshipments?or=(status.in.(received,labeled,orphan),and(status.eq.exception,created_at.gte.${ago(30)}))&select=status,physical_received_at,created_at&limit=1000`);
    const c = (s) => rows.filter((r) => r.status === s).length;
    return {
      n: rows.length, since: oldest(rows, (r) => r.physical_received_at || r.created_at),
      title: list([[c('received'), 'to label'], [c('labeled'), 'to ship'], [c('orphan'), 'orphan(s)'], [c('exception'), 'exception(s)']]),
    };
  },
  async inbound() {
    const rows = await sb('wh_inbound_loads?status=eq.open&select=created_at&limit=200');
    return { n: rows.length, since: oldest(rows, (r) => r.created_at), title: `${rows.length} load(s) still being received` };
  },
  async packlists() {
    const rows = await sb('fba_shipments?kind=in.(pickup,b2b)&status=not.in.(closed,shipped,cancelled)&select=created_at&limit=200');
    return { n: rows.length, since: oldest(rows, (r) => r.created_at), title: `${rows.length} open packing list(s)` };
  },
  async pallets() {
    const rows = await sb(`pallets?status=eq.${enc('WRAPPED / READY FOR PICKUP')}&select=wrapped_at,updated_at&limit=500`);
    const o = oldest(rows, (r) => r.wrapped_at || r.updated_at);
    return { n: rows.length, level: olderThan(o, 14) ? 'warn' : 'ok', title: `${rows.length} pallet(s) wrapped and waiting for pickup` };
  },
  async counts() {
    const rows = await sb('wh_counts?status=in.(open,review)&select=created_at&limit=100');
    return { n: rows.length, level: 'warn', title: `${rows.length} count(s) not closed` };
  },
  async svpush() {
    const rows = await sb('wh_counts?status=eq.closed&applied_at=is.null&select=closed_at&limit=100');
    return { n: rows.length, level: 'warn', title: `${rows.length} closed count(s) not applied in SkuVault` };
  },
  async services() {
    const rows = await sb('fr_services_log?status=eq.logged&select=service_date&limit=1000');
    const old = rows.filter((r) => olderThan(r.service_date, 35)).length;
    return { n: rows.length, level: old ? 'warn' : 'ok', title: `${rows.length} service(s) not billed yet${old ? ` · ${old} older than 35 days` : ''}` };
  },
  async onboarding() {
    const rows = await sb('fr_clients?status=eq.Onboarding&select=id&limit=100');
    return { n: rows.length, level: 'warn', title: `${rows.length} client(s) in onboarding` };
  },
  async quotes() {
    const rows = await sb('quotes?status=eq.draft&select=created_at&limit=200');
    return { n: rows.length, level: olderThan(oldest(rows, (r) => r.created_at), 7) ? 'warn' : 'ok', title: `${rows.length} draft quote(s) not sent` };
  },
  // Same rule as "actions overdue" in crm-board.js.
  async crm() {
    const rows = await sb(`wa_leads?dq_flag=eq.real&status=in.(new,qualifying,sent_to_sales)&next_action_date=lt.${todayMiami()}&select=id&limit=400`);
    return { n: rows.length, level: 'warn', title: `${rows.length} lead(s) with an overdue next action` };
  },
  async leads() {
    const rows = await sb(`wa_leads?status=eq.new&or=(dq_flag.is.null,dq_flag.eq.real)&created_at=gte.${ago(7)}&select=created_at&limit=400`);
    return { n: rows.length, level: olderThan(oldest(rows, (r) => r.created_at), 2) ? 'warn' : 'ok', title: `${rows.length} new lead(s) in the last 7 days, untouched` };
  },
  async emails() {
    const rows = await sb(`email_messages?status=in.(draft,gmail_draft)&created_at=gte.${ago(14)}&select=created_at&limit=200`);
    return { n: rows.length, level: 'ok', title: `${rows.length} email draft(s) not marked sent (last 14 days)` };
  },
  async whatsapp() {
    const rows = await sb(`wa_messages?direction=eq.inbound&read=not.is.true&is_internal=not.is.true&created_at=gte.${ago(30)}&select=from_number,client_name,conversation_id,created_at&limit=1000`);
    const chats = new Set(rows.map((r) => r.from_number || r.conversation_id || r.client_name || '?'));
    return { n: chats.size, since: oldest(rows, (r) => r.created_at), title: `${chats.size} chat(s) with unread messages (last 30 days)` };
  },
  async ecopack() {
    const today = todayMiami();
    const rows = await sb(`ecopack_pickups?status=eq.scheduled&pickup_date=lte.${today}&select=pickup_date&limit=200`);
    const late = rows.filter((r) => r.pickup_date < today).length;
    return { n: rows.length, level: late ? 'late' : 'warn', title: list([[rows.length - late, 'pickup(s) today'], [late, 'pickup(s) past their date, not closed']]) };
  },
};

exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'GET') return { statusCode: 405, headers, body: JSON.stringify({ ok: false, error: 'Method not allowed' }) };
  const keys = Object.keys(SOURCES);
  const res = await Promise.allSettled(keys.map((k) => SOURCES[k]()));
  const badges = {}; const errors = [];
  res.forEach((r, i) => {
    if (r.status === 'fulfilled') badges[keys[i]] = r.value;
    else { badges[keys[i]] = null; errors.push(keys[i]); console.error('[app-badges]', keys[i], r.reason); }
  });
  return { statusCode: 200, headers, body: JSON.stringify({ ok: true, badges, errors }) };
};
