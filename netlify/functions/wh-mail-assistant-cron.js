// netlify/functions/wh-mail-assistant-cron.js
// Warehouse Mail Assistant — trigger (scheduled function, 3-dic-2026).
//
// netlify.toml fires this every 15 minutes. It reads wh_mail_assistant_config
// and only wakes the worker (wh-mail-assistant-background) when the assistant
// is enabled and the Miami clock is inside the configured hours and days, so
// the window can change with one UPDATE and no deploy. The worker does the
// work: Gmail + Claude + drafts. Scheduled functions cannot be called by URL
// and have a 30 s limit, which is why the work lives in a background function.
//
// ENV (existing): SUPABASE_URL, SUPABASE_SERVICE_KEY, WHATSAPP_WEBHOOK_SECRET, URL.

import { miamiClock, withinHours } from "./_mail-helpers/wh-mail-lib.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const INTERNAL_SECRET = process.env.WHATSAPP_WEBHOOK_SECRET || "";
const SITE_URL = (process.env.URL || "https://apps.fr-logistics.net").replace(/\/$/, "");
const WORKER = "wh-mail-assistant-background";
const TRIGGER_TIMEOUT_MS = 8000;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

export default async function handler() {
  const t = miamiClock();

  let cfg = null;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/wh_mail_assistant_config?id=eq.1&select=enabled,mode,start_hour,end_hour,days,interval_minutes`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    });
    if (r.ok) cfg = (await r.json())[0] || null;
    else console.warn(`[wma-cron] config HTTP ${r.status}`);
  } catch (e) {
    console.error("[wma-cron] config error:", e.message);
  }

  if (!cfg) return json({ skipped: true, reason: "config_unavailable" });
  if (!cfg.enabled) return json({ skipped: true, reason: "disabled" });
  if (!withinHours(cfg, t)) return json({ skipped: true, reason: "outside_hours", miami: t.label });
  if (!INTERNAL_SECRET) {
    console.error("[wma-cron] WHATSAPP_WEBHOOK_SECRET missing — cannot sign the worker call");
    return json({ skipped: true, reason: "no_internal_secret" });
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TRIGGER_TIMEOUT_MS);
  try {
    const r = await fetch(`${SITE_URL}/.netlify/functions/${WORKER}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-fr-internal": INTERNAL_SECRET,                  // checked by the worker
        Authorization: `Bearer ${SUPABASE_KEY}`,           // gets past auth-gate.js
      },
      body: JSON.stringify({ source: "cron", miami: t.label }),
      signal: ctl.signal,
    });
    console.log(`[wma-cron] ${t.label} → worker HTTP ${r.status} (mode ${cfg.mode})`);
    return json({ triggered: r.status === 202, status: r.status, mode: cfg.mode });
  } catch (e) {
    const msg = e?.name === "AbortError" ? `timeout ${TRIGGER_TIMEOUT_MS}ms` : e?.message || String(e);
    console.error("[wma-cron] trigger error:", msg);
    return json({ triggered: false, error: msg });
  } finally {
    clearTimeout(timer);
  }
}
