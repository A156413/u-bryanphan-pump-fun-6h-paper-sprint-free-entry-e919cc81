// Proven-momentum scalper for the pump.fun replay arena (v2).
//
// Lesson from the first version, graded locally at -2.40 SOL over 203 round
// trips: buying fresh curves on the first sign of momentum is buying other
// people's exit liquidity. Fees (~1.25% a side plus priority fees) and the
// 2-slot fill latency mean a coin has to already be a proven winner before
// it is worth touching. So v2 waits for proof: dozens of trades, many
// distinct buyers, at least ~8 SOL of real reserve in the curve, price well
// above launch, creator has not sold, and no single wallet dominating the
// buy side. Then it scalps: take ~+22%, cut at ~-16%, and leave within a
// few minutes either way, because pump.fun momentum decays fast and a
// position held "to see" usually round-trips to the stop.
//
// Trade count is deliberately low (tens, not hundreds). A pace check keeps
// the 20-distinct-coin guardrail in reach: if round trips lag the pace a
// 6-hour window needs, the proof thresholds step down modestly (still
// proven coins, just less proven), never back to fresh-launch gambling.
//
// Deterministic: no clock, no randomness; Maps iterate in insertion order.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Sizing: the harness caps a buy at 1% of real reserve, so on an 8-35 SOL
// reserve curve the cap (0.08-0.35 SOL) is usually the binding constraint.
const TARGET_STAKE = 250_000_000n; // 0.25 SOL when the cap allows
const MIN_STAKE = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip bar
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 2500;

// Proof-of-life entry gates (strict tier; pace relaxation steps these down)
const MIN_REAL_RESERVE = 8_000_000_000n; // 8 SOL actually in the curve
const MAX_REAL_RESERVE = 60_000_000_000n; // near graduation: upside is capped
const MIN_TRADES = 50;
const MIN_UNIQUE_BUYERS = 40;
const MIN_BUY_SHARE = 0.58; // buy SOL / (buy + sell SOL) over the coin's life
const MIN_PRICE_RISE = 1.4; // vs launch price: already a winner
const MAX_PRICE_RISE = 6.0; // but not already vertical
const MAX_AGE_SLOTS = 12000; // ~80 minutes; older proven coins still qualify
const MAX_CREATOR_BUY_SHARE = 0.5;
const MAX_SINGLE_BUY_SHARE = 0.4;
const NEAR_PEAK = 0.85; // price must be within 15% of its peak (not rolling over)

// Exits: fast scalp, hard cut, short leash.
const TAKE_PROFIT = 1.20;
const STOP_LOSS = 0.82;
const TRAIL_ARM = 1.12;
const TRAIL_GIVEBACK = 0.92;
const TIME_STOP_SLOTS = 600; // ~4 minutes

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string | null;
  firstPrice: number | null;
  price: number | null;
  peakPrice: number | null;
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorBuySol: number;
  largestBuy: number;
  entered: boolean;
  entrySlot: number | null;
  entryPrice: number | null;
  peakSinceEntry: number | null;
  recent: Array<[number, number]>; // [slot, signed lamports]
  nameOk: boolean;
  lastTradeSlot: number;
  firstQualifiedSlot: number | null;
}

const coins = new Map<string, Coin>();
const soldMints = new Set<string>();
const pendingExit = new Set<string>();
let startSlot: number | null = null;
let roundTripsDone = 0;
let entriesMade = 0;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function newCoin(mint: string, slot: number): Coin {
  return {
    mint, createdSlot: slot, creator: null, firstPrice: null, price: null,
    peakPrice: null, trades: 0, buySol: 0, sellSol: 0, buyers: new Set(),
    creatorSold: false, creatorBuySol: 0, largestBuy: 0, entered: false,
    entrySlot: null, entryPrice: null, peakSinceEntry: null,
    recent: [], nameOk: true, lastTradeSlot: slot, firstQualifiedSlot: null,
  };
}

function noteBatch(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (!coin) {
      coin = newCoin(e.mint, e.slot);
      coins.set(e.mint, coin);
    }
    if (e.event === 'CreateEvent') {
      coin.createdSlot = e.slot;
      coin.creator = e.creator;
      coin.nameOk = (`${e.name} ${e.symbol}`).trim().length >= 2;
      const p = priceOf(state, e.mint);
      if (p !== null && coin.firstPrice === null) {
        coin.firstPrice = p;
        coin.price = p;
        coin.peakPrice = p;
      }
    } else if (e.event === 'TradeEvent') {
      const amount = Number(BigInt(e.quote_amount || e.sol_amount));
      coin.trades += 1;
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.buySol += amount;
        coin.buyers.add(e.user);
        if (amount > coin.largestBuy) coin.largestBuy = amount;
        if (coin.creator && e.user === coin.creator) coin.creatorBuySol += amount;
        coin.recent.push([e.slot, amount]);
      } else {
        coin.sellSol += amount;
        if (coin.creator && e.user === coin.creator) coin.creatorSold = true;
        coin.recent.push([e.slot, -amount]);
      }
      if (coin.recent.length > 60) coin.recent.splice(0, coin.recent.length - 60);
      const p = priceOf(state, e.mint);
      if (p !== null) {
        if (coin.firstPrice === null) coin.firstPrice = p;
        coin.price = p;
        if (coin.peakPrice === null || p > coin.peakPrice) coin.peakPrice = p;
        if (coin.entryPrice !== null && (coin.peakSinceEntry === null || p > coin.peakSinceEntry)) {
          coin.peakSinceEntry = p;
        }
      }
    }
  }
  // Marks keep a held coin's price current between its own trades.
  for (const m of batch.marks) {
    const coin = coins.get(m.mint);
    if (!coin) continue;
    const p = priceOf(state, m.mint);
    if (p !== null) {
      coin.price = p;
      if (coin.peakPrice === null || p > coin.peakPrice) coin.peakPrice = p;
      if (coin.entryPrice !== null && (coin.peakSinceEntry === null || p > coin.peakSinceEntry)) {
        coin.peakSinceEntry = p;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      const coin = coins.get(f.mint);
      const tokens = Number(BigInt(f.token_amount));
      if (coin && tokens > 0) {
        // Anchor exits to the actual fill (fees included), not the
        // decision-time price two slots earlier.
        coin.entryPrice = Number(BigInt(f.quote_lamports)) / tokens;
        coin.entrySlot = f.slot;
        coin.peakSinceEntry = coin.price;
      }
      continue;
    }
    if (f.side !== 'sell') continue;
    pendingExit.delete(f.mint);
    if (f.status === 'filled' && !f.client_id.startsWith('_') && !soldMints.has(f.mint)) {
      soldMints.add(f.mint);
      roundTripsDone += 1;
    }
  }
}

function recentFlow(coin: Coin, slot: number, window: number): [number, number] {
  let buy = 0;
  let sell = 0;
  for (const [s, amt] of coin.recent) {
    if (slot - s <= window) {
      if (amt >= 0) buy += amt;
      else sell -= amt;
    }
  }
  return [buy, sell];
}

// 0 = strict proof, 1/2 = stepped-down proof when round trips lag what the
// 20-coin guardrail needs. The target is a total (~26 round trips with
// headroom), not a rate forever: once that many are done, strict proof
// applies for the rest of the window however long it runs. Pace-wise that
// is roughly one finished round trip per 1800 slots after a warm-up, which
// clears the guardrail inside a 6h window (~54k slots) with time to spare.
function paceRelaxation(slot: number): number {
  if (startSlot === null) return 0;
  const elapsed = slot - startSlot;
  const expected = Math.min(26, Math.max(0, Math.floor((elapsed - 4000) / 1800)));
  const deficit = expected - (roundTripsDone + Math.floor(entriesMade / 2));
  if (deficit >= 7) return 2;
  if (deficit >= 4) return 1;
  return 0;
}

function entryScore(state: BotState, coin: Coin, slot: number, relax: number): number | null {
  if (coin.entered || coin.creatorSold || !coin.nameOk) return null;
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete) return null;
  const age = slot - coin.createdSlot;
  if (age < 5 || age > MAX_AGE_SLOTS) return null;
  const reserve = curve.real_quote_reserves;
  // Second family: a creator who has put serious SOL into their own curve
  // early (>= ~4.5 SOL) and has not sold any of it. That is skin in the
  // game most launches never show; follow it while the coin is young.
  if (
    age <= 1500 && coin.trades >= 7 && reserve >= 4_000_000_000n
    && coin.creatorBuySol >= (4.5 - relax * 0.75) * 1e9
    && coin.price !== null && coin.firstPrice !== null
    && coin.price / coin.firstPrice <= 4.0
    && (coin.peakPrice === null || coin.price >= coin.peakPrice * NEAR_PEAK)
    && slot - coin.lastTradeSlot <= 120
  ) {
    if (coin.firstQualifiedSlot === null) coin.firstQualifiedSlot = slot;
    if (slot - coin.firstQualifiedSlot > 300) {
      coin.entered = true;
      return null;
    }
    return 40 + Math.min(coin.creatorBuySol / 1e9, 12);
  }
  const minReserve = relax === 0 ? MIN_REAL_RESERVE : relax === 1 ? 5_000_000_000n : 3_000_000_000n;
  if (reserve < minReserve || reserve > MAX_REAL_RESERVE) return null;
  if (coin.trades < MIN_TRADES - relax * 8) return null;
  if (coin.buyers.size < MIN_UNIQUE_BUYERS - relax * 8) return null;
  const total = coin.buySol + coin.sellSol;
  if (total <= 0 || coin.buySol / total < MIN_BUY_SHARE - relax * 0.03) return null;
  if (coin.buySol > 0) {
    if (coin.creatorBuySol / coin.buySol > MAX_CREATOR_BUY_SHARE) return null;
    if (coin.largestBuy / coin.buySol > MAX_SINGLE_BUY_SHARE) return null;
  }
  if (coin.price === null || coin.firstPrice === null) return null;
  const rise = coin.price / coin.firstPrice;
  if (rise < MIN_PRICE_RISE - relax * 0.15 || rise > MAX_PRICE_RISE) return null;
  if (coin.peakPrice !== null && coin.price < coin.peakPrice * NEAR_PEAK) return null;
  // Freshness: only buy a coin that is trading right now, and only within
  // a short window of first qualifying. A candidate left waiting while all
  // position slots were busy is stale by the time a slot frees; buying it
  // then is buying the rollover.
  if (slot - coin.lastTradeSlot > 120) return null;
  if (coin.firstQualifiedSlot === null) coin.firstQualifiedSlot = slot;
  if (slot - coin.firstQualifiedSlot > 300) {
    coin.entered = true; // expired candidate: never revisit
    return null;
  }
  // Flow over the last ~4 minutes must not be net distribution.
  const [buy, sell] = recentFlow(coin, slot, 600);
  if (sell > buy * 1.25) return null;
  // Rank simultaneous candidates: breadth and depth first, then how much
  // room is left before the rise looks exhausted.
  return (
    Math.min(coin.buyers.size, 60)
    + Math.min(Number(reserve) / 1e9, 40) * 0.6
    + (coin.buySol / total) * 12
    - Math.max(0, rise - 2.5) * 3
    - age / 1500
  );
}

function shouldExit(state: BotState, coin: Coin | undefined, slot: number): boolean {
  if (!coin || coin.price === null || coin.entryPrice === null) return false;
  const mult = coin.price / coin.entryPrice;
  if (mult >= TAKE_PROFIT) return true;
  if (mult <= STOP_LOSS) return true;
  const peak = coin.peakSinceEntry ?? coin.price;
  if (peak / coin.entryPrice >= TRAIL_ARM && coin.price <= peak * TRAIL_GIVEBACK) return true;
  if (slot - (coin.entrySlot ?? slot) >= TIME_STOP_SLOTS) return true;
  const curve = state.curves.get(coin.mint);
  if (curve && curve.real_quote_reserves < SOL && mult < 1.0) return true;
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot === null) startSlot = slot;
  noteBatch(state, batch);

  const caps = state.hello.caps;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const orders: OrderInput[] = [];

  // Exits first: freeing a slot matters more than a new entry.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= caps.max_orders_per_batch) break;
    if (pendingExit.has(mint)) continue;
    const coin = coins.get(mint);
    if (coin && coin.entryPrice === null && coin.price !== null) {
      coin.entryPrice = coin.price;
      coin.entrySlot = slot;
      coin.peakSinceEntry = coin.price;
    }
    if (shouldExit(state, coin, slot)) {
      orders.push({
        side: 'sell', mint, token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingExit.add(mint);
      free -= tx;
    }
  }

  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  if (slotsFree > 0 && orders.length < caps.max_orders_per_batch) {
    const relax = paceRelaxation(slot);
    const ranked: Array<[number, string]> = [];
    for (const [mint, coin] of coins) {
      if (state.positions.has(mint)) continue;
      const score = entryScore(state, coin, slot, relax);
      if (score !== null) ranked.push([-score, mint]);
    }
    ranked.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
    for (const [, mint] of ranked) {
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      const stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (stake < MIN_STAKE) continue;
      if (free < stake + tx) break;
      const coin = coins.get(mint)!;
      orders.push({
        side: 'buy', mint, quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coin.entered = true;
      coin.entrySlot = slot;
      coin.entryPrice = coin.price;
      coin.peakSinceEntry = coin.price;
      entriesMade += 1;
      free -= stake + tx;
      slotsFree -= 1;
    }
  }
  return orders;
}

await runBot({ onBatch });
