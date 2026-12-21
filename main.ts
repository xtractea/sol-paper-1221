// Calm Compass: a deterministic hourly rotation bot for the solana-bars-1h replay.
//
// Idea in one line: own only the handful of symbols whose recent hourly momentum is
// strongest after a volatility penalty, size them under the weight cap, leave the
// rest in cash, and let hard stops cut anything that breaks down between reviews.
//
// Why this shape for a 72-bar forward window scored against equal-weight
// buy-and-hold: the baseline spreads ~1/7 of equity over every symbol including
// the laggards and never de-risks. Concentrating (within the 25% cap) in the
// current leaders, staging the first entry while history is still short, and
// rotating on a fixed 6-bar cadence with hysteresis keeps exposure to whatever
// is actually trending while paying the 15 bps round-trip cost only when the
// ranking genuinely changes. No randomness, no clock, no network: the same bars
// always produce the same orders, byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (fixed constants; nothing is read from the environment) ----
const MAX_HOLDINGS = 5; // leaders held at once (the two weakest sit out)
const TARGET_WEIGHT = 0.19; // per holding at a full review (cap is 0.25)
const STARTER_WEIGHT = 0.1; // per holding on the very first, thin-history entry
const REVIEW_EVERY = 6; // bars between ranking reviews
const FIRST_REVIEW_AT = 5; // first full review once 6 closes exist
const STOP_LOSS = 0.06; // sell all if position value falls 6% under its cost
const TRAIL_STOP = 0.07; // sell all if close falls 7% under its peak since entry
const COOLDOWN_BARS = 6; // bars a stopped-out symbol sits out before re-entry
const VOL_HALVE = 0.035; // hourly stdev above this halves a new buy
const VOL_SKIP = 0.06; // hourly stdev above this blocks a new buy entirely
const KEEP_MARGIN = 0.004; // incumbents keep their seat unless beaten by this score
const REBALANCE_BAND = 0.05; // ignore weight drift smaller than 5% of equity
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 250; // exits (especially stops) should fill, not bounce

interface Track {
  closes: number[]; // scaled closes, oldest first
  barReturns: number[]; // close/open - 1 of each bar seen
  rangePos: number[]; // (close-low)/(high-low) of each bar, 0..1
  peak: number; // highest close since the position was opened (0 when flat)
  cooldownUntil: number; // seq before which the symbol may not be re-bought
}

const tracks = new Map<string, Track>();
let fillsSeen = 0;
let starterDone = false;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], barReturns: [], rangePos: [], peak: 0, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Log return over the last `bars` closes, or null when history is too short. */
function horizonReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const from = closes[closes.length - 1 - bars]!;
  const to = closes[closes.length - 1]!;
  if (from <= 0 || to <= 0) return null;
  return Math.log(to / from);
}

/** Stdev of the last up-to-12 hourly log returns; 0 with fewer than 3 closes. */
function hourlyVol(closes: number[]): number {
  const n = Math.min(closes.length - 1, 12);
  if (n < 2) return 0;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

/**
 * Momentum score: a weighted blend of 3/6/12/24-bar log returns (shorter
 * horizons weigh more; missing horizons renormalise away), minus a volatility
 * penalty so a calm +2% beats a chaotic +2%. With only one bar of history the
 * score falls back to that bar's own return and where it closed in its range.
 */
function score(t: Track): number {
  const horizons: Array<[number, number]> = [
    [3, 0.35],
    [6, 0.3],
    [12, 0.2],
    [24, 0.15],
  ];
  let weighted = 0;
  let weights = 0;
  for (const [bars, w] of horizons) {
    const r = horizonReturn(t.closes, bars);
    if (r !== null) {
      weighted += w * r;
      weights += w;
    }
  }
  if (weights === 0) {
    const barRet = t.barReturns[t.barReturns.length - 1] ?? 0;
    const pos = t.rangePos[t.rangePos.length - 1] ?? 0.5;
    return barRet + 0.01 * (pos - 0.5);
  }
  return weighted / weights - 0.6 * hourlyVol(t.closes);
}

/** Trend gate for new money: the 6-bar return (or the bar itself, early on). */
function trendOk(t: Track): boolean {
  const r6 = horizonReturn(t.closes, 6) ?? horizonReturn(t.closes, 3);
  if (r6 !== null) return r6 > -0.005;
  return (t.barReturns[t.barReturns.length - 1] ?? 0) > -0.01;
}

/**
 * Absolute-momentum regime scale (dual momentum): relative ranking picks *what*
 * to own, this decides *how much* of the book is invested at all. The median
 * 6-bar return across the universe is the regime gauge — in a broad slide the
 * leaders are merely falling slowest, and cash beats them; in a broad rise the
 * book runs at full target weight so it can outrun equal-weight buy-and-hold.
 * Before 6 closes exist the median bar return stands in, damped.
 */
function regimeScale(state: BarsState): number {
  const gauges: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = track(symbol);
    const r = horizonReturn(t.closes, 6) ?? horizonReturn(t.closes, 3);
    if (r !== null) gauges.push(r);
    else if (t.barReturns.length > 0) gauges.push((t.barReturns[t.barReturns.length - 1] ?? 0) * 3);
  }
  if (gauges.length === 0) return 0.5;
  gauges.sort((a, b) => a - b);
  const median = gauges[Math.floor(gauges.length / 2)]!;
  if (median > 0) return 1;
  if (median > -0.01) return 0.65;
  if (median > -0.025) return 0.35;
  return 0.15;
}

interface Ranked {
  symbol: string;
  score: number;
  vol: number;
  held: boolean;
}

function rankAll(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const t = track(symbol);
    if (t.closes.length === 0) continue;
    ranked.push({
      symbol,
      score: score(t),
      vol: hourlyVol(t.closes),
      held: (state.positions.get(symbol)?.qty ?? 0n) > 0n,
    });
  }
  // Deterministic: score descending, symbol ascending as the tie-break.
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

/**
 * Pick the target set: the top MAX_HOLDINGS by score, except an incumbent just
 * outside the cut keeps its seat when it is within KEEP_MARGIN of the symbol
 * that would replace it (hysteresis against churn). Symbols in stop cooldown
 * or failing the trend/volatility gates cannot take a new seat, but an
 * incumbent that merely fails a gate is only dropped by rank, not by the gate.
 */
function pickTargets(state: BarsState, ranked: Ranked[]): Set<string> {
  const eligible = ranked.filter((r) => {
    if (r.held) return true;
    const t = track(r.symbol);
    return state.seq >= t.cooldownUntil && trendOk(t) && r.vol <= VOL_SKIP;
  });
  const targets = new Set(eligible.slice(0, MAX_HOLDINGS).map((r) => r.symbol));
  for (const r of eligible) {
    if (r.held && !targets.has(r.symbol)) {
      const weakest = eligible
        .filter((e) => targets.has(e.symbol) && !e.held)
        .sort((a, b) => a.score - b.score)[0];
      if (weakest !== undefined && r.score >= weakest.score - KEEP_MARGIN) {
        targets.delete(weakest.symbol);
        targets.add(r.symbol);
      }
    }
  }
  return targets;
}

/**
 * Per-symbol target weight: the regime-scaled base, halved when the symbol's
 * own momentum score is negative (owning the least-bad laggard at full size is
 * how rotation books bleed in a slide) and capped at half size when its hourly
 * volatility is extreme.
 */
function symbolWeight(r: Ranked, baseWeight: number): number {
  let w = baseWeight;
  if (r.score < 0) w *= 0.5;
  if (r.vol > VOL_HALVE) w = Math.min(w, TARGET_WEIGHT / 2);
  return w;
}

function onBatch(state: BarsState, batch: { bars: readonly { symbol: string; o: string; h: string; l: string; c: string }[]; fills: readonly { status: string }[] }): OrderInput[] {
  // Fold this batch's bars into the per-symbol history first.
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const scale = 10 ** meta.price_scale;
    const o = Number(BigInt(bar.o)) / scale;
    const h = Number(BigInt(bar.h)) / scale;
    const l = Number(BigInt(bar.l)) / scale;
    const c = Number(BigInt(bar.c)) / scale;
    const t = track(bar.symbol);
    t.closes.push(c);
    t.barReturns.push(o > 0 ? c / o - 1 : 0);
    t.rangePos.push(h > l ? Math.min(1, Math.max(0, (c - l) / (h - l))) : 0.5);
    if ((state.positions.get(bar.symbol)?.qty ?? 0n) > 0n && c > t.peak) t.peak = c;
  }
  for (const fill of batch.fills) if (fill.status === 'filled') fillsSeen++;

  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  const soldThisBar = new Set<string>();

  // 1) Risk exits run every bar, review or not: hard stop under cost, or a
  //    trailing stop under the peak close since entry. Either sells the whole
  //    position and starts the re-entry cooldown.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const t = track(symbol);
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    const lastClose = t.closes[t.closes.length - 1] ?? 0;
    const hardStop = cost > 0 && value < cost * (1 - STOP_LOSS);
    const trailStop = t.peak > 0 && lastClose > 0 && lastClose < t.peak * (1 - TRAIL_STOP);
    if (hardStop || trailStop) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      soldThisBar.add(symbol);
      t.peak = 0;
      t.cooldownUntil = state.seq + COOLDOWN_BARS;
    }
  }

  // 2) Entries/rotation only on schedule: a half-size starter on the first
  //    tradable bar (thin history), then full reviews every REVIEW_EVERY bars.
  const tradableSeq = state.seq - state.warmupBars;
  const isStarter = !starterDone;
  const isReview = tradableSeq >= FIRST_REVIEW_AT && (tradableSeq - FIRST_REVIEW_AT) % REVIEW_EVERY === 0;
  // Guardrail insurance: if fills are somehow still scarce late in the window,
  // review off-schedule too (the minimum-trades bar is 8).
  const needsTrades = tradableSeq >= 40 && fillsSeen < 10 && tradableSeq % 3 === 0;
  if (!isStarter && !isReview && !needsTrades) return orders;
  starterDone = true;

  const ranked = rankAll(state);
  if (ranked.length === 0) return orders;
  const targets = pickTargets(state, ranked);
  const baseWeight = isStarter && !isReview ? STARTER_WEIGHT : TARGET_WEIGHT;
  const targetWeight = baseWeight * regimeScale(state);

  // Sell incumbents that lost their seat (whole position; rotation is binary).
  for (const r of ranked) {
    if (!r.held || targets.has(r.symbol) || soldThisBar.has(r.symbol)) continue;
    const pos = state.positions.get(r.symbol)!;
    orders.push({ side: 'sell', symbol: r.symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    soldThisBar.add(r.symbol);
    track(r.symbol).peak = 0;
  }

  // Trim holdings that sit well above their (regime-scaled) target: this is
  // how the book actually de-risks when the regime gauge rolls over, instead
  // of only refusing new buys while old weight rides the slide down.
  for (const r of ranked) {
    if (!r.held || !targets.has(r.symbol) || soldThisBar.has(r.symbol)) continue;
    const pos = state.positions.get(r.symbol)!;
    const heldValue = Number(state.value(r.symbol, pos.qty));
    const goal = symbolWeight(r, targetWeight) * equity;
    const excess = heldValue - goal;
    if (excess <= REBALANCE_BAND * equity || heldValue <= 0) continue;
    const qty = (pos.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(heldValue));
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol: r.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    soldThisBar.add(r.symbol);
  }

  // Buy toward target weight. Sells in this same reply do not fund buys, so
  // spend only from cash on hand; a shortfall simply tops up next review.
  let cashLeft = state.cash;
  for (const r of ranked) {
    if (!targets.has(r.symbol) || soldThisBar.has(r.symbol)) continue;
    const pos = state.positions.get(r.symbol);
    const heldValue = pos === undefined ? 0 : Number(state.value(r.symbol, pos.qty));
    const want = symbolWeight(r, targetWeight) * equity - heldValue;
    if (want <= REBALANCE_BAND * equity && heldValue > 0) continue; // drift too small to pay fees on
    if (want <= 0) continue;
    let spend = BigInt(Math.floor(want));
    const room = state.weightRoom(r.symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    // Skip a buy whose modelled pool impact alone would eat the edge.
    const impact = state.impactBps(r.symbol, spend);
    if (impact !== null && impact > 25n) continue;
    orders.push({ side: 'buy', symbol: r.symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cashLeft -= spend;
    const t = track(r.symbol);
    if (t.peak === 0) t.peak = t.closes[t.closes.length - 1] ?? 0;
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
