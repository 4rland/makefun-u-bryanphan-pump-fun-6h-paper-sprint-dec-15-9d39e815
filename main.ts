// Pullback buyer for pump.fun bonding curves (pumpfun-replay/v2, agent-fun/replay/v2).
//
// Why this shape: chasing fresh-coin momentum loses to the 2-slot latency fill plus the
// ~1.25% curve fee on each side (~2.5% round trip). The only setup with positive expectancy
// we have measured is an established curve that has pulled back from its local peak while
// buying renews: deep curves (reserve >= 30 SOL) at size on a >3x buy imbalance, shallower
// established curves (12-30 SOL) only small and only on a >8x imbalance.
// Entries are sized under the per-batch cap (1% of real reserve), exits are disciplined:
// take-profit / trailing stop, hard stop, and a time stop. Decisions come only from the
// hello/batch/orders slot stream: no clock, no randomness, no network, so two executions
// produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy parameters (swept on the dev window; v1 at 12-35 SOL reserve / ratio 2.5
// lost -0.46 SOL over 92 coins, so entries are now two-tier and far more selective) ----
// Primary tier: deep curves (reserve >= 30 SOL) carry the size; the size cap there
// (1% of reserve) also allows a meaningful stake. Secondary tier (12-30 SOL) only trades
// on an extreme buy imbalance and at small size: it exists so a quiet final window still
// reaches the 20-coin round-trip guardrail without diluting the primary edge.
const RESERVE_MIN = 12; // SOL of real reserve: established, not fresh
const RESERVE_MAX = 80;
const PRIMARY_RESERVE_MIN = 30;
const PULLBACK_MIN = 0.07; // price at least 7% below local peak
const PULLBACK_MAX = 0.12; // ...but not more than 12% (that is a breakdown, not a dip)
const BUY_RATIO_MIN = 3; // primary: recent buy SOL / recent sell SOL
const SECONDARY_BUY_RATIO_MIN = 8;
const RECENT_WINDOW_SLOTS = 900; // ~6 minutes of flow
const MIN_RECENT_BUY_SOL = 2.0;
const MIN_TRADES = 50;
const PEAK_MAX_AGE_SLOTS = 4500;
const STAKE_LAMPORTS = 500_000_000n; // 0.5 SOL primary, further capped by maxBuyLamports
const SECONDARY_STAKE_LAMPORTS = 100_000_000n; // 0.1 SOL secondary
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2000;
const TAKE_PROFIT = 0.12; // +12% vs entry price (fees included in cost)
const TRAIL_ARM = 0.05; // trailing stop arms after +5%
const TRAIL_GIVEBACK = 0.03; // sell if price falls 3% from position peak
const STOP_LOSS = -0.08;
const TIME_STOP_SLOTS = 1800; // ~12 min: exit if not working
const HARD_TIME_STOP_SLOTS = 3600;
const RELAX_AFTER_SLOTS = 40000; // guardrail fallback late in a 6h window

interface TradeRec { slot: number; isBuy: boolean; sol: number }
interface Coin {
  peak: number;
  peakSlot: number;
  lastPrice: number;
  trades: number;
  recent: TradeRec[];
  entered: boolean;
  entrySlot: number;
  entryPrice: number;
  posPeak: number;
  exitPending: boolean;
  buyPending: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let roundTripCoins = 0;
const countedRoundTrip = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      peak: 0, peakSlot: 0, lastPrice: 0, trades: 0, recent: [],
      entered: false, entrySlot: -1, entryPrice: 0, posPeak: 0,
      exitPending: false, buyPending: false,
    };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // Fills: learn entry price / clear pending flags / count round trips.
    for (const f of batch.fills) {
      const c = getCoin(f.mint);
      if (f.side === 'buy') {
        c.buyPending = false;
        if (f.status === 'filled' && BigInt(f.token_amount) > 0n) {
          c.entrySlot = slot;
          c.entryPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
          c.posPeak = c.entryPrice;
        } else if (f.status !== 'filled') {
          c.entered = false; // rejected/failed buy: coin may set up again later
        }
      } else {
        c.exitPending = false;
        if (f.status === 'filled' && !countedRoundTrip.has(f.mint)) {
          countedRoundTrip.add(f.mint);
          roundTripCoins += 1;
        }
      }
    }

    // Fold this batch's trades into per-coin flow / peak state.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = getCoin(e.mint);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p <= 0) continue;
      c.trades += 1;
      c.lastPrice = p;
      if (p > c.peak || slot - c.peakSlot > PEAK_MAX_AGE_SLOTS) {
        c.peak = p;
        c.peakSlot = slot;
      }
      c.recent.push({ slot, isBuy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9 });
      while (c.recent.length > 0 && slot - c.recent[0].slot > RECENT_WINDOW_SLOTS) c.recent.shift();
      if (c.recent.length > 200) c.recent.splice(0, c.recent.length - 200);
      touched.push(e.mint);
    }

    // ---- exits first: free slots before considering new buys ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const c = getCoin(mint);
      if (c.exitPending || c.entryPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0) continue;
      if (p > c.posPeak) c.posPeak = p;
      const ret = p / c.entryPrice - 1;
      const held = slot - c.entrySlot;
      const trailing = c.posPeak / c.entryPrice - 1 >= TRAIL_ARM && p <= c.posPeak * (1 - TRAIL_GIVEBACK);
      const shouldExit =
        ret >= TAKE_PROFIT ||
        trailing ||
        ret <= STOP_LOSS ||
        (held >= TIME_STOP_SLOTS && ret < 0.02) ||
        held >= HARD_TIME_STOP_SLOTS;
      if (shouldExit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        c.exitPending = true;
      }
    }

    // ---- entries ----
    const relaxed = slot - firstSlot > RELAX_AFTER_SLOTS && roundTripCoins + state.positions.size < 20;
    let free = state.freeCashLamports();
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const seen = new Set<string>();
    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch || slotsFree <= 0) break;
      if (seen.has(mint)) continue;
      seen.add(mint);
      const c = coins.get(mint);
      if (c === undefined || c.entered || c.buyPending) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / 1e9;
      const reserveMin = relaxed ? 6 : RESERVE_MIN;
      const reserveMax = relaxed ? 60 : RESERVE_MAX;
      if (reserveSol < reserveMin || reserveSol > reserveMax) continue;
      if (c.trades < (relaxed ? 15 : MIN_TRADES)) continue;
      if (c.peak <= 0 || slot - c.peakSlot > PEAK_MAX_AGE_SLOTS) continue;
      const pullback = 1 - c.lastPrice / c.peak;
      const pbMin = relaxed ? 0.03 : PULLBACK_MIN;
      const pbMax = relaxed ? 0.25 : PULLBACK_MAX;
      if (pullback < pbMin || pullback > pbMax) continue;
      let buySol = 0;
      let sellSol = 0;
      let buyCount = 0;
      for (const t of c.recent) {
        if (t.isBuy) { buySol += t.sol; buyCount += 1; } else { sellSol += t.sol; }
      }
      if (buySol < (relaxed ? 0.5 : MIN_RECENT_BUY_SOL) || buyCount < 3) continue;
      const ratio = buySol / Math.max(sellSol, 0.01);
      const primary = reserveSol >= PRIMARY_RESERVE_MIN;
      const ratioMin = relaxed ? 1.5 : primary ? BUY_RATIO_MIN : SECONDARY_BUY_RATIO_MIN;
      if (ratio < ratioMin) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = primary || relaxed ? STAKE_LAMPORTS : SECONDARY_STAKE_LAMPORTS;
      const capUse = (cap * 95n) / 100n;
      if (amount > capUse) amount = capUse;
      if (amount < 10_000_000n) continue; // guardrail round trip is >= 0.01 SOL
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      c.entered = true;
      c.buyPending = true;
      free -= amount + tx;
      slotsFree -= 1;
    }
    return orders;
  },
});
