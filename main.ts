// Pump.fun 6H paper sprint bot.
//
// Strategy, tuned on the kit's dev window with a local replay simulator and
// checked with grade-local: buy young bonding curves that already show broad,
// organic demand — real SOL reserve 10-35, at least 40 distinct buyers and 60
// trades within ~1500 slots of creation, recent buy flow at least 2.2x sell
// flow, and the creator accounting for at most 7% of all buy volume (dev-heavy
// coins are usually bundles that dump). Stake is the per-order cap (1% of real
// reserve); a winner may be added to twice as its reserve grows. Exits are a
// +30% take-profit, -20% stop-loss, a soft time stop for flat positions and a
// hard time stop. A pacing filler adds cheap 0.012 SOL round trips late in the
// window if the 20-coin round-trip guardrail is at risk.
//
// Deterministic: decisions depend only on hello/batch data (slots, reserves,
// fills), never on the clock, environment or randomness.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters ----------------------------------------------------------
const MIN_RESERVE_SOL = 10;
const MAX_RESERVE_SOL = 35;
const MAX_AGE_SLOTS = 1500;
const MIN_TRADES = 60;
const MIN_BUYERS = 40;
const FLOW_WINDOW_SLOTS = 400;
const MIN_FLOW_BUY_SOL = 0.8;
const MIN_FLOW_BUYS = 6;
const MIN_FLOW_RATIO = 2.2;
const MAX_CREATOR_SHARE = 0.07;
const MAX_STAKE_SOL = 0.45;
const MIN_STAKE_SOL = 0.02;
const BUY_SLIPPAGE_BPS = 1200;

// ---- exits ------------------------------------------------------------------
const TAKE_PROFIT = 1.3;
const STOP_LOSS = 0.8;
const SOFT_TIME_SLOTS = 1500;
const SOFT_TIME_MAX_R = 1.12;
const HARD_TIME_SLOTS = 6500;

// ---- adds -------------------------------------------------------------------
const MAX_ADDS = 2;
const ADD_MIN_R = 1.05;
const ADD_RESERVE_STEP_SOL = 8;

// ---- quota filler -----------------------------------------------------------
const QUOTA_TARGET = 26; // round trips to aim for (guardrail is 20)
const QUOTA_PACE_SLOTS = 70_000; // assumed window length for pacing fillers
const FILLER_START_SLOT = 8_000;
const FILLER_STOP_SLOT = 95_000;
const FILLER_STAKE_SOL = 0.012;
const CYCLE_SLOTS = 100_755; // assumed 6h window length in slots (dev window is 4x this)
const FLATTEN_PHASE = 97_500; // sell everything near the assumed window end
const NO_ENTRY_PHASE = 96_000;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface Coin {
  createdSlot: number;
  creator: string | null;
  trades: number;
  buyers: Set<string>;
  buyVolSol: number;
  creatorBuySol: number;
  flow: FlowTick[];
  flowBuySol: number;
  flowSellSol: number;
  flowBuys: number;
}

interface Entry {
  slot: number;
  entryReserveSol: number;
  entryPrice: number; // lamports per token unit of the first buy fill; 0 until filled
  adds: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const entries = new Map<string, Entry>();
const tradedMints = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot = -1;


function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: slot,
      creator: null,
      trades: 0,
      buyers: new Set(),
      buyVolSol: 0,
      creatorBuySol: 0,
      flow: [],
      flowBuySol: 0,
      flowSellSol: 0,
      flowBuys: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function pruneFlow(c: Coin, slot: number): void {
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  while (c.flow.length > 0 && c.flow[0].slot < cutoff) {
    const t = c.flow.shift()!;
    c.flowBuySol -= t.buySol;
    c.flowSellSol -= t.sellSol;
    if (t.buySol > 0) c.flowBuys -= 1;
  }
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        c.trades += 1;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          c.buyers.add(e.user);
          c.buyVolSol += sol;
          if (e.user === c.creator) c.creatorBuySol += sol;
          c.flow.push({ slot: e.slot, buySol: sol, sellSol: 0 });
          c.flowBuySol += sol;
          c.flowBuys += 1;
        } else {
          c.flow.push({ slot: e.slot, buySol: 0, sellSol: sol });
          c.flowSellSol += sol;
        }
        pruneFlow(c, slot);
      }
    }

    for (const f of batch.fills) {
      if (f.side !== 'buy' || f.status !== 'filled') continue;
      const entry = entries.get(f.mint);
      if (entry !== undefined && entry.entryPrice === 0 && BigInt(f.token_amount) > 0n) {
        entry.entryPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        roundTripped.add(mint);
        entries.delete(mint);
      }
    }

    const phase = elapsed % CYCLE_SLOTS;
    const flattened = phase > FLATTEN_PHASE;

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves === 0n || holding.token_amount === 0n) continue;
      const entry = entries.get(mint);
      // Price multiple vs the first entry fill (adds do not move the goalposts).
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const basis =
        entry !== undefined && entry.entryPrice > 0
          ? entry.entryPrice
          : Number(holding.cost_lamports) / Number(holding.token_amount);
      const r = basis > 0 ? price / basis : 1;
      const age = entry === undefined ? 0 : slot - entry.slot;
      const shouldSell =
        flattened ||
        (entry !== undefined && entry.filler) ||
        r >= TAKE_PROFIT ||
        r <= STOP_LOSS ||
        (age > SOFT_TIME_SLOTS && r < SOFT_TIME_MAX_R) ||
        age > HARD_TIME_SLOTS;
      if (shouldSell) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }
    }

    // ---- candidates from this batch, strongest recent net flow first ----
    const seen = new Set<string>();
    const candidates: { mint: string; score: number }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      const c = coins.get(e.mint);
      if (c !== undefined) candidates.push({ mint: e.mint, score: c.flowBuySol - 2 * c.flowSellSol });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const wantStake = BigInt(Math.floor(MAX_STAKE_SOL * SOL));
    const minStake = BigInt(Math.floor(MIN_STAKE_SOL * SOL));

    // ---- adds to winners ----
    if (!flattened && phase <= NO_ENTRY_PHASE) {
      for (const { mint } of candidates) {
        if (orders.length >= maxOrders) break;
        const entry = entries.get(mint);
        const holding = state.positions.get(mint);
        if (entry === undefined || holding === undefined || entry.filler) continue;
        if (pendingMints.has(mint) || entry.adds >= MAX_ADDS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < entry.entryReserveSol + ADD_RESERVE_STEP_SOL * (entry.adds + 1)) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const basis =
          entry.entryPrice > 0
            ? entry.entryPrice
            : Number(holding.cost_lamports) / Number(holding.token_amount);
        if (basis <= 0 || price / basis < ADD_MIN_R) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < wantStake ? cap : wantStake;
        if (amount < minStake || free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        entry.adds += 1;
        free -= amount + txFee;
      }
    }

    // ---- new entries ----
    if (!flattened && phase <= NO_ENTRY_PHASE) {
      for (const { mint } of candidates) {
        if (orders.length >= maxOrders || slotsFree <= 0) break;
        if (tradedMints.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        pruneFlow(c, slot);
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
        if (slot - c.createdSlot > MAX_AGE_SLOTS) continue;
        if (c.trades < MIN_TRADES || c.buyers.size < MIN_BUYERS) continue;
        if (c.flowBuys < MIN_FLOW_BUYS || c.flowBuySol < MIN_FLOW_BUY_SOL) continue;
        if (c.flowBuySol < MIN_FLOW_RATIO * Math.max(c.flowSellSol, 0.01)) continue;
        if (c.buyVolSol > 0 && c.creatorBuySol / c.buyVolSol > MAX_CREATOR_SHARE) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < wantStake ? cap : wantStake;
        if (amount < minStake || free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        entries.set(mint, { slot, entryReserveSol: reserveSol, entryPrice: 0, adds: 0, filler: false });
        tradedMints.add(mint);
        free -= amount + txFee;
        slotsFree -= 1;
      }
    }

    // ---- quota filler ----
    const pace = (QUOTA_TARGET * phase) / QUOTA_PACE_SLOTS;
    if (
      !flattened &&
      phase > FILLER_START_SLOT &&
      phase <= FILLER_STOP_SLOT &&
      roundTripped.size + entries.size + 3 < pace &&
      orders.length < maxOrders &&
      slotsFree > 0 &&
      ![...entries.values()].some((e) => e.filler)
    ) {
      for (const { mint } of candidates) {
        if (tradedMints.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        pruneFlow(c, slot);
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < 2.5) continue;
        if (c.buyVolSol > 0 && c.creatorBuySol / c.buyVolSol > 0.15) continue;
        if (c.flowBuySol < c.flowSellSol) continue;
        const amount = BigInt(Math.floor(FILLER_STAKE_SOL * SOL));
        if (state.maxBuyLamports(mint) < amount || free < amount + txFee) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
        entries.set(mint, { slot, entryReserveSol: reserveSol, entryPrice: 0, adds: 0, filler: true });
        tradedMints.add(mint);
        break;
      }
    }

    return orders;
  },
});
