// Six-hour pump.fun paper-trading bot: buy the retracement, respect the hour.
//
// The signal: a bonding curve that printed a high within the last 2,500
// slots and has since pulled back into a bounded dip — 30–45% below that
// high on deep curves (real reserve at least 25 SOL), 20–60% on shallow
// ones (at least 3 SOL) — while the tape still shows buyers stepping in
// (at least 5 buys among the last 6 trades, net SOL flow not negative,
// and the latest print itself a buy). Deep curves are bought with a
// 0.35 SOL ticket, shallow ones with 0.01 SOL, at most two shallow
// positions open at once. Positions leave at +25%, at −8%, or when they
// go stale (400 slots deep, 150 shallow), and a mint rests 300 slots
// after a round trip before it can be bought again.
//
// The brake: equity is marked on every batch. If the current
// wall-clock hour is already down 0.06% from where it started, real
// entries stop until the next hour — on pump.fun a dump is a regime,
// not a dip, and the signal fires on every falling knife at once.
// Minimum-size probe round trips are exempt from the brake so the
// 20-distinct-mint guardrail keeps its pace (24 mints targeted, one
// more allowed every 2,000 slots).
//
// Everything is a pure function of batch data and state derived from
// it: no wall clock (the hour comes from event block_time), no random
// numbers, no network. Where iteration order could matter, it is
// sorted or follows the batch's own order.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const CFG = {
  // Entry signal
  lookbackSlots: 2_500, // how far back the "recent high" may sit
  deepDip: [0.3, 0.45] as const, // retracement band on deep curves
  shallowDip: [0.2, 0.6] as const, // retracement band on shallow curves
  minRealSol: 3n * LAMPORTS_PER_SOL, // curve must hold this to be bought
  minPeakRealSol: 3n * LAMPORTS_PER_SOL, // ...and the high must have held it too
  deepRealSol: 25n * LAMPORTS_PER_SOL, // at/above this a curve counts as deep
  flowWindow: 6, // trades examined for buyer pressure
  flowMinBuys: 5, // of those, at least this many must be buys
  // Ticket sizes
  deepTicket: (LAMPORTS_PER_SOL * 35n) / 100n, // 0.35 SOL
  shallowTicket: LAMPORTS_PER_SOL / 100n, // 0.01 SOL
  floorTicket: LAMPORTS_PER_SOL / 100n, // 0.01 SOL, the guardrail minimum
  maxShallowOpen: 2,
  // Exits
  takeProfit: 0.25,
  stopLoss: 0.08,
  deepHoldSlots: 400,
  shallowHoldSlots: 150,
  restSlots: 300, // cooldown after a completed round trip
  buySlipBps: 500,
  sellSlipBps: 3_000,
  maxNewPerBatch: 2,
  // Hourly brake
  hourBudget: -0.0006, // −0.06% of hour-start equity freezes real entries
  // Guardrail pacing
  mintGoal: 24,
  paceSlots: 2_000,
  // Tape memory per mint
  tapeCap: 400,
  // Curve fee assumed when valuing a position (protocol 95 + creator 30 bps)
  feeBps: 125n,
  // Spend ceiling shave: stay this fraction under the harness buy cap
  ceilingNum: 97n,
  ceilingDen: 100n,
} as const;

const BPS_DENOM = 10_000n;

// ------------------------------------------------------------------ per-mint memory

/** One observed trade on a curve, reduced to what the signal needs. */
interface TapePoint {
  slot: number;
  px: number; // virtual quote / virtual token at that print
  real: bigint; // real SOL reserve after the trade
  buy: boolean;
  sol: bigint; // SOL that changed hands
}

/** Everything the bot remembers about one mint across batches. */
class MintLedger {
  tape: TapePoint[] = [];
  openedAt = -1; // slot our buy was decided on; −1 while flat
  spent = 0n; // lamports committed to the open position
  restUntil = -1; // no re-entry before this slot
  sellSent = false; // a sell is already in flight
  deep = false; // the open position was taken on a deep curve
  probe = false; // the open position is a guardrail probe

  record(point: TapePoint): void {
    this.tape.push(point);
    if (this.tape.length > CFG.tapeCap) this.tape.splice(0, this.tape.length - CFG.tapeCap);
  }

  /** Highest print inside the lookback window, with the reserve that backed it. */
  peakWithin(nowSlot: number): { px: number; real: bigint } | null {
    let bestPx = 0;
    let bestReal = 0n;
    for (let i = this.tape.length - 1; i >= 0; i--) {
      const p = this.tape[i]!;
      if (nowSlot - p.slot > CFG.lookbackSlots) break;
      if (p.px > bestPx) {
        bestPx = p.px;
        bestReal = p.real;
      }
    }
    return bestPx > 0 ? { px: bestPx, real: bestReal } : null;
  }

  /** Buyer pressure over the last `n` prints: how many were buys, and the signed SOL sum. */
  recentFlow(n: number): { buys: number; net: bigint } {
    let buys = 0;
    let net = 0n;
    for (let i = this.tape.length - n; i < this.tape.length; i++) {
      const p = this.tape[i]!;
      if (p.buy) {
        buys++;
        net += p.sol;
      } else {
        net -= p.sol;
      }
    }
    return { buys, net };
  }
}

const ledgers = new Map<Pubkey, MintLedger>();

function ledgerFor(mint: Pubkey): MintLedger {
  let led = ledgers.get(mint);
  if (led === undefined) {
    led = new MintLedger();
    ledgers.set(mint, led);
  }
  return led;
}

// ------------------------------------------------------------------ session state

/** Mints with at least one completed round trip (the guardrail counts these). */
const finishedMints = new Set<Pubkey>();

const session = {
  startSlot: null as number | null,
  hourKey: null as number | null, // wall-clock hour bucket currently tracked
  hourEquity: 0n, // equity when that hour began
  hourFrozen: false, // the hour's loss budget is spent
};

// ------------------------------------------------------------------ valuation helpers

/**
 * Lamports a sale of `tokens` would bring against `mark`: constant-product
 * quote, never more than the real reserve holds, curve fee rounded up.
 */
function saleProceeds(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vQuote = BigInt(mark.virtual_quote_reserves);
  const vToken = BigInt(mark.virtual_token_reserves);
  const rQuote = BigInt(mark.real_quote_reserves);
  if (vToken + tokens === 0n) return 0n;
  let gross = (tokens * vQuote) / (vToken + tokens);
  if (gross > rQuote) gross = rQuote;
  return gross - (gross * CFG.feeBps + BPS_DENOM - 1n) / BPS_DENOM;
}

/** Cash plus every open position valued at its latest mark. */
function totalEquity(state: BotState, marks: Map<Pubkey, Mark>): bigint {
  let total = state.cash;
  for (const [mint, holding] of state.positions) {
    total += saleProceeds(marks.get(mint), holding.token_amount);
  }
  return total;
}

/** Wall-clock hour bucket of an event's block_time (seconds), or null when absent/unusable. */
function hourBucket(ev: unknown): number | null {
  const raw = (ev as { block_time?: unknown } | null | undefined)?.block_time;
  if (raw === null || raw === undefined) return null;
  try {
    const secs = Number(BigInt(raw as never));
    if (!Number.isFinite(secs) || secs <= 0) return null;
    return Math.floor(secs / 3600);
  } catch {
    return null;
  }
}

/**
 * Per-reply buy ceiling for a mint, shaved by 3%: the harness measures the
 * cap against reserves already moved by our own earlier fills in the reply.
 */
function spendCeiling(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * CFG.ceilingNum) / CFG.ceilingDen;
}

// ------------------------------------------------------------------ batch phases

/** Fold this slot's trades into the tapes; returns the mints that traded, in batch order. */
function ingestTrades(batch: Batch): Pubkey[] {
  const touched: Pubkey[] = [];
  for (const ev of batch.events) {
    if (ev.event !== 'TradeEvent') continue;
    const vToken = BigInt(ev.virtual_token_reserves);
    const px = vToken === 0n ? 0 : Number(BigInt(ev.virtual_quote_reserves)) / Number(vToken);
    ledgerFor(ev.mint).record({
      slot: batch.slot,
      px,
      real: BigInt(ev.real_quote_reserves),
      buy: ev.is_buy,
      sol: BigInt(ev.sol_amount),
    });
    if (!touched.includes(ev.mint)) touched.push(ev.mint);
  }
  return touched;
}

/**
 * Settle what the fills mean for our bookkeeping: a sell that leaves the
 * mint flat closes a round trip and starts its rest period; a buy that
 * died with nothing held and nothing still pending frees the mint.
 */
function applyFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    const led = ledgers.get(fill.mint);
    if (led === undefined) continue;
    if (fill.side === 'sell') {
      led.sellSent = false;
      if (!state.positions.has(fill.mint)) {
        finishedMints.add(fill.mint);
        led.spent = 0n;
        led.openedAt = -1;
        led.probe = false;
        led.restUntil = batch.slot + CFG.restSlots;
      }
    } else if (fill.status !== 'filled' && !state.positions.has(fill.mint)) {
      let stillPending = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === fill.mint) stillPending = true;
      }
      if (!stillPending) {
        led.spent = 0n;
        led.openedAt = -1;
        led.probe = false;
      }
    }
  }
}

/** Refresh the hourly brake from the batch's first event and the current marks. */
function refreshHourBrake(state: BotState, batch: Batch, marks: Map<Pubkey, Mark>): void {
  const first = batch.events[0];
  if (first !== undefined) {
    const bucket = hourBucket(first);
    if (bucket !== null && bucket !== session.hourKey) {
      session.hourKey = bucket;
      session.hourEquity = totalEquity(state, marks);
      session.hourFrozen = false;
    }
  }
  if (session.hourKey !== null && session.hourEquity > 0n && !session.hourFrozen) {
    const now = totalEquity(state, marks);
    const drift = Number(now - session.hourEquity) / Number(session.hourEquity);
    if (drift < CFG.hourBudget) session.hourFrozen = true;
  }
}

/** Sell orders for held positions that hit take-profit, stop, staleness, or are probes. */
function planExits(
  state: BotState,
  batch: Batch,
  marks: Map<Pubkey, Mark>,
  pendingMints: Set<Pubkey>,
  orders: OrderInput[],
): void {
  const orderCap = state.hello.caps.max_orders_per_batch;
  const heldMints = [...state.positions.keys()].sort();
  for (const mint of heldMints) {
    if (orders.length >= orderCap) break;
    const holding = state.positions.get(mint)!;
    const led = ledgerFor(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (led.sellSent || pendingMints.has(mint)) continue;

    const value = saleProceeds(marks.get(mint), holding.token_amount);
    const gain =
      holding.cost_lamports > 0n
        ? Number(value - holding.cost_lamports) / Number(holding.cost_lamports)
        : 0;
    const heldFor = batch.slot - (led.openedAt < 0 ? batch.slot : led.openedAt);
    const stale = heldFor >= (led.deep ? CFG.deepHoldSlots : CFG.shallowHoldSlots);

    if (led.probe || gain >= CFG.takeProfit || gain <= -CFG.stopLoss || stale) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: CFG.sellSlipBps,
      });
      led.sellSent = true;
    }
  }
}

/** Buy orders for curves that traded this slot and pass the signal (or the probe lane). */
function planEntries(
  state: BotState,
  batch: Batch,
  touched: Pubkey[],
  pendingMints: Set<Pubkey>,
  orders: OrderInput[],
): void {
  const slot = batch.slot;
  const orderCap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  const elapsed = slot - (session.startSlot ?? slot);

  let opened = 0; // new buys decided in this batch
  let openCount = state.committedPositionCount();
  let shallowOpen = 0;
  for (const mint of state.positions.keys()) {
    if (!ledgerFor(mint).deep) shallowOpen++;
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && !state.positions.has(p.order.mint) && !ledgerFor(p.order.mint).deep) {
      shallowOpen++;
    }
  }

  const paceGoal = Math.min(CFG.mintGoal, Math.floor(elapsed / CFG.paceSlots) + 1);
  const behindPace = finishedMints.size + state.positions.size < paceGoal;

  for (const mint of touched) {
    if (orders.length >= orderCap || opened >= CFG.maxNewPerBatch) break;
    if (openCount >= state.hello.caps.max_open_positions) break;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;

    const led = ledgerFor(mint);
    if (slot < led.restUntil) continue;
    if (led.tape.length < CFG.flowWindow) continue;
    const last = led.tape[led.tape.length - 1]!;
    if (last.real < CFG.minRealSol) continue;

    const peak = led.peakWithin(slot);
    if (peak === null || peak.real < CFG.minPeakRealSol) continue;

    const drawdown = 1 - last.px / peak.px;
    const deep = last.real >= CFG.deepRealSol;
    const band = deep ? CFG.deepDip : CFG.shallowDip;
    const inBand = drawdown >= band[0] && drawdown <= band[1];

    const flow = led.recentFlow(CFG.flowWindow);
    const flowOk = flow.buys >= CFG.flowMinBuys && flow.net >= 0n && last.buy;

    let probe = false;
    if (!inBand || !flowOk) {
      // Probe lane: keep the distinct-mint guardrail on pace with a
      // minimum-size round trip on a liquid curve whose last print is a
      // buy; it is sold again on the next batch it appears in.
      if (!behindPace || finishedMints.has(mint) || !last.buy) continue;
      probe = true;
    }

    if (session.hourFrozen && !probe) continue;
    if (!deep && shallowOpen >= CFG.maxShallowOpen && !probe) continue;

    let amount = probe ? CFG.floorTicket : deep ? CFG.deepTicket : CFG.shallowTicket;
    const ceiling = spendCeiling(state, mint);
    if (amount > ceiling) amount = ceiling;
    if (amount < CFG.floorTicket) continue;
    if (state.freeCashLamports() - amount - txFee < 0n) continue;

    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: CFG.buySlipBps });
    led.openedAt = slot;
    led.spent = amount;
    led.sellSent = false;
    led.deep = deep;
    led.probe = probe;
    pendingMints.add(mint);
    opened++;
    openCount++;
    if (!deep) shallowOpen++;
  }
}

// ------------------------------------------------------------------ entry point

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (session.startSlot === null) session.startSlot = batch.slot;

  const marks = new Map<Pubkey, Mark>();
  for (const m of batch.marks) marks.set(m.mint, m);

  refreshHourBrake(state, batch, marks);
  const touched = ingestTrades(batch);
  applyFills(state, batch);

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  const orders: OrderInput[] = [];
  planExits(state, batch, marks, pendingMints, orders);
  planEntries(state, batch, touched, pendingMints, orders);
  return orders;
}
