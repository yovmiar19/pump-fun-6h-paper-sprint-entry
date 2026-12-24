// Pump.fun 6H Paper Sprint entry: deterministic momentum scalper.
//
// Idea: on pump.fun bonding curves most coins die, but a coin that is
// attracting a stream of distinct buyers and whose curve price is rising
// steadily (not in one vertical candle) tends to keep rising for a few
// minutes. We buy a small, capped stake into that flow and leave fast:
// take-profit, trailing stop from the post-entry peak, hard stop-loss and
// a time stop. At most 5 positions (the harness cap), each stake at most
// ~0.4 SOL of the 10 SOL paper capital, so even five total losses cannot
// breach the 50% max-drawdown guardrail. A relaxed fallback mode makes
// sure at least 20 coins get a >= 0.01 SOL round trip even in a quiet
// window. No randomness, no wall clock, no network: decisions depend only
// on the event stream, so two runs produce identical action logs.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// ---- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 2.0; // curve must already hold this much real SOL
const MAX_REAL_SOL = 78.0; // stay clear of the very end of the curve
const MIN_BUYERS = 6; // distinct buyers seen so far
const MIN_TRADES = 8;
const MAX_AGE_SLOTS = 6000; // only young coins (created this window)
const MOMENTUM_MIN = 0.04; // price up at least 4% over the lookback
const MOMENTUM_MAX = 0.9; // but not already parabolic
const LOOKBACK_SLOTS = 120; // momentum measured against price ~this long ago
const FLOW_WINDOW_SLOTS = 150; // net buy flow window
const MAX_SELL_SHARE = 0.35; // sells may be at most this share of recent flow

// ---- sizing --------------------------------------------------------------
const TARGET_STAKE = 300_000_000n; // 0.30 SOL
const MIN_STAKE = 15_000_000n; // 0.015 SOL, above the 0.01 round-trip floor
const MAX_ENTRIES_PER_MINT = 1;
const MAX_TOTAL_ENTRIES = 32; // fees eat frequent trading: stay selective
const REENTRY_COOLDOWN_SLOTS = 600;

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 0.35; // +35% from entry price
const TRAILING_STOP = 0.14; // -14% from post-entry peak
const STOP_LOSS = -0.16; // -16% from entry price
const TIME_STOP_SLOTS = 900; // leave if it has not worked by then
const TIME_STOP_MIN_GAIN = 0.03;
const MAX_HOLD_SLOTS = 4500;

// ---- guardrail fallback --------------------------------------------------
const ROUND_TRIP_TARGET = 24; // aim past the required 20
const FALLBACK_AFTER_SLOTS = 25000; // relax filters after this long

interface MintInfo {
  createdSlot: number | null;
  firstSeenSlot: number;
  price: number; // virtual quote / virtual token, scaled
  peakPrice: number;
  buyers: Set<string>;
  trades: number;
  // ring of recent (slot, price) samples, one per trade, capped
  samples: { slot: number; price: number }[];
  // recent flow: (slot, signed SOL) buys positive, sells negative
  flow: { slot: number; sol: number }[];
  entries: number;
  lastExitSlot: number;
  complete: boolean;
}

interface HoldingInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costLamports: bigint;
  selling: boolean;
}

const mints = new Map<string, MintInfo>();
const holdings = new Map<string, HoldingInfo>();
const pendingBuy = new Map<string, { slot: number; price: number }>();
let startSlot = -1;
let roundTrips = 0;
let totalEntries = 0;
const roundTripMints = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // scale to keep float precision: quote lamports per 1e6 token units
  return Number((vQuote * 1_000_000n) / vToken);
}

function infoFor(mint: string, slot: number): MintInfo {
  let info = mints.get(mint);
  if (info === undefined) {
    info = {
      createdSlot: null,
      firstSeenSlot: slot,
      price: 0,
      peakPrice: 0,
      buyers: new Set(),
      trades: 0,
      samples: [],
      flow: [],
      entries: 0,
      lastExitSlot: -1_000_000,
      complete: false,
    };
    mints.set(mint, info);
  }
  return info;
}

function priceAgo(info: MintInfo, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const s of info.samples) {
    if (s.slot <= target) best = s.price;
    else break;
  }
  return best;
}

function recentFlow(info: MintInfo, slot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const f of info.flow) {
    if (slot - f.slot > FLOW_WINDOW_SLOTS) continue;
    if (f.sol >= 0) buy += f.sol;
    else sell -= f.sol;
  }
  return { buy, sell };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();

    // ---- fold events into per-mint tracking ------------------------------
    for (const e of batch.events) {
      const info = infoFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        info.createdSlot = e.slot;
        info.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        info.peakPrice = info.price;
      } else if (e.event === 'TradeEvent') {
        info.trades += 1;
        info.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (info.price > info.peakPrice) info.peakPrice = info.price;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        info.flow.push({ slot: e.slot, sol: e.is_buy ? sol : -sol });
        if (info.flow.length > 400) info.flow.splice(0, info.flow.length - 400);
        info.samples.push({ slot: e.slot, price: info.price });
        if (info.samples.length > 600) info.samples.splice(0, info.samples.length - 600);
        if (e.is_buy && info.buyers.size < 200) info.buyers.add(e.user);
      } else {
        info.complete = true;
      }
    }

    // ---- fold fills: track entries, exits, round trips -------------------
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const pending = pendingBuy.get(f.client_id);
        pendingBuy.delete(f.client_id);
        if (f.status === 'filled') {
          const info = infoFor(f.mint, slot);
          holdings.set(f.mint, {
            entrySlot: slot,
            entryPrice: pending !== undefined && pending.price > 0 ? pending.price : info.price,
            peakPrice: info.price,
            costLamports: BigInt(f.quote_lamports),
            selling: false,
          });
        }
      } else {
        const held = holdings.get(f.mint);
        if (f.status === 'filled') {
          if (held !== undefined && held.costLamports >= 10_000_000n) {
            roundTrips += 1;
            roundTripMints.add(f.mint);
          }
          holdings.delete(f.mint);
          infoFor(f.mint, slot).lastExitSlot = slot;
        } else if (held !== undefined) {
          held.selling = false; // rejected/failed: try again next batch
        }
      }
    }
    // Positions the harness closed itself (complete/flatten/writeoff) vanish
    // from the account; drop our tracking for anything no longer held and
    // not awaiting a sell fill.
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) {
        const held = holdings.get(mint)!;
        if (!held.selling && held.costLamports >= 10_000_000n) {
          roundTrips += 1;
          roundTripMints.add(mint);
        }
        holdings.delete(mint);
        infoFor(mint, slot).lastExitSlot = slot;
      }
    }

    // ---- exits ------------------------------------------------------------
    for (const [mint, held] of holdings) {
      const pos = state.positions.get(mint);
      const info = mints.get(mint);
      if (pos === undefined || info === undefined || held.selling || info.complete) continue;
      if (info.price > held.peakPrice) held.peakPrice = info.price;
      if (held.entryPrice <= 0 || info.price <= 0) continue;
      const gain = info.price / held.entryPrice - 1;
      const fromPeak = held.peakPrice > 0 ? info.price / held.peakPrice - 1 : 0;
      const age = slot - held.entrySlot;
      const shouldSell =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (gain > 0.05 && fromPeak <= -TRAILING_STOP) ||
        (age >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) ||
        age >= MAX_HOLD_SLOTS;
      if (shouldSell && orders.length < caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        held.selling = true;
      }
    }

    // ---- entries ----------------------------------------------------------
    const elapsed = slot - startSlot;
    const fallback = elapsed >= FALLBACK_AFTER_SLOTS && roundTripMints.size < ROUND_TRIP_TARGET;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    // candidate mints touched by this batch, in event order, de-duplicated
    const touched: string[] = [];
    const seenTouched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
    }
    // score candidates so the strongest momentum wins a scarce slot
    const scored: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      const info = mints.get(mint)!;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || info.complete) continue;
      if (holdings.has(mint) || info.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - info.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint) pending = true;
      if (pending) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_STAKE) continue;
      const age = info.createdSlot !== null ? slot - info.createdSlot : slot - info.firstSeenSlot;
      const past = priceAgo(info, slot, LOOKBACK_SLOTS);
      const momentum = past > 0 && info.price > 0 ? info.price / past - 1 : 0;
      const flow = recentFlow(info, slot);
      const flowTotal = flow.buy + flow.sell;
      const sellShare = flowTotal > 0 ? flow.sell / flowTotal : 1;

      if (fallback) {
        // Guardrail mode: any live coin with real reserves and some buying.
        if (realSol < 1.0 || flow.buy <= 0) continue;
        scored.push({ mint, score: momentum });
        continue;
      }
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (age > MAX_AGE_SLOTS) continue;
      if (info.buyers.size < MIN_BUYERS || info.trades < MIN_TRADES) continue;
      if (momentum < MOMENTUM_MIN || momentum > MOMENTUM_MAX) continue;
      if (flow.buy < 0.3 || sellShare > MAX_SELL_SHARE) continue;
      if (info.price < info.peakPrice * 0.82) continue; // already rolling over
      scored.push({ mint, score: momentum + Math.min(flow.buy, 5) * 0.02 });
    }
    // Keep event order: sorting by raw momentum picks the most parabolic
  // coin in the batch, which is usually the top. First-come is calmer.

    for (const { mint } of scored) {
      if (!fallback && totalEntries >= MAX_TOTAL_ENTRIES) break;
      if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(mint);
      let stake = cap < TARGET_STAKE ? cap : TARGET_STAKE;
      if (fallback && stake > 20_000_000n) stake = 20_000_000n; // filler: tiny
      // keep a cash buffer so fees and later entries stay funded
      const budget = freeCash - LAMPORTS; // keep 1 SOL unspent
      if (stake > budget) stake = budget;
      if (stake < MIN_STAKE) continue;
      const info = mints.get(mint)!;
      const clientId = state.clientId();
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: 1500, client_id: clientId });
      pendingBuy.set(clientId, { slot, price: info.price });
      info.entries += 1;
      totalEntries += 1;
      freeCash -= stake + txFee;
      slotsFree -= 1;
    }

    return orders;
  },
});
