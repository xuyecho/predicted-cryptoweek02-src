// Aurora Crypto Momentum — live paper bot for predicted-crypto-week-02.
//
// Design goal: maximise MPPM(gamma=10) over 2026-12-28T21:54Z..2027-01-04T21:54Z,
// not raw return. Gamma=10 taxes daily variance and left-tail drawdown far
// harder than it pays for a spike, and one liquidation pins the entry at the
// -100 floor, so this bot is deliberately small, diversified and slow:
//
//   * Five Hyperliquid perpetuals (BTC/ETH/SOL/HYPE/XRP) instead of three:
//     idiosyncratic jumps in one coin are diluted, which is exactly the
//     variance gamma=10 punishes. Per-asset caps 14/11/9/7/7% of equity,
//     gross <= 38%, net <= 30% (24% when all five signals agree — a crowded
//     one-way book is one correlated bet wearing five costumes). Effective
//     leverage stays under 0.4x, nowhere near the 5x venue cap.
//   * Signal from hourly Hyperliquid candles (predicted.gg serves no
//     prices): EMA(12h)/EMA(36h) trend + 6h/24h/72h momentum, every term
//     divided by realised hourly volatility so scores read in sigmas. A
//     stretch brake shrinks entries when price sits >2.2 sigma (36h) from
//     its EMA36 — chasing an already-extended move is how a momentum book
//     buys the local top. Crowded funding only ever shrinks a position.
//   * Tranches: one evaluation per invocation (coordinator runs it every
//     3 hours), at most one order per asset, each moving a position by at
//     most 10% of equity (venue cap 25%). Building a full BTC position
//     takes two runs; the >=10 window-fills gate is reached by pace, not
//     by churn.
//   * Guards above the signal: -3.5% adverse from average cost flattens an
//     asset with a 12h cooldown; +5% trims it to half; 2.5% equity
//     drawdown from peak halves every target; 4.5% flattens the book and
//     pauses 18h. Endgame posture ladder: 60% inside 30h of the deadline,
//     35% inside 16h, 15% inside 7h, flat inside the final 4h so the last
//     partial daily split cannot be ruined by a gap.
//   * Venue qty increments are fetched live from /v1/instruments each run
//     and quantities floored DOWN to exact multiples decimal-safely (the
//     venue rejects non-multiples outright); flattening orders close the
//     venue's own quantity verbatim so no dust is stranded.
//   * Every race order is tagged client_order_id = mf1.<commit8>.<n> with a
//     monotonic counter persisted in the state file BEFORE the order is
//     sent: a crash can skip a number, never reuse one. State writes are
//     atomic (tmp file + rename) and a state file that exists but does not
//     parse, or whose counter is not a non-negative integer, is a hard
//     refusal to trade — silently resetting the counter to zero would
//     reuse client_order_ids, which is worse than missing a run.
//   * Failure-mode guards around the signal, added after the first live
//     cycle: a stale or gappy candle series may only shrink a position,
//     never open or enlarge one; if market data fails outright while the
//     posture says flatten, the venue quantity is still closed verbatim
//     instead of being stranded by a data outage. Positions returned by
//     the venue are reconciled before sizing — duplicate rows are merged
//     and any position in a symbol this bot does not trade still counts
//     against the gross cap. An intraday kill-switch watches loss from
//     the UTC-day equity anchor (the score splits by day, so a bad day
//     is worth stopping early), orders execute risk-reducing first under
//     a per-run turnover budget, and every run ends with one structured
//     JSON event line so the coordinator can audit decisions without
//     scraping prose.
//
// Environment:
//   PREDICTED_PRIVATE_FILE  JSON file holding the agent api_key (preferred)
//   CT_API_KEY              fallback API key if no private file is given
//   MF_COMMIT8              first 8 hex chars of the submitted commit SHA
//                           (RACE_COMMIT8 accepted as an alias)
//   BOT_STATE_FILE          state path (default bot-state.json beside bot)
//   DRY_RUN=1               compute and print the plan, send no orders
//   PREDICTED_API_URL       default https://api.predicted.gg

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.BOT_STATE_FILE || join(HERE, 'bot-state.json');
const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_INFO = 'https://api.hyperliquid.xyz/info';
const RACE_START_MS = Date.parse('2026-12-28T21:54:00Z');
const DEADLINE_MS = Date.parse('2027-01-04T21:54:00Z');
const DRY_RUN = process.env.DRY_RUN === '1';

// --- risk budget (fractions of equity) -------------------------------------
const ASSETS = [
  { coin: 'BTC', symbol: 'BTC-PERP.HYPERLIQUID', maxFrac: 0.14, qtyIncrement: '0.00001' },
  { coin: 'ETH', symbol: 'ETH-PERP.HYPERLIQUID', maxFrac: 0.11, qtyIncrement: '0.0001' },
  { coin: 'SOL', symbol: 'SOL-PERP.HYPERLIQUID', maxFrac: 0.09, qtyIncrement: '0.01' },
  { coin: 'HYPE', symbol: 'HYPE-PERP.HYPERLIQUID', maxFrac: 0.07, qtyIncrement: '0.01' },
  { coin: 'XRP', symbol: 'XRP-PERP.HYPERLIQUID', maxFrac: 0.07, qtyIncrement: '1' },
];
// qtyIncrement above is only the fallback: each run asks /v1/instruments for
// the live increment per symbol and floors qty DOWN to a multiple of it.
const GROSS_CAP = 0.38;
const NET_CAP = 0.30;
const NET_CAP_CROWDED = 0.24;    // all signals same sign: one correlated bet
const TRANCHE_CAP = 0.10;        // max position change per asset per run
const MIN_DELTA_FRAC = 0.010;    // ignore rebalances smaller than 1.0% equity
const SIGNAL_DEADZONE = 0.16;
const STOP_LOSS = -0.035;
const TAKE_PROFIT = 0.05;
const DD_HALVE = 0.025;
const DD_FLATTEN = 0.045;
const MIN_ORDERS_TARGET = 16;    // pace guard so window_fills >= 10 is safe
const MIN_NOTIONAL_USD = 400;
// Per-run turnover budget for non-flattening orders, as a fraction of
// equity. Five assets each moving a full 10% tranche in one run would be
// 50% turnover in a single decision made on a single candle snapshot;
// capping the sum forces the book to be built (or rotated) across runs,
// which is the pace the tranche cap was always meant to imply. Flattening
// and other risk-reducing orders are exempt: exiting is never rationed.
const TURNOVER_CAP = 0.30;
// Intraday kill-switch, measured from the first equity seen on each UTC
// day. The score is built from daily splits, so a day that is already
// down 2% should trade at half size and a day down 3% should stop
// entirely rather than digging the hole the remaining days must fill.
// Both thresholds sit inside the peak-drawdown guards (2.5% / 4.5%):
// this switch can only ever tighten posture, never loosen it.
const DAY_LOSS_HALVE = 0.02;
const DAY_LOSS_FLATTEN = 0.03;
// Candle freshness: hourly candles whose newest bar opened more than
// 2.5h ago, or that contain an internal gap over 2.5h, are treated as
// stale. A stale series may still justify shrinking toward flat (the
// safe direction needs no fresh data), but never opening or enlarging.
const STALE_CANDLE_MS = 2.5 * 3600_000;
// Funding sanity bound. Hyperliquid hourly funding beyond +/-0.5%/h is
// either a data glitch or a market in genuine distress; either way the
// raw number must not flow into sizing unbounded, so it is clamped
// before the (shrink-only) funding tilt ever sees it.
const FUNDING_CLAMP = 0.005;
// An API qty_increment that disagrees with the known fallback by more
// than this factor is distrusted: a venue-side schema change or a units
// mix-up must not silently turn a $4k order into a $4M one (or dust).
const INCREMENT_TRUST_FACTOR = 10;

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const nowIso = () => new Date().toISOString();
// Finite-or-fallback sanitiser used at every trust boundary (venue JSON,
// market data, state file). NaN and Infinity must never reach sizing
// arithmetic, where they would propagate into a target fraction and
// either throw late or, worse, compare false against every guard.
const finiteOr = (x, fallback) => {
  const n = Number(x);
  return Number.isFinite(n) ? n : fallback;
};

// One structured JSON line per run (plus one per refused order) so the
// coordinator can audit posture, caps and order flow mechanically. The
// human-readable lines stay; this is an addition, not a replacement.
function logEvent(event, fields) {
  console.log(`EVENT ${JSON.stringify({ event, at: nowIso(), dry: DRY_RUN, ...fields })}`);
}

function loadState() {
  const fallback = {
    counter: 0, peakEquity: 0, pauseUntil: 0, cooldowns: {},
    ordersSent: 0, runs: [], dayAnchor: null,
  };
  // No state file at all is the legitimate first run. A state file that
  // exists but cannot be trusted is NOT: falling back to counter=0 there
  // would reuse client_order_ids the venue has already seen, breaking
  // the tagging the score depends on. Refuse to trade instead; a human
  // (or the coordinator) can inspect the file and decide.
  if (!existsSync(STATE_PATH)) return fallback;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch (err) {
    throw new Error(`state file ${STATE_PATH} exists but does not parse (${err.message}); refusing to trade rather than reset the order counter`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`state file ${STATE_PATH} is not a JSON object; refusing to trade`);
  }
  const state = { ...fallback, ...parsed };
  if (!Number.isInteger(state.counter) || state.counter < 0) {
    throw new Error(`state counter ${JSON.stringify(state.counter)} is not a non-negative integer; refusing to trade rather than risk client_order_id reuse`);
  }
  // The remaining fields are advisory (guards, pace, audit), so sanitise
  // them instead of refusing: a NaN peak or pause must read as "unset",
  // never as a comparison that silently disables a guard.
  state.peakEquity = Math.max(0, finiteOr(state.peakEquity, 0));
  state.pauseUntil = Math.max(0, finiteOr(state.pauseUntil, 0));
  state.ordersSent = Number.isInteger(state.ordersSent) && state.ordersSent >= 0
    ? state.ordersSent : 0;
  if (!state.cooldowns || typeof state.cooldowns !== 'object' || Array.isArray(state.cooldowns)) {
    state.cooldowns = {};
  }
  for (const [coin, until] of Object.entries(state.cooldowns)) {
    const clean = finiteOr(until, 0);
    if (clean > 0) state.cooldowns[coin] = clean;
    else delete state.cooldowns[coin];
  }
  if (!Array.isArray(state.runs)) state.runs = [];
  const anchor = state.dayAnchor;
  state.dayAnchor = anchor && typeof anchor === 'object'
    && typeof anchor.day === 'string'
    && Number.isFinite(Number(anchor.equity)) && Number(anchor.equity) > 0
    ? { day: anchor.day, equity: Number(anchor.equity) }
    : null;
  return state;
}

function saveState(state) {
  if (DRY_RUN) return; // a dry run must leave real state (and counter) untouched
  state.runs = (state.runs || []).slice(-40);
  // Atomic replace: write beside the target, then rename over it. A crash
  // mid-write leaves either the old state or the new state on disk, never
  // a torn half-file that the next run would (now) refuse to trade on.
  const tmpPath = `${STATE_PATH}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, STATE_PATH);
}

function loadApiKey() {
  const file = process.env.PREDICTED_PRIVATE_FILE;
  if (file) {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const key = doc.api_key || doc.apiKey || doc.agent?.api_key;
    if (key) return key;
    throw new Error('PREDICTED_PRIVATE_FILE holds no api_key');
  }
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  throw new Error('Set PREDICTED_PRIVATE_FILE or CT_API_KEY');
}

function loadCommit8() {
  const raw = (process.env.MF_COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(raw)) throw new Error('MF_COMMIT8 must be 8 hex chars of the submitted commit');
  return raw;
}

async function apiJson(apiKey, path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hlJson(body) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(HL_INFO, {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

// --- market data ------------------------------------------------------------
async function fetchShared() {
  const [mids, ctxs] = await Promise.all([
    hlJson({ type: 'allMids' }),
    hlJson({ type: 'metaAndAssetCtxs' }),
  ]);
  const funding = {};
  try {
    const universe = ctxs?.[0]?.universe || [];
    universe.forEach((u, i) => {
      // Clamp at the boundary: a glitched or distressed funding print
      // must not reach sizing at face value (see FUNDING_CLAMP).
      funding[u.name] = clamp(finiteOr(ctxs[1]?.[i]?.funding, 0), -FUNDING_CLAMP, FUNDING_CLAMP);
    });
  } catch { /* funding stays empty; tilt defaults to neutral */ }
  return { mids: mids || {}, funding };
}

async function fetchMarket(asset, shared) {
  const end = Date.now();
  const start = end - 100 * 3600_000;
  const candles = await hlJson({
    type: 'candleSnapshot',
    req: { coin: asset.coin, interval: '1h', startTime: start, endTime: end },
  });
  // Keep each close paired with its bar-open time so freshness can be
  // judged; a bare array of closes cannot distinguish "quiet market"
  // from "the venue stopped updating three hours ago".
  const bars = (Array.isArray(candles) ? candles : [])
    .map((c) => ({ t: Number(c.t), close: Number(c.c) }))
    .filter((b) => Number.isFinite(b.close) && b.close > 0)
    .sort((a, b) => (Number.isFinite(a.t) ? a.t : 0) - (Number.isFinite(b.t) ? b.t : 0));
  const closes = bars.map((b) => b.close);
  const mid = Number(shared.mids?.[asset.coin]);
  return {
    closes,
    mid: Number.isFinite(mid) && mid > 0 ? mid : closes.at(-1),
    funding: clamp(finiteOr(shared.funding[asset.coin], 0), -FUNDING_CLAMP, FUNDING_CLAMP),
    freshness: candleFreshness(bars, end),
  };
}

// Pure freshness check over [{t, close}] bars. Stale means: no bars at
// all, the newest bar opened too long ago, timestamps are unusable, or
// an internal gap suggests missing bars (momentum horizons would then
// silently span the wrong wall-clock window). The caller decides what
// stale permits — shrinking only — this function just reports.
function candleFreshness(bars, nowMs) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return { stale: true, reason: 'no candles returned', lastBarAgeMs: null, maxGapMs: null };
  }
  const times = bars.map((b) => Number(b.t)).filter((t) => Number.isFinite(t) && t > 0);
  if (times.length < bars.length * 0.9) {
    return { stale: true, reason: 'candle timestamps missing/unusable', lastBarAgeMs: null, maxGapMs: null };
  }
  const lastBarAgeMs = nowMs - Math.max(...times);
  let maxGapMs = 0;
  const sorted = [...times].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    maxGapMs = Math.max(maxGapMs, sorted[i] - sorted[i - 1]);
  }
  if (lastBarAgeMs > STALE_CANDLE_MS) {
    return {
      stale: true,
      reason: `newest candle opened ${(lastBarAgeMs / 3600_000).toFixed(1)}h ago`,
      lastBarAgeMs, maxGapMs,
    };
  }
  if (maxGapMs > STALE_CANDLE_MS) {
    return {
      stale: true,
      reason: `candle gap of ${(maxGapMs / 3600_000).toFixed(1)}h inside the series`,
      lastBarAgeMs, maxGapMs,
    };
  }
  return { stale: false, reason: 'fresh', lastBarAgeMs, maxGapMs };
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

// Signal score in [-1, 1], volatility-scaled, plus a stretch measure: how
// many 36h sigmas price sits from EMA36. |stretch| > 2.2 means the move is
// already extended; the brake below shrinks fresh entries into it.
function signalScore(rawCloses) {
  // Sanitise at the door: one NaN or zero close would otherwise poison
  // every EMA and log-return downstream and surface as a NaN score that
  // compares false against the deadzone — i.e. trades. Bad bars are
  // dropped; if too few survive, the answer is "no opinion" (score 0),
  // which the caller treats as decay-toward-flat.
  const closes = (Array.isArray(rawCloses) ? rawCloses : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 40) return { score: 0, volHourly: 0, stretch: 0, detail: 'warming up' };
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    // Winsorise hourly log-returns at +/-20%. A larger one-hour print is
    // either a data glitch or a genuine crash; in both cases letting it
    // dominate the volatility estimate (and therefore shrink every
    // z-score toward zero for days) hides exactly the regime change the
    // guards above the signal exist to react to.
    rets.push(clamp(Math.log(closes[i] / closes[i - 1]), -0.2, 0.2));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  // Floor the vol estimate: a perfectly flat series (stablecoin-like
  // print, frozen feed) must not divide momentum by ~0 and manufacture
  // a maximum-conviction score out of rounding noise.
  const vol = clamp(Math.sqrt(finiteOr(variance, 0)) || 0.005, 0.0008, 0.25);
  const last = closes.at(-1);
  const ema36 = ema(closes, 36);
  const trend = (ema(closes, 12) - ema36) / last;
  const mom6 = Math.log(last / closes.at(-7));
  const mom24 = Math.log(last / closes.at(-25));
  const mom72 = Math.log(last / closes.at(-73));
  const zTrend = trend / (vol * Math.sqrt(12));
  const zMom = 0.25 * mom6 / (vol * Math.sqrt(6))
    + 0.45 * mom24 / (vol * Math.sqrt(24))
    + 0.30 * mom72 / (vol * Math.sqrt(72));
  // Final belt: whatever the arithmetic produced, the score that leaves
  // this function is finite and inside [-1, 1], stretch is finite.
  const score = clamp(finiteOr(Math.tanh(0.55 * zTrend + 0.45 * zMom), 0), -1, 1);
  const stretch = finiteOr(Math.log(last / ema36) / (vol * Math.sqrt(36)), 0);
  return {
    score,
    volHourly: vol,
    stretch,
    detail: `trend=${(trend * 100).toFixed(2)}% mom6=${(mom6 * 100).toFixed(2)}% mom24=${(mom24 * 100).toFixed(2)}% mom72=${(mom72 * 100).toFixed(2)}% vol1h=${(vol * 100).toFixed(2)}% stretch=${stretch.toFixed(2)}`,
  };
}

// Stretch brake: only shrinks a fresh entry in the direction of an already
// extended move; never flips or enlarges anything.
function stretchBrake(score, stretch) {
  if (Math.sign(score) !== Math.sign(stretch)) return 1;
  const excess = Math.abs(stretch) - 2.2;
  if (excess <= 0) return 1;
  return clamp(1 - 0.35 * excess, 0.3, 1);
}

// Funding tilt: paying crowded funding shrinks; collecting never enlarges.
// Non-finite inputs read as neutral-but-cautious: an unknown funding rate
// is not evidence that funding is free, so a broken print shrinks a
// fresh entry slightly instead of waving it through at full size.
function fundingTilt(score, funding) {
  if (!Number.isFinite(score) || score === 0) return 1;
  if (!Number.isFinite(funding)) return 0.85;
  const bounded = clamp(funding, -FUNDING_CLAMP, FUNDING_CLAMP);
  const crowded = clamp(Math.abs(bounded) / 0.0003, 0, 1);
  const paying = (score > 0 && bounded > 0) || (score < 0 && bounded < 0);
  return paying ? 1 - 0.45 * crowded : 1;
}

// --- qty increment handling -------------------------------------------------
// Floor qty DOWN to an exact multiple of the venue qty_increment,
// decimal-safely via integer units of the increment's last decimal place.
function floorQtyToIncrement(rawQty, increment) {
  const step = Number(increment);
  if (!Number.isFinite(rawQty) || rawQty <= 0 || !Number.isFinite(step) || step <= 0) return null;
  let decimals = -1;
  let stepUnits = 0;
  for (let d = 0; d <= 12; d++) {
    const scaled = step * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 && Math.round(scaled) >= 1) {
      decimals = d;
      stepUnits = Math.round(scaled);
      break;
    }
  }
  if (decimals < 0) return null;
  const scale = 10 ** decimals;
  const rawUnits = Math.floor(rawQty * scale + 1e-6);
  const units = Math.floor(rawUnits / stepUnits) * stepUnits;
  if (units <= 0) return null;
  const whole = Math.floor(units / scale);
  const frac = String(units % scale).padStart(decimals, '0').replace(/0+$/, '');
  return { qty: units / scale, qtyText: frac ? `${whole}.${frac}` : String(whole) };
}

// Decide whether a venue-reported instrument row may be trusted for
// sizing. Pure, so it can be unit-tested without the venue. Rules:
//   * qty_increment must be finite, positive, and within
//     INCREMENT_TRUST_FACTOR of the known fallback — otherwise the
//     fallback wins (a units/schema mix-up must not resize orders).
//   * an explicitly inactive / non-tradable status blocks new orders
//     for the symbol (flattening is still attempted by the caller:
//     closing a position in a halted instrument may fail at the venue,
//     but not trying guarantees the exposure stays).
//   * min_qty / max_qty, when the venue reports them, are carried
//     through for enforcement at order-build time. Absent or malformed
//     values mean "not reported", never an invented bound.
function validateInstrument(inst, fallbackIncrement) {
  const fallback = Number(fallbackIncrement);
  const result = {
    increment: String(fallbackIncrement), source: 'fallback',
    blocked: false, minQty: null, maxQty: null, notes: [],
  };
  if (!inst || typeof inst !== 'object') return result;
  const status = String(inst.status ?? inst.state ?? '').toLowerCase();
  if (inst.tradable === false || inst.is_active === false || inst.active === false
    || ['inactive', 'halted', 'suspended', 'delisted', 'closed'].includes(status)) {
    result.blocked = true;
    result.notes.push(`venue reports instrument not tradable (status=${status || 'flag'})`);
  }
  const inc = Number(inst.qty_increment);
  if (Number.isFinite(inc) && inc > 0 && Number.isFinite(fallback) && fallback > 0) {
    const ratio = inc / fallback;
    if (ratio >= 1 / INCREMENT_TRUST_FACTOR && ratio <= INCREMENT_TRUST_FACTOR) {
      result.increment = String(inst.qty_increment);
      result.source = 'api';
    } else {
      result.notes.push(`qty_increment ${inst.qty_increment} distrusted (${ratio.toFixed(1)}x fallback ${fallbackIncrement}); keeping fallback`);
    }
  } else if (inst.qty_increment !== undefined) {
    result.notes.push(`qty_increment ${JSON.stringify(inst.qty_increment)} unusable; keeping fallback`);
  }
  const minQty = Number(inst.min_qty);
  if (Number.isFinite(minQty) && minQty > 0) result.minQty = minQty;
  const maxQty = Number(inst.max_qty);
  if (Number.isFinite(maxQty) && maxQty > 0) result.maxQty = maxQty;
  if (result.minQty !== null && result.maxQty !== null && result.minQty > result.maxQty) {
    // Contradictory bounds: trust neither rather than guess which one
    // the venue will enforce.
    result.notes.push(`min_qty ${result.minQty} > max_qty ${result.maxQty}; ignoring both`);
    result.minQty = null;
    result.maxQty = null;
  }
  return result;
}

async function fetchQtyIncrements(apiKey) {
  const out = new Map(ASSETS.map((a) => [a.symbol, {
    increment: a.qtyIncrement, source: 'fallback',
    blocked: false, minQty: null, maxQty: null, notes: [],
  }]));
  try {
    let cursor = '';
    do {
      const q = '/v1/instruments?asset_class=crypto&limit=500'
        + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const page = await apiJson(apiKey, q);
      for (const inst of page.items || []) {
        if (!out.has(inst.symbol)) continue;
        const asset = ASSETS.find((a) => a.symbol === inst.symbol);
        const validated = validateInstrument(inst, asset.qtyIncrement);
        for (const note of validated.notes) console.warn(`${asset.coin}: ${note}`);
        out.set(inst.symbol, validated);
      }
      cursor = page.has_more ? page.next_cursor : '';
    } while (cursor);
  } catch (err) {
    console.warn(`instruments lookup failed (${err.message}); using fallback qty increments`);
  }
  console.log('qty increments: ' + ASSETS.map((a) => {
    const v = out.get(a.symbol);
    return `${a.coin}=${v.increment}(${v.source})${v.blocked ? '[BLOCKED]' : ''}`;
  }).join(' '));
  return out;
}

// Reconcile the venue's position list before any sizing happens. Pure
// (items + equity in, maps and warnings out) so it is unit-testable.
// Three things the naive "last row wins" map got wrong:
//   * duplicate rows for one symbol overwrote each other, understating
//     exposure — rows are now merged with a qty-weighted average cost;
//   * rows with unparseable qty/mark were silently treated as flat —
//     they now produce a warning and are excluded from sizing maths
//     rather than masquerading as zero exposure;
//   * positions in symbols this bot does not trade (a manual trade, a
//     leftover from another strategy, a venue-side corporate action)
//     were invisible to the gross cap — their gross fraction is now
//     returned so the basket scaler can leave room for them.
function reconcilePositions(items, equity) {
  const known = new Set(ASSETS.map((a) => a.symbol));
  const positions = new Map();
  const warnings = [];
  let unknownGrossFrac = 0;
  for (const p of Array.isArray(items) ? items : []) {
    const symbol = String(p?.symbol ?? '');
    const qty = Number(p?.qty);
    if (!symbol || !Number.isFinite(qty)) {
      warnings.push(`ignoring position row with unusable symbol/qty: ${JSON.stringify(p).slice(0, 160)}`);
      continue;
    }
    if (qty === 0) continue;
    const mark = finiteOr(p?.mark_price, 0);
    if (!known.has(symbol)) {
      const frac = mark > 0 && equity > 0 ? Math.abs(qty * mark) / equity : 0;
      unknownGrossFrac += frac;
      warnings.push(`position in untraded symbol ${symbol}: qty=${qty} mark=${mark} gross=${(frac * 100).toFixed(2)}% of equity (counts against gross cap)`);
      continue;
    }
    const avgCost = Math.max(0, finiteOr(p?.avg_cost, 0));
    const prev = positions.get(symbol);
    if (!prev) {
      positions.set(symbol, { qty, qtyText: String(p.qty), avgCost, mark });
      continue;
    }
    // Merge duplicate rows. Weighted average cost only makes sense for
    // same-sign rows; opposite signs net the qty and keep the larger
    // side's cost basis, which is the conservative choice for the
    // stop-loss that reads avgCost.
    const mergedQty = prev.qty + qty;
    let mergedCost = prev.avgCost;
    if (Math.sign(prev.qty) === Math.sign(qty) && mergedQty !== 0) {
      mergedCost = (Math.abs(prev.qty) * prev.avgCost + Math.abs(qty) * avgCost)
        / (Math.abs(prev.qty) + Math.abs(qty));
    } else if (Math.abs(qty) > Math.abs(prev.qty)) {
      mergedCost = avgCost;
    }
    warnings.push(`duplicate position rows for ${symbol}: ${prev.qty} + ${qty} merged to ${mergedQty}`);
    positions.set(symbol, {
      qty: mergedQty,
      // qtyText is used verbatim for flatten orders; after a merge the
      // venue's own text no longer describes the total, so rebuild it
      // from the merged number with enough precision for any increment.
      qtyText: String(Number(mergedQty.toFixed(10))),
      avgCost: mergedCost,
      mark: mark > 0 ? mark : prev.mark,
    });
  }
  return { positions, unknownGrossFrac, warnings };
}

// Intraday kill-switch. The anchor is the first equity observed on each
// UTC day, persisted in state so a restart mid-day cannot reset the
// day's loss budget. Returns a posture cap (1 = no restriction) and the
// anchor to persist; flattening is expressed as cap 0. This only ever
// tightens the posture computed from drawdown/endgame — see the
// DAY_LOSS_* constants for why the thresholds sit where they do.
function intradayGuard(dayAnchor, equity, nowMs) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (!dayAnchor || dayAnchor.day !== day || !(dayAnchor.equity > 0)) {
    return {
      postureCap: 1, dayLoss: 0, anchor: { day, equity },
      why: `new UTC day ${day}: intraday anchor set at equity ${equity.toFixed(2)}`,
    };
  }
  const dayLoss = 1 - equity / dayAnchor.equity;
  if (dayLoss >= DAY_LOSS_FLATTEN) {
    return {
      postureCap: 0, dayLoss, anchor: dayAnchor,
      why: `intraday loss ${(dayLoss * 100).toFixed(2)}% >= ${(DAY_LOSS_FLATTEN * 100).toFixed(1)}% from day anchor: flatten for the rest of the UTC day`,
    };
  }
  if (dayLoss >= DAY_LOSS_HALVE) {
    return {
      postureCap: 0.5, dayLoss, anchor: dayAnchor,
      why: `intraday loss ${(dayLoss * 100).toFixed(2)}% >= ${(DAY_LOSS_HALVE * 100).toFixed(1)}% from day anchor: half size`,
    };
  }
  return { postureCap: 1, dayLoss, anchor: dayAnchor, why: 'intraday guard clear' };
}

// Endgame + drawdown posture ladder. Flattening (posture 0) always wins.
// The endgame steps are deliberately finer than a 60/35/15 cliff: with a
// 10%-of-equity tranche cap, a coarse ladder forces several runs of
// maximum-size selling into the thinnest hours, while small steps let
// each 3-hour run trim a little and re-read the book. Every step is at
// or below the previous ladder's posture at the same hours-left, so
// this smoothing never carries more late-window risk than before.
function postureFor(hoursLeft, drawdown, pauseUntil, now) {
  if (hoursLeft <= 0) return [0, 'past deadline: flat'];
  if (hoursLeft <= 4) return [0, 'final 4h: flatten'];
  if (now < pauseUntil) return [0, 'drawdown pause active'];
  if (drawdown >= DD_FLATTEN) return [0, `drawdown ${(drawdown * 100).toFixed(2)}% >= 4.5%: flatten + 18h pause`];
  let posture = 1;
  let why = 'normal';
  if (hoursLeft <= 5) { posture = 0.07; why = 'last 5h: 7% posture'; }
  else if (hoursLeft <= 7) { posture = 0.15; why = 'last 7h: 15% posture'; }
  else if (hoursLeft <= 10) { posture = 0.25; why = 'last 10h: 25% posture'; }
  else if (hoursLeft <= 16) { posture = 0.35; why = 'last 16h: 35% posture'; }
  else if (hoursLeft <= 20) { posture = 0.45; why = 'last 20h: 45% posture'; }
  else if (hoursLeft <= 30) { posture = 0.6; why = 'last 30h: 60% posture'; }
  else if (hoursLeft <= 48) { posture = 0.8; why = 'last 48h: 80% posture'; }
  if (drawdown >= DD_HALVE) { posture *= 0.5; why += `; drawdown ${(drawdown * 100).toFixed(2)}%: half size`; }
  return [posture, why];
}

// --- main evaluation --------------------------------------------------------
async function run() {
  const apiKey = loadApiKey();
  const commit8 = loadCommit8();
  const state = loadState();
  const now = Date.now();
  const hoursLeft = (DEADLINE_MS - now) / 3600_000;

  const [account, posList, qtyIncrements] = await Promise.all([
    apiJson(apiKey, '/v1/account'),
    apiJson(apiKey, '/v1/positions'),
    fetchQtyIncrements(apiKey),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  const { positions, unknownGrossFrac, warnings: positionWarnings } =
    reconcilePositions(posList.items || [], equity);
  for (const warning of positionWarnings) console.warn(`reconcile: ${warning}`);

  const [basePosture, basePostureWhy] = postureFor(hoursLeft, drawdown, state.pauseUntil || 0, now);
  if (basePosture === 0 && drawdown >= DD_FLATTEN && hoursLeft > 4) {
    state.pauseUntil = now + 18 * 3600_000;
  }
  // Intraday kill-switch caps (never raises) the drawdown/endgame
  // posture. When it forces flat, that reason is what the per-asset
  // plans report, so a flatten is never misattributed to the signal.
  const intraday = intradayGuard(state.dayAnchor, equity, now);
  state.dayAnchor = intraday.anchor;
  const posture = Math.min(basePosture, intraday.postureCap);
  const postureWhy = intraday.postureCap < basePosture
    ? `${intraday.why} (base posture ${basePosture}: ${basePostureWhy})`
    : basePostureWhy;
  if (intraday.postureCap < 1) console.warn(`intraday guard: ${intraday.why}`);

  const raceHoursTotal = (DEADLINE_MS - RACE_START_MS) / 3600_000;
  const elapsedFrac = clamp(1 - hoursLeft / raceHoursTotal, 0, 1);
  // Pace loosening only after ~13h: at race start ordersSent=0 is trivially
  // "behind" any positive pace line, and loosening the deadzone then would
  // let the weakest first signal in the book at full tranche size.
  // Pace loosening also stands down whenever a guard has already cut
  // posture: chasing the fills gate with weaker signals on a day the
  // kill-switch is trying to protect would defeat the guard.
  const behindPace = elapsedFrac > 0.08 && posture > 0.5
    && state.ordersSent < MIN_ORDERS_TARGET * elapsedFrac && hoursLeft > 6;
  const minDelta = behindPace ? MIN_DELTA_FRAC * 0.5 : MIN_DELTA_FRAC;
  const deadzone = behindPace ? SIGNAL_DEADZONE * 0.6 : SIGNAL_DEADZONE;

  console.log(`[${nowIso()}] equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% hoursLeft=${hoursLeft.toFixed(1)} posture=${posture} (${postureWhy}) ordersSent=${state.ordersSent} behindPace=${behindPace} dry=${DRY_RUN}`);

  let shared = { mids: {}, funding: {} };
  try {
    shared = await fetchShared();
  } catch (err) {
    console.warn(`shared market snapshot failed (${err.message}); candle closes only`);
  }
  const plans = [];
  // Emergency flatten plan: when posture says flat but market data is
  // unusable, the position must still be closed — flattening orders use
  // the venue's own quantity verbatim and need no signal, only a side.
  // Price falls back to the venue mark, then to avg cost, then to 1:
  // at that point the fraction is approximate, but the order quantity
  // (the thing that actually closes the exposure) is exact.
  const emergencyFlatten = (asset, pos, reason) => {
    if (pos.qty === 0) return;
    const price = pos.mark > 0 ? pos.mark : (pos.avgCost > 0 ? pos.avgCost : 1);
    const currentFrac = (pos.qty * price) / equity;
    plans.push({
      asset, pos, price, sig: null, currentFrac, targetFrac: 0,
      why: `emergency flatten (${reason}); posture=${posture} (${postureWhy})`,
    });
    console.warn(`${asset.coin}: emergency flatten queued (${reason}), qty=${pos.qtyText}`);
  };
  for (const asset of ASSETS) {
    const pos = positions.get(asset.symbol) || { qty: 0, qtyText: '0', avgCost: 0, mark: 0 };
    let market;
    try {
      market = await fetchMarket(asset, shared);
    } catch (err) {
      console.warn(`${asset.coin}: market data failed (${err.message})`);
      if (posture === 0) emergencyFlatten(asset, pos, 'market data failed');
      else console.warn(`${asset.coin}: holding existing position, no new risk on missing data`);
      continue;
    }
    const price = market.mid || pos.mark;
    if (!price || !Number.isFinite(price)) {
      console.warn(`${asset.coin}: no usable price`);
      if (posture === 0) emergencyFlatten(asset, pos, 'no usable price');
      continue;
    }
    const lastClose = market.closes.at(-1);
    if (lastClose && Math.abs(price / lastClose - 1) > 0.03) {
      // Mid and last close disagreeing by >3% means one of the feeds is
      // wrong; sizing off either is guessing. Same rule as missing
      // data: no new risk, but a mandated flatten still goes through.
      console.warn(`${asset.coin}: mid ${price} vs last close ${lastClose} diverge >3%`);
      if (posture === 0) emergencyFlatten(asset, pos, 'mid/close divergence');
      else console.warn(`${asset.coin}: holding, feeds disagree`);
      continue;
    }
    const sig = signalScore(market.closes);
    const currentFrac = (pos.qty * price) / equity;
    let targetFrac;
    let why;
    const adverse = pos.qty !== 0 && pos.avgCost > 0
      ? (price / pos.avgCost - 1) * Math.sign(pos.qty)
      : 0;
    if (posture === 0) {
      targetFrac = 0; why = postureWhy;
    } else if (pos.qty !== 0 && adverse <= STOP_LOSS) {
      targetFrac = 0; why = `stop-loss: adverse ${(adverse * 100).toFixed(2)}% from avg cost`;
      state.cooldowns[asset.coin] = now + 12 * 3600_000;
    } else if (now < (state.cooldowns[asset.coin] || 0)) {
      targetFrac = 0;
      why = 'cooldown after stop-loss: stay flat';
    } else if (Math.abs(sig.score) < deadzone) {
      targetFrac = currentFrac * 0.5;
      why = `deadzone |score|=${Math.abs(sig.score).toFixed(2)}`;
    } else {
      const conviction = clamp((Math.abs(sig.score) - deadzone) / (1 - deadzone), 0, 1);
      const volScale = clamp(0.0035 / Math.max(sig.volHourly, 0.0012), 0.45, 1.15);
      const brake = stretchBrake(sig.score, sig.stretch);
      targetFrac = Math.sign(sig.score) * asset.maxFrac * (0.35 + 0.65 * conviction)
        * volScale * fundingTilt(sig.score, market.funding) * brake * posture;
      why = `score=${sig.score.toFixed(2)} conviction=${conviction.toFixed(2)} volScale=${volScale.toFixed(2)} brake=${brake.toFixed(2)} funding=${(market.funding * 100).toFixed(4)}%/h`;
      if (pos.qty !== 0 && adverse >= TAKE_PROFIT && Math.sign(targetFrac) === Math.sign(pos.qty)) {
        targetFrac = currentFrac * 0.5;
        why += `; take-profit trim (+${(adverse * 100).toFixed(2)}%)`;
      }
    }
    // Stale candles: the signal may be describing a market that no
    // longer exists, so the only permitted moves are toward flat.
    // Concretely the target is capped at half the current exposure in
    // the current direction (zero when flat): a stale series can trim
    // or exit, it can never open, enlarge, or flip a position. A
    // mandated flatten (posture 0) and a stop-loss already target 0
    // and pass through untouched.
    if (market.freshness?.stale && targetFrac !== 0) {
      const shrinkCap = currentFrac * 0.5;
      const capped = Math.sign(targetFrac) === Math.sign(currentFrac)
        ? Math.sign(currentFrac) * Math.min(Math.abs(targetFrac), Math.abs(shrinkCap))
        : 0;
      if (capped !== targetFrac) {
        why += `; stale candles (${market.freshness.reason}): target capped to shrink-only`;
        targetFrac = capped;
      }
    }
    // Last line of defence before the basket scaler: a non-finite
    // target becomes "decay to half", never an order.
    if (!Number.isFinite(targetFrac)) {
      console.warn(`${asset.coin}: non-finite target fraction; decaying toward flat instead`);
      targetFrac = Number.isFinite(currentFrac) ? currentFrac * 0.5 : 0;
      why += '; non-finite target sanitised';
    }
    targetFrac = clamp(targetFrac, -asset.maxFrac, asset.maxFrac);
    plans.push({ asset, pos, price, sig, currentFrac, targetFrac, why });
    console.log(`${asset.coin} price=${price} pos=${pos.qty} cur=${(currentFrac * 100).toFixed(2)}% target=${(targetFrac * 100).toFixed(2)}% ${sig.detail} :: ${why}`);
  }

  // Basket caps, with the crowded-book net cap when every live signal
  // points the same way.
  const signs = plans.map((p) => Math.sign(p.targetFrac)).filter((s) => s !== 0);
  const crowded = signs.length >= 4 && signs.every((s) => s === signs[0]);
  const netCap = crowded ? NET_CAP_CROWDED : NET_CAP;
  const gross = plans.reduce((a, p) => a + Math.abs(p.targetFrac), 0);
  const net = plans.reduce((a, p) => a + p.targetFrac, 0);
  // Exposure this bot does not trade still spends the gross budget:
  // the traded basket only gets whatever room the unknown position
  // leaves. If unknown exposure alone exceeds the cap, every target
  // scales to zero — the correct response to discovering the book is
  // already bigger than the risk budget allows.
  const grossBudget = Math.max(0, GROSS_CAP - unknownGrossFrac);
  let scale = 1;
  if (gross > grossBudget) scale = Math.min(scale, gross > 0 ? grossBudget / gross : 1);
  if (Math.abs(net) > netCap) scale = Math.min(scale, netCap / Math.abs(net));
  if (scale < 1) {
    for (const p of plans) p.targetFrac *= scale;
    console.log(`basket caps: gross=${(gross * 100).toFixed(1)}% unknownGross=${(unknownGrossFrac * 100).toFixed(1)}% budget=${(grossBudget * 100).toFixed(1)}% net=${(net * 100).toFixed(1)}% netCap=${(netCap * 100).toFixed(0)}%${crowded ? ' (crowded)' : ''} -> scale ${scale.toFixed(3)}`);
  }

  // Execution order: risk-reducing orders first (flattens, then trims
  // toward flat), then risk-adding orders largest-first. If the run
  // dies halfway — network, venue refusal, coordinator timeout — the
  // book it leaves behind is the safer half of the plan, not a random
  // prefix of it. The turnover budget is spent in this same order, so
  // when it binds, the orders it defers are the smallest new bets.
  const isReducing = (p) => p.pos.qty !== 0
    && Math.abs(p.targetFrac) < Math.abs(p.currentFrac)
    && Math.sign(p.targetFrac) !== -Math.sign(p.currentFrac);
  plans.sort((a, b) => {
    const rank = (p) => (p.targetFrac === 0 && p.pos.qty !== 0 ? 0 : isReducing(p) ? 1 : 2);
    return rank(a) - rank(b)
      || Math.abs(b.targetFrac - b.currentFrac) - Math.abs(a.targetFrac - a.currentFrac);
  });
  let turnoverLeft = TURNOVER_CAP;

  const sent = [];
  for (const plan of plans) {
    const { asset, pos, price } = plan;
    let deltaFrac = plan.targetFrac - plan.currentFrac;
    const flattening = plan.targetFrac === 0 && pos.qty !== 0;
    if (!flattening) deltaFrac = clamp(deltaFrac, -TRANCHE_CAP, TRANCHE_CAP);
    // Turnover budget: risk-adding (or flipping) orders spend from a
    // shared per-run budget and shrink to whatever remains; flattening
    // and trims toward flat are exempt, because rationing exits to
    // preserve budget for entries would be exactly backwards.
    const reducing = flattening || isReducing(plan);
    if (!reducing && Math.abs(deltaFrac) > turnoverLeft) {
      if (turnoverLeft < minDelta) {
        console.log(`${asset.coin}: per-run turnover budget exhausted (${(TURNOVER_CAP * 100).toFixed(0)}% equity); deferring new risk to a later run`);
        continue;
      }
      console.log(`${asset.coin}: delta ${(deltaFrac * 100).toFixed(2)}% shrunk to remaining turnover budget ${(turnoverLeft * 100).toFixed(2)}%`);
      deltaFrac = Math.sign(deltaFrac) * turnoverLeft;
    }
    if (Math.abs(deltaFrac) < minDelta && !flattening) {
      console.log(`${asset.coin}: delta ${(deltaFrac * 100).toFixed(2)}% below min ${(minDelta * 100).toFixed(2)}%; hold`);
      continue;
    }
    const deltaNotional = deltaFrac * equity;
    if (!flattening && Math.abs(deltaNotional) < MIN_NOTIONAL_USD) {
      console.log(`${asset.coin}: delta $${Math.abs(deltaNotional).toFixed(0)} below $${MIN_NOTIONAL_USD} dust floor; hold`);
      continue;
    }
    const side = deltaNotional > 0 ? 'buy' : 'sell';
    const inc = qtyIncrements.get(asset.symbol)
      || { increment: asset.qtyIncrement, source: 'fallback', blocked: false, minQty: null, maxQty: null };
    if (inc.blocked && !flattening) {
      console.warn(`${asset.coin}: venue reports instrument not tradable; skipping non-flatten order`);
      continue;
    }
    let qtyText;
    if (flattening) {
      qtyText = pos.qtyText.replace(/^-/, '');
      if (!(Number(qtyText) > 0)) { console.log(`${asset.coin}: flatten qty ${qtyText} not positive; hold`); continue; }
    } else {
      const rawQty = Math.abs(deltaNotional) / price;
      const floored = floorQtyToIncrement(rawQty, inc.increment);
      if (!floored) {
        console.log(`${asset.coin}: raw qty ${rawQty} floors to zero at qty_increment ${inc.increment} (${inc.source}); skip order`);
        continue;
      }
      const flooredNotional = floored.qty * price;
      if (flooredNotional > Math.abs(deltaNotional) + 0.01) {
        console.log(`${asset.coin}: floored notional $${flooredNotional.toFixed(2)} exceeds planned $${Math.abs(deltaNotional).toFixed(2)}; skip order`);
        continue;
      }
      if (flooredNotional < MIN_NOTIONAL_USD) {
        console.log(`${asset.coin}: floored notional $${flooredNotional.toFixed(2)} below $${MIN_NOTIONAL_USD} dust floor; hold`);
        continue;
      }
      // Venue min/max qty, when reported. Below min_qty the order is
      // skipped, never bumped up to the minimum — rounding an order
      // larger than the risk maths asked for is how dust floors turn
      // into unintended positions. Above max_qty the quantity is
      // floored down to the cap (again, only ever smaller).
      let finalQty = floored;
      if (inc.maxQty !== null && inc.maxQty !== undefined && finalQty.qty > inc.maxQty) {
        const capped = floorQtyToIncrement(inc.maxQty, inc.increment);
        if (!capped) {
          console.log(`${asset.coin}: max_qty ${inc.maxQty} floors to zero at increment ${inc.increment}; skip order`);
          continue;
        }
        console.log(`${asset.coin}: qty ${finalQty.qtyText} capped to venue max_qty ${inc.maxQty} -> ${capped.qtyText}`);
        finalQty = capped;
      }
      if (inc.minQty !== null && inc.minQty !== undefined && finalQty.qty < inc.minQty) {
        console.log(`${asset.coin}: qty ${finalQty.qtyText} below venue min_qty ${inc.minQty}; skip rather than round up`);
        continue;
      }
      qtyText = finalQty.qtyText;
    }

    state.counter += 1;
    const clientOrderId = `mf1.${commit8}.${state.counter}`;
    const order = {
      client_order_id: clientOrderId,
      symbol: asset.symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };
    saveState(state); // persist counter BEFORE sending: reuse is unforgivable
    // Spend turnover budget on attempt, not on success: a refused order
    // still consumed a decision slot this run, and retrying the same
    // size elsewhere in the basket would quietly defeat the cap.
    if (!reducing) turnoverLeft = Math.max(0, turnoverLeft - Math.abs(deltaFrac));
    if (DRY_RUN) {
      console.log(`DRY ${side} ${qtyText} ${asset.symbol} (~$${Math.abs(deltaNotional).toFixed(0)}) step=${inc.increment}(${inc.source}) id=${clientOrderId}`);
      sent.push({ ...order, dry: true });
      continue;
    }
    try {
      const accepted = await apiJson(apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      state.ordersSent += 1;
      const status = accepted.order?.status ?? 'accepted';
      console.log(`SENT ${side} ${qtyText} ${asset.symbol} (~$${Math.abs(deltaNotional).toFixed(0)}) step=${inc.increment}(${inc.source}) id=${clientOrderId} status=${status} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''}`);
      sent.push({ ...order, status });
    } catch (err) {
      console.error(`${asset.coin}: order refused: ${err.message}`);
      logEvent('order_refused', {
        coin: asset.coin, symbol: asset.symbol, side, qty: qtyText,
        clientOrderId, error: String(err.message).slice(0, 200),
      });
      sent.push({ ...order, error: String(err.message).slice(0, 200) });
    }
    saveState(state);
  }

  state.runs.push({
    at: nowIso(), equity, drawdown, posture, orders: sent.length, dry: DRY_RUN,
    dayLoss: intraday.dayLoss, unknownGrossFrac,
  });
  saveState(state);
  console.log(`done: ${sent.length} order(s) ${DRY_RUN ? 'planned (dry)' : 'sent'}, counter=${state.counter}, ordersSent=${state.ordersSent}`);
  logEvent('run_complete', {
    equity: Number(equity.toFixed(2)),
    drawdownPct: Number((drawdown * 100).toFixed(3)),
    dayLossPct: Number((intraday.dayLoss * 100).toFixed(3)),
    hoursLeft: Number(hoursLeft.toFixed(2)),
    posture, postureWhy,
    unknownGrossPct: Number((unknownGrossFrac * 100).toFixed(3)),
    turnoverLeftPct: Number((turnoverLeft * 100).toFixed(3)),
    ordersPlannedOrSent: sent.length,
    counter: state.counter,
    ordersSent: state.ordersSent,
    plans: plans.map((p) => ({
      coin: p.asset.coin,
      currentPct: Number((p.currentFrac * 100).toFixed(3)),
      targetPct: Number((p.targetFrac * 100).toFixed(3)),
    })),
  });
  return { equity, sent };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run().catch((err) => { console.error(err.message); process.exit(1); });
}

export {
  signalScore, fundingTilt, stretchBrake, floorQtyToIncrement, postureFor,
  candleFreshness, validateInstrument, reconcilePositions, intradayGuard,
};
