// netlify/functions/dropshipments.js
// Dropshipments · read/list + state machine transitions + orphan registration.
//
// Day 4: when a package transitions to `received` or `shipped`, we also insert
// a row into shipments_general (Inbound/Outbound Drop-Shipment) so the
// Billing Generator (billing.html → billing-inbound.js) can count it.
// Sync is forward-only (revert does not delete) and idempotent (duplicate
// trackings are swallowed silently).
//
// Day 5 (Manifests): when a package transitions to `shipped`, we ALSO assign
// it to the open manifest of its outbound_carrier (creating the manifest if
// none exists). When a `shipped` package is reverted, we clear manifest_id
// and decrement package_count — the manifest must still be 'open' (sealed
// manifests cannot lose packages because the artifact has been generated).
// All manifest sync is non-fatal: failures are logged, primary update wins.
//
// Day 6 (Receive guard — Option 2): an orphan can ONLY transition to `received`
// once it actually has a matched email/label. A physically-received package with
// no email_message_id AND no label_url stays in `orphan` until the Gmail sync
// (or a manual Process Orphan) attaches the documents. This prevents a package
// with no printable label from leaking into the dispatch flow. The guard lives
// here (single source of truth) so scan, batch, and drawer all behave the same.
//
// GET endpoints:
//   ?action=list                         → list (with fr_clients join + config merge)
//   ?action=list&status=pending          → filter by status
//   ?action=list&client_id={uuid}        → filter by client
//   ?action=get&id={uuid}                → single row with full detail
//   ?action=lookup&tracking={num}        → find row by tracking_number (all clients)
//   ?action=label&id={uuid}              → returns signed URL for PDF (5 min TTL)
//   ?action=stats                        → counts by status + extended KPIs
//                                           (shipped_today, shipped_this_month,
//                                            received_today, orphans_aging,
//                                            oldest_pending_hours)
//   ?action=clients                      → active dropshipment clients
//   ?action=packaging                    → packaging catalog (CAJA 1..6, POLY 1..3, XL, OTRO)
//   ?action=list&status=cancelled        → voided orders (hidden from every other list)
//   ?action=pack_stock                   → packaging stock: on hand, used 7d/30d, by client, last moves
//
// POST endpoints (JSON body: { action, id, operator, ... }):
//   action=receive          → pending/exception → received   (sets physical_received_at, received_by)
//                             orphan → received ONLY if it has email_message_id OR label_url
//   action=label            → received          → labeled    (sets labeled_at)
//   action=ship             → labeled           → shipped    (sets shipped_at, shipped_by, manifest_id)
//   action=revert           → received/labeled/shipped → previous status (clears ts/by/manifest_id)
//   action=exception        → pending/received/labeled → exception (reason: body.reason)
//   action=resolve          → exception         → pending   (clears exception_reason)
//   action=create_orphan    → new row with status='orphan'  (body: tracking_number, client_id, operator)
//   action=link_outbound    → set outbound_tracking + transition received→labeled
//                             (body: id, outbound_tracking, operator, optional force:true)
//   action=unlink_outbound  → clear outbound_tracking (status unchanged)
//   action=process_orphan   → upload PDF + fill outbound/order/content + transition orphan→received
//                             (body: id, outbound_tracking, outbound_carrier, order_id, content,
//                              label_filename, pdf_base64, operator)
//   action=delete_orphan    → permanently delete an orphan row (status='orphan' only)
//                             (body: id, operator) — for cleaning up bad scans
//   action=void_order       → pending/received/labeled/exception → cancelled
//                             (body: id, reason, operator, keep_inbound?) — the row is KEPT
//                             so the Gmail sync never re-creates it; see ds_void_order() in
//                             db/migrations/20261118_ds_packaging_and_void.sql
//   action=confirm_pack     → record the packaging actually used (body: id, pack_code, operator)
//   action=requeue_pack     → clear the suggestion so the lookup runs again (body: id)
//   action=pack_move        → stock ledger entry (body: pack_code, kind: purchase|adjust|count,
//                             qty, unit_cost?, note?, operator)
//   action=pack_min         → reorder point of a packaging (body: pack_code, min_stock)
//
// Day 8 (2026-11-18): packaging + void.
//   * Every order carries a packaging suggestion (pack_suggested) produced by
//     dropship-pack-suggest-background.js. `ship` asks for the packaging used
//     (409 PACK_REQUIRED) unless the body brings pack_code or confirm_no_pack.
//   * Voided orders (status='cancelled') never appear in list / lookup / stats.
//     The lookup returns them separately in `voided` so a scan can say "this
//     order was voided" instead of offering to create an orphan.
//
// Day 10 (2026-12-01): STOCK orders (is_stock=true, first client QClick LLC).
//   The client's inventory lives in SkuVault; each sale arrives by email with
//   its label (see dropship-gmail-sync.js). There is no inbound box, so:
//   * `receive` is refused for a stock row (409 USE_PICK). The row moves
//     pending → received with action=pick, which checks that the scanned item
//     IS the ordered SKU and that the bin holds it (SkuVault mirror).
//   * `ship` removes the units from SkuVault (inventory/removeItem) at the
//     pick location. A SkuVault failure never blocks the floor: the order
//     ships, sv_status='failed' is recorded with the error, and the drawer
//     offers action=sv_retry. Every call is logged in ds_sv_moves first.
//   * reverting a shipped stock order puts the units back (inventory/addItem).
//   GET ?action=stock&id={uuid}  → free stock + bins for the row's SKU
//   POST action=pick      (body: id, scanned_code, location_code, operator, confirm_location?)
//   POST action=sv_retry  (body: id, operator)

const SUPABASE_URL  = Netlify.env.get("SUPABASE_URL");
const SUPABASE_KEY  = Netlify.env.get("SUPABASE_SERVICE_KEY");
const SB_BUCKET     = "dropship-labels";

const SB = () => ({ "apikey": SUPABASE_KEY, "Authorization": `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json" });
async function sbSelect(t, q = "") { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}${q}`, { headers: SB() }); if (!r.ok) throw new Error(`sbSelect ${t}: ${await r.text()}`); return r.json(); }
async function sbInsert(t, d) { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}`, { method: "POST", headers: { ...SB(), "Prefer": "return=representation" }, body: JSON.stringify(d) }); if (!r.ok) throw new Error(`sbInsert ${t}: ${await r.text()}`); return r.json(); }
async function sbPatch(t, f, d) { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}?${f}`, { method: "PATCH", headers: { ...SB(), "Prefer": "return=representation" }, body: JSON.stringify(d) }); if (!r.ok) throw new Error(`sbPatch ${t}: ${await r.text()}`); return r.json(); }
async function sbRpc(fn, args) { const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: SB(), body: JSON.stringify(args) }); if (!r.ok) throw new Error(`sbRpc ${fn}: ${await r.text()}`); return r.json(); }
async function sbSignedUrl(path, expiresIn = 300) {
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${SB_BUCKET}/${path}`, {
    method: "POST",
    headers: SB(),
    body: JSON.stringify({ expiresIn })
  });
  if (!r.ok) throw new Error(`sbSignedUrl: ${await r.text()}`);
  const j = await r.json();
  return `${SUPABASE_URL}/storage/v1${j.signedURL || j.signedUrl || j.url}`;
}

// Upload a binary blob to Supabase Storage. Used by process_orphan to push the
// PDF that the client emailed. Path is the in-bucket path (e.g. "LN/123.pdf").
// Uses upsert=true so re-processing an orphan overwrites cleanly.
async function sbStorageUpload(path, bytes, contentType = "application/pdf") {
  const url = `${SUPABASE_URL}/storage/v1/object/${SB_BUCKET}/${path}`;
  const r = await fetch(url, {
    method: "POST",
    headers: {
      "apikey": SUPABASE_KEY,
      "Authorization": `Bearer ${SUPABASE_KEY}`,
      "Content-Type": contentType,
      "x-upsert": "true"
    },
    body: bytes
  });
  if (!r.ok) throw new Error(`sbStorageUpload: ${r.status} ${await r.text()}`);
  return r.json().catch(() => ({ ok: true }));
}

// ─── Day 9 (2026-11-25): FedEx barcode → tracking ───────────────────────────
// The big barcode on a FedEx Ground / Ground Economy label is 34 digits:
//   9631 09135 (000 000 0000) 8 00 3853 1677 2584
// and its LAST 12 digits are the tracking (385316772584). Scanning it stored the
// whole 34-digit string on 24-nov-2026 (Walmart order of Shop World), which no
// FedEx page can track. Normalize at the entry points: link_outbound,
// process_orphan and the scanner lookup. Anything else is returned unchanged.
function normalizeOutboundScan(value) {
  const v = String(value || "").trim();
  const digits = v.replace(/\s+/g, "");
  if (/^96\d{32}$/.test(digits)) return digits.slice(-12);
  return v;
}

// ─── Day 10: SkuVault stock moves for STOCK orders ──────────────────────────
// Reasons must EXIST in SkuVault (Settings → Transaction reasons) or the API
// rejects the call. Kept as constants on purpose: no new env vars (Netlify's
// 4 KB limit), and a rename is a one-line diff.
const SV_API           = "https://app.skuvault.com/api";
const SV_REASON_REMOVE = "Dropship Order";
const SV_REASON_ADD    = "Dropship Undo";

// Same convention as skuvault-push.js: SKUVAULT_TENANT_TOKEN may be "tenant|user".
function svTokens() {
  const t = Netlify.env.get("SKUVAULT_TENANT_TOKEN") || "";
  if (t.includes("|")) {
    const [TenantToken, UserToken] = t.split("|");
    return { TenantToken, UserToken };
  }
  return { TenantToken: t, UserToken: Netlify.env.get("SKUVAULT_USER_TOKEN") || "" };
}

async function svCall(path, payload) {
  const tok = svTokens();
  if (!tok.TenantToken || !tok.UserToken) throw new Error("SkuVault tokens missing (SKUVAULT_TENANT_TOKEN)");
  const r = await fetch(`${SV_API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ ...tok, ...payload })
  });
  const text = await r.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 800) }; }
  return { ok: r.ok, status: r.status, body };
}

let _svWarehouseId = null;
async function svWarehouseId() {
  if (_svWarehouseId) return _svWarehouseId;
  const env = Netlify.env.get("SKUVAULT_WAREHOUSE_ID");
  if (env) return (_svWarehouseId = Number(env));
  const r = await svCall("/inventory/getWarehouses", {});
  const list = r.body?.Warehouses || r.body?.warehouses || [];
  if (!r.ok || list.length !== 1) {
    throw new Error(`cannot resolve SkuVault warehouse (http ${r.status}, ${list.length} warehouses) — set SKUVAULT_WAREHOUSE_ID`);
  }
  return (_svWarehouseId = Number(list[0].Id ?? list[0].id));
}

// Pure: did SkuVault accept the call? Exported via _helpers-style test harness.
function svAccepted(res) {
  if (!res || !res.ok) return false;
  const b = res.body || {};
  const errs = b.Errors || b.errors;
  if (Array.isArray(errs) && errs.filter(Boolean).length) return false;
  const st = String(b.Status || b.status || "");
  return !/err|fail|invalid/i.test(st);
}

function svErrorText(res) {
  if (!res) return "no response";
  const b = res.body || {};
  const errs = b.Errors || b.errors;
  if (Array.isArray(errs) && errs.length) return errs.map(e => (typeof e === "string" ? e : JSON.stringify(e))).join("; ").slice(0, 400);
  if (b.Status || b.status) return `http ${res.status} · ${b.Status || b.status}`;
  return `http ${res.status}${b.raw ? " · " + b.raw.slice(0, 200) : ""}`;
}

// One logged SkuVault move. The log row is written BEFORE the call.
async function svMove(kind, row, operator) {
  const reason = kind === "remove" ? SV_REASON_REMOVE : SV_REASON_ADD;
  const [log] = await sbInsert("ds_sv_moves", [{
    dropship_id: row.id, kind, sku: row.sku, location_code: row.pick_location,
    qty: row.qty, reason, created_by: operator
  }]);
  let res = null, error = null;
  try {
    const warehouseId = await svWarehouseId();
    res = await svCall(kind === "remove" ? "/inventory/removeItem" : "/inventory/addItem", {
      Sku: row.sku, WarehouseId: warehouseId, LocationCode: row.pick_location,
      Quantity: row.qty, Reason: reason
    });
    if (!svAccepted(res)) error = svErrorText(res);
  } catch (e) {
    error = e.message;
  }
  await sbPatch("ds_sv_moves", `id=eq.${log.id}`, {
    status: error ? "failed" : "ok",
    http_status: res?.status ?? null,
    response: res?.body ?? null,
    error,
    finished_at: new Date().toISOString()
  }).catch(e => console.error("[sv] log update failed:", e.message));
  return { ok: !error, error };
}

// Remove the units of a shipped stock order. Idempotent: a row already
// 'removed' is never removed twice, and the 'sending' claim stops two parallel
// calls (batch ship + a retry) from both going out.
async function svRemoveForRow(row, operator) {
  if (!row.is_stock || row.sv_status === "removed") return { skipped: true };
  if (!row.pick_location) {
    await sbPatch("dropshipments", `id=eq.${row.id}`, { sv_status: "failed", sv_error: "sin ubicación de pick registrada" });
    return { ok: false, error: "sin ubicación de pick registrada" };
  }
  const claimed = await sbPatch("dropshipments",
    `id=eq.${row.id}&or=(sv_status.is.null,sv_status.in.(failed,restored))`, { sv_status: "sending" });
  if (!claimed.length) return { skipped: true, reason: "already in flight" };
  const res = await svMove("remove", row, operator);
  await sbPatch("dropshipments", `id=eq.${row.id}`, res.ok
    ? { sv_status: "removed", sv_removed_at: new Date().toISOString(), sv_error: null }
    : { sv_status: "failed", sv_error: res.error });
  return res;
}

// Put the units back when a shipped stock order is reverted. If SkuVault
// refuses, the row KEEPS sv_status='removed' — which is still true — so a
// later re-ship will not remove the units a second time.
async function svRestoreForRow(row, operator) {
  if (!row.is_stock || row.sv_status !== "removed") return { skipped: true };
  const res = await svMove("add", row, operator);
  if (res.ok) {
    await sbPatch("dropshipments", `id=eq.${row.id}`, { sv_status: "restored", sv_removed_at: null, sv_error: null });
  } else {
    await sbPatch("dropshipments", `id=eq.${row.id}`, { sv_error: `undo failed: ${res.error}` });
  }
  return res;
}

// Pure: same formula as dropship-gmail-sync.js computeFreeStock (keep in step).
function computeFreeStock(locs, held, recent) {
  const pickable = (locs || []).filter(l => !l.is_reserve);
  const onHand = pickable.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
  const syncedAt = (locs || []).reduce((m, l) => (l.synced_at && (!m || l.synced_at > m) ? l.synced_at : m), null);
  const heldUnits = (held || []).reduce((n, r) => n + (Number(r.qty) || 0), 0);
  const notYetMirrored = (recent || [])
    .filter(r => r.sv_removed_at && (!syncedAt || r.sv_removed_at > syncedAt))
    .reduce((n, r) => n + (Number(r.qty) || 0), 0);
  return {
    on_hand: onHand,
    held: heldUnits,
    shipped_not_mirrored: notYetMirrored,
    free: onHand - heldUnits - notYetMirrored,
    mirror_synced_at: syncedAt,
    locations: pickable.filter(l => Number(l.quantity) > 0)
      .map(l => ({ location_code: l.location_code, quantity: Number(l.quantity) }))
      .sort((a, b) => b.quantity - a.quantity)
  };
}

// Resolve what the operator scanned to a SKU: the SKU itself, or any barcode
// mapped to it in wh_fnsku_map (UPC, FNSKU, alt SKU).
async function resolveScannedSku(scanned) {
  const code = String(scanned || "").trim();
  if (!code) return null;
  const mapped = await sbSelect("wh_fnsku_map", `?code=eq.${encodeURIComponent(code)}&select=sku&limit=1`);
  return mapped[0]?.sku || code;
}

// Response helpers
const CORS = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
const jRes = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: CORS });

// ─── Query builders ──────────────────────────────────────────────────────────
const SELECT_CORE = "id,client_id,tracking_number,order_id,carrier,content,qty_boxes,notes,label_url,label_filename,outbound_carrier,outbound_platform,outbound_tracking,status,group_seq,group_total,email_received_at,physical_received_at,labeled_at,shipped_at,received_by,shipped_by,exception_reason,manifest_id,created_at,updated_at,pack_suggested,pack_status,pack_confidence,pack_info,pack_used,pack_confirmed_at,pack_confirmed_by,cancelled_at,cancelled_by,cancel_reason,is_stock,sku,qty,pick_location,picked_at,picked_by,sv_status,sv_removed_at,sv_error";

// We only embed fr_clients (the one FK that exists on dropshipments).
// dropship_client_configs is merged in application code below via client_id.
const SELECT_WITH_CLIENT = `${SELECT_CORE},client:fr_clients(id,name,company,store_name)`;

// Fetch all client configs once, build a map by client_id.
async function loadConfigMap() {
  const configs = await sbSelect("dropship_client_configs", "?select=client_id,client_code,display_name,rate_per_package,outbound_carrier,outbound_platform,packaging_tier,fulfillment_source");
  const map = {};
  for (const c of configs) map[c.client_id] = c;
  return map;
}

// Attach `config` to each row using the pre-built map.
function attachConfigs(rows, configMap) {
  for (const r of rows) r.config = configMap[r.client_id] || null;
  return rows;
}

// ─── Manifest sync helpers (Day 5) ──────────────────────────────────────────
// All non-fatal: if anything throws here, the caller logs and continues.

// Assign a freshly-shipped package to its open manifest. Idempotent.
// Uses the Postgres function get_or_create_open_manifest(carrier, operator)
// which is race-safe via the partial unique index.
async function assignToOpenManifest({ packageId, outboundCarrier, operator }) {
  if (!packageId || !outboundCarrier) {
    throw new Error(`assignToOpenManifest: packageId and outboundCarrier required`);
  }

  // Idempotency: if already assigned, do nothing.
  const cur = await sbSelect("dropshipments", `?id=eq.${packageId}&select=manifest_id&limit=1`);
  if (cur[0]?.manifest_id) {
    return { already_assigned: true, manifest_id: cur[0].manifest_id };
  }

  // Get or create the open manifest atomically (race-safe at DB level)
  const result = await sbRpc("get_or_create_open_manifest", {
    p_carrier:  outboundCarrier,
    p_operator: operator || "system",
  });
  const m = Array.isArray(result) ? result[0] : result;
  if (!m?.manifest_id) throw new Error("get_or_create_open_manifest returned no manifest");

  // Assign + increment count
  await sbPatch("dropshipments", `id=eq.${packageId}`, { manifest_id: m.manifest_id });
  await sbRpc("manifest_increment_count", { p_manifest_id: m.manifest_id });

  return {
    already_assigned: false,
    manifest_id:      m.manifest_id,
    was_created:      m.was_created,
  };
}

// On revert from shipped → labeled: clear manifest_id and decrement count,
// but ONLY if the manifest is still open. If sealed, we hard-reject the revert
// at the LEGAL transition layer above this function (see ship→revert handler).
async function unassignFromManifest({ packageId, manifestId }) {
  if (!packageId || !manifestId) return { skipped: true };

  // Check the manifest status — only open manifests can shrink.
  const mRows = await sbSelect("dropship_manifests",
    `?manifest_id=eq.${encodeURIComponent(manifestId)}&select=status&limit=1`
  );
  if (!mRows.length) {
    // Manifest disappeared (extremely rare, e.g. manual DB cleanup) — just clear the FK.
    await sbPatch("dropshipments", `id=eq.${packageId}`, { manifest_id: null });
    return { manifest_missing: true };
  }
  if (mRows[0].status !== "open") {
    // This is the "sealed manifest blocks revert" case. The caller should
    // have rejected the revert already; if we get here, something bypassed
    // the guard. Fail loud.
    throw new Error(`cannot unassign from manifest ${manifestId} (status=${mRows[0].status})`);
  }

  await sbPatch("dropshipments", `id=eq.${packageId}`, { manifest_id: null });
  await sbRpc("manifest_decrement_count", { p_manifest_id: manifestId });
  return { unassigned: true };
}

// ─── Handler ─────────────────────────────────────────────────────────────────
export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "list";

  try {
    // ── GET: stats (KPI strip counts + dashboard KPIs) ────────────────────
    if (req.method === "GET" && action === "stats") {
      const clientFilter = url.searchParams.get("client_id");
      const clientFilterParam = clientFilter ? `&client_id=eq.${clientFilter}` : "";

      const rows = await sbSelect("dropshipments",
        `?select=status,physical_received_at,shipped_at&status=neq.cancelled${clientFilterParam}`
      );
      const counts = { pending: 0, received: 0, labeled: 0, shipped: 0, orphan: 0, exception: 0, total: rows.length };
      for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;

      const now    = new Date();
      const today  = now.toISOString().slice(0, 10);
      const monthStart = today.slice(0, 7) + "-01";
      const sixHoursAgo = new Date(now.getTime() - 6 * 3600 * 1000);

      let shipped_today = 0, shipped_this_month = 0, received_today = 0;
      let oldest_pending_at = null, orphans_aging = 0;

      for (const r of rows) {
        if (r.shipped_at) {
          const d = r.shipped_at.slice(0, 10);
          if (d === today)            shipped_today += 1;
          if (d >= monthStart)        shipped_this_month += 1;
        }
        if (r.physical_received_at) {
          const d = r.physical_received_at.slice(0, 10);
          if (d === today)            received_today += 1;
        }
        if (r.status === "orphan" && r.physical_received_at) {
          const ts = new Date(r.physical_received_at);
          if (ts < sixHoursAgo) orphans_aging += 1;
        }
      }

      const pendingRows = await sbSelect("dropshipments",
        `?status=eq.pending&select=email_received_at&order=email_received_at.asc.nullslast&limit=1${clientFilterParam}`
      );
      if (pendingRows.length && pendingRows[0].email_received_at) {
        oldest_pending_at = pendingRows[0].email_received_at;
      }

      let oldest_pending_hours = null;
      if (oldest_pending_at) {
        oldest_pending_hours = Math.round((now.getTime() - new Date(oldest_pending_at).getTime()) / 3600000);
      }

      return jRes({
        ...counts,
        shipped_today,
        shipped_this_month,
        received_today,
        orphans_aging,
        oldest_pending_at,
        oldest_pending_hours,
        as_of: now.toISOString()
      });
    }

    // ── GET: clients (for selector dropdown) ──────────────────────────────
    if (req.method === "GET" && action === "clients") {
      const configs = await sbSelect("dropship_client_configs",
        "?active=eq.true&select=client_id,client_code,display_name,rate_per_package,outbound_carrier,outbound_platform,packaging_tier,fulfillment_source&order=display_name.asc"
      );
      return jRes({ clients: configs });
    }

    // ── GET: packaging catalog (for the pack picker) ──────────────────────
    if (req.method === "GET" && action === "packaging") {
      const types = await sbSelect("ds_packaging_types",
        "?active=eq.true&select=code,kind,label,inner_l,inner_w,inner_h,size_tier,sort_order&order=sort_order.asc"
      );
      return jRes({ types });
    }

    // ── GET: packaging stock (Dropshipments → Empaques) ───────────────────
    // On hand is computed by the view v_ds_packaging_stock: last physical
    // count + purchases/adjustments after it − boxes used by shipped orders.
    if (req.method === "GET" && action === "pack_stock") {
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
      const [stock, moves, used, configMap] = await Promise.all([
        sbSelect("v_ds_packaging_stock", "?select=*&order=sort_order.asc"),
        sbSelect("ds_packaging_moves", "?select=id,pack_code,kind,qty,unit_cost,note,created_by,created_at&order=created_at.desc&limit=25"),
        sbSelect("dropshipments", `?status=eq.shipped&pack_used=not.is.null&shipped_at=gte.${since}&select=client_id,pack_used&limit=5000`),
        loadConfigMap()
      ]);
      const byClient = {};
      for (const u of used) {
        const name = configMap[u.client_id]?.display_name || "—";
        byClient[name] = byClient[name] || {};
        byClient[name][u.pack_used] = (byClient[name][u.pack_used] || 0) + 1;
      }
      return jRes({ stock, moves, by_client_30d: byClient, as_of: new Date().toISOString() });
    }

    // ── GET: stock for a STOCK order (Day 10) ─────────────────────────────
    // Bins holding the row's SKU and how many units are free, so the pick
    // modal can say where to go and the operator can see a shortage coming.
    if (req.method === "GET" && action === "stock") {
      const id = url.searchParams.get("id");
      if (!id) return jRes({ error: "id required" }, 400);
      const rows = await sbSelect("dropshipments", `?id=eq.${id}&select=id,client_id,is_stock,sku,qty,status&limit=1`);
      if (!rows.length) return jRes({ error: "not found" }, 404);
      const r = rows[0];
      if (!r.is_stock) return jRes({ error: "not a stock order", code: "NOT_STOCK" }, 409);
      const enc = encodeURIComponent(r.sku);
      const since = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
      const [locs, held, recent] = await Promise.all([
        sbSelect("inventory_by_location", `?sku=eq.${enc}&select=location_code,quantity,is_reserve,synced_at`),
        sbSelect("dropshipments", `?client_id=eq.${r.client_id}&is_stock=eq.true&sku=eq.${enc}&status=in.(pending,received,labeled)&id=neq.${r.id}&select=id,qty`),
        sbSelect("dropshipments", `?client_id=eq.${r.client_id}&is_stock=eq.true&sku=eq.${enc}&sv_removed_at=gte.${since}&select=id,qty,sv_removed_at`)
      ]);
      return jRes({ id: r.id, sku: r.sku, qty: r.qty, status: r.status, ...computeFreeStock(locs, held, recent) });
    }

    // ── GET: single record ────────────────────────────────────────────────
    if (req.method === "GET" && action === "get") {
      const id = url.searchParams.get("id");
      if (!id) return jRes({ error: "id required" }, 400);
      const [rows, configMap] = await Promise.all([
        sbSelect("dropshipments", `?id=eq.${id}&select=${SELECT_WITH_CLIENT}&limit=1`),
        loadConfigMap()
      ]);
      if (!rows.length) return jRes({ error: "not found" }, 404);
      attachConfigs(rows, configMap);
      return jRes({ row: rows[0] });
    }

    // ── GET: lookup by tracking number (for scan bar) ─────────────────────
    if (req.method === "GET" && action === "lookup") {
      const tracking = (url.searchParams.get("tracking") || "").trim();
      if (!tracking) return jRes({ error: "tracking required" }, 400);
      const enc = encodeURIComponent(tracking);
      const configMap = await loadConfigMap();
      // Day 9: a scanned FedEx 34-digit barcode also matches its 12-digit tracking.
      const outNorm = normalizeOutboundScan(tracking);
      const encNorm = encodeURIComponent(outNorm);
      const filter = outNorm !== tracking
        ? `or=(tracking_number.eq.${enc},outbound_tracking.eq.${enc},outbound_tracking.eq.${encNorm})`
        : `or=(tracking_number.eq.${enc},outbound_tracking.eq.${enc})`;
      // Day 6: limit raised from 5 to 20. A consolidated inbound package can
      // hold several outbound orders under the SAME tracking; truncating the
      // result would hide orders from the operator at the scanner, which is
      // exactly the failure this feature exists to prevent.
      // Day 8: voided orders are not scan matches. They come back apart, so
      // the scanner can explain instead of offering to create an orphan.
      const [rows, voided] = await Promise.all([
        sbSelect("dropshipments", `?${filter}&status=neq.cancelled&select=${SELECT_WITH_CLIENT}&order=group_seq.asc.nullslast,created_at.asc&limit=20`),
        sbSelect("dropshipments", `?tracking_number=eq.${enc}&status=eq.cancelled&select=id,order_id,content,cancel_reason,cancelled_at,cancelled_by&order=cancelled_at.desc&limit=10`)
      ]);
      attachConfigs(rows, configMap);
      const matches = rows.map(r => ({
        ...r,
        match_field: r.tracking_number === tracking ? "tracking_number"
                    : (r.outbound_tracking === tracking || r.outbound_tracking === outNorm) ? "outbound_tracking"
                    : "unknown"
      }));

      // Group summary for the scanner banner. `declared` is what the client
      // said the box contains ("Ordenes en este paquete: 3"); `registered` is
      // how many rows actually exist. declared > registered means some emails
      // haven't arrived yet — the operator can still receive what's here.
      const inbound = matches.filter(r => r.match_field === "tracking_number");
      const declared = Math.max(0, ...inbound.map(r => r.group_total || 0));
      let group = null;
      if (declared > 1 || inbound.length > 1) {
        group = {
          tracking_number: inbound[0]?.tracking_number || tracking,
          declared: declared || inbound.length,
          registered: inbound.length,
          complete: declared ? inbound.length >= declared : true,
          missing: declared ? Math.max(0, declared - inbound.length) : 0
        };
      }

      return jRes({ rows: matches, count: matches.length, tracking, group, voided });
    }

    // ── GET: signed URL for label PDF ─────────────────────────────────────
    if (req.method === "GET" && action === "label") {
      const id = url.searchParams.get("id");
      if (!id) return jRes({ error: "id required" }, 400);
      const rows = await sbSelect("dropshipments", `?id=eq.${id}&select=label_url&limit=1`);
      if (!rows.length) return jRes({ error: "not found" }, 404);
      const labelPath = rows[0].label_url;
      if (!labelPath) return jRes({ error: "no label for this record" }, 404);
      const pathInBucket = labelPath.startsWith(`${SB_BUCKET}/`) ? labelPath.slice(SB_BUCKET.length + 1) : labelPath;
      const signedUrl = await sbSignedUrl(pathInBucket, 300);
      return jRes({ url: signedUrl, expires_in: 300 });
    }

    // ── GET: list (default) ───────────────────────────────────────────────
    if (req.method === "GET") {
      const status    = url.searchParams.get("status");
      const clientId  = url.searchParams.get("client_id");
      const limit     = parseInt(url.searchParams.get("limit") || "200", 10);
      const order     = url.searchParams.get("order") || "email_received_at.desc.nullslast";

      let q = `?select=${SELECT_WITH_CLIENT}&order=${status === "cancelled" ? "cancelled_at.desc.nullslast" : order}&limit=${limit}`;
      // Day 8: voided orders only show when asked for by name.
      if (status) q += `&status=eq.${status}`;
      else q += `&status=neq.cancelled`;
      if (clientId) q += `&client_id=eq.${clientId}`;

      const [rows, configMap] = await Promise.all([
        sbSelect("dropshipments", q),
        loadConfigMap()
      ]);
      attachConfigs(rows, configMap);
      return jRes({ rows, count: rows.length });
    }

    // ── POST: status transitions + orphan registration ───────────────────
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const act = body.action;
      const operator = (body.operator || "").trim().slice(0, 60) || "warehouse";

      if (!act) return jRes({ error: "action required" }, 400);

      // ── create_orphan: INSERT a new row for an un-emailed tracking ──────
      if (act === "create_orphan") {
        const tracking = (body.tracking_number || "").trim();
        const clientId = (body.client_id || "").trim();
        const notes    = (body.notes || "").trim().slice(0, 500) || null;
        if (!tracking) return jRes({ error: "tracking_number required" }, 400);
        if (!clientId) return jRes({ error: "client_id required" }, 400);

        const cfg = await sbSelect("dropship_client_configs", `?client_id=eq.${clientId}&select=client_id,client_code,display_name&limit=1`);
        if (!cfg.length) return jRes({ error: "client_id not configured for dropshipments" }, 400);

        const existing = await sbSelect("dropshipments", `?client_id=eq.${clientId}&tracking_number=eq.${encodeURIComponent(tracking)}&select=id,status&limit=1`);
        if (existing.length) {
          return jRes({ error: "tracking already exists for this client", existing: existing[0] }, 409);
        }

        const now = new Date().toISOString();
        const inserted = await sbInsert("dropshipments", [{
          client_id:            clientId,
          tracking_number:      tracking,
          status:               "orphan",
          qty_boxes:            1,
          notes:                notes,
          physical_received_at: now,
          received_by:          operator
        }]);
        return jRes({ ok: true, action: "create_orphan", row: inserted[0] });
      }

      // ── pick: STOCK order pending → received (Day 10) ─────────────────
      // Two checks, both against what is physically in the operator's hand:
      //   1. the scanned item IS the ordered SKU (SKU or any mapped barcode)
      //   2. the bin holds enough of it per the SkuVault mirror. The mirror can
      //      be up to ~2h old, so this one is a CONFIRMATION (confirm_location)
      //      — same philosophy as GROUP_INCOMPLETE / NO_OUTBOUND.
      // The wrong item is a hard stop: shipping the wrong unit is the error
      // this whole step exists to prevent.
      if (act === "pick") {
        const id = body.id;
        const scanned = (body.scanned_code || "").trim();
        const location = (body.location_code || "").trim().toUpperCase();
        if (!id) return jRes({ error: "id required" }, 400);

        const cur = await sbSelect("dropshipments", `?id=eq.${id}&select=id,status,is_stock,sku,qty,client_id,order_id&limit=1`);
        if (!cur.length) return jRes({ error: "not found" }, 404);
        const row = cur[0];
        if (!row.is_stock) return jRes({ error: "pick is only for stock orders", code: "NOT_STOCK" }, 409);
        if (row.status !== "pending") {
          return jRes({
            error: `cannot pick from status '${row.status}'`,
            code: "BAD_STATUS",
            hint: row.status === "exception" ? "Primero resuelve la excepción (Resolve → pending)." : undefined
          }, 409);
        }
        if (!scanned) return jRes({ error: "Escanea el producto.", code: "SCAN_REQUIRED" }, 400);

        const resolved = await resolveScannedSku(scanned);
        if (String(resolved).toLowerCase() !== String(row.sku).toLowerCase()) {
          return jRes({
            error: `Producto equivocado: la orden pide ${row.sku} y escaneaste ${scanned}${resolved !== scanned ? ` (${resolved})` : ""}.`,
            code: "WRONG_ITEM", expected_sku: row.sku, scanned, resolved_sku: resolved
          }, 409);
        }
        if (!location) return jRes({ error: "Indica la ubicación (bin) de donde lo sacaste.", code: "LOCATION_REQUIRED" }, 400);

        const locs = await sbSelect("inventory_by_location",
          `?sku=eq.${encodeURIComponent(row.sku)}&select=location_code,quantity,is_reserve,synced_at`);
        const at = locs.find(l => String(l.location_code).toUpperCase() === location);
        const atQty = at ? Number(at.quantity) || 0 : 0;
        if (atQty < row.qty && body.confirm_location !== true) {
          return jRes({
            error: at
              ? `Según SkuVault, ${location} tiene ${atQty} de ${row.sku} y la orden pide ${row.qty}.`
              : `Según SkuVault, ${row.sku} no está en ${location}.`,
            code: "LOCATION_STOCK",
            location, at_qty: atQty, qty: row.qty,
            locations: locs.filter(l => !l.is_reserve && Number(l.quantity) > 0)
              .map(l => ({ location_code: l.location_code, quantity: Number(l.quantity) }))
              .sort((a, b) => b.quantity - a.quantity),
            hint: "Si de verdad lo sacaste de ahí (el espejo de SkuVault puede tener hasta 2 h de atraso), confirma."
          }, 409);
        }

        const updated = await sbPatch("dropshipments", `id=eq.${id}&status=eq.pending`, {
          status: "received",
          picked_at: new Date().toISOString(),
          picked_by: operator,
          pick_location: location
        });
        if (!updated.length) return jRes({ error: "the order changed while picking — reload", code: "RACE" }, 409);
        return jRes({ ok: true, action: "pick", row: updated[0], location_confirmed: atQty < row.qty });
      }

      // ── sv_retry: remove from SkuVault again after a failure (Day 10) ───
      if (act === "sv_retry") {
        const id = body.id;
        if (!id) return jRes({ error: "id required" }, 400);
        const cur = await sbSelect("dropshipments", `?id=eq.${id}&select=id,status,is_stock,sku,qty,pick_location,sv_status&limit=1`);
        if (!cur.length) return jRes({ error: "not found" }, 404);
        const row = cur[0];
        if (!row.is_stock || row.status !== "shipped" || row.sv_status === "removed") {
          return jRes({ error: "nothing to retry for this order", code: "NOTHING_TO_RETRY", sv_status: row.sv_status, status: row.status }, 409);
        }
        const res = await svRemoveForRow(row, operator);
        const rows = await sbSelect("dropshipments", `?id=eq.${id}&select=${SELECT_CORE}&limit=1`);
        if (!res.ok && !res.skipped) return jRes({ error: `SkuVault: ${res.error}`, code: "SV_FAILED", row: rows[0] }, 502);
        return jRes({ ok: true, action: "sv_retry", row: rows[0] });
      }

      // ── delete_orphan: hard-delete an orphan row ──────────────────────
      if (act === "delete_orphan") {
        const id = body.id;
        if (!id) return jRes({ error: "id required" }, 400);

        const cur = await sbSelect("dropshipments",
          `?id=eq.${id}&select=id,status,tracking_number,client_id&limit=1`
        );
        if (!cur.length) return jRes({ error: "not found" }, 404);
        if (cur[0].status !== "orphan") {
          return jRes({
            error: `delete_orphan only valid for status='orphan' (current: '${cur[0].status}')`,
            hint: "non-orphan rows must be reverted or exception-flagged — never deleted"
          }, 409);
        }

        const r = await fetch(`${SUPABASE_URL}/rest/v1/dropshipments?id=eq.${id}`, {
          method: "DELETE",
          headers: SB()
        });
        if (!r.ok) {
          const detail = await r.text();
          return jRes({ error: "delete failed", detail }, 500);
        }

        console.log(`[dropshipments.delete_orphan] ${operator} deleted orphan ${cur[0].tracking_number} (id=${id})`);
        return jRes({ ok: true, action: "delete_orphan", deleted: cur[0] });
      }

      // ── void_order: cancel an order that must not be worked ─────────────
      // All the rules live in the database function ds_void_order() so they
      // are atomic and testable with plain SQL: status guard, release of the
      // outbound label, renumbering of a consolidated box, and what happens
      // to the Inbound billing line. Who did it comes from the signed-in
      // session (x-fr-user-email, set by the auth gate), not from the body.
      if (act === "void_order") {
        const id = body.id;
        if (!id) return jRes({ error: "id required" }, 400);
        const reason = (body.reason || "").trim();
        const userEmail = req.headers.get("x-fr-user-email") || null;
        const res = await sbRpc("ds_void_order", {
          p_id: id,
          p_reason: reason,
          p_operator: operator,
          p_user: userEmail,
          p_keep_inbound: body.keep_inbound === true
        });
        if (!res?.ok) {
          const HINT = {
            NOT_FOUND:         [404, "Orden no encontrada."],
            ALREADY_CANCELLED: [409, "Esta orden ya estaba anulada."],
            ALREADY_SHIPPED:   [409, "La orden ya fue despachada. Primero hay que deshacer el despacho (Undo ship)."],
            IN_MANIFEST:       [409, "La orden está dentro de un manifiesto. No se puede anular."],
            IS_ORPHAN:         [409, "Los huérfanos se eliminan con el botón Delete, no se anulan."],
            REASON_REQUIRED:   [400, "Escribe el motivo de la anulación (mínimo 5 caracteres)."]
          };
          const [st, hint] = HINT[res?.code] || [409, "No se pudo anular la orden."];
          return jRes({ error: hint, code: res?.code || "VOID_FAILED", ...res }, st);
        }
        const rows = await sbSelect("dropshipments", `?id=eq.${id}&select=${SELECT_CORE}&limit=1`);
        console.log(`[dropshipments.void_order] ${operator} (${userEmail || "?"}) voided ${rows[0]?.tracking_number} / ${rows[0]?.order_id || "—"} · ${reason}`);
        return jRes({ ok: true, action: "void_order", row: rows[0], result: res });
      }

      // ── confirm_pack: the packaging the operator actually used ──────────
      if (act === "confirm_pack") {
        const id = body.id;
        const code = (body.pack_code || "").trim();
        if (!id) return jRes({ error: "id required" }, 400);
        if (!code) return jRes({ error: "pack_code required" }, 400);
        const res = await sbRpc("ds_confirm_pack", { p_id: id, p_code: code, p_operator: operator });
        if (!res?.ok) {
          const msg = res?.code === "VIP_NO_POLY" ? "Este cliente es VIP: siempre va en caja, no en polymailer."
                    : res?.code === "BAD_PACK"    ? "Ese empaque no existe en el catálogo."
                    : "No se pudo registrar el empaque.";
          return jRes({ error: msg, code: res?.code || "PACK_FAILED" }, res?.code === "NOT_FOUND" ? 404 : 409);
        }
        const rows = await sbSelect("dropshipments", `?id=eq.${id}&select=${SELECT_CORE}&limit=1`);
        return jRes({ ok: true, action: "confirm_pack", row: rows[0] });
      }

      // ── requeue_pack: forget the suggestion so the lookup runs again ─────
      if (act === "requeue_pack") {
        const id = body.id;
        if (!id) return jRes({ error: "id required" }, 400);
        const updated = await sbPatch("dropshipments", `id=eq.${id}`, {
          pack_status: null, pack_suggested: null, pack_confidence: null, pack_info: null
        });
        if (!updated.length) return jRes({ error: "not found" }, 404);
        return jRes({ ok: true, action: "requeue_pack", row: updated[0] });
      }

      // ── pack_move: purchase / adjustment / physical count of a packaging ─
      if (act === "pack_move") {
        const code = (body.pack_code || "").trim().toUpperCase();
        const kind = (body.kind || "").trim();
        const qty  = Number(body.qty);
        if (!code) return jRes({ error: "pack_code required" }, 400);
        if (!["purchase", "adjust", "count"].includes(kind)) return jRes({ error: "kind must be purchase, adjust or count" }, 400);
        if (!Number.isInteger(qty) || Math.abs(qty) > 100000) return jRes({ error: "La cantidad debe ser un número entero." }, 400);
        if (kind === "purchase" && qty <= 0) return jRes({ error: "En una compra la cantidad debe ser mayor que cero." }, 400);
        if (kind === "count" && qty < 0)     return jRes({ error: "El conteo no puede ser negativo." }, 400);
        if (kind === "adjust" && qty === 0)  return jRes({ error: "El ajuste no puede ser cero (usa + o −)." }, 400);
        const cost = body.unit_cost === "" || body.unit_cost == null ? null : Number(body.unit_cost);
        if (cost != null && (!Number.isFinite(cost) || cost < 0)) return jRes({ error: "Costo unitario no válido." }, 400);
        const types = await sbSelect("ds_packaging_types", `?code=eq.${encodeURIComponent(code)}&kind=in.(box,poly)&select=code&limit=1`);
        if (!types.length) return jRes({ error: "Ese empaque no existe en el catálogo." }, 400);
        const inserted = await sbInsert("ds_packaging_moves", [{
          pack_code: code, kind, qty,
          unit_cost: kind === "purchase" ? cost : null,
          note: (body.note || "").trim().slice(0, 300) || null,
          created_by: operator,
          user_email: req.headers.get("x-fr-user-email") || null
        }]);
        return jRes({ ok: true, action: "pack_move", move: inserted[0] });
      }

      // ── pack_min: reorder point ─────────────────────────────────────────
      if (act === "pack_min") {
        const code = (body.pack_code || "").trim().toUpperCase();
        const min  = Number(body.min_stock);
        if (!code) return jRes({ error: "pack_code required" }, 400);
        if (!Number.isInteger(min) || min < 0 || min > 100000) return jRes({ error: "El mínimo debe ser un entero de 0 en adelante." }, 400);
        const updated = await sbPatch("ds_packaging_types", `code=eq.${encodeURIComponent(code)}`, { min_stock: min });
        if (!updated.length) return jRes({ error: "Ese empaque no existe." }, 404);
        return jRes({ ok: true, action: "pack_min", pack_code: code, min_stock: min });
      }

      // ── process_orphan: complete an orphan record manually ──────────────
      if (act === "process_orphan") {
        const id              = body.id;
        const outbound        = normalizeOutboundScan(body.outbound_tracking);
        const outboundCarrier = (body.outbound_carrier || "").trim();
        const outboundPlatform= (body.outbound_platform || "").trim() || null;
        const orderId         = (body.order_id || "").trim() || null;
        const content         = (body.content || "").trim() || null;
        const qtyBoxes        = parseInt(body.qty_boxes || "1", 10) || 1;
        const labelFilename   = (body.label_filename || "").trim() || null;
        const pdfBase64       = body.pdf_base64 || null;
        const notes           = (body.notes || "").trim().slice(0, 500) || null;

        if (!id) return jRes({ error: "id required" }, 400);
        if (!outbound) return jRes({ error: "outbound_tracking required" }, 400);
        if (outbound.length < 6 || outbound.length > 64) {
          return jRes({ error: "outbound_tracking must be 6-64 characters" }, 400);
        }
        if (!/^[A-Za-z0-9-]+$/.test(outbound)) {
          return jRes({ error: "outbound_tracking must contain only letters, digits, and hyphens" }, 400);
        }
        if (!outboundCarrier) return jRes({ error: "outbound_carrier required" }, 400);
        if (!pdfBase64) return jRes({ error: "pdf_base64 required" }, 400);

        const cur = await sbSelect("dropshipments",
          `?id=eq.${id}&select=id,status,client_id,tracking_number,outbound_tracking,physical_received_at,received_by&limit=1`
        );
        if (!cur.length) return jRes({ error: "not found" }, 404);
        const current = cur[0];

        if (current.status !== "orphan") {
          return jRes({
            error: `process_orphan only valid for status='orphan' (current: '${current.status}')`,
            hint: "use link_outbound for received/labeled rows instead"
          }, 409);
        }

        if (outbound === current.tracking_number) {
          return jRes({
            error: "outbound_tracking cannot be the same as the inbound tracking_number",
            hint: "the outbound is the tracking shown on the carrier label sent by the client (e.g. MailAmericas number)"
          }, 400);
        }

        const dupes = await sbSelect("dropshipments",
          `?outbound_tracking=eq.${encodeURIComponent(outbound)}&select=id,tracking_number,status&limit=2`
        );
        const conflicting = dupes.find(d => d.id !== id);
        if (conflicting) {
          return jRes({
            error: "outbound_tracking is already linked to another package",
            conflict: { id: conflicting.id, tracking_number: conflicting.tracking_number, status: conflicting.status }
          }, 409);
        }

        const cfgRows = await sbSelect("dropship_client_configs",
          `?client_id=eq.${current.client_id}&select=client_code,client_name_billing,outbound_carrier&limit=1`
        );
        if (!cfgRows.length) return jRes({ error: "client config not found" }, 400);
        const clientCode = (cfgRows[0].client_code || "MISC").trim();

        let pdfBytes;
        try {
          const cleanB64 = pdfBase64.includes(",") ? pdfBase64.split(",")[1] : pdfBase64;
          const binStr = atob(cleanB64);
          pdfBytes = new Uint8Array(binStr.length);
          for (let i = 0; i < binStr.length; i++) pdfBytes[i] = binStr.charCodeAt(i);
        } catch (e) {
          return jRes({ error: "invalid pdf_base64 encoding", detail: e.message }, 400);
        }

        const storagePath = `${clientCode}/${outbound}.pdf`;
        try {
          await sbStorageUpload(storagePath, pdfBytes, "application/pdf");
        } catch (e) {
          return jRes({ error: "PDF upload failed", detail: e.message }, 500);
        }

        const now = new Date().toISOString();
        const patch = {
          status:                "received",
          outbound_tracking:     outbound,
          outbound_carrier:      outboundCarrier,
          outbound_platform:     outboundPlatform,
          order_id:              orderId,
          content:               content,
          qty_boxes:             qtyBoxes,
          label_url:             storagePath,
          label_filename:        labelFilename || `${outbound}.pdf`,
          received_by:           operator,
          physical_received_at:  current.physical_received_at || now,
          orphan_alerted_at:     null
        };
        if (notes) patch.notes = notes;

        let updated;
        try {
          updated = await sbPatch("dropshipments", `id=eq.${id}`, patch);
        } catch (e) {
          if (String(e.message).includes("orphan_alerted_at")) {
            delete patch.orphan_alerted_at;
            updated = await sbPatch("dropshipments", `id=eq.${id}`, patch);
          } else {
            throw e;
          }
        }
        const updatedRow = updated[0];

        // ── Sync to shipments_general so Billing Generator counts the inbound ──
        try {
          const cfg = cfgRows[0];
          if (cfg?.client_name_billing) {
         const sgRow = {
            tracking:  current.tracking_number,
            direction: "Inbound",
            type:      "Inbound (Drop-Shipment)",
            carrier:   "Other",
            client:    cfg.client_name_billing,
            client_id: current.client_id,
            notes:     `Order: ${orderId || "—"}${content ? ` · ${content}` : ""} · processed from orphan`
          };
            try {
              await sbInsert("shipments_general", sgRow);
              console.log(`[dropshipments.process_orphan] synced to shipments_general: Inbound ${sgRow.tracking}`);
            } catch (e) {
              if (String(e.message).includes("23505") || String(e.message).toLowerCase().includes("duplicate")) {
                console.log(`[dropshipments.process_orphan] already in shipments_general: ${sgRow.tracking}`);
              } else {
                throw e;
              }
            }
          } else {
            console.warn(`[dropshipments.process_orphan] no client_name_billing — skipping sync`);
          }
        } catch (e) {
          console.error(`[dropshipments.process_orphan] shipments_general sync failed:`, e.message);
        }

        return jRes({
          ok: true,
          action: "process_orphan",
          row: updatedRow,
          label_path: storagePath,
          transitioned: "orphan → received"
        });
      }

      // ── link_outbound: assign an outbound_tracking + transition to labeled ──
      if (act === "link_outbound") {
        const id          = body.id;
        const outbound    = normalizeOutboundScan(body.outbound_tracking);
        const force       = body.force === true;
        if (!id) return jRes({ error: "id required" }, 400);
        if (!outbound) return jRes({ error: "outbound_tracking required" }, 400);

        if (outbound.length < 6 || outbound.length > 64) {
          return jRes({ error: "outbound_tracking must be 6-64 characters" }, 400);
        }
        if (!/^[A-Za-z0-9]+$/.test(outbound)) {
          return jRes({
            error: "outbound_tracking must contain only letters and digits (no spaces or symbols)"
          }, 400);
        }

        const cur = await sbSelect("dropshipments", `?id=eq.${id}&select=id,status,outbound_tracking,tracking_number&limit=1`);
        if (!cur.length) return jRes({ error: "not found" }, 404);
        const current = cur[0];

        if (outbound === current.tracking_number) {
          return jRes({
            error: "outbound_tracking cannot be the same as the inbound tracking_number",
            hint: "looks like you scanned the inbound barcode — scan the OUTBOUND label (carrier barcode) instead"
          }, 400);
        }

        if (current.status !== "received" && current.status !== "labeled") {
          return jRes({
            error: `cannot link outbound from status '${current.status}'`,
            allowed_from: ["received", "labeled"]
          }, 409);
        }

        if (current.outbound_tracking && current.outbound_tracking !== outbound && !force) {
          return jRes({
            error: "this package already has a different outbound_tracking",
            current_outbound: current.outbound_tracking,
            hint: "send force:true in body to overwrite"
          }, 409);
        }

        const dupes = await sbSelect("dropshipments",
          `?outbound_tracking=eq.${encodeURIComponent(outbound)}&select=id,tracking_number,status&limit=2`
        );
        const conflicting = dupes.find(d => d.id !== id);
        if (conflicting) {
          return jRes({
            error: "outbound_tracking is already linked to another package",
            conflict: { id: conflicting.id, tracking_number: conflicting.tracking_number, status: conflicting.status }
          }, 409);
        }

        const now = new Date().toISOString();
        const patch = {
          outbound_tracking: outbound
        };
        if (current.status === "received") {
          patch.status = "labeled";
          patch.labeled_at = now;
        }

        try {
          const updated = await sbPatch("dropshipments", `id=eq.${id}`, patch);
          return jRes({
            ok: true,
            action: "link_outbound",
            row: updated[0],
            transitioned: current.status === "received"
          });
        } catch (e) {
          if (String(e.message).includes("23505") || String(e.message).includes("duplicate")) {
            return jRes({ error: "outbound_tracking conflict (race condition)", detail: e.message }, 409);
          }
          throw e;
        }
      }

      // ── unlink_outbound: clear outbound_tracking (reset for re-scan) ────
      if (act === "unlink_outbound") {
        const id = body.id;
        if (!id) return jRes({ error: "id required" }, 400);
        const cur = await sbSelect("dropshipments", `?id=eq.${id}&select=id,status,outbound_tracking&limit=1`);
        if (!cur.length) return jRes({ error: "not found" }, 404);
        const updated = await sbPatch("dropshipments", `id=eq.${id}`, { outbound_tracking: null });
        return jRes({ ok: true, action: "unlink_outbound", row: updated[0], previous_outbound: cur[0].outbound_tracking });
      }

      // ── State machine transitions (receive/label/ship/revert/exception/resolve) ──
      const id = body.id;
      if (!id) return jRes({ error: "id required" }, 400);

      // Load the current row to validate the transition.
      // manifest_id added (Day 5) so revert can decide whether to clear it.
      // email_message_id + label_url added (Day 6) for the receive guard.
      const cur = await sbSelect("dropshipments", `?id=eq.${id}&select=id,status,label_url,email_message_id,tracking_number,outbound_tracking,client_id,carrier,order_id,content,outbound_carrier,manifest_id,group_seq,group_total,exception_reason,pack_used,pack_suggested,pack_status,pack_info,is_stock,sku,qty,pick_location,sv_status&limit=1`);
      if (!cur.length) return jRes({ error: "not found" }, 404);
      const current = cur[0];

      // Day 10: a stock order has no box to receive — it is PICKED.
      if (act === "receive" && current.is_stock) {
        return jRes({
          error: "stock orders are picked, not received",
          code: "USE_PICK",
          hint: "Esta orden sale del inventario del cliente: usa Pick (escanea el producto y el bin)."
        }, 409);
      }

      // Allowed transitions: (from, to) pairs
      const LEGAL = {
        receive:    { from: ["pending", "exception", "orphan"], to: "received",  ts: "physical_received_at", by: "received_by" },
        label:      { from: ["received"],                        to: "labeled",   ts: "labeled_at",           by: null },
        ship:       { from: ["labeled"],                         to: "shipped",   ts: "shipped_at",           by: "shipped_by" },
        revert:     { from: ["received", "labeled", "shipped"],  to: null,        ts: null,                   by: null },
        exception:  { from: ["pending", "received", "labeled"],  to: "exception", ts: null,                   by: null },
        resolve:    { from: ["exception"],                       to: "pending",   ts: null,                   by: null }
      };

      const rule = LEGAL[act];
      if (!rule) return jRes({ error: `unknown action '${act}'`, allowed: [...Object.keys(LEGAL), "create_orphan", "link_outbound", "unlink_outbound", "process_orphan", "delete_orphan", "void_order", "confirm_pack", "requeue_pack", "pack_move", "pack_min", "pick", "sv_retry"] }, 400);
      if (!rule.from.includes(current.status)) {
        return jRes({ error: `cannot ${act} from status '${current.status}'`, allowed_from: rule.from }, 409);
      }

      // ── Day 6: Receive guard (Option 2) ───────────────────────────────────
      // An orphan can only be promoted to `received` once it actually carries
      // its documents (the matched email and/or the printable label). Without
      // them, `received` would be a lie — the package can't be printed or
      // dispatched. We block the transition and keep it in `orphan` until the
      // Gmail sync attaches the email, or the operator runs Process Orphan
      // (which uploads the PDF). This makes `received` a hard guarantee:
      // every received package has a label.
      //
      // Note: this is scoped to orphan→received only. pending→received and
      // exception→received are unaffected (those rows came from a parsed email
      // and already have email_message_id + label_url set by the sync).
      if (act === "receive" && current.status === "orphan") {
        const hasEmail = !!current.email_message_id;
        const hasLabel = !!current.label_url;
        if (!hasEmail && !hasLabel) {
          return jRes({
            error: "orphan has no email/label yet",
            code: "ORPHAN_NO_DOCS",
            hint: "Recibido físico, pero sin email ni label todavía. Queda en Orphans hasta que el sync de Gmail lo empareje, o usa 'Process orphan' para subir el PDF manualmente.",
            tracking_number: current.tracking_number
          }, 409);
        }
      }

      // ── Day 6: Ship guard for consolidated packages ───────────────────────
      // One inbound box can carry several outbound orders (Amazon merges
      // purchases). The danger is NOT shipping them one at a time — that's
      // normal, the operator works through them. The danger is shipping the
      // first one and treating the box as finished, leaving the siblings on
      // the bench with nothing on screen to say they exist.
      //
      // So this is a CONFIRMATION, not a rejection. The first attempt returns
      // 409 with the list of siblings still pending; the UI shows them and
      // re-sends with confirm_group:true, which passes. The operator can never
      // ship 1 of 3 without having been shown what's left, and never gets
      // deadlocked either.
      if (act === "ship" && (current.group_total || 0) > 1 && body.confirm_group !== true) {
        const sibs = await sbSelect("dropshipments",
          `?client_id=eq.${current.client_id}&tracking_number=eq.${encodeURIComponent(current.tracking_number)}&id=neq.${id}&select=id,order_id,group_seq,status,content&order=group_seq.asc.nullslast`
        );
        const notShipped = sibs.filter(s => s.status !== "shipped" && s.status !== "cancelled");
        if (notShipped.length) {
          return jRes({
            error: "this box holds other orders that haven't shipped yet",
            code: "GROUP_INCOMPLETE",
            tracking_number: current.tracking_number,
            shipping: { order_id: current.order_id, group_seq: current.group_seq },
            group_total: current.group_total,
            pending: notShipped.map(s => ({
              id: s.id,
              order_id: s.order_id,
              group_seq: s.group_seq,
              status: s.status,
              content: s.content
            })),
            hint: `Esta caja trae ${current.group_total} órdenes. Al despachar esta quedan ${notShipped.length} sin despachar — no cierres la caja todavía.`
          }, 409);
        }
      }
      // ── Day 7 (2026-09-03): No-outbound ship guard ────────────────────────
      // Sept 2026: five Shop World packages went out with status=shipped and
      // outbound_tracking NULL, and nobody noticed for ten days. The proximate
      // cause was an outbound_pdf_pattern that had silently stopped matching,
      // but the real defect is that the state machine ALLOWED the transition.
      // A shipped package with no outbound number has no traceability: nothing
      // to hand the client, nothing to track, nothing to dispute with the
      // carrier.
      //
      // This gets worse from 2026-09-08, when Mercado Libre replaces
      // MailAmericas with Chilexpress: under Chilexpress the seller account
      // stays liable until each parcel is scanned individually (up to 24h after
      // the bulk handoff). The signed bulk receipt and our outbound number are
      // the only evidence we hold.
      //
      // Same philosophy as GROUP_INCOMPLETE: CONFIRMATION, not rejection. The
      // first attempt returns 409 so the UI can open Link Outbound. If the
      // barcode genuinely can't be read, the operator can still ship with
      // confirm_no_outbound:true — but that override is deliberate, and it gets
      // recorded in exception_reason so it surfaces in a report instead of
      // vanishing. A hard block would deadlock the floor on an unreadable
      // label, and a deadlocked floor ends with someone working around the app.
      if (act === "ship" && !current.outbound_tracking && body.confirm_no_outbound !== true) {
        return jRes({
          error: "cannot ship without an outbound tracking number",
          code: "NO_OUTBOUND",
          tracking_number: current.tracking_number,
          order_id: current.order_id,
          label_url: current.label_url,
          hint: "Este paquete no tiene número de salida. Escanea el código de barras de la etiqueta impresa (Link Outbound) antes de despachar."
        }, 409);
      }

      // ── Day 8 (2026-11-18): packaging confirmation ────────────────────────
      // The operator says which packaging the order actually left in. That
      // one tap is what (a) bills the right surcharge and (b) teaches the
      // product memory, so the next order of the same product is suggested
      // correctly. Same philosophy as the two guards above: CONFIRMATION, not
      // rejection. The body can bring pack_code (confirm + ship in one call —
      // this is what the batch flow does), or confirm_no_pack:true to ship
      // without recording it, so the floor is never deadlocked.
      if (act === "ship" && !current.pack_used) {
        const code = (body.pack_code || "").trim();
        if (code) {
          const res = await sbRpc("ds_confirm_pack", { p_id: id, p_code: code, p_operator: operator });
          if (!res?.ok) {
            return jRes({
              error: res?.code === "VIP_NO_POLY" ? "Este cliente es VIP: siempre va en caja, no en polymailer."
                                                 : "Empaque no válido.",
              code: res?.code || "PACK_FAILED"
            }, 409);
          }
        } else if (body.confirm_no_pack !== true) {
          return jRes({
            error: "packaging not confirmed",
            code: "PACK_REQUIRED",
            tracking_number: current.tracking_number,
            order_id: current.order_id,
            content: current.content,
            pack_suggested: current.pack_suggested,
            pack_status: current.pack_status,
            pack_info: current.pack_info,
            hint: "Indica en qué empaque sale esta orden antes de despachar."
          }, 409);
        }
      }

      // Decision (chat 2026-05-08): if a package is in a SEALED manifest, we
      // hard-reject the revert. The manifest is legal evidence (signed by the
      // carrier driver). To "undo" a shipped package post-seal, the operator
      // must coordinate manually with the carrier and create a new exception
      // record — this isn't something the UI should let happen with a click.
      if (act === "revert" && current.status === "shipped" && current.manifest_id) {
        const mRows = await sbSelect("dropship_manifests",
          `?manifest_id=eq.${encodeURIComponent(current.manifest_id)}&select=manifest_id,status,sealed_at&limit=1`
        );
        if (mRows.length && mRows[0].status !== "open") {
          return jRes({
            error: "cannot revert a shipped package that's in a sealed manifest",
            manifest_id: mRows[0].manifest_id,
            manifest_status: mRows[0].status,
            sealed_at: mRows[0].sealed_at,
            hint: "the manifest has been sealed (carrier handoff). To dispute, mark this package as 'exception' instead."
          }, 409);
        }
      }

      // Build the patch payload.
      const patch = {};

      if (act === "revert") {
        const REVERT_TO = { received: "pending", labeled: "received", shipped: "labeled" };
        const CLEAR_TS  = { received: "physical_received_at", labeled: "labeled_at", shipped: "shipped_at" };
        const CLEAR_BY  = { received: "received_by", labeled: null, shipped: "shipped_by" };
        patch.status = REVERT_TO[current.status];
        patch[CLEAR_TS[current.status]] = null;
        if (CLEAR_BY[current.status]) patch[CLEAR_BY[current.status]] = null;
        // Day 10: un-picking a stock order clears the pick, the unit goes back to the bin.
        if (current.is_stock && current.status === "received") {
          patch.picked_at = null; patch.picked_by = null; patch.pick_location = null;
        }
        // If reverting from shipped, also clear manifest_id (handled below in
        // the post-update block since we need the OLD manifest_id reference).
      } else if (act === "exception") {
        patch.status = rule.to;
        patch.exception_reason = (body.reason || "").trim().slice(0, 500) || null;
      } else if (act === "resolve") {
        patch.status = rule.to;
        patch.exception_reason = null;
        // Day 10: a resolved stock order is picked again from scratch.
        if (current.is_stock) { patch.picked_at = null; patch.picked_by = null; patch.pick_location = null; }
      } else {
        // receive, label, ship
        patch.status = rule.to;
        if (rule.ts) patch[rule.ts] = new Date().toISOString();
        if (rule.by) patch[rule.by] = operator;
        if (act === "receive" && current.status === "orphan") {
          patch.orphan_alerted_at = null;
        }
        // Day 7: the NO_OUTBOUND guard above was overridden (confirm_no_outbound).
        // Leave a trace so these are queryable after the fact — the whole point
        // is that this stops being invisible. Never overwrite an existing
        // reason (e.g. an outbound conflict recorded by the sync).
        if (act === "ship" && !current.outbound_tracking) {
          if (!(current.exception_reason || "").trim()) {
            patch.exception_reason =
              `shipped without outbound tracking · override by ${operator} · ${new Date().toISOString().slice(0, 10)}`;
          }
        }
      }

      let updated = await sbPatch("dropshipments", `id=eq.${id}`, patch);

      // ── Day 10: SkuVault for STOCK orders ───────────────────────────────
      // After the status change, never before: the floor is not blocked by
      // SkuVault. The outcome is on the row (sv_status / sv_error) and in the
      // response, so the UI can say it and offer a retry.
      let sv = null;
      if (current.is_stock && (act === "ship" || (act === "revert" && current.status === "shipped"))) {
        try {
          const svRow = { ...current, id };
          sv = act === "ship" ? await svRemoveForRow(svRow, operator) : await svRestoreForRow(svRow, operator);
        } catch (e) {
          console.error(`[dropshipments.${act}] SkuVault move failed:`, e.message);
          sv = { ok: false, error: e.message };
          if (act === "ship") {
            await sbPatch("dropshipments", `id=eq.${id}`, { sv_status: "failed", sv_error: e.message }).catch(() => {});
          }
        }
        updated = await sbSelect("dropshipments", `?id=eq.${id}&select=${SELECT_CORE}&limit=1`);
      }

      // ── Sync to shipments_general (Day 4: Billing Generator compatibility) ──
      // Day 10: a stock order has no inbound box; only its Outbound is synced.
      if (act === "ship" || (act === "receive" && !current.is_stock)) {
        try {
          const cfgRows = await sbSelect("dropship_client_configs",
            `?client_id=eq.${current.client_id}&select=client_name_billing,outbound_carrier&limit=1`
          );
          const cfg = cfgRows[0];

          if (!cfg?.client_name_billing) {
            console.warn(`[dropshipments.${act}] no client_name_billing configured for client_id=${current.client_id} — skipping shipments_general sync`);
          } else {
            const sgRow = act === "receive"
              ? {
                  tracking:  current.tracking_number,
                  direction: "Inbound",
                  type:      "Inbound (Drop-Shipment)",
                  carrier:   current.carrier || "Other",
                  client:    cfg.client_name_billing,
                  client_id: current.client_id,
                  notes:     `Order: ${current.order_id || "—"}${current.content ? ` · ${current.content}` : ""}`
                }
              : {
                  tracking:  current.outbound_tracking,
                  direction: "Outbound",
                  type:      "Outbound (Drop-Shipment)",
                  // Day 7: was `|| "MailAmericas"`. This row feeds the Billing
                  // Generator; stamping a carrier we didn't actually use makes
                  // the billing record wrong. Leave it null and let it show as
                  // missing rather than confidently wrong.
                  carrier:   current.outbound_carrier || cfg.outbound_carrier || null,
                  client:    cfg.client_name_billing,
                  client_id: current.client_id,
                  notes:     `Order: ${current.order_id || "—"}`
                };
            if (!sgRow.tracking) {
              console.warn(`[dropshipments.${act}] no tracking to sync (id=${id}) — skipping shipments_general sync`);
            } else {
              try {
                await sbInsert("shipments_general", sgRow);
                console.log(`[dropshipments.${act}] synced to shipments_general: ${sgRow.direction} ${sgRow.tracking}`);
              } catch (e) {
                if (String(e.message).includes("23505") || String(e.message).toLowerCase().includes("duplicate")) {
                  console.log(`[dropshipments.${act}] already in shipments_general: ${sgRow.tracking}`);
                } else {
                  throw e;
                }
              }
            }
          }
        } catch (e) {
          console.error(`[dropshipments.${act}] shipments_general sync failed (non-fatal):`, e.message);
        }
      }

      // ── Day 5: Manifest sync (auto-assign on ship, cleanup on revert) ──
      // Non-fatal: the primary status update already succeeded.
      if (act === "ship") {
        try {
          // Resolve the carrier — same fallback chain used by the shipments_general sync.
          const cfgRows = await sbSelect("dropship_client_configs",
            `?client_id=eq.${current.client_id}&select=outbound_carrier&limit=1`
          );
          // Day 7 (2026-09-03): the literal "MailAmericas" used to be the last
          // fallback here. That was harmless while MailAmericas was the only
          // outbound carrier; from 2026-09-08 it is actively dangerous, because
          // a package with no carrier resolved would be filed into the
          // MailAmericas manifest — a document we hand to a carrier as the list
          // of what they received. Putting a Chilexpress parcel on it (or vice
          // versa) is a false handoff record, and the manifest is the evidence
          // we rely on while liability sits with the seller account.
          // Better to leave the package unassigned and shout about it: an
          // unassigned package is visible and fixable, a mis-assigned one is not.
          const carrier = current.outbound_carrier || cfgRows[0]?.outbound_carrier || null;
          if (!carrier) {
            console.error(`[dropshipments.ship] NO outbound carrier for id=${id} (${current.tracking_number}) — manifest assignment SKIPPED. Set dropship_client_configs.outbound_carrier or the row's outbound_carrier, then re-ship.`);
          } else {

          const result = await assignToOpenManifest({
            packageId:       current.id,
            outboundCarrier: carrier,
            operator,
          });
          console.log(`[dropshipments.ship] manifest assigned: ${result.manifest_id} (was_created=${result.was_created || false}, already_assigned=${result.already_assigned || false})`);
          }
        } catch (e) {
          console.error(`[dropshipments.ship] manifest auto-assign failed (non-fatal):`, e.message);
        }
      }

      // Revert from shipped: clear manifest_id and decrement count.
      // The pre-flight check above already rejected if manifest was sealed.
      if (act === "revert" && current.status === "shipped" && current.manifest_id) {
        try {
          const result = await unassignFromManifest({
            packageId:  current.id,
            manifestId: current.manifest_id,
          });
          console.log(`[dropshipments.revert] manifest unassign:`, result);
        } catch (e) {
          console.error(`[dropshipments.revert] manifest unassign failed (non-fatal):`, e.message);
        }
      }

      return jRes({ ok: true, action: act, row: updated[0], ...(sv ? { skuvault: sv } : {}) });
    }

    return jRes({ error: "Method not allowed" }, 405);
  } catch (e) {
    console.error("[dropshipments]", e);
    return jRes({ error: e.message }, 500);
  }
}
