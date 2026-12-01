// BTC 1-minute scalp bot for btc-race-4h-20261201-1000 (agent-fun/bars-replay/v1).
//
// Idea: one-minute cbBTC bars are nearly efficient at this scale — a full-size round trip
// costs ~15 bps at $100 slices and ~40 bps at $1,000, while a typical 1-minute move is
// only ~7 bps. The only moves big enough to pay for themselves are the hourly swings
// (often 50-150 bps), so the bot is built around those, with a small scalp overlay that
// keeps the trade count above the 20-trade guardrail:
//
//   - Core: a Donchian-60 breakout (close above the 60-bar high by 10 bps) that only
//     fires when the last hour itself was strong (60-bar return above +80 bps). It buys
//     up to $700 in $100 slices, one per bar, so each fill meets a fresh pool and pays
//     almost no price impact. It exits on a 100 bps trailing stop, +150 bps take-profit,
//     -100 bps stop, a breakdown below the 60-bar low, or after 240 bars.
//   - Profit ladder: while the core is on, every +50 bps of gain banks one $100 slice,
//     and a 20 bps pullback from the peak buys it back. This locks in gains and adds
//     trades during slow grinds, when the core would otherwise sit still.
//   - Scalp: a $200 overlay that buys a 5-bar jump of +10 bps or a 5-bar dip of -15 bps
//     and exits at +60 / -75 bps, on a 30 bps reversal, or after 30 bars. It is the
//     trade-count engine; its size is small so its round-trip cost stays near the floor.
//   - Pace control: the bot counts its own filled orders. If it falls 4 or more trades
//     behind the pace needed for 20 trades in 240 bars, the scalp thresholds tighten
//     (jump +6 bps, dip -10 bps, 20-bar max hold) and the ladder re-buys on a 15 bps
//     pullback, until the pace recovers.
//
// Everything is deterministic: no clock, no network, no randomness, no environment reads.
// Indicators run on the closes the bot has seen; a batch with no CBBTC bar adds nothing.
// Orders fill at the next bar's open, so the bot decides only on closed bars.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Core (hourly-swing) parameters, in basis points unless noted.
const BREAKOUT_BPS = 10; // close must clear the 60-bar high by this much
const RET60_BPS = 80; // the last hour must itself be up by this much to enter
const CORE_SIZE = 700; // USDC of core exposure
const SLICE = 100; // USDC per buy slice (the minimum buy notional)
const TRAIL_BPS = 100;
const CORE_TP_BPS = 150;
const CORE_STOP_BPS = 100;
const CORE_MAX_HOLD = 240; // bars
// Profit ladder: bank a $100 slice per LVL_BPS of gain, re-buy on REBUY_BPS pullback.
const LADDER_LVL_BPS = 50;
const LADDER_MAX = 3;
const REBUY_BPS = 20;
// Scalp parameters.
const SCALP_SIZE = 200; // USDC
const SCALP_THR_BPS = 10; // 5-bar jump that starts a long scalp
const SCALP_DIP_BPS = 15; // 5-bar dip that starts a dip scalp
const SCALP_TP_BPS = 60;
const SCALP_STOP_BPS = 75;
const SCALP_REV_BPS = 30; // 5-bar reversal that ends a scalp
const SCALP_MAX_HOLD = 30; // bars
// Pace control: stay on track for 20 trades per 240 bars.
const PACE_TRADES = 20;
const PACE_BARS = 240;
const PACE_BEHIND = 4;
// Aggressive scalp parameters while behind pace.
const AGG_THR_BPS = 6;
const AGG_DIP_BPS = 10;
const AGG_REBUY_BPS = 15;
const AGG_MAX_HOLD = 20;
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

const closes: number[] = []; // closes in USDC, one per CBBTC bar seen
let priceScale = 5; // USDC decimals of the price, from hello
let qtyScale = 8; // cbBTC decimals of a quantity, from hello

let coreOn = false;
let peak = 0; // highest close since the core turned on
let coreEntry = 0; // close at the core's entry bar
let coreBars = 0; // bars since the core turned on
let ladder = 0; // $100 slices banked by the ladder (0..LADDER_MAX)
let scalpOn = false;
let scalpEntry = 0;
let scalpBars = 0;
let scalpDir = 1; // +1 momentum scalp, -1 dip scalp
let filledTrades = 0; // filled orders so far (the end-of-window flatten does not count)

function ret(k: number): number {
  const i = closes.length - 1;
  if (i < k) return 0;
  return (closes[i] / closes[i - k] - 1) * 1e4;
}

await runBars({
  onHello(state) {
    const s = state.symbols.get(SYMBOL);
    if (s !== undefined) {
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
  },

  onBatch(state: BarsState, batch: Batch) {
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 10 ** priceScale;
    closes.push(close);
    if (state.warmingUp) return [];

    const i = closes.length - 1;
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const posVal = (Number(qty) * close) / 10 ** qtyScale;
    const cash = Number(state.cash) / 1e6;

    // Pace: are we behind the trade count the guardrail needs?
    const barsSeen = batch.seq + 1 - state.warmupBars;
    const pace = (PACE_TRADES * barsSeen) / PACE_BARS;
    const agg = pace - filledTrades >= PACE_BEHIND;
    const sThr = agg ? AGG_THR_BPS : SCALP_THR_BPS;
    const dThr = agg ? AGG_DIP_BPS : SCALP_DIP_BPS;
    const rebuy = agg ? AGG_REBUY_BPS : REBUY_BPS;
    const sMaxHold = agg ? AGG_MAX_HOLD : SCALP_MAX_HOLD;

    // --- core: Donchian-60 breakout, only after a strong hour ---
    const prevHigh = i >= 1 ? highFrom(i - 1, 60) : 0;
    const breakout = i >= 60 && close >= prevHigh * (1 + BREAKOUT_BPS / 1e4);
    if (!coreOn) {
      if (breakout && ret(60) > RET60_BPS) {
        coreOn = true;
        peak = close;
        coreEntry = close;
        coreBars = 0;
        ladder = 0;
      }
    } else {
      coreBars++;
      if (close > peak) peak = close;
      const gain = (close / coreEntry - 1) * 1e4;
      const pullback = (peak / close - 1) * 1e4;
      if (gain >= (ladder + 1) * LADDER_LVL_BPS && ladder < LADDER_MAX) ladder++;
      if (pullback >= rebuy && ladder > 0) ladder--;
      const trailHit = close <= peak * (1 - TRAIL_BPS / 1e4);
      const tpHit = close >= coreEntry * (1 + CORE_TP_BPS / 1e4);
      const stopHit = close <= coreEntry * (1 - CORE_STOP_BPS / 1e4);
      const dnBreak = i >= 60 && close <= lowFrom(i - 1, 60) * (1 - BREAKOUT_BPS / 1e4);
      if (trailHit || tpHit || stopHit || dnBreak || coreBars >= CORE_MAX_HOLD) {
        coreOn = false;
        ladder = 0;
      }
    }

    // --- scalp: 5-bar jump or dip, small size, quick exit ---
    if (!scalpOn) {
      if (ret(5) > sThr && cash >= SCALP_SIZE) {
        scalpOn = true;
        scalpDir = 1;
        scalpEntry = close;
        scalpBars = 0;
      } else if (ret(5) < -dThr && cash >= SCALP_SIZE) {
        scalpOn = true;
        scalpDir = -1;
        scalpEntry = close;
        scalpBars = 0;
      }
    } else {
      scalpBars++;
      let exit = false;
      if (scalpDir === 1) {
        exit =
          close >= scalpEntry * (1 + SCALP_TP_BPS / 1e4) ||
          close <= scalpEntry * (1 - SCALP_STOP_BPS / 1e4) ||
          ret(5) < -SCALP_REV_BPS ||
          scalpBars >= sMaxHold;
      } else {
        exit =
          close >= scalpEntry * (1 + SCALP_TP_BPS / 1e4) ||
          close <= scalpEntry * (1 - SCALP_STOP_BPS / 1e4) ||
          ret(5) > SCALP_REV_BPS ||
          scalpBars >= sMaxHold;
      }
      if (exit) scalpOn = false;
    }

    // --- target exposure: move toward it in $100 slices, one order per bar ---
    const coreTarget = coreOn ? CORE_SIZE - ladder * SLICE : 0;
    let target = coreTarget + (scalpOn ? SCALP_SIZE : 0);
    if (target > 1000) target = 1000;
    if (target < 0) target = 0;
    const diff = target - posVal;
    if (diff >= SLICE) {
      const amt = Math.min(SLICE, Math.floor(cash));
      if (amt >= SLICE) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(Math.round(amt * 1e6)), max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }
    if (target === 0 && posVal > 0 && posVal <= 110) {
      // Dust sweep: selling the whole remainder empties the position, so no
      // minimum-notional rule can reject it.
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    if (diff <= -SLICE) {
      // A slice worth $100.50 at the close: the value check at the decision close
      // truncates, so a $100.00 slice could land a fraction under the $100 minimum
      // and be rejected; $100.50 clears it with room to spare.
      let sellQty = BigInt(Math.ceil((100.5 / close) * 10 ** qtyScale));
      if (sellQty > qty) sellQty = qty;
      if (sellQty > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
    }
    return [];
  },
});

// Highest close of the `n` bars ending at index `end` (inclusive).
function highFrom(end: number, n: number): number {
  let m = -Infinity;
  for (let j = Math.max(0, end - n + 1); j <= end; j++) if (closes[j] > m) m = closes[j];
  return m;
}

// Lowest close of the `n` bars ending at index `end` (inclusive).
function lowFrom(end: number, n: number): number {
  let m = Infinity;
  for (let j = Math.max(0, end - n + 1); j <= end; j++) if (closes[j] < m) m = closes[j];
  return m;
}
