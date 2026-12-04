// netlify/functions/wh-mail-assistant-background.js
// Warehouse Mail Assistant — worker (background function, up to 15 min).
//
// WHAT (3-dic-2026): reads the warehouse@fr-logistics.net inbox with the same
// Gmail OAuth that dropship-gmail-sync uses, decides thread by thread whether
// a reply is needed, and leaves a REPLY DRAFT inside the thread for the
// warehouse team to review, edit and send. Sensitive mail (prices, billing,
// claims, prospects, suspicious messages) gets the "Para Jose" label and no
// draft. It NEVER sends email: this file has no send / forward call at all.
//
// Triggered by wh-mail-assistant-cron.js (schedule lives in netlify.toml).
// Auth: x-fr-internal = WHATSAPP_WEBHOOK_SECRET (checked here) and
// Authorization = Bearer SUPABASE_SERVICE_KEY (gets the call past auth-gate).
// Body: { source, dry?, force?, limit?, thread_id? }
//
// Config: wh_mail_assistant_config (enabled, mode dry_run|live, model,
// max_per_run, lookback_days, labels, skip_senders). Logs: wh_mail_drafts
// (one row per Gmail message) and wh_mail_runs (one row per run). Spend is
// capped together with LIAM through fn_should_run_llm / fn_record_llm_spend.
//
// ENV — all already exist, no new variables: SUPABASE_URL,
// SUPABASE_SERVICE_KEY, GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET,
// GMAIL_REFRESH_TOKEN, GMAIL_USER_EMAIL, ANTHROPIC_API_KEY,
// WHATSAPP_WEBHOOK_SECRET.

import {
  miamiClock, headerMap, parseAddressList, extractBody, stripQuoted,
  isFrAddress, isJoseAddress, automatedReason, isDropshipIngest, findClient,
  extractCandidates, mentionedSkus, asksAboutStock, guessLang,
  buildPolicyNotes, buildFaqText, SYSTEM_PROMPT, buildUserMessage, buildTranscript,
  parseModelJson, normalizeDecision, guardDecision, renderDraftHtml, renderDraftText,
  replySubject, buildReplyRecipients, buildMime, b64urlEncode, referencesFor,
  similarity, costFor, truncate, senderRelationship,
} from "./_mail-helpers/wh-mail-lib.js";

export const config = { background: true };

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID;
const GMAIL_SECRET = process.env.GMAIL_CLIENT_SECRET;
const GMAIL_REFRESH = process.env.GMAIL_REFRESH_TOKEN;
const SELF = String(process.env.GMAIL_USER_EMAIL || "warehouse@fr-logistics.net").toLowerCase();
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const INTERNAL_SECRET = process.env.WHATSAPP_WEBHOOK_SECRET || "";

const GMAIL_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_TOKENS_OUT = 3000;
const JSON_RETRY_MSG = "Your previous answer was not one valid JSON object. Reply again with ONLY the JSON object described in OUTPUT, with no text before or after it.";
const LLM_TIMEOUT_MS = 60000;
const TIME_BUDGET_MS = 12 * 60 * 1000;
const MAX_THREADS = 200;
const META_HEADERS = ["From", "To", "Cc", "Subject", "Date", "Message-ID", "References", "Reply-To",
  "List-Unsubscribe", "Auto-Submitted", "Precedence", "X-Autoreply", "X-Autorespond"];

// ─── Supabase REST ───────────────────────────────────────────────────────────
const SB = () => ({ apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json" });

async function sbGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: SB() });
  if (!r.ok) throw new Error(`sbGet ${path.split("?")[0]}: ${r.status} ${truncate(await r.text(), 300)}`);
  return r.json();
}
async function sbInsert(table, row) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, { method: "POST", headers: { ...SB(), Prefer: "return=minimal" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error(`sbInsert ${table}: ${r.status} ${truncate(await r.text(), 300)}`);
}
async function sbPatch(table, filter, row) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, { method: "PATCH", headers: { ...SB(), Prefer: "return=minimal" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error(`sbPatch ${table}: ${r.status} ${truncate(await r.text(), 300)}`);
}
async function sbDelete(table, filter) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, { method: "DELETE", headers: { ...SB(), Prefer: "return=minimal" } });
  if (!r.ok) throw new Error(`sbDelete ${table}: ${r.status} ${truncate(await r.text(), 300)}`);
}
async function sbRpc(fn, args = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: "POST", headers: SB(), body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${fn}: ${r.status} ${truncate(await r.text(), 300)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
const inList = (vals) => `(${vals.map(v => `"${String(v).replace(/["\\]/g, "")}"`).join(",")})`;

async function patchRow(messageId, row) {
  try {
    await sbPatch("wh_mail_drafts", `gmail_message_id=eq.${encodeURIComponent(messageId)}`, { ...row, updated_at: new Date().toISOString() });
  } catch (e) { console.error(`[wma] patch ${messageId} failed:`, e.message); }
}

// ─── Gmail ───────────────────────────────────────────────────────────────────
let _tok = { token: null, exp: 0 };
async function gmailToken() {
  if (_tok.token && Date.now() < _tok.exp - 30000) return _tok.token;
  const body = new URLSearchParams({ client_id: GMAIL_CLIENT_ID, client_secret: GMAIL_SECRET, refresh_token: GMAIL_REFRESH, grant_type: "refresh_token" });
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
  const j = await r.json();
  if (!r.ok) throw new Error(`gmail token: ${j.error_description || j.error}`);
  _tok = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}
async function gmail(path, opts = {}) {
  const t = await gmailToken();
  const r = await fetch(`${GMAIL_BASE}${path}`, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${t}` } });
  if (!r.ok) {
    const err = new Error(`gmail ${path.split("?")[0]}: ${r.status} ${truncate(await r.text(), 300)}`);
    err.status = r.status;
    throw err;
  }
  return r.status === 204 ? null : r.json();
}
async function tokenScopes() {
  try {
    const t = await gmailToken();
    const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(t)}`);
    const j = await r.json();
    return j.scope || null;
  } catch (e) { return `error: ${e.message}`; }
}
const _labels = new Map();
async function labelId(name) {
  if (_labels.has(name)) return _labels.get(name);
  const all = await gmail("/labels");
  let found = (all.labels || []).find(l => l.name === name);
  if (!found) {
    found = await gmail("/labels", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }) });
  }
  _labels.set(name, found.id);
  return found.id;
}
async function addLabel(messageId, name) {
  const id = await labelId(name);
  await gmail(`/messages/${messageId}/modify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ addLabelIds: [id] }) });
}

// ─── Claude ──────────────────────────────────────────────────────────────────
async function shouldRunLLM() {
  try {
    const rows = await sbRpc("fn_should_run_llm");
    const row = Array.isArray(rows) ? rows[0] : null;
    return row ? { allowed: row.allowed === true, reason: row.reason } : { allowed: false, reason: "kill_switch_no_data" };
  } catch (e) { return { allowed: false, reason: `kill_switch_error: ${e.message}` }; }
}
async function recordSpend(cost) {
  if (!cost || cost <= 0) return;
  try { await sbRpc("fn_record_llm_spend", { p_cost: cost }); } catch (e) { console.error("[wma] record spend:", e.message); }
}
async function askClaude(model, messages) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LLM_TIMEOUT_MS);
  try {
    const r = await fetch(API_URL, {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: MAX_TOKENS_OUT, system: SYSTEM_PROMPT, messages }),
      signal: ctl.signal,
    });
    const raw = await r.text();
    if (!r.ok) {
      const err = new Error(`claude HTTP ${r.status}: ${truncate(raw, 300)}`);
      err.status = r.status;
      // Account-level or transient failures (no credit, bad key, rate limit,
      // outage) are not the email's fault: the run stops without spending the
      // message's retries, and the next run tries again.
      err.apiDown = [401, 403, 429].includes(r.status) || r.status >= 500
        || (r.status === 400 && /credit balance|billing|quota/i.test(raw));
      throw err;
    }
    const body = JSON.parse(raw);
    const text = (body.content || []).filter(c => c.type === "text").map(c => c.text).join("\n").trim();
    const inTok = body.usage?.input_tokens || 0;
    const outTok = body.usage?.output_tokens || 0;
    return { text, inTok, outTok, stop: body.stop_reason || null, cost: costFor(model, inTok, outTok) };
  } catch (e) {
    if (e.name === "AbortError") {
      const err = new Error(`claude timeout ${LLM_TIMEOUT_MS}ms`);
      err.apiDown = true;
      throw err;
    }
    throw e;
  } finally { clearTimeout(timer); }
}

// ─── Reference data & lookups ────────────────────────────────────────────────
async function loadReference() {
  const [clients, ds, blocks, faqs] = await Promise.all([
    sbGet("fr_clients?select=id,name,company,client_code,email,ship_notify_emails,lang,type,services,status,state,active,receiving_mode,return_pickup_mode&limit=1000"),
    sbGet("dropship_client_configs?select=client_id,client_code,sender_emails,subject_pattern,active&limit=100"),
    sbGet("email_policy_blocks?select=slug,lang,block,active&active=eq.true&limit=500"),
    sbGet("fr_faqs?select=category,question_es,question_en,answer_es,answer_en,active,priority&active=eq.true&limit=500"),
  ]);
  return { clients, ds, blocks, faqs };
}

async function lookups(client, text) {
  const out = {};
  if (!client) return out;
  const cid = encodeURIComponent(client.id);
  const since = new Date(Date.now() - 21 * 864e5).toISOString();
  const cands = extractCandidates(text);
  const tasks = [];
  if (cands.length) {
    const L = encodeURIComponent(inList(cands));
    tasks.push(sbGet(`shipments_general?select=tracking,direction,carrier,type,received_at&client_id=eq.${cid}&tracking=in.${L}&limit=30`)
      .then(r => { out.inbound_matches = r; }).catch(e => console.error("[wma] lk sg:", e.message)));
    const or = encodeURIComponent(`(tracking_number.in.${inList(cands)},outbound_tracking.in.${inList(cands)},order_id.in.${inList(cands)})`);
    tasks.push(sbGet(`dropshipments?select=tracking_number,order_id,status,physical_received_at,shipped_at,outbound_tracking,outbound_carrier,exception_reason,cancelled_at,group_seq,group_total&client_id=eq.${cid}&or=${or}&limit=30`)
      .then(r => { out.dropship_matches = r; }).catch(e => console.error("[wma] lk ds:", e.message)));
  }
  tasks.push(sbGet(`shipments_general?select=tracking,direction,carrier,type,received_at&client_id=eq.${cid}&received_at=gte.${encodeURIComponent(since)}&direction=ilike.in*&order=received_at.desc&limit=10`)
    .then(r => { out.recent_inbound = r; }).catch(e => console.error("[wma] lk recent sg:", e.message)));
  tasks.push(sbGet(`dropshipments?select=tracking_number,order_id,status,physical_received_at,shipped_at,outbound_tracking,outbound_carrier,exception_reason,cancelled_at,group_seq,group_total&client_id=eq.${cid}&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=12`)
    .then(r => { out.recent_dropships = r; }).catch(e => console.error("[wma] lk recent ds:", e.message)));
  tasks.push((async () => {
    const skuRows = await sbGet(`wh_sku_clients?select=sku&client_id=eq.${cid}&limit=2000`);
    const skus = skuRows.map(r => r.sku).filter(Boolean);
    if (!skus.length) return;
    let wanted = mentionedSkus(text, skus);
    const general = !wanted.length && asksAboutStock(text);
    if (general) wanted = skus.slice(0, 150); // keeps the REST URL short
    if (!wanted.length) return;
    const inv = await sbGet(`inventory_by_location?select=sku,quantity,synced_at&sku=in.${encodeURIComponent(inList(wanted))}&limit=5000`);
    const tot = new Map();
    let synced = null;
    for (const r of inv) {
      tot.set(r.sku, (tot.get(r.sku) || 0) + Number(r.quantity || 0));
      if (!synced || r.synced_at > synced) synced = r.synced_at;
    }
    let stock = [...tot.entries()].map(([sku, quantity]) => ({ sku, quantity }));
    if (general) stock = stock.filter(s => s.quantity > 0).sort((a, b) => b.quantity - a.quantity).slice(0, 25);
    out.stock = stock;
    out.stock_synced_at = synced;
    if (!general) out.stock_missing = wanted.filter(s => !tot.has(s));
  })().catch(e => console.error("[wma] lk stock:", e.message)));
  await Promise.all(tasks);
  return out;
}

// ─── Feedback: what happened to drafts we left ───────────────────────────────
async function feedbackPass(run) {
  let rows = [];
  try {
    const before = new Date(Date.now() - 15 * 60000).toISOString();
    const after = new Date(Date.now() - 10 * 864e5).toISOString();
    rows = await sbGet(`wh_mail_drafts?select=gmail_message_id,gmail_thread_id,draft_id,draft_text,created_at&action=eq.drafted&outcome=eq.pending&created_at=lt.${encodeURIComponent(before)}&created_at=gt.${encodeURIComponent(after)}&order=created_at.asc&limit=25`);
  } catch (e) { console.error("[wma] feedback select:", e.message); return 0; }
  let checked = 0;
  for (const row of rows) {
    try {
      let stillDraft = false;
      if (row.draft_id) {
        try { await gmail(`/drafts/${row.draft_id}?format=minimal`); stillDraft = true; }
        catch (e) { if (e.status !== 404) throw e; }
      }
      if (stillDraft) continue;
      const th = await gmail(`/threads/${row.gmail_thread_id}?format=full`);
      const created = new Date(row.created_at).getTime();
      const sent = (th.messages || [])
        .filter(m => (m.labelIds || []).includes("SENT") && Number(m.internalDate) >= created - 60000)
        .sort((a, b) => Number(a.internalDate) - Number(b.internalDate))[0];
      if (sent) {
        const sentText = stripQuoted(extractBody(sent.payload).text);
        const sim = similarity(stripSignature(row.draft_text), stripSignature(sentText));
        await patchRow(row.gmail_message_id, {
          outcome: "sent", sent_message_id: sent.id, sent_at: new Date(Number(sent.internalDate)).toISOString(),
          sent_text: truncate(sentText, 8000), similarity: sim, edited: sim < 0.97,
        });
      } else {
        await patchRow(row.gmail_message_id, { outcome: "discarded" });
      }
      checked++;
    } catch (e) { console.error(`[wma] feedback ${row.gmail_message_id}:`, e.message); }
  }
  run.feedback_checked = checked;
  return checked;
}
function stripSignature(t) {
  return String(t || "").split(/\n(?:Saludos,|Best regards,)\n/)[0];
}

// ─── One thread ──────────────────────────────────────────────────────────────
function summarizeMeta(thread) {
  const msgs = (thread.messages || []).slice().sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
  const hasDraft = msgs.some(m => (m.labelIds || []).includes("DRAFT"));
  const real = msgs.filter(m => !(m.labelIds || []).includes("DRAFT"));
  const latest = real[real.length - 1] || null;
  const senders = real.map(m => (parseAddressList(headerMap(m.payload?.headers).from)[0] || {}).email || "");
  return { msgs: real, hasDraft, latest, senders };
}

function skipReason(meta, cfg, dsConfigs) {
  if (!meta.latest) return "hilo sin mensajes";
  const h = headerMap(meta.latest.payload?.headers);
  const from = (parseAddressList(h.from)[0] || {}).email || "";
  if (meta.hasDraft) return "ya hay un borrador en el hilo";
  if (from === SELF || isFrAddress(from) || (meta.latest.labelIds || []).includes("SENT")) return "último mensaje es de FR-Logistics (respondido o interno)";
  const auto = automatedReason(h, from);
  if (auto) return `automático: ${auto}`;
  if (isDropshipIngest(from, h.subject, dsConfigs)) return "correo de ingreso de dropshipment (lo procesa el sync)";
  if ((cfg.skip_senders || []).map(s => String(s).toLowerCase()).includes(from)) return "remitente excluido en la configuración";
  return null;
}

function rowMeta(meta) {
  const h = headerMap(meta.latest?.payload?.headers);
  const from = parseAddressList(h.from)[0] || {};
  return {
    gmail_thread_id: meta.latest?.threadId || null,
    rfc_message_id: h["message-id"] || null,
    from_email: from.email || null,
    from_name: from.name || null,
    to_emails: truncate(h.to || "", 1000) || null,
    cc_emails: truncate(h.cc || "", 1000) || null,
    subject: truncate(h.subject || "", 500) || null,
    received_at: meta.latest?.internalDate ? new Date(Number(meta.latest.internalDate)).toISOString() : null,
  };
}

async function processThread({ threadId, latestId, mode, cfg, ref, run }) {
  const th = await gmail(`/threads/${threadId}?format=full`);
  const meta = summarizeMeta(th);
  if (!meta.latest || meta.latest.id !== latestId) {
    await patchRow(latestId, { action: "skipped", reason: "el hilo cambió durante la corrida" });
    run.skipped++;
    return;
  }
  const h = headerMap(meta.latest.payload?.headers);
  const base = rowMeta(meta);

  const msgs = meta.msgs.map(m => {
    const mh = headerMap(m.payload?.headers);
    const body = extractBody(m.payload);
    return {
      from: mh.from || "", to: mh.to || "", cc: mh.cc || "", date: mh.date || "",
      subject: mh.subject || "", text: stripQuoted(body.text), attachments: body.attachments,
    };
  });
  const latestText = msgs[msgs.length - 1]?.text || "";
  const allText = msgs.map(m => `${m.subject}\n${m.text}`).join("\n");

  const addrs = [
    ...parseAddressList(h["reply-to"] || h.from).map(a => a.email),
    ...parseAddressList(h.to).map(a => a.email),
    ...parseAddressList(h.cc).map(a => a.email),
  ];
  const { client, matched_by } = findClient(addrs, ref.clients, ref.ds);
  // Policy/FAQ text goes in the language of the message being answered.
  const lang = guessLang(latestText);
  const lk = await lookups(client, allText);

  const senderEmail = (parseAddressList(h.from)[0] || {}).email || "";
  // Jose often starts a thread and copies warehouse@; the client then asks
  // the warehouse for counts, condition, weights... The model answers the
  // operational part and leaves the commercial part to him.
  const ownerInThread = meta.senders.some(isJoseAddress);
  const userMsg = buildUserMessage({
    now: miamiClock().label,
    threadNote: ownerInThread
      ? "Jose Fuentes, the owner of FR-Logistics, has written earlier in this thread and is copied on the reply."
      : null,
    client, matchedBy: matched_by, senderRel: senderRelationship(senderEmail, client), lookups: lk,
    policies: buildPolicyNotes(ref.blocks, lang),
    faq: buildFaqText(ref.faqs, lang),
    transcript: buildTranscript(msgs, SELF),
  });

  const model = cfg.model || "claude-haiku-5-5";
  const first = [{ role: "user", content: userMsg }];
  const ai = await askClaude(model, first);
  run.cost_usd += ai.cost;
  await recordSpend(ai.cost);
  let parsed;
  try {
    parsed = normalizeDecision(parseModelJson(ai.text), lang);
  } catch (e1) {
    // One corrective turn when the answer is not a usable JSON object.
    const again = await askClaude(model, [...first,
      { role: "assistant", content: ai.text || "(empty answer)" },
      { role: "user", content: JSON_RETRY_MSG }]);
    run.cost_usd += again.cost;
    await recordSpend(again.cost);
    ai.inTok += again.inTok; ai.outTok += again.outTok; ai.cost += again.cost;
    try { parsed = normalizeDecision(parseModelJson(again.text), lang); }
    catch (e2) {
      throw new Error(`${e2.message} (stop=${again.stop}/${ai.stop}; 1st: ${truncate(ai.text, 160)} | 2nd: ${truncate(again.text, 160)})`);
    }
  }
  const { decision, guard } = guardDecision(parsed);

  const planned = decision.escalate ? "escalated" : decision.needs_reply ? "drafted" : "no_reply";
  const common = {
    ...base,
    client_id: client?.id || null, client_code: client?.client_code || null,
    lang: decision.language, category: decision.category, planned_action: planned,
    reason: truncate([decision.reason, guard ? `[guard ${guard}]` : ""].filter(Boolean).join(" "), 500),
    summary: decision.summary, confidence: decision.confidence,
    model, input_tokens: ai.inTok, output_tokens: ai.outTok, cost_usd: ai.cost, error: null,
  };

  let draftHtml = null, draftText = null, subject = null;
  if (planned === "drafted") {
    draftHtml = renderDraftHtml(decision.reply, decision.language);
    draftText = renderDraftText(decision.reply, decision.language);
    subject = replySubject(h.subject);
  }

  if (mode !== "live") {
    await patchRow(latestId, { ...common, action: "dry_run", draft_subject: subject, draft_html: draftHtml, draft_text: draftText });
    run.dry_run++;
    return;
  }

  if (planned === "no_reply") {
    await patchRow(latestId, { ...common, action: "no_reply" });
    run.no_reply++;
    return;
  }
  if (planned === "escalated") {
    await addLabel(latestId, cfg.label_escalate || "Para Jose");
    await patchRow(latestId, { ...common, action: "escalated" });
    run.escalated++;
    return;
  }

  const { to, cc } = buildReplyRecipients(h, SELF);
  if (!to.length) throw new Error("no reply recipient");
  const { inReplyTo, references } = referencesFor(h);
  const mime = buildMime({ to, cc, subject, inReplyTo, references, text: draftText, html: draftHtml });
  const draft = await gmail("/drafts", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: { raw: b64urlEncode(mime), threadId: meta.latest.threadId } }),
  });
  try { await addLabel(latestId, cfg.label_draft || "Borrador Claude"); }
  catch (e) { console.error(`[wma] label after draft ${latestId}:`, e.message); }
  await patchRow(latestId, {
    ...common, action: "drafted", outcome: "pending", draft_id: draft?.id || null,
    draft_subject: subject, draft_html: draftHtml, draft_text: draftText,
  });
  run.drafted++;
}

// ─── Handler ─────────────────────────────────────────────────────────────────
export default async function handler(req) {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  if (!INTERNAL_SECRET || req.headers.get("x-fr-internal") !== INTERNAL_SECRET) {
    console.warn("[wma] rejected call without valid x-fr-internal header");
    return new Response("Forbidden", { status: 403 });
  }
  let body = {};
  try { body = await req.json(); } catch { body = {}; }

  const started = Date.now();
  const runId = `wma-${started.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const run = {
    run_id: runId, source: String(body.source || "manual").slice(0, 40), mode: null,
    threads_seen: 0, candidates: 0, drafted: 0, escalated: 0, no_reply: 0, skipped: 0,
    dry_run: 0, errors: 0, feedback_checked: 0, cost_usd: 0, token_scopes: null, note: null, error: null,
  };
  let runRowCreated = false;

  try {
    if (!SUPABASE_URL || !SUPABASE_KEY || !GMAIL_REFRESH || !ANTHROPIC_KEY) throw new Error("missing environment variables");
    const cfgRows = await sbGet("wh_mail_assistant_config?id=eq.1&select=*");
    const cfg = cfgRows[0];
    if (!cfg) throw new Error("wh_mail_assistant_config row missing");
    if (!cfg.enabled && !body.force) { console.log(`[wma] ${runId} disabled — exit`); return new Response("disabled"); }

    const mode = body.dry ? "dry_run" : cfg.mode === "live" ? "live" : "dry_run";
    run.mode = mode;
    await sbInsert("wh_mail_runs", { run_id: runId, source: run.source, mode });
    runRowCreated = true;

    const gate = await shouldRunLLM();
    if (!gate.allowed) { run.note = `LLM bloqueado: ${gate.reason}`; return new Response("blocked"); }

    run.token_scopes = await tokenScopes();
    if (mode === "live") await feedbackPass(run);

    const ref = await loadReference();
    const limit = Math.max(1, Math.min(50, Number(body.limit) || Number(cfg.max_per_run) || 15));
    const lookback = Math.max(1, Math.min(14, Number(cfg.lookback_days) || 3));

    let threadIds = [];
    if (body.thread_id) threadIds = [String(body.thread_id)];
    else {
      // Threads that only hold FR's own mail (alerts, manifests, reports) or
      // ShipStation notices are left out, so they never crowd out client
      // mail; a thread where a client wrote is still listed. Paginated so
      // every thread in the window is seen (the first version stopped at 40).
      const q = `in:inbox newer_than:${lookback}d -from:fr-logistics.net -from:shipstation.com -category:promotions -category:social -category:forums`;
      let pageToken = null;
      do {
        const page = await gmail(`/threads?q=${encodeURIComponent(q)}&maxResults=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
        for (const t of page.threads || []) threadIds.push(t.id);
        pageToken = page.nextPageToken || null;
      } while (pageToken && threadIds.length < MAX_THREADS);
      threadIds = threadIds.slice(0, MAX_THREADS);
    }
    run.threads_seen = threadIds.length;

    // Metadata pass: latest message of each thread, 8 at a time.
    const metas = [];
    const metaQs = META_HEADERS.map(x => `metadataHeaders=${encodeURIComponent(x)}`).join("&");
    for (let i = 0; i < threadIds.length; i += 8) {
      const got = await Promise.all(threadIds.slice(i, i + 8).map(async (id) => {
        try {
          const meta = summarizeMeta(await gmail(`/threads/${id}?format=metadata&${metaQs}`));
          return meta.latest ? { threadId: id, meta } : null;
        } catch (e) { console.error(`[wma] meta ${id}:`, e.message); run.errors++; return null; }
      }));
      for (const g of got) if (g) metas.push(g);
    }

    // Which latest messages were already handled?
    const known = new Map();
    const ids = metas.map(m => m.meta.latest.id);
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const rows = await sbGet(`wh_mail_drafts?select=gmail_message_id,action,attempts,updated_at&gmail_message_id=in.${encodeURIComponent(inList(chunk))}`);
      for (const r of rows) known.set(r.gmail_message_id, r);
    }
    const reclaimable = (r) => !r
      || (r.action === "error" && r.attempts < 3)
      || (r.action === "processing" && Date.now() - new Date(r.updated_at).getTime() > 20 * 60000)
      || (r.action === "dry_run" && mode === "live");

    let llmCalls = 0;
    for (const { threadId, meta } of metas) {
      if (Date.now() - started > TIME_BUDGET_MS) { run.note = "tiempo agotado, sigue en la próxima corrida"; break; }
      const latestId = meta.latest.id;
      if (!reclaimable(known.get(latestId))) continue;

      const skip = skipReason(meta, cfg, ref.ds);
      if (skip) {
        const claimed = await sbRpc("fn_wh_mail_claim", { p_message_id: latestId, p_thread_id: threadId, p_run_id: runId, p_mode: mode });
        if (claimed) { await patchRow(latestId, { ...rowMeta(meta), action: "skipped", reason: skip }); run.skipped++; }
        continue;
      }
      if (llmCalls >= limit) { run.note = `tope de ${limit} correos por corrida alcanzado`; continue; }

      const claimed = await sbRpc("fn_wh_mail_claim", { p_message_id: latestId, p_thread_id: threadId, p_run_id: runId, p_mode: mode });
      if (!claimed) continue;
      run.candidates++;
      llmCalls++;
      try {
        await processThread({ threadId, latestId, mode, cfg, ref, run });
      } catch (e) {
        if (e.apiDown) {
          // Release the message untouched so it is processed fresh next run.
          try { await sbDelete("wh_mail_drafts", `gmail_message_id=eq.${encodeURIComponent(latestId)}&action=eq.processing`); }
          catch (d) { console.error(`[wma] release ${latestId}:`, d.message); }
          run.error = truncate(`API de Claude no disponible; corrida detenida sin gastar reintentos. ${e.message}`, 1000);
          console.error(`[wma] ${runId} Claude API unavailable — stopping run:`, e.message);
          break;
        }
        run.errors++;
        console.error(`[wma] ${runId} thread ${threadId}:`, e.message);
        await patchRow(latestId, { ...rowMeta(meta), action: "error", error: truncate(e.message, 1000) });
      }
    }
    console.log(`[wma] ${runId} done mode=${mode} seen=${run.threads_seen} drafted=${run.drafted} escalated=${run.escalated} no_reply=${run.no_reply} dry=${run.dry_run} skipped=${run.skipped} errors=${run.errors} cost=$${run.cost_usd.toFixed(5)}`);
    return new Response("ok");
  } catch (e) {
    run.error = truncate(e.message, 1000);
    console.error(`[wma] ${runId} failed:`, e.message);
    return new Response("error", { status: 500 });
  } finally {
    if (runRowCreated) {
      try {
        await sbPatch("wh_mail_runs", `run_id=eq.${encodeURIComponent(runId)}`, {
          finished_at: new Date().toISOString(),
          threads_seen: run.threads_seen, candidates: run.candidates, drafted: run.drafted, escalated: run.escalated,
          no_reply: run.no_reply, skipped: run.skipped, dry_run: run.dry_run, errors: run.errors,
          feedback_checked: run.feedback_checked, cost_usd: Math.round(run.cost_usd * 1e6) / 1e6,
          token_scopes: run.token_scopes, note: run.note, error: run.error,
        });
      } catch (e) { console.error("[wma] run log:", e.message); }
    }
  }
}
