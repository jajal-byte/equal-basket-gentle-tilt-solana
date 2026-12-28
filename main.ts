// equal-basket-gentle-tilt-solana
//
// A deliberately plain basket bot for agent-fun/bars-replay/v1. It starts
// equally weighted across seven names, then only leans gently toward the
// names whose recent, volatility-normalised momentum is strongest. The
// point is participation with bounded concentration, not prediction heroics:
// a hard equity brake and per-name exits cap the damage when the whole
// basket (or one member of it) rolls over.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const NAMES = 7;
const BASE_WEIGHT = 0.135; // 13.5% per name, 94.5% invested, 5.5% cash buffer
const MAX_WEIGHT = 0.24; // hard cap per name, whatever the tilt wants
const TILT_CAP = 0.2; // relative tilt is clamped to +/-20% of the base weight
const NO_TRADE_BAND = 0.03; // ignore weight gaps smaller than 3% of equity
const FIRST_TILT_BAR = 12;
const TILT_EVERY_BARS = 36;
const BRAKE_DRAWDOWN = 0.025; // flatten when equity is 2.5% below its peak
const BRAKE_WAIT_BARS = 11; // 12 bars counting the flatten decision bar itself
const NAME_STOP = 0.94; // exit a name worth 6% less than it cost
const TRAILING_STOP = 0.95; // or 5% below the best close seen while holding it

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const exited = new Set<string>();

let universe: string[] = [];
let peakEquity = 0;
let brakedUntilBar = -1;
let brakeFlattenSentAt = -1;
let pendingWeights: Map<string, number> | null = null;
let pendingBarsLeft = 0;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function logReturn(series: number[], barsBack: number): number | null {
  if (series.length <= barsBack) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - barsBack]!;
  if (!(now > 0) || !(then > 0)) return null;
  return Math.log(now / then);
}

/** Hourly volatility from the last day of closes, floored so quiet names do not explode the score. */
function hourlyVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const a = series[i - 1]!;
    const b = series[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

/**
 * Momentum forecast per name: 6h/12h/24h log returns, each divided by the
 * volatility expected over that horizon, blended toward the shorter legs.
 * A name that drifted up calmly scores above one that merely thrashed.
 */
function forecast(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const vol = hourlyVol(series);
  const legs: Array<[number, number]> = [
    [6, 0.45],
    [12, 0.35],
    [24, 0.2],
  ];
  let score = 0;
  let used = 0;
  for (const [horizon, weight] of legs) {
    const r = logReturn(series, horizon);
    if (r === null) continue;
    score += weight * (r / Math.sqrt(vol * Math.sqrt(horizon)));
    used += weight;
  }
  return used > 0 ? score / used : 0;
}

/** Target weights: equal base, gently tilted, renormalised, then capped per name. */
function targetWeights(tilt: boolean): Map<string, number> {
  const weights = new Map<string, number>();
  if (!tilt || universe.length === 0) {
    for (const s of universe) weights.set(s, BASE_WEIGHT);
    return weights;
  }
  const scores = universe.map((s) => forecast(s));
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  let total = 0;
  universe.forEach((s, i) => {
    // Only relative strength matters, so demean before tilting.
    const lean = clamp(0.12 * (scores[i]! - mean), -TILT_CAP, TILT_CAP);
    const w = BASE_WEIGHT * (1 + lean);
    weights.set(s, w);
    total += w;
  });
  const invested = BASE_WEIGHT * universe.length;
  for (const s of universe) weights.set(s, (weights.get(s)! / total) * invested);
  // Cap any name at 24% and hand the excess to the uncapped names.
  for (let pass = 0; pass < universe.length; pass++) {
    let excess = 0;
    let room = 0;
    for (const s of universe) {
      const w = weights.get(s)!;
      if (w > MAX_WEIGHT) {
        excess += w - MAX_WEIGHT;
        weights.set(s, MAX_WEIGHT);
      } else {
        room += MAX_WEIGHT - w;
      }
    }
    if (excess <= 0 || room <= 0) break;
    for (const s of universe) {
      const w = weights.get(s)!;
      if (w < MAX_WEIGHT) weights.set(s, w + excess * ((MAX_WEIGHT - w) / room));
    }
  }
  return weights;
}

/** Breadth has recovered when at least two thirds of the basket is up over the last six bars. */
function breadthRecovered(): boolean {
  let up = 0;
  let seen = 0;
  for (const s of universe) {
    const r = logReturn(closes.get(s) ?? [], 6);
    if (r === null) continue;
    seen++;
    if (r > 0) up++;
  }
  return seen > 0 && up * 3 >= seen * 2;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

/**
 * Slippage allowance: modelled impact plus the venue's own slippage plus a
 * buffer for the overnight-style gap between decision close and fill open.
 * Generous on purpose -- a rejected order here costs more than a slightly
 * worse fill, because the basket logic assumes the trade happened.
 */
function slippageBps(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const impactBps = impact === null ? 0 : Number(impact > 4000n ? 4000n : impact);
  return Math.round(clamp(200 + state.hello.fees.slippage_bps + impactBps, 200, 5000));
}

function sellOrder(state: BarsState, symbol: string, qty: bigint, approxValue: bigint): OrderInput | null {
  if (qty <= 0n) return null;
  return {
    side: 'sell',
    symbol,
    qty,
    max_slippage_bps: slippageBps(state, symbol, approxValue),
  };
}

function flattenAll(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const s of universe) {
    const pos = state.positions.get(s);
    if (pos === undefined || pos.qty <= 0n) continue;
    const order = sellOrder(state, s, pos.qty, positionValue(state, s));
    if (order !== null) orders.push(order);
  }
  return orders;
}

/**
 * Move toward target weights. Sells are issued for overweight names and buys
 * for underweight ones, but buys may only spend cash already in hand: sell
 * proceeds from this same reply cannot fund them. If cash falls short, the
 * leftover target is retried on the next bar via pendingWeights.
 */
function rebalance(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const band = NO_TRADE_BAND * equity;
  const sells: OrderInput[] = [];
  const buys: Array<{ symbol: string; want: bigint }> = [];

  for (const s of universe) {
    if (exited.has(s)) continue;
    const targetValue = (targets.get(s) ?? 0) * equity;
    const currentValue = Number(positionValue(state, s));
    const gap = targetValue - currentValue;
    if (Math.abs(gap) < band) continue;
    if (gap < 0) {
      const pos = state.positions.get(s);
      if (pos === undefined || pos.qty <= 0n || currentValue <= 0) continue;
      const sellValue = Math.min(-gap, currentValue);
      // Sell the same fraction of the holding as the value being trimmed.
      let qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.ceil(currentValue));
      if (sellValue >= currentValue * 0.999) qty = pos.qty;
      if (BigInt(Math.floor(sellValue)) < minNotional && qty !== pos.qty) continue;
      const order = sellOrder(state, s, qty, BigInt(Math.floor(sellValue)));
      if (order !== null) sells.push(order);
    } else {
      buys.push({ symbol: s, want: BigInt(Math.floor(gap)) });
    }
  }

  let cash = state.cash;
  const buyOrders: OrderInput[] = [];
  let shortfall = false;
  for (const buy of buys) {
    let amount = buy.want;
    const room = state.weightRoom(buy.symbol);
    if (amount > room) amount = room;
    if (amount > cash) {
      amount = cash;
      shortfall = true;
    }
    if (amount < minNotional) {
      if (buy.want >= minNotional) shortfall = true;
      continue;
    }
    buyOrders.push({
      side: 'buy',
      symbol: buy.symbol,
      notional_quote_units: amount,
      max_slippage_bps: slippageBps(state, buy.symbol, amount),
    });
    cash -= amount;
  }
  if (shortfall && sells.length > 0) {
    pendingWeights = targets;
    pendingBarsLeft = 2;
  }
  return [...sells, ...buyOrders];
}

await runBars({
  onHello(state) {
    const cap = Math.min(NAMES, state.hello.caps.max_open_positions);
    universe = state.hello.symbols.slice(0, cap).map((s) => s.symbol);
    for (const s of universe) closes.set(s, []);
    peakEquity = Number(state.equity);
  },

  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol);
      if (series === undefined) continue;
      const meta = state.symbols.get(bar.symbol);
      const scale = meta === undefined ? 0 : meta.price_scale;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      if (close > 0) {
        series.push(close);
        if (series.length > 96) series.shift();
      }
    }
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // Track the best close since each position was first seen, for the
    // trailing exit. Flat names forget their peak.
    for (const s of universe) {
      const series = closes.get(s) ?? [];
      const last = series[series.length - 1];
      if (state.positions.has(s) && last !== undefined) {
        peakClose.set(s, Math.max(peakClose.get(s) ?? last, last));
      } else if (!state.positions.has(s)) {
        peakClose.delete(s);
      }
    }

    // Equity brake: the basket as a whole is bleeding, so step aside
    // entirely rather than trimming name by name.
    const invested = universe.some((s) => state.positions.has(s));
    if (invested && bar > 0 && peakEquity > 0 && equity <= peakEquity * (1 - BRAKE_DRAWDOWN)) {
      if (brakedUntilBar < 0) {
        brakedUntilBar = bar + BRAKE_WAIT_BARS;
        brakeFlattenSentAt = bar;
        pendingWeights = null;
        exited.clear();
        return flattenAll(state).slice(0, maxOrders);
      }
      // A flatten order was rejected or only partly filled: retry while
      // anything is still held, but not on the very next bar, when the
      // original fills have not landed yet.
      if (bar >= brakeFlattenSentAt + 2) {
        brakeFlattenSentAt = bar;
        return flattenAll(state).slice(0, maxOrders);
      }
      return [];
    }

    if (brakedUntilBar >= 0) {
      if (invested) {
        // Still flattening. Even if equity bounced back above the brake
        // line meanwhile, the flatten must finish: retry it once the
        // previous attempt's fills have had a bar to land.
        if (bar >= brakeFlattenSentAt + 2) {
          brakeFlattenSentAt = bar;
          return flattenAll(state).slice(0, maxOrders);
        }
        return [];
      }
      if (bar < brakedUntilBar || !breadthRecovered()) return [];
      // Re-enter fresh: reset the peak so the brake measures the new leg.
      brakedUntilBar = -1;
      brakeFlattenSentAt = -1;
      peakEquity = equity;
      exited.clear();
      return rebalance(state, targetWeights(false)).slice(0, maxOrders);
    }

    // Per-name exits run every bar, ahead of any scheduled tilt.
    const exits: OrderInput[] = [];
    for (const s of universe) {
      const pos = state.positions.get(s);
      if (pos === undefined || pos.qty <= 0n) continue;
      const value = positionValue(state, s);
      const cost = pos.cost;
      const series = closes.get(s) ?? [];
      const last = series[series.length - 1];
      const peak = peakClose.get(s);
      const stoppedOut = cost > 0n && Number(value) <= Number(cost) * NAME_STOP;
      const trailedOut =
        last !== undefined && peak !== undefined && peak > 0 && last <= peak * TRAILING_STOP;
      if (stoppedOut || trailedOut) {
        const order = sellOrder(state, s, pos.qty, value);
        if (order !== null) {
          exits.push(order);
          exited.add(s);
        }
      }
    }
    if (exits.length > 0) return exits.slice(0, maxOrders);

    // Scheduled tilt, plus a short retry window when sell proceeds had to
    // land before the matching buys could be funded.
    const isTiltBar = bar >= FIRST_TILT_BAR && (bar - FIRST_TILT_BAR) % TILT_EVERY_BARS === 0;
    if (isTiltBar) {
      exited.clear();
      pendingWeights = null;
      return rebalance(state, targetWeights(true)).slice(0, maxOrders);
    }
    if (pendingWeights !== null && pendingBarsLeft > 0) {
      const targets = pendingWeights;
      pendingWeights = null;
      pendingBarsLeft--;
      return rebalance(state, targets).slice(0, maxOrders);
    }

    // Opening entry (and repair of any opening buy that was rejected):
    // keep topping the basket up to equal weight until the first tilt.
    if (bar < FIRST_TILT_BAR) {
      return rebalance(state, targetWeights(false)).slice(0, maxOrders);
    }
    return [];
  },
});
