// Neovarch Crypto — TideLock perpetuals bot for predicted-crypto-week-02
// Node 22+, standard library only. Paper trading on predicted.gg using Hyperliquid public market data.
//
// TideLock:
// - Universe: liquid Hyperliquid majors listed as <COIN>-PERP.HYPERLIQUID on predicted.gg.
// - Regime: 4h EMA trend + slope + Kaufman efficiency. Momentum: 1h MACD histogram and EMA stack.
// - Entry: 15m pullback toward EMA21 in the direction of the higher-timeframe trend (no chase).
// - Overlay: BTC 4h regime gates alt direction; funding cost filter; cross-sectional rank.
// - Risk for MPPM(gamma=10): vol-targeted size, 3.4x gross cap, 0.85x per name, 5-name book,
//   UTC daily stop at -1.8%, daily profit bank at +5.6%, trailing daily bank after +3.2%.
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
//   SIGNAL_SMOKE                     "1" to fetch market data, print signals, and exit (no predicted.gg key)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = (process.env.CT_API_KEY || '').trim();
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const SIGNAL_SMOKE = process.env.SIGNAL_SMOKE === '1';
const RACE_COMMIT8 = (process.env.RACE_COMMIT8 || (DRY_RUN || SIGNAL_SMOKE ? '00000000' : '')).trim().toLowerCase();
const POLL_INTERVAL_MS = Math.max(15, Number(process.env.POLL_INTERVAL_SEC || 60)) * 1000;
const STATE_FILE = resolve(process.env.BOT_STATE_FILE || './.bot-state.json');

const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const ASSET_CLASS = 'crypto';

const TARGET_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'AVAX', 'LINK', 'ADA', 'DOGE', 'SUI', 'LTC', 'HYPE'];
const CORE_COINS = new Set(['BTC', 'ETH', 'SOL']);

const MAX_POSITIONS = 5;
const MAX_ORDER_EQUITY_FRAC = 0.20;      // Under predicted.gg 25% size_cap
const MAX_SYMBOL_EQUITY_FRAC = 0.85;     // Diversify: no single name dominates the book
const MAX_GROSS_LEVERAGE = 3.40;         // Inside the requested 3-4x band, below the 5x perp cap
const MAX_NET_LEVERAGE = 2.40;           // Limit one-way beta so a BTC flush cannot gap the day
const MAX_SAME_SIDE_ALTS = 3;
const RISK_PER_TRADE_FRAC = 0.0085;      // Equity fraction at risk to the initial stop
const MIN_NOTIONAL_USD = 1800;
const MIN_DAY_VOLUME_USD = 3_500_000;
const ENTRY_SCORE = 0.44;
const EXIT_SCORE = 0.18;
const SYMBOL_COOLDOWN_MS = 20 * 60_000;
const TIME_STOP_MS = 4 * 3600_000;
const DAILY_LOSS_STOP = -0.018;          // Halt the UTC day on a small loss (gamma=10)
const DAILY_PROFIT_BANK = 0.056;         // Flatten and bank a strong green day
const DAILY_TRAIL_ARM = 0.032;           // Arm trailing daily bank
const DAILY_TRAIL_GIVEBACK = 0.010;      // Give back 1.0% from the UTC peak -> flatten
const DAILY_DERISK = 0.025;              // After +2.5% on the day, cut new risk in half
const ORDER_PAUSE_MS = 400;

if (!SIGNAL_SMOKE) {
  if (!API_KEY) {
    console.error('Missing CT_API_KEY');
    process.exit(1);
  }
  if (!/^[0-9a-f]{8}$/.test(RACE_COMMIT8)) {
    console.error(`Invalid RACE_COMMIT8: "${RACE_COMMIT8}" (expected 8 lowercase hex chars)`);
    process.exit(1);
  }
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

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function loadState() {
  const def = {
    orderSeq: 0,
    utcDay: utcDayKey(),
    utcDayStartEquity: null,
    utcDayPeakEquity: null,
    dailyHalted: false,
    positions: {},
    cooldownUntil: {},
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

async function predictedFetch(path, init = {}, retries = 4) {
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

// --- Indicators ---

function emaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function last(arr) {
  return arr[arr.length - 1];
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

function atrValue(candles, period = 14) {
  if (candles.length <= period) return 0;
  let sum = 0;
  const start = candles.length - period;
  for (let i = start; i < candles.length; i++) {
    const h = candles[i].h;
    const l = candles[i].l;
    const pc = candles[i - 1].c;
    sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  return sum / period;
}

function efficiencyRatio(closes, lookback = 12) {
  if (closes.length <= lookback) return 0;
  const start = closes.length - 1 - lookback;
  const net = Math.abs(closes[closes.length - 1] - closes[start]);
  let path = 0;
  for (let i = start + 1; i < closes.length; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path > 0 ? net / path : 0;
}

function macdHistogram(closes, fast = 12, slow = 26, signal = 9) {
  if (closes.length < slow + signal) return { macd: 0, hist: 0, histPrev: 0 };
  const emaFast = emaSeries(closes, fast);
  const emaSlow = emaSeries(closes, slow);
  const macdLine = emaFast.map((v, i) => v - emaSlow[i]);
  const signalLine = emaSeries(macdLine, signal);
  const hist = macdLine.map((v, i) => v - signalLine[i]);
  return {
    macd: last(macdLine),
    hist: last(hist),
    histPrev: hist[hist.length - 2] ?? last(hist),
  };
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

function retLookback(closes, bars) {
  if (closes.length <= bars) return 0;
  const a = closes[closes.length - 1 - bars];
  const b = closes[closes.length - 1];
  return a > 0 ? (b - a) / a : 0;
}

function computeSignal(coin, markPx, fundingHourly, c15, c1h, c4h) {
  const empty = {
    coin,
    markPx,
    score: 0,
    atr15: 0.012,
    rsi15: 50,
    regime4h: 0,
    pullbackOk: false,
    reason: 'insufficient_candles',
  };
  if (c15.length < 36 || c1h.length < 40 || c4h.length < 36) return empty;

  const closes15 = c15.map((x) => x.c);
  const closes1h = c1h.map((x) => x.c);
  const closes4h = c4h.map((x) => x.c);

  const ema10_4h = emaSeries(closes4h, 10);
  const ema30_4h = emaSeries(closes4h, 30);
  const ema8_1h = emaSeries(closes1h, 8);
  const ema21_1h = emaSeries(closes1h, 21);
  const ema8_15 = emaSeries(closes15, 8);
  const ema21_15 = emaSeries(closes15, 21);

  const spread4h = (last(ema10_4h) - last(ema30_4h)) / last(ema30_4h);
  const slope4h = (last(ema10_4h) - ema10_4h[ema10_4h.length - 4]) / ema10_4h[ema10_4h.length - 4];
  const eff4h = efficiencyRatio(closes4h, 10);
  const ret4h = retLookback(closes4h, 6);

  const spread1h = (last(ema8_1h) - last(ema21_1h)) / last(ema21_1h);
  const macd = macdHistogram(closes1h);
  const atr1h = atrValue(c1h, 14);
  const macdNorm = atr1h > 0 ? macd.hist / atr1h : 0;
  const macdAccel = atr1h > 0 ? (macd.hist - macd.histPrev) / atr1h : 0;

  const ema21Now = last(ema21_15);
  const distEma21 = ema21Now > 0 ? (markPx - ema21Now) / ema21Now : 0;
  const spread15 = (last(ema8_15) - ema21Now) / ema21Now;
  const rsi15 = rsi(closes15, 14);
  const atr15Abs = atrValue(c15, 14);
  const atr15 = markPx > 0 && atr15Abs > 0 ? atr15Abs / markPx : 0.012;

  const sRegime = Math.tanh(spread4h / 0.016);
  const sSlope = Math.tanh(slope4h / 0.010);
  const sMom1h = Math.tanh(spread1h / 0.008);
  const sMacd = Math.tanh(macdNorm / 0.35);
  const sAccel = Math.tanh(macdAccel / 0.25);

  let score = 0.30 * sRegime + 0.16 * sSlope + 0.18 * sMom1h + 0.20 * sMacd + 0.08 * sAccel + 0.08 * Math.tanh(ret4h / 0.04);

  const regimeMult = 0.62 + 0.55 * Math.min(1, eff4h * 1.5);
  score *= regimeMult;

  // Pullback-in-trend: reward entries near the 15m mean, penalize extension.
  const pullLong = score > 0 && distEma21 <= Math.max(0.004, 0.85 * atr15) && distEma21 >= -Math.max(0.010, 1.35 * atr15);
  const pullShort = score < 0 && distEma21 >= -Math.max(0.004, 0.85 * atr15) && distEma21 <= Math.max(0.010, 1.35 * atr15);
  const pullbackOk = pullLong || pullShort;
  if (pullbackOk) score *= 1.12;
  else score *= 0.62;

  if (score > 0 && (rsi15 > 71 || distEma21 > Math.max(0.016, 1.8 * atr15))) score *= 0.40;
  if (score < 0 && (rsi15 < 29 || distEma21 < -Math.max(0.016, 1.8 * atr15))) score *= 0.40;

  // Higher timeframes must agree or the setup is treated as noise.
  if (Math.sign(sRegime) !== 0 && Math.sign(sMom1h) !== 0 && Math.sign(sRegime) !== Math.sign(sMom1h)) {
    score *= 0.42;
  }
  if (Math.sign(sMacd) !== 0 && Math.sign(sRegime) !== 0 && Math.sign(sMacd) !== Math.sign(sRegime)) {
    score *= 0.70;
  }

  // Funding: skip paying a rich carry against the intended side.
  if (score > 0 && fundingHourly > 0.00010) score -= 0.16;
  if (score < 0 && fundingHourly < -0.00010) score += 0.16;
  if (score > 0 && fundingHourly < -0.00004) score += 0.04;
  if (score < 0 && fundingHourly > 0.00004) score -= 0.04;

  score = clamp(score, -1, 1);

  return {
    coin,
    markPx,
    score: Number(score.toFixed(4)),
    atr15: Number(atr15.toFixed(5)),
    rsi15: Number(rsi15.toFixed(1)),
    regime4h: Number(sRegime.toFixed(3)),
    eff4h: Number(eff4h.toFixed(2)),
    pullbackOk,
    distEma21: Number((distEma21 * 100).toFixed(2)),
    fundingHourly,
    ret4h: Number((ret4h * 100).toFixed(2)),
    spread15: Number((spread15 * 100).toFixed(2)),
    reason: pullbackOk ? 'pullback' : 'extended_or_no_pullback',
  };
}

function applyBtcOverlay(signals) {
  const btc = signals.find((s) => s.coin === 'BTC');
  const btcRegime = btc ? btc.regime4h : 0;
  for (const s of signals) {
    if (s.coin === 'BTC') continue;
    if (btcRegime <= -0.45 && s.score > 0) s.score = Number((s.score * 0.35).toFixed(4));
    if (btcRegime >= 0.45 && s.score < 0) s.score = Number((s.score * 0.35).toFixed(4));
    if (Math.abs(btcRegime) < 0.18) s.score = Number((s.score * 0.82).toFixed(4));
  }
  // Cross-sectional tilt: keep the strongest names in each direction.
  const ranked = signals.slice().sort((a, b) => b.score - a.score);
  ranked.forEach((s, i) => {
    if (s.score > 0) s.score = Number((s.score * (1 - Math.min(0.18, i * 0.03))).toFixed(4));
  });
  const rankedShort = signals.slice().sort((a, b) => a.score - b.score);
  rankedShort.forEach((s, i) => {
    if (s.score < 0) s.score = Number((s.score * (1 - Math.min(0.18, i * 0.03))).toFixed(4));
  });
  return signals;
}

function decimalsOfStep(stepStr) {
  const s = String(stepStr || '0.0001');
  const idx = s.indexOf('.');
  return idx === -1 ? 0 : s.length - idx - 1;
}

function qtyStep(inst) {
  return inst?.qty_increment || inst?.min_qty || '0.0001';
}

function formatQty(rawQty, inst) {
  const stepStr = qtyStep(inst);
  const minQty = Number(inst?.min_qty || stepStr || '0.0001');
  if (!Number.isFinite(rawQty) || rawQty < minQty) return null;
  const dec = decimalsOfStep(stepStr);
  const factor = 10 ** dec;
  const floored = Math.floor(rawQty * factor + 1e-12) / factor;
  if (floored < minQty) return null;
  const fixed = floored.toFixed(dec);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

function nextClientOrderId(state) {
  state.orderSeq = (state.orderSeq || 0) + 1;
  saveState(state);
  return `mf1.${RACE_COMMIT8}.${state.orderSeq}`;
}

function filledNotional(res, fallbackUsd, price) {
  if (!res) return 0;
  if (res.dryRun) return fallbackUsd;
  const ord = res.order || res;
  const filledQty = Number(ord.filled_qty);
  const fillPx = Number(ord.avg_fill_price || price);
  if (Number.isFinite(filledQty) && filledQty > 0 && Number.isFinite(fillPx) && fillPx > 0) {
    return filledQty * fillPx;
  }
  if (ord.status === 'accepted' || ord.status === 'filled' || ord.status === 'partially_filled') {
    return fallbackUsd;
  }
  return 0;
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
      reason: ord.reason,
    });
    return res;
  } catch (err) {
    log(`ORDER_ERROR (${symbol} ${side} ${qty})`, { message: err.message, details: err.body?.details, code: err.body?.code });
    const reasonCode = err.body?.details?.reason || err.body?.code;
    if (reasonCode === 'volume_cap' && err.body?.details?.max_qty && positionEffect === 'open') {
      const capped = String(err.body.details.max_qty);
      if (Number(capped) > 0) {
        const retryPayload = { ...payload, client_order_id: nextClientOrderId(state), qty: capped };
        log('ORDER_RETRY_VOLUME_CAP', retryPayload);
        try {
          return await predictedFetch('/v1/orders', { method: 'POST', body: JSON.stringify(retryPayload) });
        } catch (retryErr) {
          log('ORDER_RETRY_FAILED', String(retryErr.message || retryErr));
          return null;
        }
      }
    }
    return null;
  }
}

async function submitSlicedOpen(state, { symbol, side, totalUsd, price, inst, equity, reason }) {
  const maxSliceUsd = equity * MAX_ORDER_EQUITY_FRAC;
  let remainingUsd = totalUsd;
  let filledUsd = 0;
  for (let i = 0; i < 6 && remainingUsd >= MIN_NOTIONAL_USD * 0.45; i++) {
    const sliceUsd = Math.min(remainingUsd, maxSliceUsd);
    const qtyStr = formatQty(sliceUsd / price, inst);
    if (!qtyStr) break;
    const res = await submitOrder(state, {
      symbol,
      side,
      qty: qtyStr,
      positionEffect: 'open',
      reason: `${reason}[s${i + 1}]`,
    });
    const got = filledNotional(res, sliceUsd, price);
    if (got <= 0) break;
    filledUsd += got;
    remainingUsd -= sliceUsd;
    if (remainingUsd >= MIN_NOTIONAL_USD * 0.45) await sleep(ORDER_PAUSE_MS);
  }
  return filledUsd;
}

async function closePosition(state, sym, p, reason) {
  const closeSide = p.side === 'long' ? 'sell' : 'buy';
  return submitOrder(state, {
    symbol: sym,
    side: closeSide,
    qty: p.qtyStr,
    positionEffect: 'close',
    reason,
  });
}

async function fetchInstrumentsMap() {
  const map = new Map();
  let cursor = '';
  for (let page = 0; page < 8; page++) {
    const qs = new URLSearchParams({ asset_class: 'crypto', limit: '200' });
    if (cursor) qs.set('cursor', cursor);
    const doc = await predictedFetch(`/v1/instruments?${qs.toString()}`);
    const items = doc.items || doc.instruments || (Array.isArray(doc) ? doc : []);
    for (const it of items) {
      if (it.symbol && it.symbol.endsWith('-PERP.HYPERLIQUID') && it.tradable !== false) {
        map.set(it.symbol, it);
      }
    }
    if (!doc.has_more || !doc.next_cursor) break;
    cursor = doc.next_cursor;
  }
  return map;
}

async function fetchMarketSnapshot(coins) {
  const [meta, ctxs] = await hlInfo({ type: 'metaAndAssetCtxs' });
  const ctxByCoin = new Map();
  for (let i = 0; i < meta.universe.length; i++) {
    const name = meta.universe[i].name;
    if (coins.includes(name)) ctxByCoin.set(name, ctxs[i]);
  }

  const now = Date.now();
  const signals = [];
  await Promise.all(
    coins.map(async (coin) => {
      const ctx = ctxByCoin.get(coin);
      if (!ctx) return;
      const markPx = Number(ctx.markPx);
      const fundingHourly = Number(ctx.funding || 0);
      const dayVol = Number(ctx.dayNtlVlm || 0);
      if (!Number.isFinite(markPx) || markPx <= 0 || dayVol < MIN_DAY_VOLUME_USD) return;
      try {
        const [raw15, raw1h, raw4h] = await Promise.all([
          hlInfo({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: now - 90 * 15 * 60_000, endTime: now } }),
          hlInfo({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 72 * 3600_000, endTime: now } }),
          hlInfo({ type: 'candleSnapshot', req: { coin, interval: '4h', startTime: now - 80 * 4 * 3600_000, endTime: now } }),
        ]);
        const sig = computeSignal(
          coin,
          markPx,
          fundingHourly,
          parseCandles(raw15),
          parseCandles(raw1h),
          parseCandles(raw4h),
        );
        sig.symbol = `${coin}-PERP.HYPERLIQUID`;
        sig.dayVolM = Number((dayVol / 1e6).toFixed(1));
        signals.push(sig);
      } catch (err) {
        log(`WARN: candle fetch failed for ${coin}`, String(err));
      }
    }),
  );
  return applyBtcOverlay(signals);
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

function readOpenPositions(posDoc) {
  const rawPositions = posDoc.items || posDoc.positions || (Array.isArray(posDoc) ? posDoc : []);
  const openPos = new Map();
  let grossNotional = 0;
  let netNotional = 0;
  for (const p of rawPositions) {
    const qtyNum = Number(p.qty);
    if (!Number.isFinite(qtyNum) || qtyNum === 0) continue;
    if (!String(p.symbol || '').endsWith('-PERP.HYPERLIQUID')) continue;
    const side = p.side === 'short' || qtyNum < 0 ? 'short' : 'long';
    const absQtyStr = String(p.qty).replace(/^-/, '');
    const avgEntry = Number(p.avg_cost || p.avg_entry_price || p.entry_price || 0);
    const mark = Number(p.mark_price || 0);
    const signedMv = Number(p.market_value);
    const mv = Number.isFinite(signedMv) && signedMv !== 0
      ? Math.abs(signedMv)
      : Math.abs(qtyNum * (mark || avgEntry || 0));
    grossNotional += mv;
    netNotional += side === 'long' ? mv : -mv;
    openPos.set(p.symbol, {
      symbol: p.symbol,
      side,
      qtyStr: absQtyStr,
      qtyNum: Math.abs(qtyNum),
      avgEntry,
      markPrice: mark,
      marketValue: mv,
      unrealizedPnl: Number(p.unrealized_pnl || 0),
    });
  }
  return { openPos, grossNotional, netNotional };
}

function coinFromSymbol(sym) {
  return String(sym).replace(/-PERP\.HYPERLIQUID$/, '');
}

function bookCounts(openPos) {
  let longAlts = 0;
  let shortAlts = 0;
  for (const p of openPos.values()) {
    const coin = coinFromSymbol(p.symbol);
    if (CORE_COINS.has(coin)) continue;
    if (p.side === 'long') longAlts += 1;
    else shortAlts += 1;
  }
  return { longAlts, shortAlts };
}

function stopDistance(atr) {
  return clamp(1.55 * (atr || 0.012), 0.009, 0.017);
}

async function flattenBook(state, openPos, reason) {
  for (const [sym, p] of openPos.entries()) {
    await closePosition(state, sym, p, `${reason}_${coinFromSymbol(sym)}`);
    delete state.positions[sym];
    state.cooldownUntil[sym] = Date.now() + 2 * 3600_000;
    await sleep(ORDER_PAUSE_MS);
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

  const today = utcDayKey();
  if (state.utcDay !== today || state.utcDayStartEquity == null) {
    state.utcDay = today;
    state.utcDayStartEquity = equity;
    state.utcDayPeakEquity = equity;
    state.dailyHalted = false;
  }
  if (equity > (state.utcDayPeakEquity || 0)) state.utcDayPeakEquity = equity;

  const dayRet = (equity - state.utcDayStartEquity) / state.utcDayStartEquity;
  const dayPeakRet = state.utcDayStartEquity > 0
    ? (state.utcDayPeakEquity - state.utcDayStartEquity) / state.utcDayStartEquity
    : 0;
  const dayFromPeak = state.utcDayPeakEquity > 0
    ? (equity - state.utcDayPeakEquity) / state.utcDayPeakEquity
    : 0;

  let { openPos, grossNotional, netNotional } = readOpenPositions(posDoc);

  for (const sym of Object.keys(state.positions)) {
    if (!openPos.has(sym)) delete state.positions[sym];
  }

  const listed = TARGET_COINS.filter((c) => instMap.size === 0 || instMap.has(`${c}-PERP.HYPERLIQUID`));
  const signals = await fetchMarketSnapshot(listed.length ? listed : TARGET_COINS);
  const sigBySym = new Map(signals.map((s) => [s.symbol, s]));

  log('TICK', {
    equity: Number(equity.toFixed(2)),
    dayRetPct: Number((dayRet * 100).toFixed(2)),
    dayPeakPct: Number((dayPeakRet * 100).toFixed(2)),
    grossLev: Number((grossNotional / equity).toFixed(2)),
    netLev: Number((netNotional / equity).toFixed(2)),
    openCount: openPos.size,
    dailyHalted: state.dailyHalted,
    topSignals: signals
      .slice()
      .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
      .slice(0, 5)
      .map((s) => `${s.coin}:${s.score}(${s.reason},rsi=${s.rsi15})`),
  });

  const hitHardBank = dayRet >= DAILY_PROFIT_BANK;
  const hitTrailBank = dayPeakRet >= DAILY_TRAIL_ARM && (dayPeakRet - dayRet) >= DAILY_TRAIL_GIVEBACK && dayRet > 0.012;
  if ((hitHardBank || hitTrailBank) && !state.dailyHalted) {
    state.dailyHalted = true;
    const bankReason = hitHardBank
      ? `daily_profit_bank(+${(dayRet * 100).toFixed(2)}%)`
      : `daily_profit_trail(peak=+${(dayPeakRet * 100).toFixed(2)}%,now=+${(dayRet * 100).toFixed(2)}%)`;
    log('DAILY_PROFIT_BANK_TRIGGERED', { reason: bankReason, equity });
    await flattenBook(state, openPos, bankReason);
    saveState(state);
    return;
  }

  if (dayRet <= DAILY_LOSS_STOP && !state.dailyHalted) {
    state.dailyHalted = true;
    log('DAILY_LOSS_STOP_TRIGGERED', { dayRetPct: (dayRet * 100).toFixed(2), equity });
    await flattenBook(state, openPos, 'daily_loss_stop');
    saveState(state);
    return;
  }

  const tighten = dayRet >= DAILY_DERISK || dayFromPeak <= -0.008;

  for (const [sym, p] of [...openPos.entries()]) {
    const sig = sigBySym.get(sym);
    const price = sig?.markPx || p.markPrice || p.avgEntry;
    if (!price) continue;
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
    if (p.side === 'long') meta.peakPrice = Math.max(meta.peakPrice || price, price);
    else meta.peakPrice = Math.min(meta.peakPrice || price, price);
    state.positions[sym] = meta;

    const pnlPct = p.side === 'long' ? (price - entry) / entry : (entry - price) / entry;
    const peakPnlPct = p.side === 'long' ? (meta.peakPrice - entry) / entry : (entry - meta.peakPrice) / entry;
    const fromPeakPct = p.side === 'long'
      ? (price - meta.peakPrice) / meta.peakPrice
      : (meta.peakPrice - price) / meta.peakPrice;

    const atr = sig?.atr15 || 0.012;
    const stopDist = stopDistance(atr);
    const trailDist = tighten
      ? 0.0055
      : meta.partialTaken
        ? Math.max(0.0065, 0.95 * atr)
        : Math.max(0.008, 1.15 * atr);

    let closeReason = null;
    const heldMs = Date.now() - (meta.openedAt || Date.now());

    if (pnlPct <= -stopDist) {
      closeReason = `stop_loss(${(pnlPct * 100).toFixed(2)}%)`;
    } else if (peakPnlPct >= 0.014 && fromPeakPct <= -trailDist) {
      closeReason = `trailing_stop(pnl=${(pnlPct * 100).toFixed(2)}%,peak=${(peakPnlPct * 100).toFixed(2)}%)`;
    } else if (peakPnlPct >= 0.009 && pnlPct <= 0.0015) {
      closeReason = `breakeven_ratchet(peak=${(peakPnlPct * 100).toFixed(2)}%)`;
    } else if (heldMs >= TIME_STOP_MS && pnlPct < 0.0035) {
      closeReason = `time_stop(held_h=${(heldMs / 3600_000).toFixed(1)},pnl=${(pnlPct * 100).toFixed(2)}%)`;
    } else if (sig && p.side === 'long' && sig.score <= -EXIT_SCORE) {
      closeReason = `trend_fail(score=${sig.score})`;
    } else if (sig && p.side === 'short' && sig.score >= EXIT_SCORE) {
      closeReason = `trend_fail(score=${sig.score})`;
    } else if (sig && pnlPct < 0 && p.side === 'long' && sig.spread15 < -0.12 && sig.rsi15 < 46) {
      closeReason = `loser_cut_15m(rsi=${sig.rsi15})`;
    } else if (sig && pnlPct < 0 && p.side === 'short' && sig.spread15 > 0.12 && sig.rsi15 > 54) {
      closeReason = `loser_cut_15m(rsi=${sig.rsi15})`;
    }

    if (closeReason) {
      await closePosition(state, sym, p, closeReason);
      delete state.positions[sym];
      state.cooldownUntil[sym] = Date.now() + SYMBOL_COOLDOWN_MS;
      grossNotional = Math.max(0, grossNotional - p.marketValue);
      netNotional += p.side === 'long' ? -p.marketValue : p.marketValue;
      openPos.delete(sym);
      await sleep(ORDER_PAUSE_MS);
      continue;
    }

    if (!meta.partialTaken && pnlPct >= 0.020) {
      const inst = instMap.get(sym);
      const trimQty = formatQty(p.qtyNum * 0.33, inst);
      if (trimQty && Number(trimQty) > 0 && Number(trimQty) < p.qtyNum) {
        const res = await submitOrder(state, {
          symbol: sym,
          side: p.side === 'long' ? 'sell' : 'buy',
          qty: trimQty,
          positionEffect: 'close',
          reason: `partial_tp_33pct(${(pnlPct * 100).toFixed(2)}%)`,
        });
        if (res) {
          meta.partialTaken = true;
          state.positions[sym] = meta;
        }
        await sleep(ORDER_PAUSE_MS);
      }
    }
  }

  if (state.dailyHalted) {
    saveState(state);
    return;
  }

  const nowMs = Date.now();
  const sizeScale = dayRet >= DAILY_DERISK ? 0.50 : 1.0;
  const candidates = signals
    .filter((s) => Math.abs(s.score) >= ENTRY_SCORE)
    .filter((s) => s.pullbackOk)
    .filter((s) => !openPos.has(s.symbol))
    .filter((s) => (state.cooldownUntil[s.symbol] || 0) <= nowMs)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));

  for (const sig of candidates) {
    if (openPos.size >= MAX_POSITIONS) break;
    const remGross = equity * MAX_GROSS_LEVERAGE - grossNotional;
    if (remGross < MIN_NOTIONAL_USD) break;

    const wantLong = sig.score > 0;
    const projectedNet = netNotional + (wantLong ? 1 : -1) * Math.min(remGross, equity * MAX_SYMBOL_EQUITY_FRAC);
    if (Math.abs(projectedNet) > equity * MAX_NET_LEVERAGE && Math.sign(projectedNet) === (wantLong ? 1 : -1)
      && Math.abs(netNotional) > equity * 0.8) {
      continue;
    }

    const { longAlts, shortAlts } = bookCounts(openPos);
    if (!CORE_COINS.has(sig.coin)) {
      if (wantLong && longAlts >= MAX_SAME_SIDE_ALTS) continue;
      if (!wantLong && shortAlts >= MAX_SAME_SIDE_ALTS) continue;
    }

    const stopDist = stopDistance(sig.atr15);
    const conviction = clamp(0.72 + (Math.abs(sig.score) - ENTRY_SCORE) * 0.9, 0.72, 1.05);
    let targetUsd = (equity * RISK_PER_TRADE_FRAC * sizeScale / stopDist) * conviction;
    targetUsd = Math.min(targetUsd, equity * MAX_SYMBOL_EQUITY_FRAC * sizeScale, remGross);

    const roomNet = wantLong
      ? equity * MAX_NET_LEVERAGE - netNotional
      : equity * MAX_NET_LEVERAGE + netNotional;
    targetUsd = Math.min(targetUsd, Math.max(0, roomNet));
    if (targetUsd < MIN_NOTIONAL_USD) continue;

    const inst = instMap.get(sig.symbol);
    const side = wantLong ? 'buy' : 'sell';
    const filledUsd = await submitSlicedOpen(state, {
      symbol: sig.symbol,
      side,
      totalUsd: targetUsd,
      price: sig.markPx,
      inst,
      equity,
      reason: `entry(score=${sig.score},rsi=${sig.rsi15},atr=${((sig.atr15 || 0) * 100).toFixed(2)}%,usd=${Math.round(targetUsd)})`,
    });
    if (filledUsd > 0) {
      grossNotional += filledUsd;
      netNotional += wantLong ? filledUsd : -filledUsd;
      openPos.set(sig.symbol, {
        symbol: sig.symbol,
        side: wantLong ? 'long' : 'short',
        marketValue: filledUsd,
      });
      state.positions[sig.symbol] = {
        side: wantLong ? 'long' : 'short',
        entryPrice: sig.markPx,
        peakPrice: sig.markPx,
        partialTaken: false,
        openedAt: nowMs,
      };
    }
  }

  saveState(state);
}

async function smokeSignals() {
  log('SIGNAL_SMOKE: fetching Hyperliquid snapshot');
  const signals = await fetchMarketSnapshot(TARGET_COINS);
  const rows = signals
    .slice()
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
    .map((s) => ({
      coin: s.coin,
      score: s.score,
      reason: s.reason,
      rsi15: s.rsi15,
      atr15: s.atr15,
      regime4h: s.regime4h,
      pullbackOk: s.pullbackOk,
      distEma21: s.distEma21,
      ret4h: s.ret4h,
      funding: s.fundingHourly,
      volM: s.dayVolM,
      mark: s.markPx,
    }));
  console.log(JSON.stringify({ count: rows.length, signals: rows }, null, 2));
  const tagged = `mf1.${RACE_COMMIT8}.1`;
  if (!/^mf1\.[0-9a-f]{8}\.[0-9]+$/.test(tagged)) {
    throw new Error(`tag format broken: ${tagged}`);
  }
  log(`tag sample ${tagged}`);
}

async function main() {
  if (SIGNAL_SMOKE) {
    await smokeSignals();
    return;
  }

  log(`Neovarch Crypto TideLock starting (commit8=${RACE_COMMIT8}, dryRun=${DRY_RUN}, once=${ONCE})`);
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
