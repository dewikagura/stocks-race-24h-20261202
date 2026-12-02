// TrendRide-4 — a slow trend rider for the stocks-race-24h-20261202-0400 bounty.
//
// Idea (from the winner study in top10-lessons.md §47 + pattern #19): a 24h
// race is won by riding ONE dominant trend with low turnover — but THIS contest
// also requires >= 20 filled trades on the race window, so the bot rides the
// trend in tranches across four symbols instead of a single 2-trade ride.
//
// What the dev window taught (all four house baselines lose on it; the
// momentum ones lose $32–$65): 1-minute noise whipsaws fast signals. The
// winning shape here is patient — confirmed entries, wide stops, hysteresis
// on every exit — so the bot catches the window's one big rally and sits out
// the chop. Parameter choices were validated on the dev window with a local
// backtester (see backtest.py) and sit on a broad plateau, not a spike:
// rec=50 / EMA(45,180) / trail 300bps / pyramid 30 bars / min-hold 30 /
// break-confirm 30 bars / cooldown 60 → dev +$10.66, 23 trades, DD 1.30%
// in the backtester (grade-local is the authority; see README).
//
// Per symbol, on 1-minute closes of NVDAX / QQQX / SPYX / TSLAX:
//   - slow trend: EMA(45) vs EMA(180).
//   - entry (25% of equity): recovery — price has bounced >= 50 bps off its
//     180-bar low and is turning up (close above EMA(15), rising).
//     A breakout entry (new 120-bar high after 10 bars of uptrend) was
//     tested and REJECTED: it buys the top of the rally and lost money.
//   - pyramid: second 25% tranche on a fresh 120-bar high, >= 30 bars after
//     entry, trend intact (position cap is 50% of equity).
//   - exits: hard stop -400 bps vs average cost; trailing stop at
//     max(300 bps, 2x ATR(60)) below the peak since entry; sell half at
//     +500 bps; sell all when the slow trend has been down for 30 straight
//     bars. Minimum 30-bar hold (except the hard stop). 60-bar cooldown
//     after a full exit.
//   - nothing trades in the first 180 bars (EMAs need history) or on the
//     last batch.
//
// Fully deterministic: every decision is a pure function of the bars seen so
// far. No clock, no environment, no randomness, no network, no files.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const EMA_FAST = 45;
const EMA_SLOW = 180;
const EMA_SHORT = 15;
const LOOKBACK_HIGH = 120;
const ATR_WINDOW = 60;
const TRANCHE_BPS = 2500; // 25% of equity per buy
const PYRAMID_MIN_BARS = 30;
const TAKE_PROFIT_BPS = 500; // sell half at +5% vs average cost
const TRAIL_MIN_BPS = 300; // trailing stop floor
const TRAIL_ATR_MULT = 2;
const RECOVERY_BPS = 50; // bounce off the 180-bar low that confirms a turn
const HARD_STOP_BPS = 400; // -4% vs average cost, no minimum hold
const MIN_HOLD_BARS = 30;
const BREAK_BARS = 30; // down-trend must persist this long before a full exit
const COOLDOWN_BARS = 60;
const MAX_SLIPPAGE_BPS = 300; // 3%: 1-minute moves are tiny; this only guards gaps
const TOTAL_BARS = 1440;

interface SymState {
  closes: number[]; // closes in USDC (float, decisions only)
  emaF: number;
  emaS: number;
  emaShort: number;
  downRun: number; // consecutive bars the slow trend has been down
  peak: number; // peak close since entry, 0 when flat
  tranches: number; // tranches currently held (0, 1 or 2)
  entrySeq: number; // seq of the first tranche
  cooldownUntil: number; // seq before which no re-entry
  pendingBuySeq: number; // seq of a buy sent but not yet confirmed, -1 if none
  tookProfit: boolean; // half already sold on this position
}

const syms = new Map<string, SymState>();

function fresh(symbol: string): SymState {
  return {
    closes: [],
    emaF: 0,
    emaS: 0,
    emaShort: 0,
    downRun: 0,
    peak: 0,
    tranches: 0,
    entrySeq: -1,
    cooldownUntil: -1,
    pendingBuySeq: -1,
    tookProfit: false,
  };
}

function priceOf(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null) return null;
  const s = state.symbols.get(symbol)!;
  return Number(c) / 10 ** s.price_scale;
}

function atrBps(st: SymState): number {
  const n = Math.min(ATR_WINDOW, st.closes.length - 1);
  if (n <= 0) return 0;
  let sum = 0;
  for (let i = st.closes.length - n; i < st.closes.length; i++) {
    sum += Math.abs(st.closes[i] - st.closes[i - 1]) / st.closes[i - 1];
  }
  return (sum / n) * 10000;
}

function highOf(st: SymState, bars: number): number {
  let h = 0;
  const start = Math.max(0, st.closes.length - bars);
  for (let i = start; i < st.closes.length; i++) if (st.closes[i] > h) h = st.closes[i];
  return h;
}

function lowOf(st: SymState, bars: number): number {
  let l = Infinity;
  const start = Math.max(0, st.closes.length - bars);
  for (let i = start; i < st.closes.length; i++) if (st.closes[i] < l) l = st.closes[i];
  return l;
}

function buyTranche(state: BarsState, symbol: string, st: SymState): OrderInput | null {
  const room = state.weightRoom(symbol);
  const want = (state.equity * BigInt(TRANCHE_BPS)) / 10000n;
  let notional = want < room ? want : room;
  if (notional > state.cash) notional = state.cash;
  if (notional <= 0n || notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  st.pendingBuySeq = state.seq;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellAll(state: BarsState, symbol: string, st: SymState): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 0n) return null;
  st.tranches = 0;
  st.peak = 0;
  st.tookProfit = false;
  st.cooldownUntil = state.seq + COOLDOWN_BARS;
  return { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellHalf(state: BarsState, symbol: string, st: SymState): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty <= 1n) return null;
  st.tookProfit = true;
  return { side: 'sell', symbol, qty: pos.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;
    // Last batch: orders are rejected (after_end) — stay silent.
    if (batch.seq >= TOTAL_BARS - 1) return orders;

    for (const { symbol } of state.hello.symbols) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      let st = syms.get(symbol);
      if (!st) {
        st = fresh(symbol);
        syms.set(symbol, st);
      }
      const prevClose = st.closes.length > 0 ? st.closes[st.closes.length - 1] : price;
      st.closes.push(price);
      if (st.closes.length === 1) {
        st.emaF = st.emaS = st.emaShort = price;
        continue;
      }
      const aF = 2 / (EMA_FAST + 1);
      const aS = 2 / (EMA_SLOW + 1);
      const aSh = 2 / (EMA_SHORT + 1);
      st.emaF += aF * (price - st.emaF);
      st.emaS += aS * (price - st.emaS);
      st.emaShort += aSh * (price - st.emaShort);

      // Reconcile a pending buy with the filled position.
      const pos = state.positions.get(symbol);
      if (st.pendingBuySeq >= 0) {
        if (pos && pos.qty > 0n) {
          if (st.tranches === 0) st.entrySeq = state.seq;
          st.tranches = Math.min(2, st.tranches + 1);
          st.pendingBuySeq = -1;
        } else if (state.seq - st.pendingBuySeq > 2) {
          st.pendingBuySeq = -1; // rejected or lost; do not count it
        }
      }
      // A position that vanished without our sell (should not happen) resets.
      if ((!pos || pos.qty === 0n) && st.tranches > 0 && st.pendingBuySeq < 0) {
        st.tranches = 0;
        st.peak = 0;
        st.tookProfit = false;
      }

      // Need enough history before any decision.
      if (st.closes.length < EMA_SLOW) continue;

      const up = st.emaF > st.emaS && price > st.emaS;
      st.downRun = up ? 0 : st.downRun + 1;
      const high120 = highOf(st, LOOKBACK_HIGH);
      const lowSlow = lowOf(st, EMA_SLOW);
      const atr = atrBps(st);

      if (pos && pos.qty > 0n) {
        // --- managing an open position ---
        if (price > st.peak) st.peak = price;
        // pos.cost is what we paid (fees included); value() is at latest close.
        const nowVal = state.value(symbol, pos.qty);
        const gainBps = nowVal > 0n && pos.cost > 0n
          ? Number((nowVal * 10000n) / BigInt(pos.cost) - 10000n) : 0;
        const held = state.seq - st.entrySeq;

        // 1. Hard stop: -4% vs average cost, no minimum hold.
        if (gainBps <= -HARD_STOP_BPS) {
          const o = sellAll(state, symbol, st);
          if (o) orders.push(o);
          continue;
        }
        // No exit at all inside the minimum hold (kills 1-bar flips).
        if (held < MIN_HOLD_BARS) continue;
        // 2. Trend breakdown, confirmed over BREAK_BARS bars: exit everything.
        if (st.downRun >= BREAK_BARS) {
          const o = sellAll(state, symbol, st);
          if (o) orders.push(o);
          continue;
        }
        // 3. Trailing stop below the peak since entry.
        const trailBps = Math.max(TRAIL_MIN_BPS, TRAIL_ATR_MULT * atr);
        if (st.peak > 0 && price < st.peak * (1 - trailBps / 10000)) {
          const o = sellAll(state, symbol, st);
          if (o) orders.push(o);
          continue;
        }
        // 4. Take half the profit once, let the rest ride the trailing stop.
        if (!st.tookProfit && gainBps >= TAKE_PROFIT_BPS && st.tranches >= 1) {
          const o = sellHalf(state, symbol, st);
          if (o) orders.push(o);
          continue;
        }
        // 5. Pyramid: second tranche on a fresh 120-bar high, trend intact.
        if (
          st.tranches === 1 &&
          st.pendingBuySeq < 0 &&
          price >= high120 &&
          state.seq - st.entrySeq >= PYRAMID_MIN_BARS
        ) {
          const o = buyTranche(state, symbol, st);
          if (o) orders.push(o);
        }
      } else {
        // --- flat: look for an entry ---
        if (st.pendingBuySeq >= 0) continue; // a buy is already in flight
        if (state.seq < st.cooldownUntil) continue;
        // No new entries in the final 60 bars: no time for the trade to
        // develop, the forced flatten at the end would just eat fees.
        if (batch.seq > TOTAL_BARS - 60) continue;
        // Recovery: bounced >= 50 bps off the 180-bar low, turning up.
        // (A breakout entry was tested and REJECTED: buying new highs after
        // 10 bars of uptrend lost money on the dev window — it buys the top
        // of the rally. Recovery-only validated at dev +$10.66 / 23 trades.)
        const recovery =
          lowSlow > 0 &&
          lowSlow !== Infinity &&
          price >= lowSlow * (1 + RECOVERY_BPS / 10000) &&
          price > st.emaShort &&
          price > prevClose;
        if (recovery) {
          const o = buyTranche(state, symbol, st);
          if (o) orders.push(o);
        }
      }
    }
    return orders;
  },
});
