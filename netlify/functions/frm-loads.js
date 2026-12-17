// netlify/functions/frm-loads.js
// Inbound LOADS for FR Mobile (17-dic-2026).
//
// A load is one delivery of N pallets or boxes from one client (an LTL truck,
// a container). The operator enters the BOL total once, then taps "Receive"
// for every piece that comes off the truck. Each tap creates the next row of
// shipments_general (LD-0007-01, -02 …) and queues its 4x6 label, which prints
// "3 / 20" big next to the QR (label.html via frm-label-data).
//
// WHY THE PIECES STAY ROWS OF shipments_general: Lookup, the Client Portal,
// the daily report and billing already read that table. A load only adds what
// a row cannot say on its own: the BOL count, which pieces travel together,
// and whether the count matched at the end. Before this the floor invented
// trackings like "07222026-Box-01…16" to get past the unique index, and
// "Pallet 1/3" lived — if anywhere — in a free-text note.
//
// Numbering, undo, total and close run inside Postgres functions that lock the
// load row (db/migrations/20261217_inbound_loads.sql): a double tap or two
// handhelds can never produce two "pallet 4".
//
// Actions:
//   GET  ?action=open                       open loads (+ loads closed in the last 24 h)
//   GET  ?action=get&id=<load uuid>         one load + its pieces
//   POST create        { client, client_id, type, carrier, piece_unit, reference, expected, actor }
//   POST add_piece     { load_id, allow_extra, actor }   registers the next piece + queues its label
//   POST undo_piece    { load_id, actor }                removes the LAST piece (never a billed one)
//   POST set_expected  { load_id, expected, actor }      BOL total typed wrong
//   POST print         { load_id, piece_ids?, actor }    reprint: all pieces in order, or some
//   POST close         { load_id, actor }                count vs BOL → "19 of 20 received — 1 short"
//   POST reopen        { load_id, actor }
//   POST discard       { load_id, actor }                only a load with no pieces

const ALLOWED_ORIGINS = [
  'https://apps.fr-logistics.net',
  'https://fr-logistics.net',
  'https://www.fr-logistics.net',
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Drop-shipments have their own flow (dropshipments.html); they never arrive as a load.
const LOAD_TYPES = new Set([
  'Inbound (General)', 'Inbound (Amazon FBA)', 'Inbound (Prep Service)', 'Overstock', 'RMA (Returns)', 'Other',
]);
const CARRIERS = new Set(['Amazon', 'UPS', 'USPS', 'FedEx', 'Walmart', 'Other']);
const UNITS = new Set(['pallet', 'box']);

// What each Postgres refusal means for the caller.
const RPC_ERRORS = {
  LOAD_NOT_FOUND: [404, 'Load not found.'],
  LOAD_CLOSED:    [409, 'This load is closed. Reopen it first.'],
  OVER_EXPECTED:  [409, 'That would be more pieces than the BOL total.'],
  NO_PIECES:      [409, 'There is no piece to undo.'],
  BILLED:         [409, 'That piece is already invoiced — it cannot be removed.'],
  BAD_TOTAL:      [400, 'The total must be a number from 1 to 999.'],
};

exports.handler = async (event) => {
  const origin = event.headers.origin || event.headers.Origin || '';
  const allowOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  const headers = {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Vary': 'Origin',
    'Content-Type': 'application/json',
  };
  const res = (code, obj) => ({ statusCode: code, headers, body: JSON.stringify(obj) });
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return res(500, { error: 'Supabase not configured' });

  const enc = encodeURIComponent;
  const sb = async (path, opts = {}) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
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
      const e = new Error(`Supabase ${r.status}: ${t}`);
      e.status = r.status;
      e.pgcode = (() => { try { return JSON.parse(t).code; } catch { return null; } })();
      throw e;
    }
    return t ? JSON.parse(t) : null;
  };
  const post = (table, rows) =>
    sb(table, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(rows) });
  const patch = (path, body) =>
    sb(path, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(body) });
  const del = (path) => sb(path, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
  const rpc = (fn, args) => sb(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
  const refused = (out) => {
    const [code, message] = RPC_ERRORS[out.error] || [409, out.error];
    return res(code, { ...out, message });
  };

  const shape = (l, received) => ({
    id: l.id,
    load_code: l.load_code,
    client: l.client,
    client_id: l.client_id,
    client_code: l.client_code,
    reference: l.reference || '',
    carrier: l.carrier,
    type: l.type,
    piece_unit: l.piece_unit,
    expected: l.expected_pieces,
    received: received || 0,
    status: l.status,
    close_note: l.close_note || '',
    created_by: l.created_by || '',
    created_at: l.created_at,
    closed_by: l.closed_by || '',
    closed_at: l.closed_at,
  });
  const loadById = async (id) => {
    const rows = await sb(`wh_inbound_loads?id=eq.${enc(id)}&select=*&limit=1`);
    return rows && rows[0];
  };
  const piecesOf = (id) =>
    sb(`shipments_general?load_id=eq.${enc(id)}&select=id,tracking,piece_no,received_at,billed_at&order=piece_no.asc&limit=1000`);
  // One job per label, in piece order. Rows inserted together share now(), so
  // created_at is spaced 1 ms apart: the agent takes the oldest first and the
  // labels come out 1, 2, 3… instead of in whatever order Postgres returns.
  const queueLabels = async (pieces, actor) => {
    if (!pieces.length) return [];
    const t0 = Date.now();
    return post('wh_print_jobs', pieces.map((p, i) => ({
      kind: 'inbound_label', ref_id: p.id, code: p.tracking, copies: 1,
      requested_by: actor || null, created_at: new Date(t0 + i).toISOString(),
    })));
  };

  try {
    const qs = event.queryStringParameters || {};
    let body = {};
    if (event.httpMethod === 'POST') {
      try { body = JSON.parse(event.body || '{}'); }
      catch { return res(400, { error: 'Invalid JSON body' }); }
    }
    const action = (event.httpMethod === 'GET' ? qs.action : body.action) || '';
    const actor = String((event.httpMethod === 'GET' ? qs.actor : body.actor) || '').trim().slice(0, 60);

    if (event.httpMethod === 'GET') {
      if (action === 'open') {
        const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const [open, recent] = await Promise.all([
          sb('wh_inbound_loads?status=eq.open&select=*&order=created_at.desc&limit=30'),
          sb(`wh_inbound_loads?status=eq.closed&closed_at=gte.${enc(since)}&select=*&order=closed_at.desc&limit=10`),
        ]);
        const all = [...(open || []), ...(recent || [])];
        const counts = {};
        if (all.length) {
          const rows = await sb(`shipments_general?load_id=in.(${all.map((l) => enc(l.id)).join(',')})&select=load_id&limit=20000`);
          (rows || []).forEach((r) => { counts[r.load_id] = (counts[r.load_id] || 0) + 1; });
        }
        return res(200, {
          open: (open || []).map((l) => shape(l, counts[l.id])),
          recent: (recent || []).map((l) => shape(l, counts[l.id])),
        });
      }
      if (action === 'get') {
        const id = String(qs.id || '').trim();
        if (!UUID_RE.test(id)) return res(400, { error: 'id must be the load id' });
        const l = await loadById(id);
        if (!l) return res(404, { error: 'LOAD_NOT_FOUND', message: 'Load not found.' });
        const pieces = await piecesOf(id);
        return res(200, {
          load: shape(l, (pieces || []).length),
          pieces: (pieces || []).map((p) => ({
            id: p.id, tracking: p.tracking, piece_no: p.piece_no, received_at: p.received_at, billed: !!p.billed_at,
          })),
        });
      }
      return res(400, { error: `Unknown action: ${action}` });
    }

    if (event.httpMethod !== 'POST') return res(405, { error: 'Method not allowed' });

    if (action === 'create') {
      const client = String(body.client || '').trim().slice(0, 120);
      if (!client) return res(400, { error: 'client is required' });
      const client_id = body.client_id && UUID_RE.test(String(body.client_id)) ? String(body.client_id) : null;
      const type = LOAD_TYPES.has(body.type) ? body.type : 'Inbound (General)';
      const carrier = CARRIERS.has(body.carrier) ? body.carrier : 'Other';
      const piece_unit = UNITS.has(body.piece_unit) ? body.piece_unit : 'pallet';
      const expected = Number(body.expected);
      if (!Number.isInteger(expected) || expected < 1 || expected > 999) {
        return res(400, { error: 'BAD_TOTAL', message: RPC_ERRORS.BAD_TOTAL[1] });
      }
      const reference = String(body.reference || '').trim().slice(0, 80) || null;
      const created = await post('wh_inbound_loads', [{
        client, client_id, type, carrier, piece_unit, expected_pieces: expected, reference, created_by: actor || null,
      }]);
      return res(200, { load: shape(created[0], 0) });
    }

    const load_id = String(body.load_id || '').trim();
    if (!UUID_RE.test(load_id)) return res(400, { error: 'load_id must be the load id' });

    if (action === 'add_piece') {
      let out;
      try {
        out = await rpc('fr_inbound_load_add_piece', { p_load_id: load_id, p_allow_extra: body.allow_extra === true });
      } catch (e) {
        if (e.pgcode === '23505') {
          return res(409, { error: 'DUPLICATE_CODE', message: 'That piece code is already in the log. Tap again.' });
        }
        throw e;
      }
      if (!out || out.error) return refused(out || { error: 'LOAD_NOT_FOUND' });
      const piece = { id: out.id, tracking: out.tracking, piece_no: out.piece_no };
      // The piece is registered either way; a label that could not be queued
      // is reported, and 🖨 on the handheld queues it again.
      let print_job_id = null;
      let print_error = null;
      try {
        const jobs = await queueLabels([piece], actor);
        print_job_id = jobs && jobs[0] ? jobs[0].id : null;
      } catch (e) {
        print_error = String(e.message || e).slice(0, 200);
      }
      return res(200, {
        piece, expected: out.expected, extra: !!out.extra, load_code: out.load_code, print_job_id, print_error,
      });
    }

    if (action === 'undo_piece') {
      const out = await rpc('fr_inbound_load_undo_last', { p_load_id: load_id });
      if (!out || out.error) return refused(out || { error: 'LOAD_NOT_FOUND' });
      return res(200, {
        removed: { id: out.id, tracking: out.tracking, piece_no: out.piece_no },
        print_cancelled: out.print_cancelled || 0,
      });
    }

    if (action === 'set_expected') {
      const expected = Number(body.expected);
      if (!Number.isInteger(expected)) return res(400, { error: 'BAD_TOTAL', message: RPC_ERRORS.BAD_TOTAL[1] });
      const out = await rpc('fr_inbound_load_set_expected', { p_load_id: load_id, p_expected: expected });
      if (!out || out.error) return refused(out || { error: 'LOAD_NOT_FOUND' });
      return res(200, { expected: out.expected, received: out.received, was: out.was });
    }

    if (action === 'print') {
      const l = await loadById(load_id);
      if (!l) return res(404, { error: 'LOAD_NOT_FOUND', message: 'Load not found.' });
      let pieces = (await piecesOf(load_id)) || [];
      if (Array.isArray(body.piece_ids)) {
        const want = new Set(body.piece_ids.map(String));
        pieces = pieces.filter((p) => want.has(p.id));
      }
      if (!pieces.length) return res(409, { error: 'NO_PIECES', message: 'Nothing to print.' });
      const jobs = await queueLabels(pieces, actor);
      return res(200, { queued: (jobs || []).length });
    }

    if (action === 'close') {
      const out = await rpc('fr_inbound_load_close', { p_load_id: load_id, p_by: actor || null });
      if (!out || out.error) return refused(out || { error: 'LOAD_NOT_FOUND' });
      return res(200, {
        received: out.received, expected: out.expected, note: out.note, already: !!out.already,
      });
    }

    if (action === 'reopen') {
      const upd = await patch(`wh_inbound_loads?id=eq.${enc(load_id)}&status=eq.closed`, {
        status: 'open', closed_at: null, closed_by: null, close_note: null, updated_at: new Date().toISOString(),
      });
      if (!upd || !upd[0]) {
        const l = await loadById(load_id);
        if (!l) return res(404, { error: 'LOAD_NOT_FOUND', message: 'Load not found.' });
        return res(409, { error: 'NOT_CLOSED', message: 'This load is already open.' });
      }
      const pieces = await piecesOf(load_id);
      return res(200, { load: shape(upd[0], (pieces || []).length) });
    }

    if (action === 'discard') {
      const pieces = await piecesOf(load_id);
      if (pieces && pieces.length) {
        return res(409, { error: 'HAS_PIECES', message: 'This load already has pieces. Undo them first, or close it.' });
      }
      let gone;
      try {
        gone = await del(`wh_inbound_loads?id=eq.${enc(load_id)}&status=eq.open`);
      } catch (e) {
        if (e.pgcode === '23503') {
          return res(409, { error: 'HAS_PIECES', message: 'This load already has pieces. Undo them first, or close it.' });
        }
        throw e;
      }
      if (!gone || !gone[0]) return res(409, { error: 'NOT_OPEN', message: 'Only an open load can be discarded.' });
      return res(200, { discarded: gone[0].load_code });
    }

    return res(400, { error: `Unknown action: ${action}` });
  } catch (err) {
    console.error('[frm-loads]', err);
    return res(err.status && err.status < 500 ? err.status : 500,
               { error: 'Request failed', message: String(err.message || err) });
  }
};
