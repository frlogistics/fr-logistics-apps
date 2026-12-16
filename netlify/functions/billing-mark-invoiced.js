// netlify/functions/billing-mark-invoiced.js
// PURPOSE: Finalize an invoice by creating a billing_runs entry and marking
//          all unbilled shipments_general rows of the client+period as invoiced.
//
// NEW (Sprint 1 — billed_orders):
// - Accepts client_id (UUID) and prefers it over name-based ILIKE matching
// - Inserts a row in billed_orders for each ShipStation order_id passed in
// - Returns shipstation_marked count for verification
//
// NEW (Returns — return_labels):
// - Accepts return_ids (array of return_labels UUIDs) from the billing UI
// - Stamps billed_at + invoice_id on those return_labels rows
// - Returns returns_marked count for verification
//
// NEW (Services Log — fr_services_log, 2026-09-21):
// - Accepts service_log_ids (array of fr_services_log ids) from the billing UI:
//   the entries that actually fed a line with qty > 0 on THIS invoice.
// - Flips them logged → billed and stamps invoice_id (invoice_number) +
//   invoice_period ("YYYY-MM-DD..YYYY-MM-DD").
// - Explicit ids on purpose, NOT a client+date sweep: with a biweekly cycle an
//   entry can be loaded on the 15th, deferred (qty set to 0) and billed on the
//   30th. A date sweep would close it without ever charging it.
// - Guards: status=eq.logged (never re-stamps a billed/voided row) and
//   client_id=eq.<uuid> when provided (ids from another client are ignored).
// - Before this, nothing ever closed the log: 0 rows in status 'billed' since
//   the table was created, so a re-run of the same period re-billed them.
// - Returns services_marked count for verification.
//
// NEW (Labels-only mid-month invoices, 2026-11-30):
// - Accepts invoice_scope: 'full' (default) | 'labels'.
//   'labels' = day-15 run that charges ONLY shipping labels + return labels/pickups.
//   On a 'labels' invoice:
//     · shipments_general is NOT touched (inbound / RMA / drop-ship stay unbilled
//       and are charged at month-end — before this they were stamped as billed
//       on the 15th without ever being charged: 12 RMAs + 1 inbound of MXS, Nov-2026)
//     · fr_services_log is NOT closed (service_log_ids are ignored)
//     · billed_orders rows are inserted with billing_scope = 'labels' (Pick & Pack
//       still pending → billing-shipstation counts them again for P&P at month-end)
//     · return_labels ARE stamped (their label + pickup is charged on the 15th)
//   On a 'full' invoice:
//     · orders never billed → INSERT billing_scope 'full'
//     · orders whose label was billed mid-month (needs_label=false, needs_pp=true)
//       → PATCH billing_scope 'labels' → 'full' + pp_billing_id = this run
// - shipstation_orders entries may carry needs_label / needs_pp (from
//   billing-shipstation). Missing flags = old caller → treated as both true.
// - billing_runs.invoice_scope is stored. If the migration
//   20261130_billing_scope_labels_only_midmonth.sql is not applied yet, the
//   function refuses a 'labels' invoice (400) instead of silently losing the scope.
// - shipments_general date window now uses Miami time (same as billing-inbound.js),
//   so a row created late on the last day is marked in the same invoice that counted it.
//
// POST body:
// {
//   client:           "LN Store, LLC",
//   client_id:        "82fa726f-929b-41d7-97ab-947ebfe740ab",   // NEW (preferred)
//   client_code:      "LN",
//   period_start:     "2026-04-01",
//   period_end:       "2026-04-30",
//   total_usd:        78.00,
//   package_count:    13,
//   line_items:       [{service, qty, rate, total}],
//   operator:         "Joe",
//   invoice_number:   "INV-2026-04-LN",
//   shipstation_orders: [                                        // NEW
//     { order_id: "12345", source: "shipstation_pp", carrier_cost: 5.20 },
//     ...
//   ],
//   return_ids:       ["uuid1","uuid2", ...],                    // NEW (returns)
//   service_log_ids:  [14, 15, 16],                              // NEW (services log)
//   invoice_scope:    "full" | "labels"                          // NEW (mid-month labels-only)
// }
//
// Behavior:
// - Auto-generates invoice_number if not provided: INV-{YYYY}-{MM}-{CLIENT_CODE}
// - Rejects if invoice_number already exists (409)
// - Creates billing_runs row, UPDATEs unbilled shipments_general rows
// - INSERTs billed_orders rows for each ShipStation order_id (non-fatal on error)
// - UPDATEs return_labels rows (billed_at + invoice_id) for return_ids (non-fatal)
// - UPDATEs fr_services_log rows (status=billed + invoice_id + invoice_period) for service_log_ids (non-fatal)
// - Returns { ok, invoice_number, billing_id, marked_count, shipstation_marked, returns_marked, services_marked, total_usd }

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

function sbHeaders(extra = {}) {
  return {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

async function sbInsert(table, data) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: sbHeaders({ 'Prefer': 'return=representation' }),
    body: JSON.stringify(data)
  });
  if (!r.ok) {
    const err = new Error(`sbInsert ${table}: ${await r.text()}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

async function sbSelect(table, query = '') {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`sbSelect ${table}: ${await r.text()}`);
  return r.json();
}

async function sbPatch(table, filter, data) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: 'PATCH',
    headers: sbHeaders({ 'Prefer': 'return=representation' }),
    body: JSON.stringify(data)
  });
  if (!r.ok) throw new Error(`sbPatch ${table}: ${await r.text()}`);
  return r.json();
}

// Miami (America/New_York) UTC offset for a YYYY-MM-DD date — same helper as
// billing-inbound.js, so the rows marked here are exactly the rows it counted.
function miamiOffset(dateStr) {
  try {
    const [y, m, d] = dateStr.split('-').map(Number);
    const sentinel = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' });
    return fmt.formatToParts(sentinel).find(p => p.type === 'timeZoneName').value.replace('GMT', '');
  } catch { return ''; }
}

// Does billed_orders already have the billing_scope column (migration applied)?
async function hasScopeColumns() {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/billed_orders?select=billing_scope&limit=1`, { headers: sbHeaders() });
  return r.ok;
}

function autoInvoiceNumber(cadence, periodEnd, clientCode) {
  // weekly / biweekly / custom -> INV-YYYY-MM-DD-CODE
  // monthly                    -> INV-YYYY-MM-CODE
  const [year, month, day] = (periodEnd || '').split('-');
  const code = (clientCode || 'UNK').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cadence === 'weekly' || cadence === 'biweekly' || cadence === 'custom') {
    return `INV-${year}-${month}-${day}-${code}`;
  }
  return `INV-${year}-${month}-${code}`;
}

exports.handler = async (event) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: cors, body: '' };
  }
  // GET ?storage_lots=<client uuid> → the client's lots in daily-rate storage
  // (client_storage_lots) that are not waived, so the billing UI only asks
  // "does this invoice include storage?" for clients that have them.
  if (event.httpMethod === 'GET') {
    const cid = String((event.queryStringParameters || {}).storage_lots || '');
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'storage_lots must be a client uuid' }) };
    try {
      const lots = await sbSelect('client_storage_lots',
        `?client_id=eq.${cid}&waived=eq.false&select=id,label,pallets,received_at,released_at,billed_through&order=received_at.asc`);
      return { statusCode: 200, headers: cors, body: JSON.stringify({ ok: true, lots }) };
    } catch (err) {
      return { statusCode: 200, headers: cors, body: JSON.stringify({ ok: true, lots: [], warning: err.message }) };
    }
  }
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: cors, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch (_) { return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'Invalid JSON body' }) }; }

  const client            = (body.client || '').trim();
  const clientId          = (body.client_id || '').trim();         // NEW
  const clientCode        = (body.client_code || '').trim();
  const periodStart       = (body.period_start || '').trim();
  const periodEnd         = (body.period_end || '').trim();
  const totalUsd          = Number(body.total_usd);
  // Minimum Monthly Billing actually applied to this invoice, or 0 when the
  // month's actual services already cleared the floor. The floor itself is
  // applied in the UI (total = max(subtotal, mmb)); this only records it, so
  // a client asking why a quiet month was billed at the minimum can be shown
  // the subtotal and the floor side by side.
  const mmbAmount         = Number(body.mmb_amount || 0) || 0;
  const packageCount      = Number(body.package_count || 0);
  const lineItems         = body.line_items || null;
  const operator          = (body.operator || '').trim() || null;
  const notes             = (body.notes || '').trim() || null;
  let   invoiceNumber     = (body.invoice_number || '').trim();
  const shipstationOrders = Array.isArray(body.shipstation_orders) ? body.shipstation_orders : [];  // NEW
  const returnIds         = Array.isArray(body.return_ids) ? body.return_ids.filter(Boolean) : [];  // NEW (returns)
  // NEW (services log): fr_services_log.id is bigint — keep only positive integers, de-duplicated,
  // so nothing but digits ever reaches the PostgREST in.() filter.
  const serviceLogIds     = Array.isArray(body.service_log_ids)
    ? [...new Set(
        body.service_log_ids
          .map(x => String(x == null ? '' : x).trim())
          .filter(x => /^\d{1,15}$/.test(x))      // digits only — "1);drop" is rejected, not truncated to 1
          .map(x => parseInt(x, 10))
          .filter(n => n > 0)
      )]
    : [];

  const invoiceScope = String(body.invoice_scope || 'full').trim().toLowerCase() === 'labels' ? 'labels' : 'full';
  const isLabelsOnly = invoiceScope === 'labels';

  // ── Validate ────────────────────────────────────────────────────────────
  if (!client) return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'client required' }) };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart)) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'period_start must be YYYY-MM-DD' }) };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'period_end must be YYYY-MM-DD' }) };
  }
  if (!Number.isFinite(totalUsd) || totalUsd < 0) {
    return { statusCode: 400, headers: cors, body: JSON.stringify({ error: 'total_usd must be a non-negative number' }) };
  }

  // Scope columns present? A 'labels' invoice without them would be recorded as
  // 'full' and its orders would never get Pick & Pack — refuse instead.
  const scopeReady = await hasScopeColumns().catch(() => false);
  if (isLabelsOnly && !scopeReady) {
    return {
      statusCode: 400, headers: cors,
      body: JSON.stringify({ error: 'Labels-only invoice needs migration 20261130_billing_scope_labels_only_midmonth.sql (billed_orders.billing_scope). Run it in Supabase first.' })
    };
  }

  // Auto-generate invoice_number if not provided (cadence-aware)
  if (!invoiceNumber) {
    const matches = await sbSelect(
      'fr_clients',
      `?or=(name.eq.${encodeURIComponent(client)},store_name.eq.${encodeURIComponent(client)})&select=billing_cadence&limit=1`
    );
    const cadence = matches[0]?.billing_cadence || 'monthly';
    invoiceNumber = autoInvoiceNumber(cadence, periodEnd, clientCode);
  }

  // ── Check uniqueness of invoice_number ──────────────────────────────────
  const existing = await sbSelect('billing_runs', `?invoice_number=eq.${encodeURIComponent(invoiceNumber)}&select=id,invoice_number,client,generated_at&limit=1`);
  if (existing.length) {
    return {
      statusCode: 409,
      headers: cors,
      body: JSON.stringify({
        error: 'invoice_number already exists',
        existing: existing[0],
        hint: 'choose a different invoice_number or delete the existing billing_run in Supabase'
      })
    };
  }

  try {
    // ── Step 1: Create billing_runs row ───────────────────────────────────
    const [run] = await sbInsert('billing_runs', {
      invoice_number:  invoiceNumber,
      client,
      client_id:       clientId || null,   // NEW: persist UUID for FK integrity
      client_code:     clientCode || null,
      period_start:    periodStart,
      period_end:      periodEnd,
      total_usd:       totalUsd,
      mmb_amount:      mmbAmount,
      package_count:   packageCount,
      line_items_json: lineItems,
      generated_by:    operator,
      notes:           isLabelsOnly
                         ? [`LABELS-ONLY (mid-month): shipping labels + return labels/pickups. Inbound, RMA, P&P and Services Log deferred to month-end.`, notes].filter(Boolean).join(' | ')
                         : notes,
      ...(scopeReady ? { invoice_scope: invoiceScope } : {})
    });

    if (!run?.id) {
      return { statusCode: 500, headers: cors, body: JSON.stringify({ error: 'billing_run creation returned no id' }) };
    }

    // ── Step 2: Mark unbilled shipments_general rows ──────────────────────
    // SKIPPED on a labels-only (mid-month) invoice: inbound / RMA / drop-ship are
    // not charged on the 15th, so they must stay unbilled for the month-end run.
    // PREFERRED: client_id=eq.UUID (consistent with fr_clients FK).
    // FALLBACK:  client=ilike.*name*  (when older callers don't pass client_id).
    // Dates anchored in Miami time, same window billing-inbound.js counted.
    let marked = [];
    if (!isLabelsOnly) {
      const gte = encodeURIComponent(`${periodStart}T00:00:00${miamiOffset(periodStart)}`);
      const lte = encodeURIComponent(`${periodEnd}T23:59:59${miamiOffset(periodEnd)}`);
      const filter = [
        clientId ? `client_id=eq.${clientId}` : `client=ilike.*${encodeURIComponent(client)}*`,
        `created_at=gte.${gte}`,
        `created_at=lte.${lte}`,
        `billed_at=is.null`
      ].join('&');
      marked = await sbPatch('shipments_general', filter, {
        billed_at:  new Date().toISOString(),
        billing_id: run.id
      });
    }

    // ── Step 3: Track ShipStation orders in billed_orders ─────────────────
    // Non-fatal: if this fails, the invoice is still valid. We log for visibility.
    //   labels invoice → INSERT new orders with billing_scope 'labels'
    //   full invoice   → INSERT new orders with billing_scope 'full'
    //                    PATCH  'labels' rows → 'full' (+ pp_billing_id) for the
    //                    orders whose P&P is being charged now
    let shipstationMarked = 0;
    let ppPromoted        = 0;
    if (shipstationOrders.length > 0 && clientId) {
      const norm = shipstationOrders
        .filter(o => o && o.order_id)
        .map(o => ({
          order_id:     String(o.order_id),
          source:       o.source || 'shipstation_pp',
          carrier_cost: Number(o.carrier_cost) || 0,
          needs_label:  o.needs_label === undefined ? true : !!o.needs_label,
          needs_pp:     o.needs_pp    === undefined ? true : !!o.needs_pp,
        }));

      // 3a — new orders (label being charged on this invoice)
      try {
        const rows = norm
          .filter(o => o.needs_label)
          .map(o => ({
            order_id:     o.order_id,
            client_id:    clientId,
            billing_id:   run.id,
            source:       o.source,
            carrier_cost: o.carrier_cost,
            ...(scopeReady ? { billing_scope: isLabelsOnly ? 'labels' : 'full' } : {})
          }));
        if (rows.length > 0) {
          const inserted = await sbInsert('billed_orders', rows);
          shipstationMarked = Array.isArray(inserted) ? inserted.length : 0;
        }
      } catch (err) {
        console.warn(`billed_orders insert failed: ${err.message}`);
      }

      // 3b — label billed mid-month, Pick & Pack charged now → promote to 'full'
      if (!isLabelsOnly && scopeReady) {
        const promote = norm.filter(o => !o.needs_label && o.needs_pp)
                            .map(o => o.order_id)
                            .filter(id => /^[A-Za-z0-9_-]{1,40}$/.test(id));
        for (let i = 0; i < promote.length; i += 200) {
          const chunk = promote.slice(i, i + 200);
          try {
            const upd = await sbPatch(
              'billed_orders',
              `client_id=eq.${clientId}&billing_scope=eq.labels&order_id=in.(${chunk.join(',')})`,
              { billing_scope: 'full', pp_billing_id: run.id }
            );
            ppPromoted += Array.isArray(upd) ? upd.length : 0;
          } catch (err) {
            console.warn(`billed_orders promote failed: ${err.message}`);
          }
        }
      }
    }

    // ── Step 4: NEW — Mark return_labels rows as billed ───────────────────
    // Non-fatal: if this fails, the invoice is still valid. We log for visibility.
    // Stamps billed_at + invoice_id (text invoice_number) on the explicit
    // return_ids captured by the billing UI for this client+period.
    let returnsMarked = 0;
    if (returnIds.length > 0) {
      try {
        // PostgREST `in` filter: id=in.(uuid1,uuid2,...). Guard with billed_at=is.null
        // so a re-run never re-stamps an already-billed return.
        const idList = returnIds.map(id => String(id)).join(',');
        const rtnFilter = `id=in.(${idList})&billed_at=is.null`;
        const stamped = await sbPatch('return_labels', rtnFilter, {
          billed_at:  new Date().toISOString(),
          invoice_id: run.invoice_number
        });
        returnsMarked = Array.isArray(stamped) ? stamped.length : 0;
      } catch (err) {
        console.warn(`return_labels mark failed: ${err.message}`);
      }
    }

    // ── Step 5: NEW — Close the Services Log entries billed on this invoice ─
    // Non-fatal, same contract as Steps 3–4. Only the explicit ids sent by the
    // billing UI are touched (see header for why this is not a date sweep).
    // Never on a labels-only invoice: nothing from the log is charged on the 15th.
    let servicesMarked = 0;
    if (serviceLogIds.length > 0 && !isLabelsOnly) {
      try {
        const svcFilter = [
          `id=in.(${serviceLogIds.join(',')})`,
          `status=eq.logged`,
          clientId ? `client_id=eq.${clientId}` : null
        ].filter(Boolean).join('&');
        const closed = await sbPatch('fr_services_log', svcFilter, {
          status:         'billed',
          invoice_id:     run.invoice_number,
          invoice_period: `${periodStart}..${periodEnd}`
        });
        servicesMarked = Array.isArray(closed) ? closed.length : 0;
        if (servicesMarked !== serviceLogIds.length) {
          console.warn(`fr_services_log: ${serviceLogIds.length} ids sent, ${servicesMarked} closed (rest were not 'logged' or belong to another client)`);
        }
      } catch (err) {
        console.warn(`fr_services_log mark failed: ${err.message}`);
      }
    }

    // ── Step 6: Daily-rate storage billed through the period end ───────────
    // Only when the operator confirmed in the UI that this invoice includes
    // storage (storage_billed: true). Moves billed_through forward on every
    // non-waived lot received by period_end, so the portal's "not yet billed"
    // restarts from the next day. Never moves it backwards. Non-fatal.
    let storageLotsMarked = 0;
    if (body.storage_billed === true && clientId && !isLabelsOnly) {
      try {
        const lots = await sbPatch('client_storage_lots',
          `client_id=eq.${clientId}&waived=eq.false&received_at=lte.${periodEnd}` +
            `&and=(or(billed_through.is.null,billed_through.lt.${periodEnd}),or(released_at.is.null,released_at.gt.${periodStart}))`,
          { billed_through: periodEnd, updated_at: new Date().toISOString() });
        storageLotsMarked = Array.isArray(lots) ? lots.length : 0;
      } catch (err) {
        console.warn(`client_storage_lots mark failed: ${err.message}`);
      }
    }

    return {
      statusCode: 200,
      headers: cors,
      body: JSON.stringify({
        ok:                 true,
        storage_lots_marked: storageLotsMarked,
        invoice_number:     run.invoice_number,
        billing_id:         run.id,
        invoice_scope:      invoiceScope,
        marked_count:       marked.length,
        shipstation_marked: shipstationMarked,   // NEW
        pp_promoted:        ppPromoted,          // NEW (labels → full at month-end)
        returns_marked:     returnsMarked,        // NEW (returns)
        services_marked:    servicesMarked,       // NEW (services log)
        services_sent:      isLabelsOnly ? 0 : serviceLogIds.length,
        total_usd:          totalUsd,
        period:             { start: periodStart, end: periodEnd },
        client
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: cors,
      body: JSON.stringify({ error: err.message, stack: err.stack })
    };
  }
};
