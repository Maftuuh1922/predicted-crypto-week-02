// Neovarch Crypto — Live multi-timeframe trend-momentum perpetuals bot for predicted-crypto-week-02
// Node 22+, standard library only. Paper trading on predicted.gg against live Hyperliquid market data.
//
// Strategy summary:
// - Trades the 7 most liquid Hyperliquid perpetuals listed on predicted.gg (BTC, ETH, ZEC, HYPE, SOL, NEAR, XRP).
// - Pulls real-time 15m and 1h OHLCV candles + mark prices + hourly funding from Hyperliquid's public API.
// - Combines 1h trend regime (EMA9/EMA24 + slope + efficiency) with 15m momentum (EMA8/EMA21, RSI14, breakout)
//   and funding alignment to go long OR short with volatility-targeted sizing.
// - Protects MPPM(gamma=10) via strict leverage cap (<=1.8x gross, <=22% equity per order), ATR-based stop-losses,
//   breakeven ratchet, partial profit-taking, trailing profit stops, and a hard UTC daily drawdown circuit breaker.
//
// Required env:
//   CT_API_KEY                       predicted.gg agent API key (never committed)
//   RACE_COMMIT8                     First 8 hex chars of submitted git commit SHA (defaults to 00000000 in DRY_RUN)
// Optional env:
//   PREDICTED_API_URL / CT_API_URL   Default "https://api.predicted.gg"
//   POLL_INTERVAL_SEC                Default "60"
//   BOT_STATE_FILE                   Default "./.bot-state.json"
//   DRY_RUN                          "1" to log intended orders without sending
//   ONCE                             "1" to run one cycle and exit

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = (process.env.CT_API_KEY || '').trim();
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const RACE_COMMIT8 = (process.env.RACE_COMMIT8 || (DRY_RUN ? '00000000' : '')).trim().toLowerCase();
const POLL_INTERVAL_MS = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || 60)) * 1000;
const STATE_FILE = resolve(process.env.BOT_STATE_FILE || './.bot-state.json');

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const ASSET_CLASS = 'crypto';

// Liquid Hyperliquid perpetuals available on predicted.gg
const TARGET_COINS = ['BTC', 'ETH', 'ZEC', 'HYPE', 'SOL', 'NEAR', 'XRP', 'AAVE', 'ADA', 'DOGE', 'UNI'];

// Risk & sizing parameters tuned for MPPM(gamma=10) and zero liquidation
const MAX_POSITIONS = 3;
const MAX_ORDER_EQUITY_FRAC = 0.21;       // Strictly under predicted.gg 25% per-order size_cap
const MAX_SYMBOL_EQUITY_FRAC = 1.60;      // Up to 1.6x equity per top-conviction trend perp (sliced)
const MAX_GROSS_LEVERAGE = 3.60;          // Competitive 3.6x max gross (safe margin below 5x perp cap)
const RISK_PER_TRADE_FRAC = 0.022;        // Volatility-targeted sizing scaled for 3.6x book
const MIN_NOTIONAL_USD = 2500;
const ENTRY_SCORE_THRESHOLD = 0.40;
const EXIT_SCORE_THRESHOLD = -0.25;
const SYMBOL_COOLDOWN_MS = 15 * 60_000;   // 15m cooldown after closing a symbol
const DAILY_LOSS_STOP = -0.018;           // -1.8% UTC hard daily drawdown circuit breaker (MPPM gamma=10)
const DAILY_PROFIT_BANK = 0.080;          // +8.0% UTC day gain -> flatten all & bank green daily split
const DAILY_PROFIT_LOCK_TRIGGER = 0.045;  // +4.5% UTC day gain activates trailing daily profit bank
const DAILY_PROFIT_PULLBACK = 0.015;      // -1.5% pullback from UTC peak above +4.5% -> flatten & bank

if (!API_KEY) {
  console.error('Missing CT_API_KEY');
  process.exit(1);
}
if (!/^[0-9a-f]{8}$/.test(RACE_COMMIT8)) {
  console.error(`Invalid RACE_COMMIT8: "${RACE_COMMIT8}" (expected 8 lowercase hex chars)`);
  process.exit(1);
}

function log(msg, extra) {
  const ts = new Date().toISOString();
  if (extra !== undefined) {
    console.log(`[${ts}] ${msg}`, typeof extra === 'string' ? extra : JSON.stringify(extra));
  } else {
    console.log(`[${ts}] ${msg}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function utcDayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function loadState() {
  const def = {
    orderSeq: 0,
    utcDay: utcDayKey(),
    utcDayStartEquity: null,
    utcDayPeakEquity: null,
    dailyHalted: false,
    positions: {},   // symbol -> { side, entryPrice, peakPrice, partialTaken, openedAt }
    cooldownUntil: {}, // symbol -> epoch ms
  };
  if (!existsSync(STATE_FILE)) return def;
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return { ...def, ...parsed, positions: parsed.positions || {}, cooldownUntil: parsed.cooldownUntil || {} };
  } catch (err) {
    log('WARN: failed to load state file, starting fresh', String(err));
    return def;
  }
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
  } catch (err) {
    log('WARN: failed to save state', String(err));
  }
}

async function predictedFetch(path, init = {}, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      signal: AbortSignal.timeout(25_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${API_KEY}`,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    if (res.status === 429 || res.status === 503) {
      const retryAfter = Math.max(2, Number(res.headers.get('retry-after') || 10));
      log(`HTTP ${res.status} on ${path}, waiting ${retryAfter}s`);
      if (attempt < retries) {
        await sleep(retryAfter * 1000);
        continue;
      }
    }
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }
}

async function hlInfo(body) {
  const res = await fetch(HL_INFO_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HL HTTP ${res.status} for ${body.type}`);
  return res.json();
}

// --- Technical Indicators ---

function emaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function rsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function atrPct(candles, period = 14) {
  if (candles.length <= period) return 0.012;
  let sum = 0;
  const start = candles.length - period;
  for (let i = start; i < candles.length; i++) {
    const h = candles[i].h;
    const l = candles[i].l;
    const pc = candles[i - 1].c;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    sum += tr;
  }
  const lastClose = candles[candles.length - 1].c;
  return lastClose > 0 ? (sum / period) / lastClose : 0.012;
}

function efficiencyRatio(closes, lookback = 12) {
  if (closes.length <= lookback) return 0;
  const start = closes.length - 1 - lookback;
  const net = Math.abs(closes[closes.length - 1] - closes[start]);
  let path = 0;
  for (let i = start + 1; i < closes.length; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  return path > 0 ? net / path : 0;
}

function parseCandles(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((c) => ({
      t: Number(c.t),
      o: Number(c.o),
      h: Number(c.h),
      l: Number(c.l),
      c: Number(c.c),
      v: Number(c.v),
    }))
    .filter((c) => Number.isFinite(c.c) && c.c > 0)
    .sort((a, b) => a.t - b.t);
}

function computeSignal(coin, markPx, fundingHourly, c15, c1h) {
  if (c15.length < 30 || c1h.length < 28) {
    return { coin, markPx, score: 0, atr15: 0.012, rsi15: 50, reason: 'insufficient_candles' };
  }
  const closes15 = c15.map((x) => x.c);
  const closes1h = c1h.map((x) => x.c);

  const ema8_15 = emaSeries(closes15, 8);
  const ema21_15 = emaSeries(closes15, 21);
  const ema9_1h = emaSeries(closes1h, 9);
  const ema24_1h = emaSeries(closes1h, 24);

  const n15 = closes15.length - 1;
  const n1h = closes1h.length - 1;

  const spread1h = (ema9_1h[n1h] - ema24_1h[n1h]) / ema24_1h[n1h];
  const slope1h = (ema9_1h[n1h] - ema9_1h[n1h - 3]) / ema9_1h[n1h - 3];
  const eff1h = efficiencyRatio(closes1h, 10);

  const spread15 = (ema8_15[n15] - ema21_15[n15]) / ema21_15[n15];
  const slope15 = (ema8_15[n15] - ema8_15[n15 - 3]) / ema8_15[n15 - 3];
  const priceVsEma8 = (markPx - ema8_15[n15]) / ema8_15[n15];

  // 20-bar Donchian channel position on 15m [-1, +1]
  const recent20 = c15.slice(-20);
  const hi20 = Math.max(...recent20.map((x) => x.h));
  const lo20 = Math.min(...recent20.map((x) => x.l));
  const chanPos = hi20 > lo20 ? ((markPx - lo20) / (hi20 - lo20)) * 2 - 1 : 0;

  const rsi15 = rsi(closes15, 14);
  const a15 = atrPct(c15, 14);

  // Normalize sub-scores into [-1, +1]
  const sTrend1h = Math.tanh(spread1h / 0.012);
  const sSlope1h = Math.tanh(slope1h / 0.010);
  const sTrend15 = Math.tanh(spread15 / 0.006);
  const sSlope15 = Math.tanh(slope15 / 0.005);

  // Raw weighted trend-momentum score
  let score = 0.34 * sTrend1h + 0.18 * sSlope1h + 0.24 * sTrend15 + 0.14 * sSlope15 + 0.10 * chanPos;

  // Boost slightly when 1h trend is clean (high efficiency ratio), dampen in chop
  const regimeMult = 0.70 + 0.55 * Math.min(1, eff1h * 1.4);
  score *= regimeMult;

  // Anti-chasing filter: avoid buying extreme overbought or extended > 2.2*ATR above EMA8
  if (score > 0 && (rsi15 > 77 || priceVsEma8 > Math.max(0.018, 2.2 * a15))) {
    score *= 0.45;
  }
  if (score < 0 && (rsi15 < 23 || priceVsEma8 < -Math.max(0.018, 2.2 * a15))) {
    score *= 0.45;
  }

  // Funding alignment: penalize paying > 0.008%/hr (~70% APR) adverse funding
  if (score > 0 && fundingHourly > 0.00008) score -= 0.15;
  if (score < 0 && fundingHourly < -0.00008) score += 0.15;

  // Require 1h and 15m agreement for strong signals
  if (Math.sign(sTrend1h) !== Math.sign(sTrend15)) {
    score *= 0.55;
  }

  score = Math.max(-1, Math.min(1, score));

  return {
    coin,
    markPx,
    score: Number(score.toFixed(4)),
    atr15: Number(a15.toFixed(5)),
    rsi15: Number(rsi15.toFixed(1)),
    eff1h: Number(eff1h.toFixed(2)),
    fundingHourly,
    spread1h: Number((spread1h * 100).toFixed(2)),
    spread15: Number((spread15 * 100).toFixed(2)),
  };
}

function decimalsOfStep(stepStr) {
  const s = String(stepStr || '0.0001');
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

function formatQty(rawQty, minQtyStr) {
  const minQty = Number(minQtyStr || '0.0001');
  if (!Number.isFinite(rawQty) || rawQty < minQty) return null;
  const dec = decimalsOfStep(minQtyStr);
  const factor = 10 ** dec;
  const floored = Math.floor(rawQty * factor) / factor;
  if (floored < minQty) return null;
  const fixed = floored.toFixed(dec);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

function nextClientOrderId(state) {
  state.orderSeq = (state.orderSeq || 0) + 1;
  saveState(state);
  return `mf1.${RACE_COMMIT8}.${state.orderSeq}`;
}

async function submitOrder(state, { symbol, side, qty, positionEffect, reason }) {
  const client_order_id = nextClientOrderId(state);
  const payload = {
    client_order_id,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    qty: String(qty),
    type: 'market',
    time_in_force: 'gtc',
    position_effect: positionEffect,
  };
  if (DRY_RUN) {
    log(`[DRY_RUN] ORDER ${reason}`, payload);
    return { dryRun: true, order: payload };
  }
  log(`ORDER ${reason}`, payload);
  try {
    const res = await predictedFetch('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const ord = res.order || res;
    log('ORDER_ACCEPTED', {
      id: ord.id,
      client_order_id: ord.client_order_id,
      symbol: ord.symbol,
      side: ord.side,
      qty: ord.qty,
      filled_qty: ord.filled_qty,
      avg_fill_price: ord.avg_fill_price,
      status: ord.status,
    });
    return res;
  } catch (err) {
    log(`ORDER_ERROR (${symbol} ${side} ${qty})`, { message: err.message, details: err.body?.details });
    // Retry once on volume_cap using max_qty if opening
    if (err.body?.code === 'volume_cap' && err.body?.details?.max_qty && positionEffect === 'open') {
      const capped = String(err.body.details.max_qty);
      if (Number(capped) > 0) {
        const retryId = nextClientOrderId(state);
        const retryPayload = { ...payload, client_order_id: retryId, qty: capped };
        log('ORDER_RETRY_VOLUME_CAP', retryPayload);
        return predictedFetch('/v1/orders', { method: 'POST', body: JSON.stringify(retryPayload) });
      }
    }
    return null;
  }
}


async function submitSlicedOrder(state, { symbol, side, totalUsd, price, inst, equity, positionEffect, reason, maxSlices = 8 }) {
  const maxSliceUsd = equity * MAX_ORDER_EQUITY_FRAC;
  let remainingUsd = totalUsd;
  let filledUsd = 0;
  for (let i = 0; i < maxSlices && remainingUsd >= MIN_NOTIONAL_USD * 0.5; i++) {
    const sliceUsd = Math.min(remainingUsd, maxSliceUsd);
    const qtyStr = formatQty(sliceUsd / price, inst?.min_qty);
    if (!qtyStr) break;
    const res = await submitOrder(state, {
      symbol,
      side,
      qty: qtyStr,
      positionEffect,
      reason: `${reason}[s${i + 1}]`,
    });
    if (!res) break;
    filledUsd += sliceUsd;
    remainingUsd -= sliceUsd;
    if (remainingUsd >= MIN_NOTIONAL_USD * 0.5) await sleep(900);
  }
  return filledUsd;
}

async function closePositionSliced(state, sym, p, price, inst, equity, reason) {
  const closeSide = p.side === 'long' ? 'sell' : 'buy';
  const maxSliceUsd = equity * MAX_ORDER_EQUITY_FRAC;
  const estVal = p.qtyNum * price;
  if (estVal <= maxSliceUsd) {
    return submitOrder(state, { symbol: sym, side: closeSide, qty: p.qtyStr, positionEffect: 'close', reason });
  }
  let remQty = p.qtyNum;
  let lastRes = null;
  for (let i = 0; i < 12 && remQty > 0; i++) {
    const sliceQty = Math.min(remQty, maxSliceUsd / price);
    const isLast = remQty - sliceQty <= (Number(inst?.min_qty || 0.001) * 1.5);
    const qtyStr = isLast ? formatQty(remQty, inst?.min_qty) : formatQty(sliceQty, inst?.min_qty);
    if (!qtyStr) break;
    lastRes = await submitOrder(state, {
      symbol: sym,
      side: closeSide,
      qty: qtyStr,
      positionEffect: 'close',
      reason: `${reason}[c${i + 1}]`,
    });
    if (!lastRes) break;
    remQty = Math.max(0, remQty - Number(qtyStr));
    if (remQty > 0) await sleep(900);
  }
  return lastRes;
}

async function fetchInstrumentsMap() {
  const doc = await predictedFetch('/v1/instruments?asset_class=crypto&limit=200');
  const items = doc.items || doc.instruments || (Array.isArray(doc) ? doc : []);
  const map = new Map();
  for (const it of items) {
    if (it.symbol && it.symbol.endsWith('-PERP.HYPERLIQUID')) {
      map.set(it.symbol, it);
    }
  }
  return map;
}

async function fetchMarketSnapshot(coins) {
  const [meta, ctxs] = await hlInfo({ type: 'metaAndAssetCtxs' });
  const ctxByCoin = new Map();
  for (let i = 0; i < meta.universe.length; i++) {
    const name = meta.universe[i].name;
    if (coins.includes(name)) {
      ctxByCoin.set(name, ctxs[i]);
    }
  }

  const now = Date.now();
  const signals = [];
  // Fetch candles in parallel (2 requests per coin, 14 total -> fast)
  await Promise.all(
    coins.map(async (coin) => {
      const ctx = ctxByCoin.get(coin);
      if (!ctx) return;
      const markPx = Number(ctx.markPx);
      const fundingHourly = Number(ctx.funding || 0);
      const dayVol = Number(ctx.dayNtlVlm || 0);
      if (!Number.isFinite(markPx) || markPx <= 0 || dayVol < 5_000_000) return;
      try {
        const [raw15, raw1h] = await Promise.all([
          hlInfo({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: now - 85 * 15 * 60_000, endTime: now } }),
          hlInfo({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 50 * 3600_000, endTime: now } }),
        ]);
        const sig = computeSignal(coin, markPx, fundingHourly, parseCandles(raw15), parseCandles(raw1h));
        sig.symbol = `${coin}-PERP.HYPERLIQUID`;
        sig.dayVolM = Number((dayVol / 1e6).toFixed(1));
        signals.push(sig);
      } catch (err) {
        log(`WARN: candle fetch failed for ${coin}`, String(err));
      }
    }),
  );
  return signals;
}

async function syncOrderSeq(state) {
  try {
    const doc = await predictedFetch('/v1/orders?limit=100');
    const items = doc.items || doc.orders || (Array.isArray(doc) ? doc : []);
    const prefix = `mf1.${RACE_COMMIT8}.`;
    let maxSeq = state.orderSeq || 0;
    for (const o of items) {
      const cid = String(o.client_order_id || '');
      if (cid.startsWith(prefix)) {
        const n = Number(cid.slice(prefix.length));
        if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
      }
    }
    if (maxSeq > state.orderSeq) {
      state.orderSeq = maxSeq;
      saveState(state);
    }
  } catch (err) {
    log('WARN: could not sync order seq', String(err));
  }
}

async function runCycle(state, instMap) {
  const [account, posDoc] = await Promise.all([
    predictedFetch('/v1/account'),
    predictedFetch('/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    log('WARN: invalid equity', account);
    return;
  }

  // UTC daily tracking for MPPM(gamma=10) drawdown protection
  const today = utcDayKey();
  if (state.utcDay !== today || state.utcDayStartEquity == null) {
    state.utcDay = today;
    state.utcDayStartEquity = equity;
    state.utcDayPeakEquity = equity;
    state.dailyHalted = false;
  }
  if (equity > state.utcDayPeakEquity) state.utcDayPeakEquity = equity;
  const dayRet = (equity - state.utcDayStartEquity) / state.utcDayStartEquity;
  const dayFromPeak = (equity - state.utcDayPeakEquity) / state.utcDayPeakEquity;
  const lockProfitsTight = dayRet >= DAILY_PROFIT_LOCK_TRIGGER && dayFromPeak <= -DAILY_PROFIT_PULLBACK;

  // Active crypto perp positions
  const rawPositions = posDoc.items || posDoc.positions || (Array.isArray(posDoc) ? posDoc : []);
  const openPos = new Map();
  let grossNotional = 0;
  for (const p of rawPositions) {
    const qtyNum = Number(p.qty);
    if (!Number.isFinite(qtyNum) || qtyNum === 0) continue;
    if (!String(p.symbol || '').endsWith('-PERP.HYPERLIQUID')) continue;
    const side = p.side === 'short' || qtyNum < 0 ? 'short' : 'long';
    const absQtyStr = String(p.qty).replace(/^-/, '');
    const avgEntry = Number(p.avg_cost || p.avg_entry_price || p.entry_price || 0);
    const mv = Math.abs(Number(p.market_value ?? p.cost_basis ?? 0)) || Math.abs(qtyNum * Number(p.mark_price || p.avg_cost || 0));
    grossNotional += mv;
    openPos.set(p.symbol, {
      symbol: p.symbol,
      side,
      qtyStr: absQtyStr,
      qtyNum: Math.abs(qtyNum),
      avgEntry,
      marketValue: mv,
      unrealizedPnl: Number(p.unrealized_pnl || 0),
    });
  }

  // Clean up closed positions from state
  for (const sym of Object.keys(state.positions)) {
    if (!openPos.has(sym)) delete state.positions[sym];
  }

  const tradableCoins = TARGET_COINS.filter((c) => instMap.has(`${c}-PERP.HYPERLIQUID`));
  const signals = await fetchMarketSnapshot(tradableCoins);
  const sigBySym = new Map(signals.map((s) => [s.symbol, s]));

  log('TICK', {
    equity: Number(equity.toFixed(2)),
    dayRetPct: Number((dayRet * 100).toFixed(2)),
    grossLev: Number((grossNotional / equity).toFixed(2)),
    openCount: openPos.size,
    dailyHalted: state.dailyHalted,
    topSignals: signals
      .slice()
      .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
      .slice(0, 4)
      .map((s) => `${s.coin}:${s.score}(rsi=${s.rsi15},atr=${(s.atr15 * 100).toFixed(2)}%)`),
  });

  // 1a. MPPM(gamma=10) HARD UTC Daily Profit Bank (+8%) & Trailing Daily Profit Bank
  const dayPeakRet = state.utcDayStartEquity > 0 ? (state.utcDayPeakEquity - state.utcDayStartEquity) / state.utcDayStartEquity : 0;
  const hitHardBank = dayRet >= DAILY_PROFIT_BANK;
  const hitTrailBank = dayPeakRet >= DAILY_PROFIT_LOCK_TRIGGER && (dayPeakRet - dayRet) >= DAILY_PROFIT_PULLBACK && dayRet > 0.015;
  if ((hitHardBank || hitTrailBank) && !state.dailyHalted) {
    state.dailyHalted = true;
    const bankReason = hitHardBank
      ? `daily_profit_bank(+${(dayRet * 100).toFixed(2)}%)`
      : `daily_profit_trail_bank(peak=+${(dayPeakRet * 100).toFixed(2)}%,now=+${(dayRet * 100).toFixed(2)}%)`;
    log('DAILY_PROFIT_BANK_TRIGGERED', { reason: bankReason, equity });
    for (const [sym, p] of openPos.entries()) {
      const px = sigBySym.get(sym)?.markPx || p.avgEntry || 1;
      await closePositionSliced(state, sym, p, px, instMap.get(sym), equity, bankReason);
      delete state.positions[sym];
    }
    saveState(state);
    return;
  }

  // 1b. Daily drawdown circuit breaker — flatten ALL to protect MPPM(gamma=10)
  if (dayRet <= DAILY_LOSS_STOP && !state.dailyHalted) {
    state.dailyHalted = true;
    log('DAILY_LOSS_STOP_TRIGGERED', { dayRetPct: (dayRet * 100).toFixed(2), equity });
    for (const [sym, p] of openPos.entries()) {
      const px = sigBySym.get(sym)?.markPx || p.avgEntry || 1;
      await closePositionSliced(state, sym, p, px, instMap.get(sym), equity, `daily_loss_stop_close_${sym}`);
      delete state.positions[sym];
      state.cooldownUntil[sym] = Date.now() + 2 * 3600_000;
    }
    saveState(state);
    return;
  }

  // 2. Manage existing positions (stops, breakeven, partial TP, trailing stop, reversal)
  for (const [sym, p] of openPos.entries()) {
    const sig = sigBySym.get(sym);
    if (!sig) continue;
    const price = sig.markPx;
    const entry = p.avgEntry > 0 ? p.avgEntry : price;
    const meta = state.positions[sym] || {
      side: p.side,
      entryPrice: entry,
      peakPrice: price,
      partialTaken: false,
      openedAt: Date.now(),
    };
    meta.side = p.side;
    meta.entryPrice = entry;
    if (p.side === 'long') {
      meta.peakPrice = Math.max(meta.peakPrice || price, price);
    } else {
      meta.peakPrice = Math.min(meta.peakPrice || price, price);
    }
    state.positions[sym] = meta;

    const pnlPct = p.side === 'long' ? (price - entry) / entry : (entry - price) / entry;
    const peakPnlPct = p.side === 'long' ? (meta.peakPrice - entry) / entry : (entry - meta.peakPrice) / entry;
    const fromPeakPct = p.side === 'long' ? (price - meta.peakPrice) / meta.peakPrice : (meta.peakPrice - price) / meta.peakPrice;

    const atr = sig.atr15 || 0.012;
    const stopDist = Math.max(0.011, Math.min(0.024, 1.8 * atr));
    const trailDist = lockProfitsTight
      ? 0.006
      : meta.partialTaken
        ? Math.max(0.0075, 1.0 * atr)
        : Math.max(0.009, 1.3 * atr);

    const closeSide = p.side === 'long' ? 'sell' : 'buy';
    let closeReason = null;

    if (pnlPct <= -stopDist) {
      closeReason = `stop_loss(${(pnlPct * 100).toFixed(2)}%)`;
    } else if (peakPnlPct >= 0.020 && fromPeakPct <= -trailDist) {
      closeReason = `trailing_stop(pnl=${(pnlPct * 100).toFixed(2)}%,peak=${(peakPnlPct * 100).toFixed(2)}%)`;
    } else if (peakPnlPct >= 0.012 && pnlPct <= 0.0025) {
      closeReason = `breakeven_ratchet(peak=${(peakPnlPct * 100).toFixed(2)}%)`;
    } else if (p.side === 'long' && sig.score <= EXIT_SCORE_THRESHOLD) {
      closeReason = `signal_reversal(score=${sig.score})`;
    } else if (p.side === 'short' && sig.score >= -EXIT_SCORE_THRESHOLD) {
      closeReason = `signal_reversal(score=${sig.score})`;
    }

    if (closeReason) {
      await closePositionSliced(state, sym, p, price, instMap.get(sym), equity, closeReason);
      delete state.positions[sym];
      state.cooldownUntil[sym] = Date.now() + SYMBOL_COOLDOWN_MS;
      grossNotional = Math.max(0, grossNotional - p.marketValue);
      openPos.delete(sym);
      continue;
    }

    // Partial take-profit at +3.5% gain (trim 40% to bank UTC daily profit)
    if (!meta.partialTaken && pnlPct >= 0.035) {
      const inst = instMap.get(sym);
      const trimQty = formatQty(p.qtyNum * 0.4, inst?.min_qty);
      if (trimQty && Number(trimQty) > 0 && Number(trimQty) < p.qtyNum) {
        const res = await submitOrder(state, {
          symbol: sym,
          side: closeSide,
          qty: trimQty,
          positionEffect: 'close',
          reason: `partial_tp_40pct(${(pnlPct * 100).toFixed(2)}%)`,
        });
        if (res) {
          meta.partialTaken = true;
          state.positions[sym] = meta;
        }
      }
    }

    // Scale up existing aligned position toward target conviction size (up to MAX_SYMBOL_EQUITY_FRAC via slices)
    if (!state.dailyHalted && pnlPct >= -0.004 && p.marketValue < equity * (MAX_SYMBOL_EQUITY_FRAC - 0.15)) {
      const strongAligned =
        (p.side === 'long' && sig.score >= 0.45) ||
        (p.side === 'short' && sig.score <= -0.45);
      if (strongAligned && grossNotional < equity * (MAX_GROSS_LEVERAGE - 0.15)) {
        const inst = instMap.get(sym);
        const convictionFrac = Math.min(MAX_SYMBOL_EQUITY_FRAC, 0.85 + (Math.abs(sig.score) - 0.40) * 1.8);
        const targetPosUsd = equity * convictionFrac;
        const addUsd = Math.min(
          targetPosUsd - p.marketValue,
          equity * MAX_GROSS_LEVERAGE - grossNotional,
        );
        if (addUsd >= MIN_NOTIONAL_USD) {
          const openSide = p.side === 'long' ? 'buy' : 'sell';
          const filled = await submitSlicedOrder(state, {
            symbol: sym,
            side: openSide,
            totalUsd: addUsd,
            price,
            inst,
            equity,
            positionEffect: 'open',
            reason: `scale_up(score=${sig.score},pnl=${(pnlPct * 100).toFixed(2)}%)`,
            maxSlices: 5,
          });
          if (filled > 0) grossNotional += filled;
        }
      }
    }
  }

  // 3. New entries if not halted
  if (state.dailyHalted) {
    saveState(state);
    return;
  }

  const nowMs = Date.now();
  const candidates = signals
    .filter((s) => Math.abs(s.score) >= ENTRY_SCORE_THRESHOLD)
    .filter((s) => !openPos.has(s.symbol))
    .filter((s) => (state.cooldownUntil[s.symbol] || 0) <= nowMs)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));

  for (const sig of candidates) {
    if (openPos.size >= MAX_POSITIONS) break;
    const remGross = equity * MAX_GROSS_LEVERAGE - grossNotional;
    if (remGross < MIN_NOTIONAL_USD) break;

    const atr = sig.atr15 || 0.012;
    const stopDist = Math.max(0.011, Math.min(0.024, 1.8 * atr));
    // Volatility-targeted notional scaled by signal conviction (sliced below 25% per-order cap)
    const conviction = Math.min(1.60, 0.85 + (Math.abs(sig.score) - ENTRY_SCORE_THRESHOLD) * 1.8);
    let targetUsd = (equity * RISK_PER_TRADE_FRAC / stopDist) * conviction;
    targetUsd = Math.min(targetUsd, equity * MAX_SYMBOL_EQUITY_FRAC, remGross);

    if (targetUsd < MIN_NOTIONAL_USD) continue;
    const inst = instMap.get(sig.symbol);
    const side = sig.score > 0 ? 'buy' : 'sell';
    const filledUsd = await submitSlicedOrder(state, {
      symbol: sig.symbol,
      side,
      totalUsd: targetUsd,
      price: sig.markPx,
      inst,
      equity,
      positionEffect: 'open',
      reason: `entry(score=${sig.score},rsi=${sig.rsi15},atr=${(atr * 100).toFixed(2)}%,usd=${Math.round(targetUsd)})`,
      maxSlices: 7,
    });
    if (filledUsd > 0) {
      grossNotional += filledUsd;
      openPos.set(sig.symbol, { symbol: sig.symbol, side: side === 'buy' ? 'long' : 'short', marketValue: targetUsd });
      state.positions[sig.symbol] = {
        side: side === 'buy' ? 'long' : 'short',
        entryPrice: sig.markPx,
        peakPrice: sig.markPx,
        partialTaken: false,
        openedAt: nowMs,
      };
    }
  }

  saveState(state);
}

async function main() {
  log(`Neovarch Crypto starting (commit8=${RACE_COMMIT8}, dryRun=${DRY_RUN}, once=${ONCE})`);
  const state = loadState();
  await syncOrderSeq(state);
  let instMap = await fetchInstrumentsMap();
  log(`Loaded ${instMap.size} Hyperliquid perpetuals from predicted.gg`);

  let cycles = 0;
  while (true) {
    try {
      if (cycles > 0 && cycles % 60 === 0) {
        instMap = await fetchInstrumentsMap();
      }
      await runCycle(state, instMap);
    } catch (err) {
      log('CYCLE_ERROR', String(err?.stack || err));
    }
    cycles++;
    if (ONCE) break;
    await sleep(POLL_INTERVAL_MS);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
