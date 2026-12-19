// netlify/functions/dropship-gmail-sync.js
// Dropshipments · Gmail ingestion sync
//
// Polls warehouse@fr-logistics.net for client emails, parses them using
// per-client regex rules, uploads label PDFs to Supabase Storage, and
// inserts rows into the dropshipments table.
//
// Day 1: manual invocation only (HTTP POST to /.netlify/functions/dropship-gmail-sync).
// Day 2: migrate to Netlify Scheduled Function (hourly cron).
// Day 4: auto-extract outbound_tracking from label filename when possible,
//        eliminating the need for the Link Outbound modal in the 95%+ case
//        where the carrier embeds the outbound number in the PDF filename
//        (e.g. "shipping_label_46886078645.pdf").
// Day 4: detect inbound carrier from tracking format when the email's
//        "Transportista:" field is unreliable (some clients hardcode "Amazon"
//        regardless of actual carrier). Format-based detection overrides the
//        parsed value when a known pattern matches (UPS, Amazon, USPS, FedEx, DHL).
// Day 5: parse the PDF label content to extract the REAL scannable barcode,
//        not just the filename ID. Some routes (e.g. Total Express / Brazil
//        Remessa Conforme) use a barcode like "MAIL103329991TX" that DIFFERS
//        from the filename's numeric ID. PDF-extracted value takes precedence;
//        filename is kept as fallback for when PDF parsing returns nothing.
//
// Day 6 (2026-08-03): CONSOLIDATED PACKAGES. Amazon (and other suppliers) merge
//        several purchases into ONE box with ONE inbound tracking, while each
//        purchase still fulfills a DIFFERENT outbound order. The client sends
//        one email per outbound Order ID, all repeating the same inbound
//        Tracking Number. Four things had to change for that to work:
//          1. Row identity is now (client_id, tracking_number, order_id).
//          2. Label storage path includes order_id — otherwise the 2nd and 3rd
//             PDFs overwrote the 1st (same path + x-upsert:true).
//          3. Orphan adoption is a separate lookup: an orphan row created by
//             scanning the physical box has NO order_id, so the exact match
//             can't find it. First email adopts the orphan; the rest insert.
//          4. group_total is read from the email body ("Ordenes en este
//             paquete: 3") so the warehouse knows the box isn't done yet.
//        group_seq is assigned as (rows already ingested for this tracking + 1).
//
// Day 6: outbound_tracking extraction is now PER CLIENT via
//        dropship_client_configs.outbound_filename_pattern / outbound_pdf_pattern.
//        NULL on both = historical defaults, so LN Store is unaffected.
//        When nothing matches, the sync returns pdf_hint with the numeric
//        candidates found in the label so the pattern can be configured
//        without guessing.
//
// Day 10 (2026-12-01): STOCK orders (hybrid accounts, first one QClick LLC).
//        The client keeps inventory in SkuVault and sends ONE email per sale
//        with the Mercado Envíos label attached — there is no inbound package.
//        Enabled per client with dropship_client_configs.fulfillment_source =
//        'stock'. For those clients:
//          · the body must carry Order ID + SKU (+ optional Cantidad, default 1)
//          · the row key is tracking_number = 'STK-<order_id>' (no inbound box)
//          · the SKU must belong to the client (wh_sku_clients) and enough stock
//            must be free in the SkuVault mirror (inventory_by_location), minus
//            what other open stock orders already hold. Otherwise the row is
//            created as an EXCEPTION with the reason — never dropped.
//          · the row goes in as pending + is_stock=true; the warehouse PICKS it
//            (dropshipments.js action=pick), and SkuVault is decremented when it
//            ships. One SKU per order, by decision of Jose (1-dic-2026).
//
// Day 11 (2026-12-16): CROSS-CLIENT ORPHAN ADOPTION. An orphan filed under the
//        wrong client used to be invisible to the real owner's email (the
//        adoption lookup is filtered by client_id), so one box ended up as two
//        rows and its Inbound log line stayed with the wrong client. Now the
//        owner's email adopts it and moves it. See findForeignOrphan().
//
// Day 12 (2026-12-16): labels are stored as application/pdf even when the mail
//        client attached them as octet-stream. See labelContentType().
//
// Day 13 (2026-12-19): MAILAMERICAS INTERNATIONAL labels (Shop World's own web
//        store, "TODUMI"). Carrier and number now come from the label. See
//        findMailAmericasIntl().
//
// Model: 1 Gmail message = 1 OUTBOUND ORDER = 1 DB row.
//        (N rows may share one inbound tracking_number.)
// Idempotent: uses (client_id, tracking_number, COALESCE(order_id,'')) unique
//        index to prevent duplicates.

// Note: import from /lib/pdf-parse.js (not the package root) to skip the
// debug auto-test that runs on `require('pdf-parse')` and breaks in serverless
// environments that don't ship the test fixtures.
import pdfParse from "pdf-parse/lib/pdf-parse.js";

const SUPABASE_URL    = Netlify.env.get("SUPABASE_URL");
const SUPABASE_KEY    = Netlify.env.get("SUPABASE_SERVICE_KEY");
const GMAIL_CLIENT_ID = Netlify.env.get("GMAIL_CLIENT_ID");
const GMAIL_SECRET    = Netlify.env.get("GMAIL_CLIENT_SECRET");
const GMAIL_REFRESH   = Netlify.env.get("GMAIL_REFRESH_TOKEN");
const GMAIL_USER      = Netlify.env.get("GMAIL_USER_EMAIL");

const SB_BUCKET = "dropship-labels";
const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

// ─── Supabase helpers (REST) ─────────────────────────────────────────────────
const SB = () => ({ "apikey": SUPABASE_KEY, "Authorization": `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json" });
async function sbSelect(t, q = "") { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}${q}`, { headers: SB() }); if (!r.ok) throw new Error(`sbSelect ${t}: ${await r.text()}`); return r.json(); }
async function sbInsert(t, d) { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}`, { method: "POST", headers: { ...SB(), "Prefer": "return=representation" }, body: JSON.stringify(d) }); if (!r.ok) throw new Error(`sbInsert ${t}: ${await r.text()}`); return r.json(); }
async function sbPatch(t, f, d) { const r = await fetch(`${SUPABASE_URL}/rest/v1/${t}?${f}`, { method: "PATCH", headers: { ...SB(), "Prefer": "return=representation" }, body: JSON.stringify(d) }); if (!r.ok) throw new Error(`sbPatch ${t}: ${await r.text()}`); return r.json(); }

// ─── Outbound-label conflict (Day 7, 2026-08-13) ─────────────────────────────
// dropshipments has a UNIQUE index on outbound_tracking
// (idx_dropshipments_outbound_unique ... WHERE outbound_tracking IS NOT NULL).
// It exists for a good reason: two packages must never carry the same outbound
// label. But there is a legitimate business case that hits it — a REPLACEMENT.
// When a package arrives empty/damaged and the client re-buys the item, the
// SALE is still the same, so the client re-sends the SAME outbound label with a
// NEW inbound tracking. Before this change, that insert/patch died with a 23505
// the sync only recorded in its summary: the email never became a row, nobody
// was alerted, and the box surfaced days later as an orphan.
//
// New behaviour: the row is created/updated anyway, WITHOUT outbound_tracking,
// with status "exception" and a reason naming the row that already owns the
// label. It shows up in the app's Exceptions tab, where a human decides which
// of the two ships.
function isOutboundConflict(err) {
  const m = String(err?.message || "");
  return m.includes("idx_dropshipments_outbound_unique") ||
         (m.includes("23505") && m.includes("outbound_tracking"));
}

async function findOutboundOwner(outbound) {
  if (!outbound) return null;
  try {
    const rows = await sbSelect(
      "dropshipments",
      `?outbound_tracking=eq.${encodeURIComponent(outbound)}&select=tracking_number,order_id,status,content&limit=1`
    );
    return rows[0] || null;
  } catch {
    return null;
  }
}

function outboundConflictReason(outbound, owner) {
  const who = owner
    ? `inbound ${owner.tracking_number}${owner.order_id ? ` / order ${owner.order_id}` : ""} (status: ${owner.status})`
    : "another row";
  return `Outbound label ${outbound} is already assigned to ${who}. ` +
         `Likely a replacement shipment reusing the same sale label. ` +
         `Decide which box ships, then use Link Outbound.`;
}

// ─── Day 11 (2026-12-16): cross-client orphan adoption ───────────────────────
// A box that arrives before its email is scanned and filed as an ORPHAN under
// the client the operator picks in the app. When that pick is wrong, the real
// owner's email never found the orphan, because the adoption lookup in
// processMessage() is filtered by client_id. It happened twice in December,
// both Shop World boxes filed under LN Store (TBA337360752764 on 12-09,
// TBA337626749352 on 12-15): one box became two rows — a stale orphan under
// the wrong client and a "pending" row under the right one that nobody knew was
// already on the shelf — and the Inbound log line (shipments_general) stayed
// with the wrong client.
//
// The email is the stronger evidence of ownership: it comes from the client's
// own sender, names the order and brings the label. So when a client's email
// carries a tracking that THIS client has never seen, and exactly ONE pure
// orphan (no order, no email, no label) has that tracking under ANOTHER client,
// the email adopts it and the row moves to this client. Its Inbound log line
// moves with it unless it was already billed: rewriting an invoiced line is a
// human decision, so it is left alone and reported. Two or more candidates =
// ambiguous: nothing is adopted, the old behaviour (fresh insert) applies and
// the result says so.
async function findForeignOrphan(tracking, clientId) {
  const rows = await sbSelect("dropshipments",
    `?tracking_number=eq.${encodeURIComponent(tracking)}` +
    `&client_id=neq.${clientId}` +
    `&status=eq.orphan&order_id=is.null&email_message_id=is.null&label_url=is.null` +
    `&select=id,client_id,client_code,physical_received_at,received_by&limit=2`
  );
  return { candidate: rows.length === 1 ? rows[0] : null, ambiguous: rows.length > 1 };
}

// Same client label the receive trigger (fr_dropship_sync_shipments_general)
// writes: company, or name when company is empty.
async function clientLabel(clientId) {
  const rows = await sbSelect("fr_clients", `?id=eq.${clientId}&select=company,name&limit=1`);
  const c = rows[0];
  if (!c) return null;
  return (c.company || "").trim() ? c.company : (c.name || null);
}

// Same notes the receive trigger writes: "Order: <id> · <content>".
function inboundLogNotes(orderId, content) {
  return "Order: " + (orderId || "—") + (content ? " · " + content : "");
}

// Moves the Inbound log line of an adopted orphan to the adopting client.
// Never touches a billed line.
async function repointInboundLog(rowId, cfg, parsed) {
  const lines = await sbSelect("shipments_general",
    `?source_id=eq.${rowId}&direction=eq.Inbound&select=id,client,billed_at`);
  if (!lines.length) return { repointed: 0, note: "no Inbound log line for this row" };
  const billed = lines.filter(l => l.billed_at);
  let repointed = 0;
  if (billed.length < lines.length) {
    const client = await clientLabel(cfg.client_id);
    if (!client) return { repointed: 0, note: `client ${cfg.client_id} not found in fr_clients — log line left as is` };
    const moved = await sbPatch("shipments_general",
      `source_id=eq.${rowId}&direction=eq.Inbound&billed_at=is.null`,
      { client, client_id: cfg.client_id, notes: inboundLogNotes(parsed.order_id, parsed.content) });
    repointed = moved.length;
  }
  return billed.length
    ? { repointed, note: `Inbound line already billed to ${billed[0].client} — left as is, fix by hand` }
    : { repointed };
}

// ─── Supabase Storage upload ─────────────────────────────────────────────────
// Day 12 (2026-12-16): a label is stored as a PDF whatever the sender's mail
// client called it. LN Store's attachments arrive as application/octet-stream;
// stored with that type, the browser DOWNLOADED the label instead of opening
// it, while Shop World's (application/pdf) opened — the "printing works
// differently per client" report. Decided by the bytes and the name, never by
// the client, so it holds for every client added later.
function labelContentType(att, bytes) {
  const magic = bytes && bytes.length > 4 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;   // "%PDF"
  if (magic || /\.pdf$/i.test(att?.filename || "")) return "application/pdf";
  return att?.mimeType || "application/octet-stream";
}
async function sbStorageUpload(path, bytes, contentType = "application/pdf") {
  const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${SB_BUCKET}/${path}`, {
    method: "POST",
    headers: { "apikey": SUPABASE_KEY, "Authorization": `Bearer ${SUPABASE_KEY}`, "Content-Type": contentType, "x-upsert": "true" },
    body: bytes
  });
  if (!r.ok) throw new Error(`sbStorageUpload ${path}: ${await r.text()}`);
  return `${SB_BUCKET}/${path}`;
}

// ─── Gmail OAuth: get short-lived access token from refresh token ────────────
let _accessTokenCache = { token: null, expiresAt: 0 };
async function gmailAccessToken() {
  if (_accessTokenCache.token && Date.now() < _accessTokenCache.expiresAt - 30000) return _accessTokenCache.token;
  const params = new URLSearchParams({ client_id: GMAIL_CLIENT_ID, client_secret: GMAIL_SECRET, refresh_token: GMAIL_REFRESH, grant_type: "refresh_token" });
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params.toString() });
  const j = await r.json();
  if (!r.ok) throw new Error(`gmail token: ${j.error_description || j.error}`);
  _accessTokenCache = { token: j.access_token, expiresAt: Date.now() + (j.expires_in * 1000) };
  return j.access_token;
}
async function gmailFetch(path, opts = {}) {
  const t = await gmailAccessToken();
  const r = await fetch(`${GMAIL_BASE}${path}`, { ...opts, headers: { ...(opts.headers || {}), "Authorization": `Bearer ${t}` } });
  if (!r.ok) throw new Error(`gmail ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

// ─── Gmail: search, read, decode, label ──────────────────────────────────────
async function gmailSearch(query, maxResults = 50) {
  const q = encodeURIComponent(query);
  const j = await gmailFetch(`/messages?q=${q}&maxResults=${maxResults}`);
  return j.messages || [];
}
async function gmailGetMessage(id) {
  return gmailFetch(`/messages/${id}?format=full`);
}
async function gmailGetAttachment(msgId, attId) {
  const j = await gmailFetch(`/messages/${msgId}/attachments/${attId}`);
  return b64urlToBytes(j.data);
}
async function gmailEnsureLabel(name) {
  const all = await gmailFetch("/labels");
  const existing = (all.labels || []).find(l => l.name === name);
  if (existing) return existing.id;
  const created = await gmailFetch("/labels", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }) });
  return created.id;
}
async function gmailAddLabel(msgId, labelId) {
  await gmailFetch(`/messages/${msgId}/modify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ addLabelIds: [labelId] }) });
}

// ─── Decode helpers ──────────────────────────────────────────────────────────
function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const b64 = (s + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function b64urlToString(s) {
  const bytes = b64urlToBytes(s);
  return new TextDecoder("utf-8").decode(bytes);
}
// Walk MIME tree and return the text/plain body (fallback to text/html stripped).
function extractBody(payload) {
  if (!payload) return "";
  const parts = [payload, ...(payload.parts || [])];
  const queue = [...parts];
  let htmlFallback = "";
  while (queue.length) {
    const p = queue.shift();
    if (p.parts) queue.push(...p.parts);
    if (!p.body?.data) continue;
    if (p.mimeType === "text/plain") return b64urlToString(p.body.data);
    if (p.mimeType === "text/html" && !htmlFallback) htmlFallback = b64urlToString(p.body.data);
  }
  return htmlFallback.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
}
// Find first PDF attachment that matches pattern, return { filename, attachmentId }.
function findPdfAttachment(payload, pattern) {
  const re = new RegExp(pattern, "i");
  const queue = [payload];
  while (queue.length) {
    const p = queue.shift();
    if (p.parts) queue.push(...p.parts);
    if (p.filename && p.body?.attachmentId && re.test(p.filename)) {
      return { filename: p.filename, attachmentId: p.body.attachmentId, mimeType: p.mimeType };
    }
  }
  return null;
}

// ─── Extract outbound tracking from label filename ───────────────────────────
// Many carriers embed the outbound tracking number in the PDF filename itself,
// e.g. "shipping_label_46886078645.pdf" → outbound = 46886078645.
//
// When this matches, the row is inserted with outbound_tracking already set,
// eliminating the need for the operator to scan the outbound barcode via the
// Link Outbound modal. If the pattern doesn't match (e.g. future clients with
// a different filename convention), the field stays NULL and the modal serves
// as the fallback path.
//
// Day 6: this is now per-client. cfg.outbound_filename_pattern holds a regex
// with ONE capture group; NULL falls back to the historical LN Store format,
// so existing clients keep working with no config change.
//
// Note for Shop World (SW): their PDFs are named after the SALE order
// (e.g. "MLA-82502-2026.pdf"), not the outbound tracking, so their
// outbound_filename_pattern stays NULL on purpose — their number has to come
// from the PDF content instead. See extractBarcodeFromPDF.
const DEFAULT_OUTBOUND_FILENAME_RE = "shipping_label_(\\d+)\\.pdf";

function extractOutboundFromFilename(filename, pattern) {
  if (!filename) return null;
  let re;
  try {
    re = new RegExp(pattern || DEFAULT_OUTBOUND_FILENAME_RE, "i");
  } catch (err) {
    console.warn(`[outbound-filename] bad pattern "${pattern}": ${err.message}`);
    re = new RegExp(DEFAULT_OUTBOUND_FILENAME_RE, "i");
  }
  const m = filename.match(re);
  return m && m[1] ? m[1] : null;
}

// ─── Extract real barcode from PDF content (Day 5) ───────────────────────────
// Some labels have a barcode that DIFFERS from the filename-embedded ID.
// Known case: MailAmericas → Total Express (Brazil / Remessa Conforme) uses
// a barcode like "MAIL103329991TX" while the filename has the MailAmericas
// internal numeric reference (e.g. "shipping_label_46893563630.pdf").
//
// This function parses the PDF text and tries to find the real scannable
// barcode. The caller should prefer this value over the filename extraction.
//
// Strategy (in order of specificity):
//   1. MailAmericas-Brazil format: "MAIL" + 9-10 digits + "TX".
//      Most specific pattern; when present, it's authoritative.
//   2. If the filename-ID is present in the PDF text → confirmed match,
//      meaning the filename IS the barcode (normal case, e.g. Argentina).
//   3. Return null → caller falls back to filename-based extraction.
//
// Returns: { barcode, source } on success, null otherwise.
// Non-fatal: any error returns null so the sync continues with filename fallback.
// Day 6: cfgPattern (dropship_client_configs.outbound_pdf_pattern) is tried
// FIRST when present, so a client whose label format we already know is
// resolved without touching this file. When nothing matches, the function
// returns a `hint` with the numeric candidates found in the label, which the
// sync surfaces in its summary so the pattern can be configured from evidence
// instead of guessed.
// ─── Day 7 (2026-09-03): detect the OUTBOUND carrier from the label ─────────
// From 2026-09-08 Mercado Libre replaces MailAmericas with Chilexpress, and
// between 09-08 and 09-11 both operate: orders placed up to 09-07 keep their
// MailAmericas label, new ones get Chilexpress.
//
// Until now the row's outbound_carrier was copied from the client config at
// ingestion time. That breaks during the transition: the config is per CLIENT,
// but the carrier is per PACKAGE, and the email can arrive days after the order
// was placed. A package with a MailAmericas label ingested on 09-09 would be
// stamped Chilexpress and land in the Chilexpress manifest — meaning we'd hand
// Chilexpress a manifest listing parcels we physically dropped at MailAmericas.
//
// So the label is the ground truth, same reasoning as detectCarrier() below for
// the inbound side: the config is a declaration, the label is evidence.
//
// Discriminator, verified against 6 real MailAmericas labels (AR + BR):
//   - "USXFL1" appears in the Chilexpress origin box  → Chilexpress
//   - "FBA02" (MELI origin box) or a MAIL…TX barcode  → MailAmericas
//   - note "MailAmericas" as a word is NOT reliable: on Argentina labels it is
//     a logo IMAGE, absent from extracted text. Only Brazil carries it as text.
//
// ORDER IS LOAD-BEARING — do not reorder these checks. Verified 2026-09-15
// against real Chilexpress labels: their route line reads
// "USXFL1 > ARCST1 > FBA02 > SBU4 > VMT_SD", so FBA02 is present on a
// CHILEXPRESS label too. FBA02 is a Mercado Libre facility code, not a
// carrier marker — it only means MailAmericas when USXFL1 is absent. Checking
// USXFL1 first is what keeps this correct; swapping the two lines would stamp
// every Chilexpress parcel as MailAmericas.
// Returns null when nothing matches, so the caller falls back to the config.
//
// Day 9 (2026-11-25): FedEx. Shop World started selling on Walmart Marketplace
// inside the US; Walmart issues FedEx Ground / Ground Economy labels. Verified
// against the real label of Walmart order 129132799751630: the text carries
// "FedEx Tracking ID# 3853 1677 2584" and "FedEx Ground". Checked AFTER the two
// Mercado Libre carriers so their load-bearing order above is untouched.
function detectOutboundCarrierFromLabel(cleanedText) {
  if (!cleanedText) return null;
  const t = cleanedText.toUpperCase();
  if (t.includes("USXFL1")) return "Chilexpress";
  if (t.includes("FBA02") || /MAIL\d{9,10}TX/.test(t) || t.includes("MAILAMERICAS")) return "MailAmericas";
  if (t.includes("FEDEXTRACKINGID") || t.includes("FEDEXGROUND")) return "FedEx";
  return null;
}

// ─── Day 9: FedEx tracking from the label text ───────────────────────────────
// Reads the HUMAN-READABLE line "FedEx Tracking ID# 3853 1677 2584" from the RAW
// text (spaces intact), so the number ends where the line ends. 12 digits is
// FedEx Ground/Express; 15 digits also exists for older Ground labels.
//
// Why this runs BEFORE the client pattern: Shop World's outbound_pdf_pattern is
// "(?<!\d)(?!2000)(\d{11})" (built for Mercado Envíos labels). On a FedEx label
// the first 11-digit run it finds is the start of "CUST REF: 129132799751630",
// i.e. the Walmart ORDER number — tested: it returns 12913279975. A wrong
// tracking that looks valid is worse than none, so on a FedEx label the generic
// patterns are never tried: either this finds the FedEx number or the row is
// left for Link Outbound.
function extractFedexTracking(rawText) {
  if (!rawText) return null;
  // pdf-parse emits every token on its own line ("Tracking\n \nID#\n \n3853\n…"),
  // so whitespace is collapsed to single spaces first. A 3-digit tail only counts
  // when it is its own group: the next line of the label starts with the 34-digit
  // barcode ("9631 09135 …"), and (?!\d) stops "963" from being glued on.
  const flat = rawText.replace(/\s+/g, " ");
  const m = flat.match(/Tracking\s*ID\s*#?\s*(\d{4} ?\d{4} ?\d{4}(?: ?\d{3})?)(?!\d)/i);
  if (!m) return null;
  const digits = m[1].replace(/\D/g, "");
  return (digits.length === 12 || digits.length === 15) ? digits : null;
}

// ─── Day 13 (2026-12-19): MailAmericas INTERNATIONAL number ─────────────────
// Labels MailAmericas issues itself (not through Mercado Envíos), verified on
// two real ones: MLAR128709469EX ("ARG - EXPRESS") and MLCL005174017R (Chile).
// Format: "ML" + country + 9 digits + service letters. The 9th digit is the
// postal (UPU S10) check digit of the other eight — both labels pass — so a
// random run of characters is not taken for a tracking.
//
// On the Argentina label the word MailAmericas is a logo IMAGE, absent from the
// text, so the number itself is what identifies the carrier.
//
// Looks in the file name first (clean, complete) and then in the label text.
const MA_INTL_RE = /(?<![A-Z0-9])ML[A-Z]{2}(\d{8})(\d)[A-Z]{1,2}(?![A-Z0-9])/g;

function s10CheckOk(eight, check) {
  const w = [8, 6, 4, 2, 3, 5, 9, 7];
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += Number(eight[i]) * w[i];
  let c = 11 - (sum % 11);
  if (c === 10) c = 0;
  if (c === 11) c = 5;
  return c === Number(check);
}

function findMailAmericasIntl(...sources) {
  for (const src of sources) {
    if (!src) continue;
    for (const m of String(src).toUpperCase().matchAll(MA_INTL_RE)) {
      if (s10CheckOk(m[1], m[2])) return m[0];
    }
  }
  return null;
}

async function extractBarcodeFromPDF(pdfBuffer, filenameId, cfgPattern = null) {
  if (!pdfBuffer) return null;

  let text;
  try {
    const data = await pdfParse(pdfBuffer);
    text = data?.text || "";
  } catch (err) {
    console.warn(`[pdf-extract] parse failed: ${err.message}`);
    const intl = findMailAmericasIntl(filenameId);
    return intl ? { barcode: intl, source: "filename_mailamericas_intl", carrier: "MailAmericas" } : null;
  }

  // Normalize: strip whitespace so spaced-out barcodes match
  // (e.g. "MA IL1 033 299 91 TX" → "MAIL103329991TX")
  const cleaned = text.replace(/\s+/g, "");

  // Day 7: carrier detected from the label itself, returned on every path so
  // the caller can stamp the row regardless of which barcode pattern matched.
  const carrier = detectOutboundCarrierFromLabel(cleaned);

  // Day 9: FedEx labels are resolved here and ONLY here (see extractFedexTracking).
  if (carrier === "FedEx") {
    const fx = extractFedexTracking(text);
    if (fx) return { barcode: fx, source: "pdf_fedex_tracking_id", carrier };
    const fxCandidates = [...new Set((text.match(/[A-Z0-9]{8,}/gi) || []))].slice(0, 12);
    return { barcode: null, source: "fedex_no_match", hint: fxCandidates, carrier };
  }

  // Day 13: MailAmericas international. Before the client pattern for the same
  // reason as FedEx: Shop World's "first 11 digits" would take the recipient's
  // PHONE number as the tracking. Skipped when the label says Chilexpress.
  if (carrier !== "Chilexpress") {
    const intl = findMailAmericasIntl(filenameId, text);
    if (intl) return { barcode: intl, source: "mailamericas_intl", carrier: "MailAmericas" };
  }

  // Pattern 0 — per-client pattern from config. Highest priority.
  if (cfgPattern) {
    try {
      const m = cleaned.match(new RegExp(cfgPattern, "i"));
      if (m && m[1]) return { barcode: m[1].toUpperCase(), source: "pdf_client_pattern", carrier };
    } catch (err) {
      console.warn(`[pdf-extract] bad outbound_pdf_pattern "${cfgPattern}": ${err.message}`);
    }
  }

  // Pattern 1 — MailAmericas / Total Express (Brazil, Remessa Conforme)
  // Specific format, highest priority when present.
  const brazilMatch = cleaned.match(/MAIL\d{9,10}TX/i);
  if (brazilMatch) {
    return { barcode: brazilMatch[0].toUpperCase(), source: "pdf_brazil_total", carrier };
  }

  // Pattern 2 — filename-ID appears in PDF text
  // This confirms filename = barcode (typical MailAmericas Express route).
  if (filenameId && cleaned.includes(filenameId)) {
    return { barcode: filenameId, source: "pdf_filename_confirmed", carrier };
  }

  // No recognized pattern matched. Return the numeric candidates so whoever
  // configures outbound_pdf_pattern can see what the label actually contains.
  const candidates = [...new Set((text.match(/[A-Z0-9]{8,}/gi) || []))].slice(0, 12);
  return { barcode: null, source: "no_match", hint: candidates, carrier };
}

// ─── Detect carrier from tracking number format ──────────────────────────────
// Day 4: some client emails have an unreliable "Transportista:" field that
// always says "Amazon" regardless of the actual carrier. Since carrier formats
// are highly recognizable, we use the tracking pattern as ground truth and
// override when there's a clear match.
//
// Returns a normalized carrier name if the tracking matches a known pattern,
// null otherwise. The caller decides whether to override the email value.
function detectCarrierFromTracking(tracking) {
  if (!tracking) return null;
  const t = tracking.trim().toUpperCase();

  // UPS: "1Z" + 16 alphanumeric characters (total 18 chars)
  if (/^1Z[A-Z0-9]{16}$/.test(t)) return "UPS";

  // Amazon Logistics: "TBA" + 9-12 digits (historically 10 or 12)
  if (/^TBA\d{9,12}$/.test(t)) return "Amazon";

  // USPS: 20-26 digits, often starting with 92, 93, 94, 95, 9202, 9305, etc.
  // Also: USPS tracking label starts with 9 and is 22-26 digits.
  if (/^9\d{21,25}$/.test(t)) return "USPS";

  // FedEx Ground: 15 digits. FedEx Express: 12 digits.
  // Avoid collision with UPS/USPS/Amazon by requiring no prefix.
  if (/^\d{12}$/.test(t)) return "FedEx";
  if (/^\d{15}$/.test(t)) return "FedEx";

  // DHL: 10-11 digits (common for DHL Express).
  if (/^\d{10,11}$/.test(t)) return "DHL";

  // No known pattern matched — caller should keep the email-provided value.
  return null;
}

// ─── Parser: apply per-client regex rules to email body ──────────────────────
// META_KEYS are entries inside parsing_rules that are NOT body fields:
// they configure other parts of the pipeline. Running them as field regexes
// would put junk in the parsed object.
const META_KEYS = new Set(["block_separator", "label_file"]);
const INT_FIELDS = new Set(["qty_boxes", "group_total", "qty"]);

function applyParsingRules(body, rules) {
  const out = {};
  for (const [field, pattern] of Object.entries(rules || {})) {
    if (META_KEYS.has(field)) continue;
    let re;
    try {
      re = new RegExp(pattern, "im");
    } catch (err) {
      console.warn(`[parse] bad rule "${field}": ${err.message}`);
      continue;
    }
    const m = body.match(re);
    if (m && m[1] !== undefined) {
      out[field] = INT_FIELDS.has(field) ? parseInt(m[1], 10) : m[1].trim();
    }
  }
  return out;
}

// ─── Build Gmail query string per client ─────────────────────────────────────
// Options:
//   since           (string, e.g. "2026/04/20")  → use `after:YYYY/MM/DD`
//                                                   instead of `newer_than:14d`
//   ignoreProcessed (boolean)                    → drop the `-label:` exclude
//                                                   so already-processed
//                                                   emails are re-processed.
//                                                   Used during reset flows.
function buildGmailQuery(cfg, opts = {}) {
  const senders = cfg.sender_emails.map(e => `from:${e}`).join(" OR ");
  const dateFilter = opts.since
    ? `after:${opts.since}`
    : "newer_than:14d";
  const labelExclude = opts.ignoreProcessed
    ? ""
    : `-label:"${cfg.gmail_label_processed}"`;
  return [
    `(${senders})`,
    `subject:"${cfg.subject_pattern}"`,
    labelExclude,
    "has:attachment",
    dateFilter
  ].filter(Boolean).join(" ");
}

// ─── Day 8: order id from the label's filename ───────────────────────────────
// 24-ago-2026: an email said "Order : MLA-81724-2026" and the rule of the day
// did not match, so the row landed with NO order id — while the attached label
// was literally named "MLA-81724-2026.pdf". When the body gives no order id,
// take it from the filename, but only when the name LOOKS like a sale order
// (letters-digits[-year]). A filename that is the inbound tracking, or that
// carries the outbound number ("shipping_label_46886078645.pdf", LN Store), is
// never an order id.
const ORDER_FROM_FILENAME_RE = /^[A-Za-z]{2,5}-\d{3,}(?:-\d{2,4})?$/;

function orderIdFromFilename(filename, trackingNumber, outboundFilenamePattern) {
  if (!filename) return null;
  const base = String(filename).replace(/\.pdf$/i, "").trim();
  if (!base) return null;
  if (trackingNumber && base.toLowerCase() === String(trackingNumber).toLowerCase()) return null;
  if (extractOutboundFromFilename(filename, outboundFilenamePattern)) return null;
  return ORDER_FROM_FILENAME_RE.test(base) ? base : null;
}

// ─── Day 8: kick the packaging suggestion ────────────────────────────────────
// Background function: answers 202 immediately, so this costs the sync nothing.
// It is safe to call on every run — with nothing to do it exits at once.
// Internal call → the auth gate lets it through with the service key.
async function kickPackSuggest() {
  const base = Netlify.env.get("URL") || Netlify.env.get("DEPLOY_PRIME_URL");
  if (!base) { console.warn("[pack-suggest] no site URL in env — not kicked"); return false; }
  try {
    const r = await fetch(`${base}/.netlify/functions/dropship-pack-suggest-background`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${SUPABASE_KEY}` },
      body: "{}"
    });
    if (!r.ok && r.status !== 202) console.warn(`[pack-suggest] kick answered ${r.status}`);
    return r.ok || r.status === 202;
  } catch (e) {
    console.warn(`[pack-suggest] kick failed (non-fatal): ${e.message}`);
    return false;
  }
}

// ─── Day 10: STOCK orders ────────────────────────────────────────────────────
const STOCK_PREFIX = "STK-";
const OPEN_STOCK_STATUSES = "pending,received,labeled";

function stockKey(orderId) {
  return STOCK_PREFIX + String(orderId).trim();
}

// Pure: free units of one SKU. Exported for tests.
//   locs     → inventory_by_location rows for the SKU (SkuVault mirror)
//   held     → open stock orders holding the SKU (pending/received/labeled)
//   recent   → stock orders already removed from SkuVault (sv_removed_at)
// Units removed in SkuVault AFTER the mirror's last sync are still counted by
// the mirror, so they are subtracted here; older removals are already in it.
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

async function freeStock(clientId, sku) {
  const enc = encodeURIComponent(sku);
  const since = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  const [locs, held, recent] = await Promise.all([
    sbSelect("inventory_by_location", `?sku=eq.${enc}&select=location_code,quantity,is_reserve,synced_at`),
    sbSelect("dropshipments", `?client_id=eq.${clientId}&is_stock=eq.true&sku=eq.${enc}&status=in.(${OPEN_STOCK_STATUSES})&select=id,qty`),
    sbSelect("dropshipments", `?client_id=eq.${clientId}&is_stock=eq.true&sku=eq.${enc}&sv_removed_at=gte.${since}&select=id,qty,sv_removed_at`)
  ]);
  return computeFreeStock(locs, held, recent);
}

// The client may write the SKU, or a barcode of it (UPC/FNSKU). Resolve to the
// SkuVault SKU and check it belongs to THIS client.
async function resolveClientSku(clientId, raw) {
  const code = String(raw || "").trim();
  if (!code) return { ok: false, reason: "no SKU" };
  const enc = encodeURIComponent(code);
  const own = await sbSelect("wh_sku_clients", `?sku=eq.${enc}&client_id=eq.${clientId}&select=sku&limit=1`);
  if (own.length) return { ok: true, sku: own[0].sku };
  const mapped = await sbSelect("wh_fnsku_map", `?code=eq.${enc}&select=sku&limit=1`);
  if (mapped.length) {
    const own2 = await sbSelect("wh_sku_clients", `?sku=eq.${encodeURIComponent(mapped[0].sku)}&client_id=eq.${clientId}&select=sku&limit=1`);
    if (own2.length) return { ok: true, sku: own2[0].sku, from_code: code };
  }
  return { ok: false, reason: `SKU ${code} is not registered for this client in SkuVault` };
}

async function processStockMessage(msg, body, parsed, cfg, labelIdProcessed) {
  const att = findPdfAttachment(msg.payload, cfg.attachment_pattern || ".*\\.pdf$");

  let orderFromFilename = false;
  if (!parsed.order_id && att?.filename) {
    const fromFile = orderIdFromFilename(att.filename, null, cfg.outbound_filename_pattern);
    if (fromFile) { parsed.order_id = fromFile; orderFromFilename = true; }
  }
  if (!parsed.order_id) {
    console.warn(`[${cfg.client_code}] msg ${msg.id}: stock order without Order ID, skipping`);
    return { status: "skipped", reason: "no_order_id" };
  }
  if (!parsed.sku) {
    console.warn(`[${cfg.client_code}] msg ${msg.id}: stock order ${parsed.order_id} without SKU, skipping`);
    return { status: "skipped", reason: "no_sku", order_id: parsed.order_id };
  }

  const key = stockKey(parsed.order_id);
  const qty = Number.isInteger(parsed.qty) && parsed.qty > 0 ? parsed.qty : 1;

  const existing = await sbSelect("dropshipments",
    `?client_id=eq.${cfg.client_id}&tracking_number=eq.${encodeURIComponent(key)}&select=id,status,order_id&limit=1`);
  if (existing.length) {
    await gmailAddLabel(msg.id, labelIdProcessed);
    return {
      status: existing[0].status === "cancelled" ? "already_ingested_voided" : "already_ingested",
      id: existing[0].id,
      order_id: existing[0].order_id
    };
  }

  // SKU ownership + free stock. A problem never drops the email: the row is
  // created as an exception so it shows up in the app with the reason.
  let problem = null;
  let sku = String(parsed.sku).trim();
  let stock = null;
  const own = await resolveClientSku(cfg.client_id, sku);
  if (!own.ok) {
    problem = own.reason;
  } else {
    sku = own.sku;
    stock = await freeStock(cfg.client_id, sku);
    if (stock.free < qty) {
      problem = `Sin stock suficiente: la orden pide ${qty} de ${sku}, disponibles ${Math.max(0, stock.free)} ` +
                `(en SkuVault ${stock.on_hand}, comprometidas ${stock.held}` +
                `${stock.shipped_not_mirrored ? `, despachadas sin reflejar ${stock.shipped_not_mirrored}` : ""}). ` +
                `Cuando llegue stock: Resolve → Pick.`;
    }
  }

  // Label: same extraction as the casillero path.
  let labelPath = null, labelFilename = null, outboundTracking = null, pdfHint = null, outboundCarrierFromLabel = null;
  if (att) {
    const bytes = await gmailGetAttachment(msg.id, att.attachmentId);
    const safeOrder = String(parsed.order_id).replace(/[^A-Za-z0-9._-]/g, "_");
    labelPath = `${cfg.client_code}/${key.replace(/[^A-Za-z0-9._-]/g, "_")}__${safeOrder}.pdf`;
    labelFilename = att.filename;
    const filenameId = extractOutboundFromFilename(labelFilename, cfg.outbound_filename_pattern);
    const pdfResult = await extractBarcodeFromPDF(bytes, filenameId, cfg.outbound_pdf_pattern);
    outboundCarrierFromLabel = pdfResult?.carrier || null;
    if (pdfResult?.barcode) outboundTracking = pdfResult.barcode;
    else if (filenameId) outboundTracking = filenameId;
    else pdfHint = pdfResult?.hint || null;
    await sbStorageUpload(labelPath, bytes, labelContentType(att, bytes));
  } else {
    problem = problem || "El correo no trae la etiqueta PDF";
  }

  const newRow = {
    client_id:         cfg.client_id,
    tracking_number:   key,
    order_id:          parsed.order_id,
    carrier:           null,
    content:           parsed.content || `${sku} ×${qty}`,
    qty_boxes:         1,
    notes:             cfg.default_notes,
    label_url:         labelPath,
    label_filename:    labelFilename,
    outbound_carrier:  outboundCarrierFromLabel || cfg.outbound_carrier,
    outbound_platform: cfg.outbound_platform,
    outbound_tracking: outboundTracking,
    email_message_id:  msg.id,
    email_received_at: new Date(parseInt(msg.internalDate, 10)).toISOString(),
    is_stock:          true,
    sku,
    qty,
    status:            problem ? "exception" : "pending",
    exception_reason:  problem
  };

  let inserted, conflict = null;
  try {
    [inserted] = await sbInsert("dropshipments", newRow);
  } catch (e) {
    if (!isOutboundConflict(e)) throw e;
    const owner = await findOutboundOwner(outboundTracking);
    conflict = { outbound: outboundTracking, owner: owner?.tracking_number || null };
    [inserted] = await sbInsert("dropshipments", {
      ...newRow,
      outbound_tracking: null,
      status: "exception",
      exception_reason: [problem, outboundConflictReason(outboundTracking, owner)].filter(Boolean).join(" · ")
    });
  }

  await gmailAddLabel(msg.id, labelIdProcessed);
  console.log(`[${cfg.client_code}] stock order ${parsed.order_id}: ${sku} ×${qty} → ${inserted.status}${problem ? ` (${problem})` : ""}`);
  return {
    status: conflict ? "inserted_stock_outbound_conflict" : (problem ? "inserted_stock_exception" : "inserted_stock"),
    id: inserted.id,
    order_id: parsed.order_id,
    sku, qty,
    free_before: stock ? stock.free : null,
    outbound_tracking: conflict ? null : outboundTracking,
    ...(problem ? { problem } : {}),
    ...(orderFromFilename ? { order_id_source: "label_filename" } : {}),
    ...(conflict ? { outbound_conflict: conflict } : {}),
    ...(pdfHint ? { pdf_hint: pdfHint } : {})
  };
}

// ─── Core: process one message for one client ────────────────────────────────
async function processMessage(msgSummary, cfg, labelIdProcessed) {
  const msg = await gmailGetMessage(msgSummary.id);
  const body = extractBody(msg.payload);
  const parsed = applyParsingRules(body, cfg.parsing_rules);

  // Day 10: stock clients have their own path; the casillero path below is untouched.
  if (cfg.fulfillment_source === "stock") {
    return processStockMessage(msg, body, parsed, cfg, labelIdProcessed);
  }

  if (!parsed.tracking_number) {
    console.warn(`[${cfg.client_code}] msg ${msg.id}: no tracking_number extracted, skipping`);
    return { status: "skipped", reason: "no_tracking" };
  }

  // Day 4: override carrier with format-based detection when possible.
  // Some clients' emails always report "Amazon" even when the tracking is UPS,
  // USPS, etc. The tracking number format is reliable ground truth.
  const detectedCarrier = detectCarrierFromTracking(parsed.tracking_number);
  if (detectedCarrier && detectedCarrier !== parsed.carrier) {
    console.log(`[${cfg.client_code}] msg ${msg.id}: carrier override ${parsed.carrier || "(empty)"} → ${detectedCarrier} (from tracking ${parsed.tracking_number})`);
    parsed.carrier = detectedCarrier;
  }

  // Day 8: the attachment is located BEFORE the identity lookup, because its
  // filename may be the only place the order id appears.
  const att = findPdfAttachment(msg.payload, cfg.attachment_pattern || ".*\\.pdf$");
  let orderFromFilename = false;
  if (!parsed.order_id && att?.filename) {
    const fromFile = orderIdFromFilename(att.filename, parsed.tracking_number, cfg.outbound_filename_pattern);
    if (fromFile) {
      parsed.order_id = fromFile;
      orderFromFilename = true;
      console.log(`[${cfg.client_code}] msg ${msg.id}: no order id in the body → taken from the label filename (${fromFile})`);
    }
  }

  // ── Day 6: row identity is (client, inbound tracking, outbound order) ──────
  // Pull every row already ingested for this inbound tracking. With a
  // consolidated package there can be several — one per outbound order.
  const trackingQ = encodeURIComponent(parsed.tracking_number);
  const siblings = await sbSelect(
    "dropshipments",
    `?client_id=eq.${cfg.client_id}&tracking_number=eq.${trackingQ}&select=id,status,order_id`
  );

  // 1. Exact match on this outbound order → already ingested.
  let existingRow = parsed.order_id
    ? siblings.find(r => r.order_id === parsed.order_id)
    : siblings.find(r => !r.order_id);

  // 2. Orphan adoption. When the operator scans the physical box before the
  //    email arrives, the row has this tracking and NO order_id yet, so the
  //    exact match above can't find it. The FIRST email for the box adopts
  //    that orphan; the remaining orders insert their own rows.
  if (!existingRow) {
    existingRow = siblings.find(r => r.status === "orphan" && !r.order_id) || null;
  }

  // 3. Day 11: cross-client adoption (see findForeignOrphan). Only when THIS
  //    client has never seen the tracking — if it already has rows for it, the
  //    box is known here and a foreign orphan is a different problem.
  let adoptedFrom = null;
  let foreignAmbiguous = false;
  if (!existingRow && siblings.length === 0) {
    const foreign = await findForeignOrphan(parsed.tracking_number, cfg.client_id);
    if (foreign.candidate) {
      adoptedFrom = foreign.candidate;
      existingRow = { id: adoptedFrom.id, status: "orphan", order_id: null };
    } else if (foreign.ambiguous) {
      foreignAmbiguous = true;
      console.warn(`[${cfg.client_code}] ${parsed.tracking_number}: 2+ orphans with this tracking under other clients — not adopting; inserting a fresh row for a human to sort out`);
    }
  }

  // Group bookkeeping. group_total comes from the email body
  // ("Ordenes en este paquete: 3"); a value of 1 or absent means a plain
  // single-order package and both columns stay NULL.
  const groupTotal = Number.isInteger(parsed.group_total) && parsed.group_total > 1
    ? parsed.group_total
    : null;
  // Day 8: voided orders no longer count as part of the box.
  const groupSeq = groupTotal
    ? siblings.filter(r => r.id !== existingRow?.id && r.status !== "cancelled").length + 1
    : null;

  // Upload PDF attachment (if present).
  let labelPath = null;
  let labelFilename = null;
  let outboundTracking = null;
  let pdfHint = null;
  let outboundCarrierFromLabel = null;
  if (att) {
    const bytes = await gmailGetAttachment(msg.id, att.attachmentId);
    const safeTracking = parsed.tracking_number.replace(/[^A-Za-z0-9._-]/g, "_");
    // Day 6: the order_id MUST be part of the path. Without it, the 2nd and 3rd
    // labels of a consolidated package write to the same object with
    // x-upsert:true and silently overwrite the 1st — leaving all three rows
    // pointing at the same PDF.
    const safeOrder = (parsed.order_id || "no-order").replace(/[^A-Za-z0-9._-]/g, "_");
    labelPath = `${cfg.client_code}/${safeTracking}__${safeOrder}.pdf`;
    labelFilename = att.filename;

    // Day 5: Try PDF content first for the authoritative barcode (e.g. Brazil
    // routes where the barcode differs from the filename ID). Fall back to
    // filename-based extraction if the PDF parser returns nothing.
    const filenameId = extractOutboundFromFilename(labelFilename, cfg.outbound_filename_pattern);
    const pdfResult  = await extractBarcodeFromPDF(bytes, filenameId, cfg.outbound_pdf_pattern);
    // NOTE: deliberately NOT called detectedCarrier — that name is already
    // taken above for the INBOUND carrier (Amazon/UPS/USPS). Two different
    // things: this one is who takes the parcel OUT of the building.
    outboundCarrierFromLabel = pdfResult?.carrier || null;
    if (outboundCarrierFromLabel && outboundCarrierFromLabel !== cfg.outbound_carrier) {
      console.log(`[${cfg.client_code}] ${parsed.tracking_number}: outbound carrier from label = ${outboundCarrierFromLabel} (config says ${cfg.outbound_carrier})`);
    }

    if (pdfResult?.barcode) {
      outboundTracking = pdfResult.barcode;
      console.log(`[${cfg.client_code}] ${parsed.tracking_number}: outbound=${outboundTracking} (source: ${pdfResult.source})`);
    } else if (filenameId) {
      outboundTracking = filenameId;
      console.log(`[${cfg.client_code}] ${parsed.tracking_number}: outbound=${outboundTracking} (source: filename_fallback)`);
    } else {
      pdfHint = pdfResult?.hint || null;
      console.log(`[${cfg.client_code}] ${parsed.tracking_number}: no outbound_tracking extracted (will need Link Outbound modal). PDF candidates: ${(pdfHint || []).join(", ") || "none"}`);
    }

    await sbStorageUpload(labelPath, bytes, labelContentType(att, bytes));
  }

  const emailReceivedAt = new Date(parseInt(msg.internalDate, 10)).toISOString();

  if (existingRow?.status === "orphan") {
    // Match orphan with its email → promote to received.
    // Clear orphan_alerted_at so if it re-enters orphan status later it's freshly alerted.
    const patch = {
      // Day 11: an orphan adopted from another client moves to this one.
      // trg_client_code refreshes client_code from fr_clients on its own.
      ...(adoptedFrom ? { client_id: cfg.client_id } : {}),
      order_id:          parsed.order_id || null,
      carrier:           parsed.carrier || null,
      content:           parsed.content || null,
      qty_boxes:         parsed.qty_boxes || 1,
      notes:             cfg.default_notes,
      label_url:         labelPath,
      label_filename:    labelFilename,
      outbound_carrier:  outboundCarrierFromLabel || cfg.outbound_carrier,
      outbound_platform: cfg.outbound_platform,
      outbound_tracking: outboundTracking,
      group_seq:         groupSeq,
      group_total:       groupTotal,
      email_message_id:  msg.id,
      email_received_at: emailReceivedAt,
      orphan_alerted_at: null,
      status:            "received"
    };

    let conflict = null;
    try {
      await sbPatch("dropshipments", `id=eq.${existingRow.id}`, patch);
    } catch (e) {
      if (!isOutboundConflict(e)) throw e;
      // Day 7: the outbound label belongs to another row. Land the data anyway
      // as an exception instead of failing the message forever.
      const owner = await findOutboundOwner(outboundTracking);
      conflict = { outbound: outboundTracking, owner: owner?.tracking_number || null };
      await sbPatch("dropshipments", `id=eq.${existingRow.id}`, {
        ...patch,
        outbound_tracking: null,
        status:            "exception",
        exception_reason:  outboundConflictReason(outboundTracking, owner)
      });
      console.warn(`[${cfg.client_code}] ${parsed.tracking_number}: outbound ${outboundTracking} already used → row saved as exception`);
    }

    // Day 11: the Inbound log line was written when the box was scanned, under
    // the client it was (wrongly) filed to. The receive trigger will not write
    // it again (physical_received_at was already set), so it is moved here.
    // Non-fatal: the row itself is already right; a failure here is reported.
    let inboundLog = null;
    if (adoptedFrom) {
      try {
        inboundLog = await repointInboundLog(existingRow.id, cfg, parsed);
      } catch (e) {
        inboundLog = { repointed: 0, error: e.message };
      }
      console.log(`[${cfg.client_code}] ${parsed.tracking_number}: orphan was filed under ${adoptedFrom.client_code || adoptedFrom.client_id} → adopted and moved to ${cfg.client_code} · Inbound log lines moved: ${inboundLog.repointed}${inboundLog.note ? " · " + inboundLog.note : ""}${inboundLog.error ? " · ERROR " + inboundLog.error : ""}`);
    }

    await gmailAddLabel(msg.id, labelIdProcessed);
    return {
      status: conflict ? "orphan_matched_outbound_conflict" : "orphan_matched",
      id: existingRow.id,
      order_id: parsed.order_id || null,
      group: groupTotal ? `${groupSeq}/${groupTotal}` : null,
      ...(adoptedFrom ? {
        reassigned_from: adoptedFrom.client_code || null,
        reassigned_from_id: adoptedFrom.client_id,
        inbound_log: inboundLog
      } : {}),
      ...(orderFromFilename ? { order_id_source: "label_filename" } : {}),
      ...(conflict ? { outbound_conflict: conflict } : {}),
      ...(pdfHint ? { pdf_hint: pdfHint } : {})
    };
  }

  if (existingRow) {
    // Already ingested (not orphan) → just label the email and move on.
    // Day 8: a voided order stays in the table precisely so that its email is
    // not ingested again. Reported apart so a re-sent order is not invisible.
    await gmailAddLabel(msg.id, labelIdProcessed);
    return {
      status: existingRow.status === "cancelled" ? "already_ingested_voided" : "already_ingested",
      id: existingRow.id,
      order_id: existingRow.order_id || null
    };
  }

  // Fresh insert.
  const newRow = {
    client_id:         cfg.client_id,
    tracking_number:   parsed.tracking_number,
    order_id:          parsed.order_id || null,
    carrier:           parsed.carrier || null,
    content:           parsed.content || null,
    qty_boxes:         parsed.qty_boxes || 1,
    notes:             cfg.default_notes,
    label_url:         labelPath,
    label_filename:    labelFilename,
    outbound_carrier:  outboundCarrierFromLabel || cfg.outbound_carrier,
    outbound_platform: cfg.outbound_platform,
    outbound_tracking: outboundTracking,
    group_seq:         groupSeq,
    group_total:       groupTotal,
    email_message_id:  msg.id,
    email_received_at: emailReceivedAt,
    status:            "pending"
  };

  let inserted;
  let conflict = null;
  try {
    [inserted] = await sbInsert("dropshipments", newRow);
  } catch (e) {
    if (!isOutboundConflict(e)) throw e;
    // Day 7: same outbound label as an existing row (typically a replacement
    // for a package that arrived empty/damaged). Insert without the label and
    // flag it so it appears in Exceptions instead of vanishing.
    const owner = await findOutboundOwner(outboundTracking);
    conflict = { outbound: outboundTracking, owner: owner?.tracking_number || null };
    [inserted] = await sbInsert("dropshipments", {
      ...newRow,
      outbound_tracking: null,
      status:            "exception",
      exception_reason:  outboundConflictReason(outboundTracking, owner)
    });
    console.warn(`[${cfg.client_code}] ${parsed.tracking_number}: outbound ${outboundTracking} already used → row inserted as exception`);
  }

  await gmailAddLabel(msg.id, labelIdProcessed);
  return {
    status: conflict ? "inserted_outbound_conflict" : "inserted",
    id: inserted.id,
    tracking: parsed.tracking_number,
    ...(foreignAmbiguous ? { foreign_orphans: "ambiguous: 2+ orphans with this tracking under other clients, left for a human" } : {}),
    order_id: parsed.order_id || null,
    group: groupTotal ? `${groupSeq}/${groupTotal}` : null,
    outbound_tracking: conflict ? null : outboundTracking,
    ...(orderFromFilename ? { order_id_source: "label_filename" } : {}),
    ...(conflict ? { outbound_conflict: conflict } : {}),
    ...(pdfHint ? { pdf_hint: pdfHint } : {})
  };
}

// ─── Core: sync all active clients ───────────────────────────────────────────
async function runSync({ dryRun = false, since = null, ignoreProcessed = false, maxResults = 50 } = {}) {
  const configs = await sbSelect("dropship_client_configs", "?active=eq.true&select=*");
  const summary = {
    started_at: new Date().toISOString(),
    overrides: { since, ignoreProcessed, maxResults },
    clients: []
  };

  for (const cfg of configs) {
    const clientSummary = { client_code: cfg.client_code, processed: [], errors: [] };
    try {
      const labelIdProcessed = await gmailEnsureLabel(cfg.gmail_label_processed);
      const query = buildGmailQuery(cfg, { since, ignoreProcessed });
      clientSummary.query = query;
      const messages = await gmailSearch(query, maxResults);
      clientSummary.found = messages.length;

      if (dryRun) {
        clientSummary.dry_run = true;
        summary.clients.push(clientSummary);
        continue;
      }

      for (const m of messages) {
        try {
          const r = await processMessage(m, cfg, labelIdProcessed);
          clientSummary.processed.push({ msg_id: m.id, ...r });
        } catch (e) {
          console.error(`[${cfg.client_code}] msg ${m.id}:`, e.message);
          clientSummary.errors.push({ msg_id: m.id, error: e.message });
        }
      }
    } catch (e) {
      console.error(`[${cfg.client_code}] fatal:`, e.message);
      clientSummary.fatal = e.message;
    }
    summary.clients.push(clientSummary);
  }

  // Day 8: let the packaging suggestion pick up whatever is waiting (new rows
  // from this run, or older ones a previous run could not finish).
  if (!dryRun) summary.pack_suggest_kicked = await kickPackSuggest();

  summary.finished_at = new Date().toISOString();
  return summary;
}

// ─── HTTP handler ────────────────────────────────────────────────────────────
const CORS = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type,Authorization" };
const jRes = (d, s = 200) => new Response(JSON.stringify(d, null, 2), { status: s, headers: CORS });

export default async function handler(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(req.url);
  const dryRun = url.searchParams.get("dry_run") === "1";

  // Override params (used during reset / backfill flows). When NOT supplied,
  // the sync uses its normal defaults (newer_than:14d, exclude processed label).
  //
  //   ?since=2026/04/20      → use `after:2026/04/20` instead of newer_than:14d
  //   ?ignore_processed=1    → drop the -label exclude, re-process everything
  //   ?max_results=200       → fetch more messages in a single sync (default 50)
  //
  // Scheduled invocations always use defaults — overrides are only for manual.
  const sinceRaw = url.searchParams.get("since") || null;
  // Validate: only accept YYYY/MM/DD pattern to avoid Gmail query injection.
  const since = (sinceRaw && /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(sinceRaw)) ? sinceRaw : null;
  const ignoreProcessed = url.searchParams.get("ignore_processed") === "1";
  const maxResultsRaw = parseInt(url.searchParams.get("max_results") || "0", 10);
  const maxResults = (maxResultsRaw > 0 && maxResultsRaw <= 500) ? maxResultsRaw : 50;

  // Netlify Scheduled Functions identify themselves via this header.
  // We also accept legacy User-Agent match as a fallback.
  const ua = req.headers.get("user-agent") || "";
  const isScheduled =
    req.headers.get("x-nf-event") === "schedule" ||
    ua.toLowerCase().includes("netlify-scheduled");

  // Health/info endpoint
  if (req.method === "GET" && url.searchParams.get("action") === "info") {
    return jRes({
      module: "dropship-gmail-sync",
      gmail_user: GMAIL_USER,
      bucket: SB_BUCKET,
      mode: "manual + scheduled (every 2h)",
      model: "1 Gmail message = 1 outbound order = 1 row; N rows may share one inbound tracking (consolidated packages)",
      row_identity: "(client_id, tracking_number, COALESCE(order_id,''))",
      usage: {
        run:               "POST /.netlify/functions/dropship-gmail-sync",
        dry_run:           "POST /.netlify/functions/dropship-gmail-sync?dry_run=1",
        info:              "GET  /.netlify/functions/dropship-gmail-sync?action=info",
        backfill_since:    "POST /.netlify/functions/dropship-gmail-sync?since=2026/04/20",
        full_reset_resync: "POST /.netlify/functions/dropship-gmail-sync?since=2026/04/20&ignore_processed=1&max_results=200"
      },
      scheduled: {
        active: true,
        schedule: "0 */2 * * *",
        note: "Runs automatically every 2 hours. See netlify.toml."
      }
    });
  }

  // Allow GET from scheduled invocation as well (belt + suspenders for Netlify quirks).
  const shouldRun = req.method === "POST" || isScheduled;
  if (!shouldRun) {
    return jRes({ error: "Method not allowed. POST to run sync." }, 405);
  }

  // Scheduled invocations always use defaults; reject overrides for safety.
  const effectiveSince = isScheduled ? null : since;
  const effectiveIgnore = isScheduled ? false : ignoreProcessed;
  const effectiveMaxResults = isScheduled ? 50 : maxResults;

  try {
    const summary = await runSync({
      dryRun,
      since: effectiveSince,
      ignoreProcessed: effectiveIgnore,
      maxResults: effectiveMaxResults
    });
    if (isScheduled) {
      const totalProcessed = (summary.clients || []).reduce((a, c) => a + (c.processed?.length || 0), 0);
      const totalErrors    = (summary.clients || []).reduce((a, c) => a + (c.errors?.length    || 0), 0);
      console.log(`[dropship-gmail-sync] scheduled run: ${totalProcessed} processed, ${totalErrors} errors`);
    }
    return jRes({ ok: true, scheduled: isScheduled, summary });
  } catch (e) {
    console.error("[dropship-gmail-sync] fatal:", e);
    return jRes({ ok: false, error: e.message, stack: e.stack }, 500);
  }
}
