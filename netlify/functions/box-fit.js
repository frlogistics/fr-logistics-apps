// netlify/functions/box-fit.js
// FR-Logistics · Volume Calculator → "Box Fit Advisor".
//
// POST { l, w, h, unit: "in"|"cm", qty, weight_lb?, fragile?, liquid?, notes? }
//   → { item, boxes:[…every catalog box with its best arrangement…],
//       recommended, advice:{…AI packing instructions…}|null, ai_error? }
//
// How it decides (the geometry is never left to the model):
//   1. Loads the active packaging catalog (ds_packaging_types) — the same
//      BOX 1…6 and POLY 1…3 the warehouse uses in Dropshipments.
//   2. For every box, tries the 6 orientations of the item on a straight grid
//      and keeps the one that holds the most units. A padding allowance is
//      taken off the inner size first (bubble wrap for fragile items).
//   3. Polymailers only take flat items (thinnest side ≤ 3"), one layer.
//   4. The smallest option (by volume) that holds the requested quantity is
//      the computed recommendation.
//   5. Claude gets the item and ONLY the options that really fit, picks one
//      (it may prefer a bigger box for fragile/heavy items) and writes the
//      step-by-step packing instructions. If the model fails, the computed
//      answer still comes back.
//
// Env vars already set: SUPABASE_URL, SUPABASE_SERVICE_KEY,
// ANTHROPIC_API_KEY (or CLAUDE_API_KEY). No new variables.

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const AI_KEY = process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_API_KEY;

const MODELS = [
  process.env.PACK_SUGGEST_MODEL || process.env.SLIP_EXTRACT_MODEL || 'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-haiku-4-5-20251001',
].filter((m, i, a) => m && a.indexOf(m) === i);

const CM = 2.54;
const PAD_STD = 0.25;      // in, per side — normal void fill
const PAD_FRAGILE = 1.0;   // in, per side — bubble wrap around fragile items
const POLY_MAX_THICK = 3;  // in — thickest item a polymailer takes
const MAX_QTY = 500;
const MAX_DIM_IN = 120;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status, body) => ({ statusCode: status, headers: { ...CORS, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const r2 = (n) => Math.round(n * 100) / 100;

async function loadCatalog() {
  const res = await fetch(`${SB_URL}/rest/v1/ds_packaging_types?active=eq.true&select=code,kind,label,inner_l,inner_w,inner_h,kit_cost,size_tier,notes,sort_order&order=sort_order.asc`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!res.ok) throw new Error(`catalog ${res.status}`);
  return (await res.json()).filter((b) => b.inner_l && b.inner_w && (b.kind === 'poly' || b.inner_h));
}

// The 6 ways to lay an L×W×H item, as [along box length, along box width, up].
function orientations(l, w, h) {
  const all = [[l, w, h], [w, l, h], [l, h, w], [h, l, w], [w, h, l], [h, w, l]];
  const seen = new Set();
  return all.filter((o) => { const k = o.join('x'); if (seen.has(k)) return false; seen.add(k); return true; });
}

function upright(o) {
  // Plain words for the operator: which side points up, which face sits on the bottom.
  return `${r2(o[2])}" side up (${r2(o[0])}" × ${r2(o[1])}" face down)`;
}

function fitBox(box, item, pad) {
  const L = Number(box.inner_l) - 2 * pad, W = Number(box.inner_w) - 2 * pad, H = Number(box.inner_h) - 2 * pad;
  let best = null;
  if (L > 0 && W > 0 && H > 0) {
    for (const o of orientations(item.l, item.w, item.h)) {
      const nx = Math.floor(L / o[0] + 1e-9), ny = Math.floor(W / o[1] + 1e-9), nz = Math.floor(H / o[2] + 1e-9);
      const n = nx * ny * nz;
      if (n > 0 && (!best || n > best.capacity || (n === best.capacity && o[2] < best.dims[2]))) {
        best = { capacity: n, nx, ny, nz, dims: o, position: upright(o) };
      }
    }
  }
  return best;
}

function fitPoly(box, item, pad) {
  const t = Math.min(item.l, item.w, item.h);
  if (t > POLY_MAX_THICK) return null;
  const [a, b] = [item.l, item.w, item.h].sort((x, y) => y - x);          // two largest sides lie flat
  const L = Number(box.inner_l) - t - 2 * pad, W = Number(box.inner_w) - t - 2 * pad; // a filled mailer loses ~thickness
  let best = null;
  for (const [x, y] of [[a, b], [b, a]]) {
    const nx = Math.floor(L / x + 1e-9), ny = Math.floor(W / y + 1e-9);
    const n = nx * ny;
    if (n > 0 && (!best || n > best.capacity)) best = { capacity: n, nx, ny, nz: 1, dims: [x, y, t], position: `lying flat (${r2(t)}" thick)` };
  }
  return best;
}

function evaluate(catalog, item, qty, fragile, liquid) {
  const pad = fragile ? PAD_FRAGILE : PAD_STD;
  const out = catalog.map((b) => {
    const isPoly = b.kind === 'poly';
    const fit = isPoly ? ((fragile || liquid) ? null : fitPoly(b, item, pad)) : fitBox(b, item, pad);
    const vol = isPoly ? Number(b.inner_l) * Number(b.inner_w) * POLY_MAX_THICK : Number(b.inner_l) * Number(b.inner_w) * Number(b.inner_h);
    const holds = fit ? fit.capacity : 0;
    const used = fit ? Math.min(qty, holds) : 0;
    return {
      code: b.code, label: b.label, kind: b.kind,
      inner: isPoly ? [Number(b.inner_l), Number(b.inner_w)] : [Number(b.inner_l), Number(b.inner_w), Number(b.inner_h)],
      kit_cost: Number(b.kit_cost) || 0,
      volume_in3: r2(vol),
      fits_qty: holds >= qty,
      capacity: holds,
      boxes_needed: holds ? Math.ceil(qty / holds) : null,
      arrangement: fit ? { across_length: fit.nx, across_width: fit.ny, layers: fit.nz, item_as_placed: fit.dims.map(r2), position: fit.position } : null,
      fill_pct: fit && !isPoly ? r2((used * item.l * item.w * item.h) / vol * 100) : null,
      excluded_reason: !fit ? (isPoly ? (fragile || liquid ? 'fragile/liquid items never go in a polymailer' : `item thicker than ${POLY_MAX_THICK}" or too big`) : 'item does not fit in any orientation') : null,
    };
  });
  const ok = out.filter((o) => o.fits_qty).sort((a, b) => a.volume_in3 - b.volume_in3);
  return { pad, options: out, computed: ok[0] || null };
}

function buildPrompt(item, qty, flags, notes, candidates) {
  return `You are the packing lead at a 3PL warehouse (FR-Logistics, Miami). Decide how to pack this order and explain it to a warehouse operator.

Item (inches): ${item.l} L x ${item.w} W x ${item.h} H${flags.weight_lb ? `, ${flags.weight_lb} lb each` : ''}.
Quantity in one shipment: ${qty}.
Fragile: ${flags.fragile ? 'yes' : 'no'}. Liquid: ${flags.liquid ? 'yes' : 'no'}.
Operator notes: ${notes || 'none'}.

These are the ONLY packaging options that physically hold all ${qty} unit(s). The grid arrangement was computed exactly, with ${flags.fragile ? '1" of bubble wrap' : '1/4" of void fill'} on every side already taken off the inner size. Do not invent other boxes or other counts.
${JSON.stringify(candidates, null, 1)}

Pick the best one. Prefer the smallest that is safe; choose a bigger one only for a concrete reason (fragile, heavy, liquid, very tight fit). Then give short, concrete packing steps that use the arrangement of the option you picked (orientation, rows, layers, where the void fill goes, tape/seal, label side).

Reply with ONLY this JSON, in English:
{"code":"BOX 3 code e.g. C3","reason":"one or two sentences","steps":["step 1","step 2","…"],"void_fill":"what and how much","warnings":["…"]}`;
}

async function askModel(prompt) {
  let lastErr = null;
  for (const model of MODELS) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 900, messages: [{ role: 'user', content: prompt }] }),
      });
      const body = await res.text();
      if (!res.ok) {
        lastErr = new Error(`anthropic ${res.status}: ${body.slice(0, 200)}`);
        if (res.status === 404 || (res.status === 400 && /model/i.test(body))) continue;
        throw lastErr;
      }
      const text = (JSON.parse(body).content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const s = text.indexOf('{'), e = text.lastIndexOf('}');
      if (s === -1 || e <= s) throw new Error('no JSON in model answer');
      const out = JSON.parse(text.slice(s, e + 1));
      out._model = model;
      return out;
    } catch (e) { lastErr = e; if (e.message && e.message.startsWith('anthropic 5')) continue; throw e; }
  }
  throw lastErr || new Error('no model available');
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });

  let p;
  try { p = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Invalid JSON body' }); }
  const unit = p.unit === 'cm' ? 'cm' : 'in';
  const conv = (v) => { const n = Number(v); return unit === 'cm' ? n / CM : n; };
  const item = { l: r2(conv(p.l)), w: r2(conv(p.w)), h: r2(conv(p.h)) };
  if (![item.l, item.w, item.h].every((v) => Number.isFinite(v) && v > 0 && v <= MAX_DIM_IN)) {
    return json(400, { error: `Enter length, width and height greater than 0 (max ${MAX_DIM_IN}").` });
  }
  const qty = Math.floor(Number(p.qty) || 1);
  if (qty < 1 || qty > MAX_QTY) return json(400, { error: `Quantity must be between 1 and ${MAX_QTY}.` });
  const flags = { fragile: !!p.fragile, liquid: !!p.liquid, weight_lb: Number(p.weight_lb) > 0 ? r2(Number(p.weight_lb)) : null };
  const notes = String(p.notes || '').slice(0, 300);

  let catalog;
  try { catalog = await loadCatalog(); } catch (e) { return json(502, { error: 'Could not load the packaging catalog: ' + e.message }); }

  const { pad, options, computed } = evaluate(catalog, item, qty, flags.fragile, flags.liquid);
  const base = { item, unit_in: 'in', qty, ...flags, padding_in: pad, options, computed: computed ? computed.code : null };

  if (!computed) {
    // Nothing holds the whole quantity: say how many of the biggest box it takes, or BOX XL.
    const single = options.filter((o) => o.capacity > 0).sort((a, b) => b.capacity - a.capacity || a.volume_in3 - b.volume_in3)[0] || null;
    return json(200, { ...base, recommended: null, split: single, advice: null,
      message: single
        ? `No single box holds ${qty} units. Best split: ${single.boxes_needed} × ${single.label} (${single.capacity} per box).`
        : 'The item does not fit in any catalog box. Use BOX XL (custom box, quoted separately).' });
  }

  const candidates = options.filter((o) => o.fits_qty).sort((a, b) => a.volume_in3 - b.volume_in3).slice(0, 4)
    .map(({ code, label, kind, inner, arrangement, fill_pct, kit_cost }) => ({ code, label, kind, inner_in: inner, arrangement, fill_pct, kit_cost }));

  let advice = null, aiError = null;
  if (AI_KEY) {
    try {
      advice = await askModel(buildPrompt(item, qty, flags, notes, candidates));
      if (!candidates.some((c) => c.code === advice.code)) { aiError = `AI picked ${advice.code}, which is not a valid option — using the computed box.`; advice.code = computed.code; }
    } catch (e) { aiError = 'AI advice unavailable: ' + e.message; }
  } else aiError = 'AI key not configured — showing the computed fit only.';

  const recCode = advice ? advice.code : computed.code;
  return json(200, { ...base, recommended: options.find((o) => o.code === recCode), advice, ai_error: aiError });
};

// Exposed for tests.
exports._evaluate = evaluate;
