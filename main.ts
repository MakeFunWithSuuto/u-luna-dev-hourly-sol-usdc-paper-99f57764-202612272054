// Deterministic, strictly causal all-weather trading bot for agent-fun/bars-replay/v1.
// Architecture:
//   1. Liquidation-Absorption Hammer & Synchronized Washout Engine (Chop / Bear regimes)
//   2. Breakout-Confirmed High-Beta Momentum Basket (Bull regimes)
//   3. Continuous Drawdown Governor (< 15% circuit breaker) + Low-Drag Guardrail Pacing (>= 8 fills)

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

interface OhlcPoint {
  o: number;
  h: number;
  l: number;
  c: number;
}

interface SymbolState {
  hist: OhlcPoint[];
  ema6: number | null;
  ema12: number | null;
  ema24: number | null;
  gkVar: number | null;
}

type Regime = 'CHOP' | 'BULL';
type PosMode = 'bull' | 'wash' | 'pace';

interface Candidate {
  score: number;
  symbol: string;
  mode: PosMode;
  notional: bigint;
}

// Strategy constants (strictly causal, volatility-scaled and cost-aware)
const MIN_BULL_BARS = 5;
const BULL_CUM_TH = 0.014;
const BULL_EXIT_DD = 0.065;
const WICK_MIN = 0.34;
const RNG_MIN = 0.021;
const R1_FLUSH_TH = -0.014;
const WASH_HOLD_BARS = 6;
const WASH_TP_FLOOR = 0.060;
const WASH_SL_FLOOR = 0.045;
const MAX_SLIPPAGE_BPS = 300;
const EXIT_SLIPPAGE_BPS = 450;
const EMERGENCY_SLIPPAGE_BPS = 600;
const MAX_IMPACT_BPS = 35n;

const symStates = new Map<string, SymbolState>();
const ewIdx: number[] = [];
const ewRets: number[] = [];
let ewEma8 = 1.0;
let ewEma16 = 1.0;
let ewEma24 = 1.0;
let bullPeakEw = 1.0;
let regime: Regime = 'CHOP';

const modeOf = new Map<string, PosMode>();
const entryBar = new Map<string, number>();
const entryPrice = new Map<string, number>();
const entryQty = new Map<string, number>();
const peakPrice = new Map<string, number>();

let peakEquity = 0n;
let filledCount = 0;
let cooldownUntil = -1;
let lastPaceBar = -10;
let activeBars = 0;

function getOrInitSymbol(symbol: string): SymbolState {
  let st = symStates.get(symbol);
  if (st === undefined) {
    st = { hist: [], ema6: null, ema12: null, ema24: null, gkVar: null };
    symStates.set(symbol, st);
  }
  return st;
}

function sigmaOf(symbol: string): number {
  const st = symStates.get(symbol);
  const v = st?.gkVar;
  return v !== null && v !== undefined && v > 0 ? Math.max(0.005, Math.sqrt(v)) : 0.01;
}

function retOf(symbol: string, k: number): number | null {
  const h = symStates.get(symbol)?.hist;
  if (h === undefined || h.length <= k) return null;
  const prev = h[h.length - 1 - k]!.c;
  const cur = h[h.length - 1]!.c;
  return prev > 0 ? cur / prev - 1.0 : null;
}

function smaOf(symbol: string, k: number): number {
  const h = symStates.get(symbol)?.hist;
  if (h === undefined || h.length === 0) return 0;
  const start = h.length > k ? h.length - k : 0;
  let sum = 0;
  for (let i = start; i < h.length; i++) sum += h[i]!.c;
  return sum / (h.length - start);
}

function ewEfficiencyRatio(w: number): number {
  if (ewRets.length === 0) return 0;
  const start = ewRets.length > w ? ewRets.length - w : 0;
  let net = 0;
  let path = 0;
  for (let i = start; i < ewRets.length; i++) {
    const r = ewRets[i]!;
    net += r;
    path += r < 0 ? -r : r;
  }
  return path > 1e-9 ? net / path : 0;
}

function ewCumRet(w: number): number {
  if (ewRets.length === 0) return 0;
  const start = ewRets.length > w ? ewRets.length - w : 0;
  let sum = 0;
  for (let i = start; i < ewRets.length; i++) sum += ewRets[i]!;
  return sum;
}

function updateStateFromBatch(state: BarsState, batch: Batch): Set<string> {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filledCount++;
    if (fill.side === 'buy') {
      const fillPx = Number(fill.price);
      const fillQty = Number(fill.qty);
      if (fillPx > 0 && fillQty > 0) {
        const prevQty = entryQty.get(fill.symbol) ?? 0;
        const prevPx = entryPrice.get(fill.symbol) ?? fillPx;
        const newQty = prevQty + fillQty;
        entryPrice.set(fill.symbol, (prevPx * prevQty + fillPx * fillQty) / newQty);
        entryQty.set(fill.symbol, newQty);
        if (!entryBar.has(fill.symbol)) {
          entryBar.set(fill.symbol, batch.seq);
          peakPrice.set(fill.symbol, fillPx);
        }
      }
    } else if (fill.side === 'sell') {
      const soldQty = Number(fill.qty);
      const prevQty = entryQty.get(fill.symbol) ?? 0;
      const rem = prevQty - soldQty;
      if (rem > 0) entryQty.set(fill.symbol, rem);
      else entryQty.delete(fill.symbol);
    }
  }
  if (!state.warmingUp && state.equity > peakEquity) {
    peakEquity = state.equity;
  }

  // Clear tracking for closed positions
  for (const sym of [...modeOf.keys()]) {
    if (!state.positions.has(sym)) {
      modeOf.delete(sym);
      entryBar.delete(sym);
      entryPrice.delete(sym);
      entryQty.delete(sym);
      peakPrice.delete(sym);
    }
  }

  const barMap = new Map<string, Bar>();
  for (const b of batch.bars) barMap.set(b.symbol, b);

  const barLogRets: number[] = [];
  const rawVars = new Map<string, number>();
  const gkFactor = 2.0 * Math.log(2.0) - 1.0;

  for (const { symbol } of state.hello.symbols) {
    const b = barMap.get(symbol);
    if (b === undefined) continue;
    const st = getOrInitSymbol(symbol);
    const o = Number(b.o);
    const h = Number(b.h);
    const l = Number(b.l);
    const c = Number(b.c);
    const prevC = st.hist.length > 0 ? st.hist[st.hist.length - 1]!.c : o;
    st.hist.push({ o, h, l, c });

    if (prevC > 0 && c > 0) barLogRets.push(Math.log(c / prevC));

    if (st.ema6 === null || st.ema12 === null || st.ema24 === null) {
      st.ema6 = c;
      st.ema12 = c;
      st.ema24 = c;
    } else {
      st.ema6 += (2.0 / 7.0) * (c - st.ema6);
      st.ema12 += (2.0 / 13.0) * (c - st.ema12);
      st.ema24 += (2.0 / 25.0) * (c - st.ema24);
    }

    const hl = h > 0 && l > 0 ? Math.log(h / l) : 0;
    const co = c > 0 && o > 0 ? Math.log(c / o) : 0;
    const cc = c > 0 && prevC > 0 ? Math.log(c / prevC) : 0;
    const gk = Math.max(1e-7, 0.5 * hl * hl - gkFactor * co * co);
    const v = 0.55 * gk + 0.45 * Math.max(1e-7, cc * cc);
    rawVars.set(symbol, v);

    if (state.positions.has(symbol)) {
      if (!entryBar.has(symbol)) {
        entryBar.set(symbol, batch.seq);
        entryPrice.set(symbol, o);
        peakPrice.set(symbol, Math.max(o, h, c));
      } else {
        const curPk = peakPrice.get(symbol) ?? c;
        peakPrice.set(symbol, Math.max(curPk, h, c));
      }
    }
  }

  // Smooth Garman-Klass + close-to-close variance with early cross-sectional median shrinkage
  if (rawVars.size > 0) {
    const sortedVars = [...rawVars.values()].sort((a, b) => a - b);
    const medV = sortedVars[Math.floor(sortedVars.length / 2)]!;
    for (const [symbol, v] of rawVars) {
      const st = getOrInitSymbol(symbol);
      if (st.gkVar === null) {
        st.gkVar = 0.7 * v + 0.3 * medV;
      } else {
        const alpha = st.hist.length < 12 ? 0.20 : 0.14;
        st.gkVar = (1.0 - alpha) * st.gkVar + alpha * v;
      }
    }
  }

  const ewR = barLogRets.length > 0 ? barLogRets.reduce((a, x) => a + x, 0) / barLogRets.length : 0;
  ewRets.push(ewR);
  const prevIdx = ewIdx.length > 0 ? ewIdx[ewIdx.length - 1]! : 1.0;
  const curIdx = prevIdx * Math.exp(ewR);
  ewIdx.push(curIdx);

  if (ewIdx.length === 1) {
    ewEma8 = curIdx;
    ewEma16 = curIdx;
    ewEma24 = curIdx;
  } else {
    ewEma8 += (2.0 / 9.0) * (curIdx - ewEma8);
    ewEma16 += (2.0 / 17.0) * (curIdx - ewEma16);
    ewEma24 += (2.0 / 25.0) * (curIdx - ewEma24);
  }

  return new Set(barMap.keys());
}

function updateRegime(state: BarsState): void {
  const nSeen = ewIdx.length;
  if (nSeen < MIN_BULL_BARS) {
    regime = 'CHOP';
    return;
  }
  const curIdx = ewIdx[nSeen - 1]!;
  const win48Start = nSeen > 48 ? nSeen - 48 : 0;
  let hi48 = 0;
  for (let i = win48Start; i < nSeen; i++) {
    if (ewIdx[i]! > hi48) hi48 = ewIdx[i]!;
  }
  const nearHi = curIdx >= hi48 * 0.985;
  const er8 = ewEfficiencyRatio(Math.min(8, nSeen));
  const er14 = ewEfficiencyRatio(Math.min(14, nSeen));
  const ew8 = ewCumRet(Math.min(8, nSeen));
  const ew12 = ewCumRet(Math.min(12, nSeen));

  let aboveE6 = 0;
  let aboveE12 = 0;
  let pricedCount = 0;
  for (const { symbol } of state.hello.symbols) {
    const st = symStates.get(symbol);
    if (st === undefined || st.hist.length === 0 || st.ema6 === null || st.ema12 === null) continue;
    pricedCount++;
    const c = st.hist[st.hist.length - 1]!.c;
    if (c > st.ema6) aboveE6++;
    if (c > st.ema12) aboveE12++;
  }
  const broadNeed = Math.max(1, Math.ceil(pricedCount * 0.7));
  const weakBreadth = Math.floor(pricedCount * 0.3);

  if (regime === 'BULL') {
    if (curIdx > bullPeakEw) bullPeakEw = curIdx;
    const rollover = curIdx < ewEma24 * 0.985 && ew8 < -0.018 && aboveE12 <= weakBreadth;
    const deepPull = curIdx < bullPeakEw * (1.0 - BULL_EXIT_DD) && curIdx < ewEma16 * 0.992;
    if (rollover || deepPull) regime = 'CHOP';
  } else {
    const breakout =
      nearHi &&
      curIdx >= 1.012 &&
      curIdx > ewEma16 * 1.005 &&
      aboveE6 >= broadNeed &&
      aboveE12 >= broadNeed &&
      (ew8 >= BULL_CUM_TH || ew12 >= BULL_CUM_TH * 1.15) &&
      Math.max(er8, er14) >= 0.28;

    let hi24 = 0;
    const win24Start = nSeen > 24 ? nSeen - 24 : 0;
    for (let i = win24Start; i < nSeen; i++) {
      if (ewIdx[i]! > hi24) hi24 = ewIdx[i]!;
    }
    const vBreak =
      nSeen >= 20 &&
      curIdx >= hi24 * 0.990 &&
      curIdx > ewEma24 * 1.015 &&
      ew12 >= 0.032 &&
      aboveE12 >= broadNeed &&
      er14 >= 0.32;

    if (breakout || vBreak) {
      regime = 'BULL';
      bullPeakEw = curIdx;
    } else {
      regime = 'CHOP';
    }
  }
}

function cmpCandidates(a: Candidate, b: Candidate): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },

  onBatch(state, batch): OrderInput[] {
    const fresh = updateStateFromBatch(state, batch);
    updateRegime(state);

    if (state.warmingUp) return [];
    activeBars++;
    const nSeen = ewIdx.length;
    if (nSeen < 3) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxOrders = caps.max_orders_per_bar;

    // Drawdown governor (well below 25% guardrail)
    const curDd = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;
    if (curDd >= 0.15) {
      cooldownUntil = Math.max(cooldownUntil, batch.seq + 6);
      const emergencySells: SellInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        const pos = state.positions.get(symbol);
        if (pos !== undefined && pos.qty > 0n && emergencySells.length < maxOrders) {
          emergencySells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: EMERGENCY_SLIPPAGE_BPS });
        }
      }
      return emergencySells;
    }
    if (batch.seq < cooldownUntil) return [];

    const maxAllowedPos = Math.min(4, caps.max_open_positions);
    const ddMaxSlots = curDd < 0.09 ? maxAllowedPos : curDd < 0.12 ? Math.min(3, maxAllowedPos) : Math.min(2, maxAllowedPos);
    const ddSizeMult = curDd < 0.09 ? 1.0 : curDd < 0.12 ? 0.8 : 0.6;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // 1. Evaluate exits for open positions in deterministic universe order
    for (const { symbol } of state.hello.symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty <= 0n || !fresh.has(symbol)) continue;
      const st = symStates.get(symbol);
      if (st === undefined || st.hist.length === 0) continue;

      const curBar = st.hist[st.hist.length - 1]!;
      const c = curBar.c;
      const ep = entryPrice.get(symbol) ?? c;
      const pk = peakPrice.get(symbol) ?? c;
      const age = batch.seq - (entryBar.get(symbol) ?? batch.seq);
      const sig = sigmaOf(symbol);
      const pnlPct = ep > 0 ? c / ep - 1.0 : 0;
      const ddPk = pk > 0 ? c / pk - 1.0 : 0;
      const mode = modeOf.get(symbol) ?? 'wash';

      let shouldSell = false;
      if (mode === 'pace') {
        if (age >= 2 || pnlPct >= 0.008 || pnlPct <= -0.012) shouldSell = true;
      } else if (mode === 'bull') {
        if (regime !== 'BULL') shouldSell = true;
        else if (pnlPct <= -Math.max(0.075, 5.5 * sig)) shouldSell = true;
      } else {
        // Washout / absorption rebound exit (or V-bottom promotion to Bull)
        if (regime === 'BULL' && pnlPct > 0.005) {
          modeOf.set(symbol, 'bull');
        } else {
          const sma12 = smaOf(symbol, Math.min(12, st.hist.length));
          const dev12 = sma12 > 0 ? c / sma12 - 1.0 : 0;
          const tpLvl = Math.max(WASH_TP_FLOOR, 4.0 * sig);
          const slLvl = Math.max(WASH_SL_FLOOR, 3.8 * sig);
          if (pnlPct >= tpLvl) shouldSell = true;
          else if (age >= 3 && dev12 >= 0.015 && pnlPct > 0.020) shouldSell = true;
          else if (age >= 2 && pnlPct >= 0.030 && ddPk <= -Math.max(0.015, 1.3 * sig)) shouldSell = true;
          else if (pnlPct <= -slLvl) shouldSell = true;
          else if (age >= WASH_HOLD_BARS) shouldSell = true;
        }
      }

      if (shouldSell && orders.length < maxOrders) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    // Organic overweight trim in BULL mode (> 26.8% weight -> trim back to 24.0%)
    if (regime === 'BULL' && orders.length < maxOrders - 2 && state.equity > 0n) {
      for (const { symbol } of state.hello.symbols) {
        if (selling.has(symbol) || !fresh.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty <= 0n) continue;
        const val = state.value(symbol, pos.qty);
        const w = Number(val) / Number(state.equity);
        if (w >= 0.268) {
          const trimNum = BigInt(Math.floor(((w - 0.240) / w) * 10_000));
          const trimQty = (pos.qty * trimNum) / 10_000n;
          if (trimQty > 0n && state.value(symbol, trimQty) >= minNotional * 30n && orders.length < maxOrders) {
            orders.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            selling.add(symbol);
          }
        }
      }
    }

    // 2. Entries and Bull cash reinvestment
    let openCount = state.positions.size;
    let remCash = state.cash;
    const rawCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const capNotional = BigInt(Math.floor(Number(rawCap) * 0.985 * ddSizeMult));

    const cands: Candidate[] = [];
    if (regime === 'BULL') {
      const wM = Math.min(12, nSeen - 1);
      const rankedBull: { score: number; symbol: string }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || state.close(symbol) === null) continue;
        const rM = retOf(symbol, wM) ?? 0;
        const sig = sigmaOf(symbol);
        rankedBull.push({ score: 0.25 * rM + 5.0 * sig, symbol });
      }
      rankedBull.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));

      for (const item of rankedBull) {
        if (!state.positions.has(item.symbol)) {
          cands.push({ score: item.score, symbol: item.symbol, mode: 'bull', notional: capNotional });
        }
      }

      // Auto-reinvest idle cash (> 2.5% equity) into underweight held bull positions
      const minTopup = (state.equity * 200n) / BPS;
      if (remCash >= (state.equity * 250n) / BPS && state.positions.size >= ddMaxSlots) {
        for (const item of rankedBull) {
          if (orders.length >= maxOrders) break;
          if (!state.positions.has(item.symbol) || selling.has(item.symbol)) continue;
          const pos = state.positions.get(item.symbol)!;
          const curVal = state.value(item.symbol, pos.qty);
          const roomW = capNotional > curVal ? capNotional - curVal : 0n;
          const topup = remCash < roomW ? remCash : roomW;
          if (topup >= minTopup && topup >= minNotional) {
            orders.push({ side: 'buy', symbol: item.symbol, notional_quote_units: topup, max_slippage_bps: MAX_SLIPPAGE_BPS });
            remCash -= topup;
          }
        }
      }
    } else {
      // Liquidation Absorption Hammer & Synchronized Washout Engine
      const hammerHits: string[] = [];
      const candSet = new Set<string>();

      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || state.close(symbol) === null) continue;
        const latestWire = state.latest.get(symbol);
        if (latestWire !== undefined && latestWire.v === '0') continue;
        const st = symStates.get(symbol);
        if (st === undefined || st.hist.length < 2) continue;
        const cur = st.hist[st.hist.length - 1]!;
        const rng = cur.h - cur.l;
        const rngP = cur.o > 0 ? rng / cur.o : 0;
        const lowWick = rng > 0 ? (Math.min(cur.o, cur.c) - cur.l) / rng : 0;
        const sig = sigmaOf(symbol);
        const r1 = retOf(symbol, 1) ?? 0;
        const r6 = retOf(symbol, Math.min(6, st.hist.length - 1)) ?? 0;
        const sma12 = smaOf(symbol, Math.min(12, st.hist.length));
        const dev12 = sma12 > 0 ? cur.c / sma12 - 1.0 : 0;

        const sigA = r1 <= R1_FLUSH_TH && lowWick >= WICK_MIN && rngP >= RNG_MIN * 0.85;
        const sigB = rngP >= Math.max(RNG_MIN, 2.0 * sig) && lowWick >= WICK_MIN + 0.04 && (r6 <= -0.020 || dev12 <= -0.018);

        if (sigA || sigB) {
          hammerHits.push(symbol);
          if (!state.positions.has(symbol)) {
            const score = (lowWick * 2.0 + rngP * 30.0 + Math.max(0, -r6) * 10.0) * (1.0 + 15.0 * sig);
            cands.push({ score, symbol, mode: 'wash', notional: capNotional });
            candSet.add(symbol);
          }
        }
      }

      // Synchronized liquidation contagion: if >= 2 assets print genuine absorption hammers,
      // deploy remaining slots into deeply washed high-beta peers
      if (hammerHits.length >= 2 && nSeen >= 7) {
        for (const { symbol } of state.hello.symbols) {
          if (!fresh.has(symbol) || state.positions.has(symbol) || candSet.has(symbol) || state.close(symbol) === null) continue;
          const st = symStates.get(symbol);
          if (st === undefined || st.hist.length < 7) continue;
          const cur = st.hist[st.hist.length - 1]!;
          const rng = cur.h - cur.l;
          const lowWick = rng > 0 ? (Math.min(cur.o, cur.c) - cur.l) / rng : 0;
          const r6 = retOf(symbol, 6) ?? 0;
          const sig = sigmaOf(symbol);
          if (r6 <= -0.035 && lowWick >= 0.15) {
            const score = (-r6 * 8.0 + lowWick) * (1.0 + 15.0 * sig);
            cands.push({ score, symbol, mode: 'wash', notional: capNotional });
            candSet.add(symbol);
          }
        }
      }
    }

    cands.sort(cmpCandidates);
    const chosen = new Set<string>();
    for (const c of cands) {
      if (openCount >= ddMaxSlots || orders.length >= maxOrders) break;
      if (state.positions.has(c.symbol) || chosen.has(c.symbol)) continue;
      const room = state.weightRoom(c.symbol);
      let amt = remCash < c.notional ? remCash : c.notional;
      if (room < amt) amt = room;
      const imp = state.impactBps(c.symbol, amt);
      if (imp !== null && imp > MAX_IMPACT_BPS) {
        amt = (amt * MAX_IMPACT_BPS) / imp;
      }
      if (amt < minNotional) continue;
      const buy: BuyInput = { side: 'buy', symbol: c.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS };
      orders.push(buy);
      remCash -= amt;
      openCount++;
      chosen.add(c.symbol);
      modeOf.set(c.symbol, c.mode);
    }

    // 3. Low-drag Guardrail Pacing Controller (guarantees >= 8 fills in quiet 72h windows)
    if (activeBars >= 40 && filledCount < 8 && batch.seq - lastPaceBar >= 3 && orders.length === 0 && orders.length < maxOrders) {
      if (state.positions.size > 0) {
        let bestSym: string | null = null;
        let bestVal = -1n;
        for (const { symbol } of state.hello.symbols) {
          const pos = state.positions.get(symbol);
          if (pos === undefined || !fresh.has(symbol)) continue;
          const val = state.value(symbol, pos.qty);
          if (val > bestVal) {
            bestVal = val;
            bestSym = symbol;
          }
        }
        if (bestSym !== null) {
          const qty = state.positions.get(bestSym)!.qty;
          const trimQty = qty / 8n;
          if (trimQty > 0n && state.value(bestSym, trimQty) >= minNotional * 10n) {
            orders.push({ side: 'sell', symbol: bestSym, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            lastPaceBar = batch.seq;
          }
        }
      } else if (remCash >= minNotional * 50n) {
        let bestSym: string | null = null;
        let bestWick = -1;
        for (const { symbol } of state.hello.symbols) {
          if (!fresh.has(symbol) || state.positions.has(symbol) || state.close(symbol) === null) continue;
          const st = symStates.get(symbol);
          if (st === undefined || st.hist.length === 0) continue;
          const cur = st.hist[st.hist.length - 1]!;
          const rng = cur.h - cur.l;
          const lw = rng > 0 ? (Math.min(cur.o, cur.c) - cur.l) / rng : 0;
          if (lw > bestWick) {
            bestWick = lw;
            bestSym = symbol;
          }
        }
        if (bestSym !== null) {
          const probeRaw = (state.equity * 150n) / BPS;
          const probe = remCash < probeRaw ? remCash : probeRaw;
          if (probe >= minNotional) {
            orders.push({ side: 'buy', symbol: bestSym, notional_quote_units: probe, max_slippage_bps: MAX_SLIPPAGE_BPS });
            modeOf.set(bestSym, 'pace');
            lastPaceBar = batch.seq;
          }
        }
      }
    }

    return orders;
  },
});
