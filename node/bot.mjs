/*
 * Calm Tide Crypto Desk — predicted-crypto-week-02 live bot (Node 22+, stdlib only).
 *
 * Spot only, long/flat, BTC-USD / ETH-USD / SOL-USD on predicted.gg.
 * No perps, no shorts, no leverage: under MPPM(gamma=10) variance is the enemy,
 * so the desk trades small, rarely, and banks early.
 *
 * Strategy in one paragraph: sample Kraken public mid prices every poll, keep a
 * fast and a slow EMA per symbol in persistent state, and only buy a shallow
 * dip below the fast mean (or a decisive break above it) while the slow trend
 * is not in a steep slide. Each position exits on a ~+1.2% take-profit, a
 * ~-1.0% stop, or a maximum holding time so round trips actually complete.
 * Gross exposure is capped at 15% of equity (6% per symbol), the whole race
 * is hard-capped at 20 orders, +2% equity banks and stops for good, and
 * -1.5% equity flattens and stops for good.
 *
 * Environment (secrets only from env, never committed):
 *   CT_API_KEY / PREDICTED_API_KEY   predicted.gg agent key (required live)
 *   COMMIT8 / RACE_COMMIT8           first 8 hex of submitted commit (required live)
 *   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
 *   BOT_STATE                        state file, default ~/.makefun/calm-tide-crypto-state.json
 *   ONCE=1                           one evaluation cycle, then exit
 *   POLL_INTERVAL_SEC                default 300
 *   DRY_RUN=1 or --dry-run           fetch prices, print decisions, place no orders
 *   --self-test                      run pure-logic assertions and exit
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
export const MAX_ORDERS = 20;          /* hard cap for the whole race */
export const GROSS_CAP = 0.15;         /* max gross exposure / equity */
export const PER_SYMBOL_CAP = 0.06;    /* max exposure per symbol / equity */
export const BANK_PCT = 0.02;          /* +2% equity: flatten + stop */
export const DRAWDOWN_PCT = -0.015;    /* -1.5% equity: flatten + stop */
export const TAKE_PROFIT = 0.012;      /* per-position +1.2% */
export const STOP_LOSS = -0.010;       /* per-position -1.0% */
export const MAX_HOLD_MS = 36 * 3600 * 1000;  /* recycle so fills complete */
export const COOLDOWN_MS = 2 * 3600 * 1000;   /* per-symbol pause after a sell */
export const MIN_SAMPLES = 6;          /* EMA samples before first buy */
export const FINAL_FLATTEN_MS = 6 * 3600 * 1000; /* flatten into the deadline */
const FAST_ALPHA = 2 / (12 + 1);       /* ~1h at 5-minute polls */
const SLOW_ALPHA = 2 / (72 + 1);       /* ~6h at 5-minute polls */
const RACE_END = Date.parse(process.env.RACE_END || '2027-01-04T21:54:00Z');

/* ---------- pure logic (unit-tested by --self-test) ---------- */

export function emaNext(prev, price, alpha) {
  if (!Number.isFinite(prev) || prev <= 0) return price;
  return prev + alpha * (price - prev);
}

/*
 * Entry decision for one symbol.
 *   dip:      price 0.25%..1.8% below fast EMA (shallow, not a falling knife)
 *   breakout: price >=0.35% above fast EMA and fast above slow
 *   regime:   fast not more than 1.5% below slow, price not >3% below slow
 * Returns 'dip' | 'breakout' | null.
 */
export function entrySignal({ price, fast, slow, samples }) {
  if (!(price > 0) || !(fast > 0) || !(slow > 0) || samples < MIN_SAMPLES) return null;
  if (fast < slow * 0.985) return null;      /* steep slide: stand aside */
  if (price < slow * 0.97) return null;      /* deep below trend: stand aside */
  const vsFast = price / fast - 1;
  if (vsFast <= -0.0025 && vsFast >= -0.018) return 'dip';
  if (vsFast >= 0.0035 && fast > slow) return 'breakout';
  return null;
}

/* Exit decision for an open position. Returns a reason string or null. */
export function exitSignal({ price, entryPrice, openedAt, now }) {
  if (!(price > 0) || !(entryPrice > 0)) return null;
  const pnl = price / entryPrice - 1;
  if (pnl >= TAKE_PROFIT) return 'take-profit';
  if (pnl <= STOP_LOSS) return 'stop-loss';
  if (openedAt != null && now - openedAt >= MAX_HOLD_MS) return 'max-hold';
  return null;
}

/*
 * A new buy is allowed only if the 20-order hard cap still leaves room to
 * sell every open position plus this new one. This reserve rule is what
 * guarantees we can always flatten inside the cap.
 */
export function buyAllowedByCap(orderCount, openCount) {
  return orderCount + openCount + 2 <= MAX_ORDERS;
}

/* Notional for a new buy given equity and current gross exposure (USD). */
export function buyNotional(equity, grossUsd) {
  const room = Math.min(equity * PER_SYMBOL_CAP, equity * GROSS_CAP - grossUsd);
  return room > 0 ? Math.floor(room * 100) / 100 : 0;
}

/* Account-level guard: 'bank' | 'drawdown' | null. */
export function accountGuard(equity, startEquity) {
  if (!(equity > 0) || !(startEquity > 0)) return null;
  const ret = equity / startEquity - 1;
  if (ret >= BANK_PCT) return 'bank';
  if (ret <= DRAWDOWN_PCT) return 'drawdown';
  return null;
}

/* ---------- persistent state ---------- */

export function defaultState() {
  return {
    version: 1,
    orderCount: 0,        /* orders placed this race; never resets */
    seq: 0,               /* monotonic n in mf1.<commit8>.<n> */
    startEquity: null,
    stopped: false,
    stopReason: null,
    symbols: {},          /* sym -> {fast, slow, samples, lastPrice, lastAt, entryPrice, openedAt, cooldownUntil} */
    updatedAt: null,
  };
}

export function loadState(path) {
  if (!existsSync(path)) return defaultState();
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const s = { ...defaultState(), ...raw };
  s.symbols = raw.symbols && typeof raw.symbols === 'object' ? raw.symbols : {};
  /* Defensive: counters only ever move up; a corrupt/negative value is fatal
     rather than silently resetting the order cap. */
  if (!Number.isInteger(s.orderCount) || s.orderCount < 0) throw new Error('state orderCount corrupt');
  if (!Number.isInteger(s.seq) || s.seq < 0) throw new Error('state seq corrupt');
  if (s.seq < s.orderCount) s.seq = s.orderCount;
  return s;
}

/* Atomic write: tmp file in same dir + rename, so a crash mid-write can
   never truncate the state that carries the order cap. */
export function saveState(path, state) {
  state.updatedAt = new Date().toISOString();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function symbolState(state, symbol) {
  if (!state.symbols[symbol]) {
    state.symbols[symbol] = {
      fast: null, slow: null, samples: 0, lastPrice: null, lastAt: null,
      entryPrice: null, openedAt: null, cooldownUntil: 0,
    };
  }
  return state.symbols[symbol];
}

/* ---------- wire ---------- */

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30000),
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

/* Kraken public ticker, one call for all three spot pairs, mid of ask/bid. */
export async function fetchPrices(symbols = SYMBOLS) {
  const query = symbols.map((s) => s.replace('-', '/')).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken: ${(doc.error || []).join(', ') || 'no result'}`);
  const prices = new Map();
  for (const symbol of symbols) {
    const t = doc.result[symbol.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) prices.set(symbol, (ask + bid) / 2);
  }
  return prices;
}

/* ---------- one evaluation cycle ---------- */

async function placeOrder(ctx, state, order) {
  /* Count before sending: if the process dies after acceptance but before
     saving, the next run must not reuse the sequence number or undercount
     the cap. We persist first, then send; a refused order still consumes
     budget, which is the safe direction for a hard cap. */
  state.seq += 1;
  state.orderCount += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${state.seq}`;
  saveState(ctx.statePath, state);
  const body = { client_order_id: clientOrderId, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...order };
  const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const id = accepted?.receipt?.order_id || accepted?.order?.id || '';
  console.log(`[${new Date().toISOString()}] ${order.side} ${order.symbol} ${order.notional ? `$${order.notional}` : `qty=${order.qty}`} id=${clientOrderId} order=${id} status=${accepted?.order?.status || 'accepted'} (${state.orderCount}/${MAX_ORDERS} orders)`);
  return accepted;
}

async function cycle(ctx, state) {
  const now = Date.now();
  const prices = await fetchPrices();

  /* Update EMAs first so dry-run and live share the same signal path. */
  for (const symbol of SYMBOLS) {
    const price = prices.get(symbol);
    if (!price) continue;
    const ss = symbolState(state, symbol);
    /* Long gap (bot was down): keep EMAs but do not pretend continuity. */
    ss.fast = emaNext(ss.fast, price, FAST_ALPHA);
    ss.slow = emaNext(ss.slow, price, SLOW_ALPHA);
    ss.samples = Math.min((ss.samples || 0) + 1, 100000);
    ss.lastPrice = price;
    ss.lastAt = now;
  }

  if (ctx.dryRun) {
    for (const symbol of SYMBOLS) {
      const ss = symbolState(state, symbol);
      const price = prices.get(symbol);
      const sig = price ? entrySignal({ price, fast: ss.fast, slow: ss.slow, samples: ss.samples }) : null;
      console.log(`[dry-run] ${symbol} price=${price?.toFixed(2)} fast=${ss.fast?.toFixed(2)} slow=${ss.slow?.toFixed(2)} samples=${ss.samples} signal=${sig || 'flat'} orders=${state.orderCount}/${MAX_ORDERS} stopped=${state.stopped}`);
    }
    return; /* dry-run never writes state, never orders */
  }

  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.balance ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  if (!state.startEquity) state.startEquity = equity;

  const positions = new Map();
  for (const p of posList.items || []) {
    const qty = Number(p.qty ?? 0);
    if (qty > 0) positions.set(String(p.symbol), { qty, qtyText: String(p.qty) });
  }
  /* Reconcile local entry records with the venue: venue is truth for
     holdings, state is truth for entry price / open time / order count. */
  for (const symbol of SYMBOLS) {
    const ss = symbolState(state, symbol);
    const pos = positions.get(symbol);
    if (pos && !ss.entryPrice && prices.get(symbol)) {
      ss.entryPrice = prices.get(symbol);
      ss.openedAt = ss.openedAt || now;
      console.log(`[reconcile] ${symbol} held qty=${pos.qtyText} with no recorded entry; anchoring at ${ss.entryPrice.toFixed(2)}`);
    }
    if (!pos && ss.entryPrice) {
      ss.entryPrice = null;
      ss.openedAt = null;
    }
  }

  const guard = accountGuard(equity, state.startEquity);
  const nearEnd = Number.isFinite(RACE_END) && now >= RACE_END - FINAL_FLATTEN_MS;
  if (guard && !state.stopped) {
    state.stopped = true;
    state.stopReason = guard;
    console.log(`[guard] equity=${equity.toFixed(2)} start=${state.startEquity.toFixed(2)} -> ${guard}: flattening and stopping permanently`);
  }
  if (nearEnd && !state.stopped) console.log('[guard] inside final 6h: flattening, no new buys');

  const mustFlatten = state.stopped || nearEnd;
  let grossUsd = 0;
  for (const [symbol, pos] of positions) {
    const price = prices.get(symbol);
    if (price) grossUsd += pos.qty * price;
  }

  /* Exits first: they free gross room and complete round trips. */
  for (const symbol of SYMBOLS) {
    const pos = positions.get(symbol);
    if (!pos) continue;
    const ss = symbolState(state, symbol);
    const price = prices.get(symbol);
    const reason = mustFlatten ? (state.stopReason || 'race-end') : exitSignal({ price, entryPrice: ss.entryPrice, openedAt: ss.openedAt, now });
    if (!reason) continue;
    if (state.orderCount >= MAX_ORDERS) {
      console.error(`[cap] ${symbol} exit (${reason}) blocked: order cap ${MAX_ORDERS} reached`);
      continue;
    }
    try {
      await placeOrder(ctx, state, { symbol, side: 'sell', qty: pos.qtyText });
      ss.entryPrice = null;
      ss.openedAt = null;
      ss.cooldownUntil = now + COOLDOWN_MS;
      if (price) grossUsd -= pos.qty * price;
      positions.delete(symbol);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} sell refused: ${err.message}`);
    }
  }

  if (mustFlatten) {
    saveState(ctx.statePath, state);
    return;
  }

  /* Entries: at most one new buy per cycle, smallest symbol order first,
     so a single poll can never deploy the whole gross cap at once. */
  for (const symbol of SYMBOLS) {
    if (positions.has(symbol)) continue;
    const ss = symbolState(state, symbol);
    const price = prices.get(symbol);
    if (!price || now < (ss.cooldownUntil || 0)) continue;
    const sig = entrySignal({ price, fast: ss.fast, slow: ss.slow, samples: ss.samples });
    if (!sig) continue;
    if (!buyAllowedByCap(state.orderCount, positions.size)) {
      console.log(`[cap] ${symbol} ${sig} skipped: reserve rule (${state.orderCount} orders, ${positions.size} open)`);
      continue;
    }
    const notional = buyNotional(equity, grossUsd);
    if (notional < 25) {
      console.log(`[size] ${symbol} ${sig} skipped: notional $${notional} under $25 floor (gross $${grossUsd.toFixed(2)})`);
      continue;
    }
    try {
      await placeOrder(ctx, state, { symbol, side: 'buy', notional: notional.toFixed(2) });
      ss.entryPrice = price;
      ss.openedAt = now;
      grossUsd += notional;
      positions.set(symbol, { qty: notional / price, qtyText: String(notional / price) });
      console.log(`[entry] ${symbol} ${sig} at ~${price.toFixed(2)}; gross now $${grossUsd.toFixed(2)} of $${(equity * GROSS_CAP).toFixed(2)} cap`);
      break; /* one buy per cycle */
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} buy refused: ${err.message}`);
    }
  }

  saveState(ctx.statePath, state);
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} start=${state.startEquity.toFixed(2)} open=${[...positions.keys()].join(',') || 'flat'} orders=${state.orderCount}/${MAX_ORDERS}`);
}

/* ---------- self-test ---------- */

export function selfTest() {
  const assert = (cond, msg) => { if (!cond) throw new Error(`self-test failed: ${msg}`); };
  assert(emaNext(null, 100, 0.1) === 100, 'ema seeds at price');
  assert(Math.abs(emaNext(100, 110, 0.1) - 101) < 1e-9, 'ema step');
  assert(entrySignal({ price: 99.5, fast: 100, slow: 100.5, samples: 10 }) === 'dip', 'shallow dip buys');
  assert(entrySignal({ price: 97, fast: 100, slow: 100.5, samples: 10 }) === null, 'deep dip stands aside');
  assert(entrySignal({ price: 99.5, fast: 98, slow: 100, samples: 10 }) === null, 'steep slide stands aside');
  assert(entrySignal({ price: 100.6, fast: 100, slow: 99.5, samples: 10 }) === 'breakout', 'breakout buys');
  assert(entrySignal({ price: 99.5, fast: 100, slow: 100.5, samples: 3 }) === null, 'warmup stands aside');
  assert(exitSignal({ price: 101.3, entryPrice: 100, openedAt: 0, now: 1000 }) === 'take-profit', 'take profit');
  assert(exitSignal({ price: 98.9, entryPrice: 100, openedAt: 0, now: 1000 }) === 'stop-loss', 'stop loss');
  assert(exitSignal({ price: 100.2, entryPrice: 100, openedAt: 0, now: MAX_HOLD_MS }) === 'max-hold', 'max hold recycles');
  assert(exitSignal({ price: 100.2, entryPrice: 100, openedAt: 0, now: 1000 }) === null, 'hold inside band');
  assert(buyAllowedByCap(0, 0) === true, 'cap allows first buy');
  assert(buyAllowedByCap(18, 0) === true, 'cap allows buy with sell reserve');
  assert(buyAllowedByCap(19, 0) === false, 'cap blocks buy without sell reserve');
  assert(buyAllowedByCap(16, 2) === true, 'cap reserve counts open positions');
  assert(buyAllowedByCap(17, 2) === false, 'cap reserve blocks when exits would overflow');
  assert(buyNotional(100000, 0) === 6000, 'per-symbol cap 6%');
  assert(buyNotional(100000, 12000) === 3000, 'gross cap trims to remaining room');
  assert(buyNotional(100000, 15000) === 0, 'gross cap full');
  assert(accountGuard(102000, 100000) === 'bank', 'bank at +2%');
  assert(accountGuard(98500, 100000) === 'drawdown', 'stop at -1.5%');
  assert(accountGuard(100500, 100000) === null, 'no guard inside band');
  console.log('self-test: all assertions passed');
}

/* ---------- main ---------- */

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) { selfTest(); return; }
  const dryRun = args.includes('--dry-run') || process.env.DRY_RUN === '1';
  const statePath = resolve(process.env.BOT_STATE?.trim() || join(homedir(), '.makefun', 'calm-tide-crypto-state.json'));
  const state = loadState(statePath);

  if (dryRun) {
    const ctx = { dryRun: true, statePath };
    await cycle(ctx, state);
    return;
  }

  const apiKey = process.env.CT_API_KEY?.trim() || process.env.PREDICTED_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing CT_API_KEY (or PREDICTED_API_KEY); refusing to trade live without it');
  const commit8 = (process.env.COMMIT8?.trim() || process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('Missing/invalid COMMIT8 (8 hex of submitted commit); refusing to trade live without it');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  const once = process.env.ONCE === '1';
  const ctx = { dryRun: false, statePath, apiKey, commit8, baseUrl };

  console.log(`Calm Tide Crypto Desk: symbols=${SYMBOLS.join(',')} commit8=${commit8} poll=${pollSec}s state=${statePath} orders=${state.orderCount}/${MAX_ORDERS} stopped=${state.stopped}`);
  for (;;) {
    try {
      await cycle(ctx, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
