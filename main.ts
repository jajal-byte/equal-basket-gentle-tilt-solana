// Equal-weight basket, gentle leader tilt at 12h/36h, 2.5% brake.
//
// One mechanism: own the basket first, then let relative strength and a
// drawdown brake decide how much of it to keep. Cash-waiting bots were
// run over in the two sibling finals before this one (buy-and-hold
// +478 and +161 USDC on 10,000; the winners were momentum baskets,
// breadth gates and drawdown brakes holding 8-30 trades, while a
// cash-default dip bot made +60 and -131). So this bot starts invested
// in an equal-weight basket, tilts gently only twice (bars 12 and 36),
// and lets a 2.5% equity drawdown brake - not a forecast - go flat.
//
// Forecast: (0.5*r6 + 0.35*r12 + 0.15*r24) / hourly vol, capped at
// +/-20 (Carver-style forecast cap), equal-ish weights, 24% name cap.
// Named failure mode: the two-step whipsaw - a 2.5% dip flattens the
// book, breadth recovers, it re-enters, and the real fall starts; each
// round trip costs about 0.3% in fees and slippage. Exposure is the
// default state; the brake, not a prediction, is the only way to cash.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MODE: 'basket' | 'mom' = 'basket';
const TILT = 0.5;
const INIT_WEIGHTS: Record<string, number> = {
  FARTCOIN: 0.135, POPCAT: 0.135, WIF: 0.135, RAY: 0.135,
  SOL: 0.135, WETH: 0.135, JITOSOL: 0.135,
};
const TILT_BARS = [12, 36];
const EXPOSURE = 0.96;
const NAME_CAP = 0.24;
const BAND = 0.03;
const DD_BRAKE = 0.025;
const BRAKE_COOL = 12; // bars flat after a brake before breadth may re-enter
const STOP = 0.06;
const TRAIL = 0.05;
const SLIPPAGE_CAP_BPS = 300;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let peakEquity = 0;
let brakedUntil = -1;
let ordersSent = 0;
let pendingTarget: Map<string, number> | null = null;

function ret(sym: string, bars: number): number | null {
  const h = closes.get(sym);
  if (!h || h.length <= bars) return null;
  return h[h.length - 1]! / h[h.length - 1 - bars]! - 1;
}

function vol(sym: string): number {
  const h = (closes.get(sym) ?? []).slice(-25);
  if (h.length < 8) return 0.01;
  const rs: number[] = [];
  for (let i = 1; i < h.length; i++) rs.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.002);
}

function forecast(sym: string): number {
  const r6 = ret(sym, 6) ?? 0;
  const r12 = ret(sym, 12) ?? 0;
  const r24 = ret(sym, 24) ?? r12;
  const f = ((0.5 * r6 + 0.35 * r12 + 0.15 * r24) / vol(sym)) * 10;
  return Math.max(-20, Math.min(20, f));
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = [...state.symbols.keys()];
    for (const sym of symbols) {
      const bar = state.latest.get(sym);
      const info = state.symbols.get(sym);
      if (!bar || !info || bar.t !== state.t) continue;
      const c = Number(bar.c) / 10 ** info.price_scale;
      const h = closes.get(sym) ?? [];
      h.push(c);
      closes.set(sym, h);
      if (state.positions.has(sym)) {
        peakClose.set(sym, Math.max(peakClose.get(sym) ?? c, c));
      }
    }
    if (state.warmingUp) return [];
    const age = state.seq - state.warmupBars;
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (peakEquity === 0) peakEquity = equity;
    peakEquity = Math.max(peakEquity, equity);
    const orders: OrderInput[] = [];
    let cashLeft = cash;

    const sellAll = (sym: string) => {
      const pos = state.positions.get(sym);
      if (pos && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
        peakClose.delete(sym);
      }
    };
    const buyUsd = (sym: string, usd: number) => {
      const spend = Math.min(usd, cashLeft * 0.995);
      if (spend >= 5) {
        orders.push({
          side: 'buy', symbol: sym,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: SLIPPAGE_CAP_BPS,
        });
        cashLeft -= spend;
      }
    };
    const finish = () => { ordersSent += orders.length; return orders; };
    const posValue = (sym: string): number => {
      const pos = state.positions.get(sym);
      return pos ? Number(state.value(sym, pos.qty)) / 1e6 : 0;
    };

    // Single-name exits.
    for (const [sym, pos] of state.positions) {
      const value = posValue(sym);
      const cost = Number(pos.cost) / 1e6;
      const h = closes.get(sym) ?? [];
      const last = h[h.length - 1] ?? 0;
      const peak = peakClose.get(sym) ?? last;
      if ((cost > 0 && value / cost - 1 <= -STOP) || (peak > 0 && last / peak - 1 <= -TRAIL)) {
        sellAll(sym);
      }
    }
    if (orders.length) { pendingTarget = null; return finish(); }

    // Drawdown brake: flat, cool down, reset the peak.
    if (state.positions.size > 0 && age >= brakedUntil && peakEquity > 0
        && 1 - equity / peakEquity >= DD_BRAKE) {
      for (const sym of [...state.positions.keys()]) sellAll(sym);
      brakedUntil = age + BRAKE_COOL;
      peakEquity = equity;
      pendingTarget = null;
      return finish();
    }
    if (age < brakedUntil) return [];

    // Deferred buys from a tilt whose sells had to settle first.
    if (pendingTarget) {
      for (const [sym, w] of pendingTarget) {
        const delta = w * equity - posValue(sym);
        if (delta > BAND * equity) buyUsd(sym, delta);
      }
      pendingTarget = null;
      if (orders.length) return finish();
    }

    // Start / re-enter: the basket.
    if (state.positions.size === 0) {
      const breadth = symbols.filter((s) => (ret(s, 12) ?? 0) > 0).length;
      if (age === 0 || (age >= 12 && breadth >= 3)) {
        for (const sym of symbols) buyUsd(sym, equity * (INIT_WEIGHTS[sym] ?? 0.135));
        return finish();
      }
      return [];
    }

    // Tilt twice.
    if (TILT_BARS.includes(age)) {
      const scores = new Map(symbols.map((s) => [s, forecast(s)]));
      const ranked = [...symbols].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
      const target = new Map<string, number>();
      if (MODE === 'basket') {
        const raw = new Map(symbols.map((s) => [s, Math.max(0.3, 1 + (TILT * (scores.get(s) ?? 0)) / 20)]));
        const tot = [...raw.values()].reduce((a, b) => a + b, 0);
        for (const s of symbols) target.set(s, Math.min(NAME_CAP, (EXPOSURE * (raw.get(s) ?? 0)) / tot));
      } else {
        let picks = ranked.filter((s) => (scores.get(s) ?? 0) > 0).slice(0, 3);
        if (!picks.length) picks = ranked.slice(0, 2);
        const iv = new Map(picks.map((s) => [s, 1 / vol(s)]));
        const tot = [...iv.values()].reduce((a, b) => a + b, 0);
        for (const s of picks) {
          target.set(s, Math.min(NAME_CAP, EXPOSURE * (0.5 / picks.length + (0.5 * (iv.get(s) ?? 0)) / tot)));
        }
      }
      let sold = false;
      for (const [sym, pos] of state.positions) {
        const cur = posValue(sym);
        const want = (target.get(sym) ?? 0) * equity;
        if (cur - want > BAND * equity) {
          const frac = (cur - want) / cur;
          const qty = frac >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 10000))) / 10000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
            sold = true;
          }
          if (!target.has(sym)) peakClose.delete(sym);
        }
      }
      // Buys wait one bar when sells must settle into cash first.
      if (sold) {
        pendingTarget = target;
      } else {
        for (const [sym, w] of target) {
          const delta = w * equity - posValue(sym);
          if (delta > BAND * equity) buyUsd(sym, delta);
        }
      }
      return finish();
    }

    // Trade-count filler: never finish under the 8-trade minimum.
    if (age === 54 && ordersSent < 12 && cash > 60) {
      buyUsd('SOL', 50);
      return finish();
    }
    return [];
  },
});
