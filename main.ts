// Clean hourly Solana paper bot: cross-sectional momentum with a market-trend
// exposure dial, hourly stop rules, and 24-bar rebalancing. Long only, paper
// money, deterministic (no clock, no randomness, no network).
//
// Strategy, in brief:
//   - Every 24 bars (first decision after 8 bars of history, or on the first
//     tradable bar when a warm-up already supplied that history) each symbol
//     is scored by a blend of trailing 6/12/24/48-bar log returns, each scaled
//     by 1/sqrt(lookback), minus a small penalty for recent hourly volatility.
//   - The bot holds up to the top 4 symbols whose score clears a small
//     positive threshold. If fewer than 2 clear it, the best remaining
//     symbols fill a reduced-weight defensive sleeve, so the bot always
//     participates (and keeps trading) even in a broad downtrend.
//   - Total exposure follows the median symbol's 12-bar return: 100% when
//     it is above +0.5%, 60% when mildly negative, 30% in a clear downtrend. Each
//     position is capped at 24.5% of equity, just under the 25% weight cap.
//   - The first entry is scaled to 50% and topped up at the next rebalance
//     (scale-in), unless a warm-up already gave 24+ bars of history.
//   - Between rebalances, positions are checked hourly: a position worth 7%
//     less than its cost, or 5% below its highest close since entry, is sold
//     in full at the next open.
//   - Rebalance sells fill first; the matching buys are sent on the next bar
//     once the proceeds are in cash. Orders cap slippage at 250 bps.
//   - Guardrail care: filled trades are counted, and if the count is still
//     below the minimum-trades bar well into the window, a rebalance rotates
//     the weakest holding into the best non-held symbol and rebalances to
//     target weights with no tolerance band.
//
// Parameters were sanity-checked (not finely fitted) on the published dev
// window and on rolling 72-bar slices of it, against the equal-weight
// buy-and-hold baseline: 24-bar rebalancing and longer lookbacks beat shorter, churnier settings, and the
// exposure dial plus stops cut drawdown sharply in that downtrend window
// while keeping full exposure available when the median trend is positive.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FIRST_DECISION_SEQ = 8; // bars of history before the first decision
const REBALANCE_EVERY = 24; // bars between rebalances
const TOP_N = 4; // most symbols held (4 x 24.5% can fully invest under the cap)
const SCORE_THRESHOLD = 0.002; // minimum momentum score for a full-weight slot
const VOL_PENALTY = 0.2; // score penalty per unit of hourly return volatility
const MAX_WEIGHT = 0.245; // per-symbol target cap, under the 25% harness cap
const FIRST_TRANCHE = 0.5; // scale-in fraction for the first entry
const STOP_LOSS = 0.07; // sell if worth 7% less than cost
const TRAILING_STOP = 0.05; // sell if close falls 5% below the peak close held
const MAX_SLIPPAGE_BPS = 250;
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [6, 0.25],
  [12, 0.3],
  [24, 0.3],
  [48, 0.15],
];

/** Closes seen per symbol, oldest first (raw price units as floats; ratios only). */
const closes = new Map<string, number[]>();
/** Highest close since each held position was first seen. */
const peakClose = new Map<string, number>();
let firstRebalanceSeq = FIRST_DECISION_SEQ;
let nextRebalanceSeq = Number.POSITIVE_INFINITY;
let rebalancesDone = 0;
let filledTrades = 0;
/** Buys chosen at a rebalance whose sells must fill first: symbol -> target value (quote units). */
let queuedBuys: Array<readonly [string, bigint]> | null = null;

function logReturn(symbol: string, lookback: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= lookback) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - lookback];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVolatility(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 12); i < series.length; i++) {
    if (series[i] > 0 && series[i - 1] > 0) rets.push(Math.log(series[i] / series[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function score(symbol: string): number | null {
  let weighted = 0;
  let weightSum = 0;
  for (const [lookback, weight] of LOOKBACKS) {
    const r = logReturn(symbol, lookback);
    if (r === null) continue;
    weighted += weight * (r / Math.sqrt(lookback));
    weightSum += weight;
  }
  if (weightSum === 0) return null;
  return weighted / weightSum - VOL_PENALTY * hourlyVolatility(symbol);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Total exposure from the median symbol's trend: full, reduced, or defensive. */
function exposureFor(state: BarsState): number {
  const rets: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 12) ?? logReturn(symbol, 6) ?? logReturn(symbol, 3);
    if (r !== null) rets.push(r);
  }
  if (rets.length === 0) return 0.6;
  const med = median(rets);
  if (med > 0.005) return 1.0;
  if (med > -0.02) return 0.6;
  return 0.3;
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

/** Turn desired target values into buy orders, capped by cash and weight room. */
function makeBuys(state: BarsState, targets: ReadonlyArray<readonly [string, bigint]>): BuyInput[] {
  const orders: BuyInput[] = [];
  let cashLeft = (state.cash * 99n) / 100n;
  for (const [symbol, targetValue] of targets) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const held = state.positions.get(symbol);
    const currentValue = held === undefined ? 0n : state.value(symbol, held.qty);
    let need = targetValue - currentValue;
    const room = (state.weightRoom(symbol) * 98n) / 100n;
    if (need > room) need = room;
    if (need > cashLeft) need = cashLeft;
    // Keep modelled price impact small relative to the fee: shrink very
    // large orders against a thin pool rather than paying for size.
    const impact = state.impactBps(symbol, need > 0n ? need : 0n);
    if (impact !== null && impact > 50n) need = (need * 50n) / impact;
    if (need < minNotional(state)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: need, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= need;
  }
  return orders;
}

function rebalance(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  const scored = state.hello.symbols
    .map(({ symbol }) => ({ symbol, value: score(symbol) }))
    .filter((x): x is { symbol: string; value: number } => x.value !== null && state.close(x.symbol) !== null)
    .sort((a, b) => b.value - a.value);
  if (scored.length === 0) return [];

  // Full-weight slots for positive momentum; half-weight defensive fillers
  // keep at least two symbols held when nothing clears the threshold.
  const weights = new Map<string, number>();
  for (const x of scored.slice(0, TOP_N)) {
    if (x.value > SCORE_THRESHOLD) weights.set(x.symbol, 1);
  }
  const anyPositive = weights.size > 0;
  for (const x of scored) {
    if (weights.size >= 2) break;
    if (!weights.has(x.symbol)) weights.set(x.symbol, 0.5);
  }

  let exposure = exposureFor(state);
  if (!anyPositive) exposure = Math.min(exposure, 0.3);
  const historyBars = Math.max(...[...closes.values()].map((s) => s.length), 0);
  if (rebalancesDone === 0 && historyBars < 24) exposure *= FIRST_TRANCHE;
  rebalancesDone++;

  // Minimum-trades guardrail: well into the window, if too few trades have
  // filled, rotate the weakest holding into the best non-held symbol and
  // rebalance with no tolerance band.
  const tradesShort = state.seq - firstRebalanceSeq >= 36 && filledTrades < 9;
  if (tradesShort && state.positions.size > 0) {
    const heldRanked = scored.filter((x) => state.positions.has(x.symbol));
    const replacement = scored.find((x) => !state.positions.has(x.symbol) && !weights.has(x.symbol));
    const weakest = heldRanked[heldRanked.length - 1];
    if (weakest !== undefined && replacement !== undefined) {
      weights.delete(weakest.symbol);
      weights.set(replacement.symbol, 0.75);
    }
  }

  const weightSum = [...weights.values()].reduce((a, x) => a + x, 0);
  const targets = new Map<string, bigint>();
  for (const [symbol, w] of weights) {
    const fraction = Math.min(MAX_WEIGHT, (exposure * w) / weightSum);
    targets.set(symbol, BigInt(Math.floor(equity * fraction)));
  }

  const sells: SellInput[] = [];
  for (const [symbol, held] of state.positions) {
    const value = state.value(symbol, held.qty);
    const target = targets.get(symbol);
    if (target === undefined) {
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (value > target && (tradesShort || value > (target * 115n) / 100n)) {
      const excessFraction = 1 - Number(target) / Number(value);
      const qty = BigInt(Math.floor(Number(held.qty) * excessFraction));
      if (qty > 0n && value - target >= minNotional(state)) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }

  const buyTargets: Array<readonly [string, bigint]> = [];
  const minBuy = BigInt(Math.max(25_000_000, Math.floor(equity * (tradesShort ? 0.002 : 0.01))));
  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    const currentValue = held === undefined ? 0n : state.value(symbol, held.qty);
    if (target - currentValue > minBuy) buyTargets.push([symbol, target] as const);
  }

  if (sells.length > 0) {
    // Sell proceeds land at the next open and cannot fund same-reply buys.
    queuedBuys = buyTargets;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }
  return makeBuys(state, buyTargets);
}

await runBars({
  onHello(state) {
    firstRebalanceSeq = Math.max(state.warmupBars, FIRST_DECISION_SEQ);
    nextRebalanceSeq = firstRebalanceSeq;
  },
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      closes.set(bar.symbol, series);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    // Track peak closes for the trailing stop; forget symbols no longer held.
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? c, c));
    }
    if (state.warmingUp) return [];

    // Hourly stop rules first; a stopped position is re-entered only at a
    // later rebalance if its score earns a slot again.
    const stops: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      const close = state.close(symbol);
      const peak = peakClose.get(symbol);
      const costStop = Number(value) < Number(held.cost) * (1 - STOP_LOSS);
      const trailStop = close !== null && peak !== undefined && Number(close) < peak * (1 - TRAILING_STOP);
      if (costStop || trailStop) {
        stops.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (stops.length > 0) return stops.slice(0, state.hello.caps.max_orders_per_bar);

    if (queuedBuys !== null) {
      const targets = queuedBuys;
      queuedBuys = null;
      return makeBuys(state, targets);
    }
    if (batch.seq < nextRebalanceSeq) return [];
    nextRebalanceSeq = batch.seq + REBALANCE_EVERY;
    return rebalance(state);
  },
});
