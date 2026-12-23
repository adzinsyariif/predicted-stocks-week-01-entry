// Steady Harbor Equities — live bot for predicted-stocks-week-01.
//
// Objective: annualized MPPM(gamma=10) over five NYSE daily splits.
// Gamma 10 punishes variance hard, so this bot trades for a small,
// steady positive drift rather than a lottery ticket:
//
//   * Long-only diversified basket of liquid names (SPY/QQQ core,
//     AAPL/MSFT/NVDA satellites), fixed target weights.
//   * Gross exposure vol-targeted between 10% and 25% of equity from
//     SPY 5-minute realised volatility (calm tape -> more gross,
//     jumpy tape -> less). A participation floor keeps some exposure
//     on neutral days; a crash gate (SPY down hard on the day or
//     below its session trend) takes the book to cash.
//   * Per-symbol trend trim: a name trading well below its trailing
//     mean gets half weight until it recovers.
//   * Asymmetric daily locks, persisted across restarts:
//       day PnL >= +0.12% of equity  -> flatten, lock flat for the day
//       day PnL <= -0.45% of equity  -> flatten, lock flat for the day
//       trailing: give back > 0.18% from the day's equity peak after
//                 being up >= +0.08%  -> flatten, lock flat
//     Locking a green day banks a positive split; cutting a red day
//     caps the split that variance penalty feeds on. A locked day
//     never re-enters, even after a VM restart.
//   * Final session (2026-12-30): flatten into the close so the last
//     split is realised cash, not a mark.
//   * Only trades inside regular NYSE hours on the five race
//     sessions (Dec 23, 24 early close, 28, 29, 30). Positions are
//     reconciled from GET /v1/positions every tick, so restarts
//     resume the real book instead of doubling it.
//   * Orders are market tranches (adaptive size: halved and retried
//     under a fresh id if the venue answers volume_cap), every one
//     tagged mf1.<COMMIT8>.<n> with n persisted BEFORE sending, so a
//     crash can never reuse a client_order_id.
//
// Prices: predicted.gg serves no quotes, so signals use Yahoo Finance
// 5-minute chart bars (public, no key). A symbol whose bars fail to
// load is skipped that tick; the venue mark price is the fallback for
// valuing an existing position.
//
// Usage:
//   COMMIT8=<8 hex of submitted commit> AGENT_FILE=/path/agent.json \
//     node node/bot.mjs [--once]
//   DRY_RUN=1 ... node node/bot.mjs --once   (plan only, sends nothing)
// Env: AGENT_FILE (agent.json outside the repo; or CT_API_KEY),
//      PREDICTED_API_URL, STATE_FILE, POLL_SEC (default 180),
//      plus the strategy knobs in PARAMS below.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BASKET = [
  { symbol: 'SPY', weight: 0.30 },
  { symbol: 'QQQ', weight: 0.25 },
  { symbol: 'AAPL', weight: 0.15 },
  { symbol: 'MSFT', weight: 0.15 },
  { symbol: 'NVDA', weight: 0.15 },
];
// Race sessions in America/New_York; value = close minute-of-day ET.
const SESSIONS = {
  '2026-12-23': 16 * 60,
  '2026-12-24': 13 * 60, // early close
  '2026-12-28': 16 * 60,
  '2026-12-29': 16 * 60,
  '2026-12-30': 16 * 60,
};
const OPEN_MIN = 9 * 60 + 30;
const FINAL_DAY = '2026-12-30';

const envNum = (name, fallback) => {
  const raw = process.env[name];
  const n = Number(raw);
  return raw !== undefined && Number.isFinite(n) ? n : fallback;
};
const PARAMS = {
  grossCenter: envNum('GROSS_CENTER_FRAC', 0.20),
  grossMin: envNum('GROSS_MIN_FRAC', 0.10),
  grossMax: envNum('GROSS_MAX_FRAC', 0.25),
  floorGross: envNum('FLOOR_GROSS_FRAC', 0.08),
  refSigma5m: envNum('REF_SIGMA5M', 0.0007), // SPY 5m vol reference (typical calm tape)
  profitLock: envNum('PROFIT_LOCK_FRAC', 0.0012),
  lossLimit: envNum('LOSS_LIMIT_FRAC', 0.0045),
  trailArm: envNum('TRAIL_ARM_FRAC', 0.0008),
  trailGiveBack: envNum('TRAIL_GIVEBACK_FRAC', 0.0018),
  trancheUsd: envNum('TRANCHE_USD', 1000),
  maxTranchesPerTick: Math.max(1, Math.round(envNum('MAX_TRANCHES_PER_TICK', 40))),
  materialFrac: envNum('MATERIAL_FRAC', 0.004),
  minOrderUsd: envNum('MIN_ORDER_USD', 25),
};
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.argv.includes('--once') || process.env.ONCE === '1';
const POLL_SEC = Math.max(30, envNum('POLL_SEC', 180));
const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function loadApiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY.trim();
  const file = process.env.AGENT_FILE;
  if (!file) throw new Error('set AGENT_FILE (path to agent.json outside repo) or CT_API_KEY');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const key = doc.api_key || doc.apiKey;
  if (!key) throw new Error(`no api_key in ${file}`);
  return key;
}
const API_KEY = DRY_RUN && !process.env.AGENT_FILE && !process.env.CT_API_KEY ? '' : loadApiKey();
const COMMIT8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').toLowerCase();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('COMMIT8 must be 8 hex chars of the submitted commit');

const STATE_FILE = process.env.STATE_FILE
  || (process.env.AGENT_FILE ? join(dirname(process.env.AGENT_FILE), 'steady-harbor-state.json') : join(process.cwd(), 'steady-harbor-state.json'));
function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: 0, days: {}, trancheUsd: PARAMS.trancheUsd, fills: 0 };
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function api(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 steady-harbor-bot',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// --- New York session clock -------------------------------------------------
function nyNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minute = Number(get('hour')) * 60 + Number(get('minute'));
  return { date, minute };
}
function sessionState(now = new Date()) {
  const { date, minute } = nyNow(now);
  const close = SESSIONS[date];
  if (close === undefined) return { date, minute, open: false, reason: 'not a race session day' };
  if (minute < OPEN_MIN) return { date, minute, open: false, reason: 'before open' };
  if (minute >= close) return { date, minute, open: false, reason: 'after close' };
  return { date, minute, open: true, close, minsToClose: close - minute };
}

// --- External prices (Yahoo 5m bars) ---------------------------------------
async function fetchBars(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=5d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`yahoo ${symbol} HTTP ${res.status}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((c) => Number.isFinite(c) && c > 0);
  const price = Number(result?.meta?.regularMarketPrice) || closes[closes.length - 1];
  if (!price || closes.length < 20) throw new Error(`yahoo ${symbol}: thin data`);
  return { price, closes };
}
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}
function analyse({ price, closes }) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 78); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const sigma5m = stdev(rets);
  const trailing = closes.slice(-78);
  const mean = trailing.reduce((a, b) => a + b, 0) / trailing.length;
  const trend = price / mean - 1; // vs trailing ~1 session mean
  const dayRef = closes[Math.max(0, closes.length - 79)] || closes[0];
  const dayRet = price / dayRef - 1;
  return { price, sigma5m, trend, dayRet };
}

// --- Order placement ---------------------------------------------------------
async function placeOrder({ symbol, side, notionalUsd, qty }) {
  let size = notionalUsd;
  for (let attempt = 0; attempt < 6; attempt++) {
    state.seq += 1;
    saveState(); // persist counter BEFORE sending: ids are never reused
    const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'stock',
      side,
      type: 'market',
      time_in_force: 'day',
    };
    if (side === 'buy') body.notional = size.toFixed(2);
    else body.qty = qty.toFixed(6);
    if (DRY_RUN) {
      log(`DRY ${side} ${symbol} ${side === 'buy' ? '$' + body.notional : body.qty + ' sh'} id=${clientOrderId}`);
      return { dry: true, filled: false };
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      const status = accepted?.order?.status || 'accepted';
      const filled = status === 'filled' || status === 'partially_filled';
      if (filled) { state.fills += 1; saveState(); }
      log(`${side} ${symbol} ${side === 'buy' ? '$' + body.notional : body.qty + ' sh'} id=${clientOrderId} status=${status}`);
      return { filled, status };
    } catch (err) {
      const msg = JSON.stringify(err.body || err.message);
      if (/volume_cap|too large|exceeds/i.test(msg) && side === 'buy' && size / 2 >= PARAMS.minOrderUsd) {
        size /= 2;
        state.trancheUsd = Math.min(state.trancheUsd || PARAMS.trancheUsd, size);
        saveState();
        log(`volume cap on ${symbol}; halving tranche to $${size.toFixed(2)}`);
        continue;
      }
      log(`order failed ${side} ${symbol} id=${clientOrderId}: ${err.message}`);
      return { filled: false, error: err.message };
    }
  }
  return { filled: false, error: 'tranche halving exhausted' };
}

// Move one symbol toward a target notional using tranches. Returns $ moved.
async function moveToward(symbol, currentUsd, targetUsd, price, budget) {
  let delta = targetUsd - currentUsd;
  let moved = 0;
  while (Math.abs(delta) >= PARAMS.minOrderUsd && budget.tranches > 0) {
    budget.tranches -= 1;
    if (delta > 0) {
      const size = Math.min(delta, state.trancheUsd || PARAMS.trancheUsd);
      const r = await placeOrder({ symbol, side: 'buy', notionalUsd: size });
      if (r.error) break;
      moved += size; delta -= size;
    } else {
      const sellUsd = Math.min(-delta, (state.trancheUsd || PARAMS.trancheUsd) * 4);
      const sellQty = Math.min(currentUsd / price, sellUsd / price);
      if (!(sellQty > 0)) break;
      const r = await placeOrder({ symbol, side: 'sell', qty: sellQty });
      if (r.error) break;
      moved -= sellQty * price; delta += sellQty * price;
    }
    await sleep(120);
  }
  return moved;
}

// --- One strategy tick -------------------------------------------------------
async function tick() {
  const sess = sessionState();
  if (!sess.open && process.env.FORCE_TICK !== '1') {
    // Never place stock orders outside regular hours (venue 422s them
    // anyway); FORCE_TICK=1 exists only for DRY_RUN plan checks.
    log(`market closed (${sess.date} ET, ${sess.reason}); idle, no orders`);
    return;
  }
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('bad equity reading');
  const positions = new Map();
  for (const p of posDoc.items || posDoc.positions || []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty || 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }

  const day = state.days[sess.date] || (state.days[sess.date] = {
    startEquity: equity, peakEquity: equity, locked: false, lockReason: null,
  });
  day.peakEquity = Math.max(day.peakEquity, equity);
  const dayPnlFrac = (equity - day.startEquity) / day.startEquity;
  const giveBackFrac = (day.peakEquity - equity) / day.startEquity;
  const peakPnlFrac = (day.peakEquity - day.startEquity) / day.startEquity;
  saveState();

  // Prices/signals per symbol (skip failures, fall back to venue mark).
  const signals = new Map();
  for (const { symbol } of BASKET) {
    try {
      signals.set(symbol, analyse(await fetchBars(symbol)));
    } catch (err) {
      const mark = positions.get(symbol)?.mark;
      log(`price feed failed ${symbol}: ${err.message}${mark ? `; using venue mark ${mark}` : ''}`);
      if (mark) signals.set(symbol, { price: mark, sigma5m: PARAMS.refSigma5m, trend: 0, dayRet: 0 });
    }
  }
  const spy = signals.get('SPY');
  const grossNow = BASKET.reduce((sum, { symbol }) => {
    const pos = positions.get(symbol);
    const px = signals.get(symbol)?.price || pos?.mark || 0;
    return sum + Math.abs((pos?.qty || 0) * px);
  }, 0);

  // Decide target gross.
  let targetGrossFrac;
  let mode;
  const finalFlatten = sess.date === FINAL_DAY && sess.minsToClose <= 15;
  if (day.locked) { targetGrossFrac = 0; mode = `locked (${day.lockReason})`; }
  else if (finalFlatten) { targetGrossFrac = 0; mode = 'final-day flatten'; }
  else if (dayPnlFrac >= PARAMS.profitLock) {
    day.locked = true; day.lockReason = `profit lock ${(dayPnlFrac * 100).toFixed(3)}%`;
    targetGrossFrac = 0; mode = day.lockReason;
  } else if (dayPnlFrac <= -PARAMS.lossLimit) {
    day.locked = true; day.lockReason = `loss cut ${(dayPnlFrac * 100).toFixed(3)}%`;
    targetGrossFrac = 0; mode = day.lockReason;
  } else if (peakPnlFrac >= PARAMS.trailArm && giveBackFrac >= PARAMS.trailGiveBack) {
    day.locked = true; day.lockReason = `trailing stop peak ${(peakPnlFrac * 100).toFixed(3)}%`;
    targetGrossFrac = 0; mode = day.lockReason;
  } else if (spy && (spy.dayRet <= -0.015 || spy.trend <= -0.008)) {
    targetGrossFrac = 0; mode = `crash gate SPY day ${(spy.dayRet * 100).toFixed(2)}% trend ${(spy.trend * 100).toFixed(2)}%`;
  } else {
    const sigma = spy?.sigma5m > 0 ? spy.sigma5m : PARAMS.refSigma5m;
    targetGrossFrac = clamp(PARAMS.grossCenter * (PARAMS.refSigma5m / sigma), PARAMS.grossMin, PARAMS.grossMax);
    if (spy && spy.trend < -0.002) targetGrossFrac = Math.max(PARAMS.floorGross, targetGrossFrac * 0.5);
    mode = `vol-target sigma5m=${(sigma * 100).toFixed(3)}%`;
  }
  saveState();

  log(`tick ${sess.date} ET equity=$${equity.toFixed(2)} dayPnL=${(dayPnlFrac * 100).toFixed(3)}% gross=$${grossNow.toFixed(0)} targetGross=${(targetGrossFrac * 100).toFixed(1)}% mode=${mode} fills=${state.fills} seq=${state.seq}`);

  const budget = { tranches: PARAMS.maxTranchesPerTick };
  for (const { symbol, weight } of BASKET) {
    const sig = signals.get(symbol);
    if (!sig) continue;
    const pos = positions.get(symbol) || { qty: 0, mark: null };
    const currentUsd = pos.qty * sig.price;
    let w = weight;
    if (targetGrossFrac > 0 && sig.trend <= -0.004) w *= 0.5; // weak name: half weight
    const targetUsd = equity * targetGrossFrac * w;
    const delta = targetUsd - currentUsd;
    if (Math.abs(delta) < Math.max(PARAMS.minOrderUsd, equity * PARAMS.materialFrac * weight)) continue;
    if (sess.open && sess.minsToClose <= 5 && delta > 0) continue; // no new risk into close
    await moveToward(symbol, currentUsd, targetUsd, sig.price, budget);
    if (budget.tranches <= 0) { log('tranche budget exhausted this tick'); break; }
  }
}

async function main() {
  log(`Steady Harbor starting commit8=${COMMIT8} dry=${DRY_RUN} state=${STATE_FILE} basket=${BASKET.map((b) => b.symbol).join(',')}`);
  for (;;) {
    try { await tick(); } catch (err) { log(`tick error: ${err.message}`); }
    if (ONCE) break;
    await sleep(POLL_SEC * 1000);
  }
}
main().catch((err) => { console.error(err.message); process.exit(1); });
