// Pump.fun 6H Paper Bot Sprint — selective early sniper with a tight trail.
//
// Strategy, in one paragraph:
//   Most pump.fun coins are a bad buy at any price: they pump, then bleed.
//   Offline analysis of the kit's dev window showed the one pocket with a
//   positive edge is the *organic* early pump — a coin whose FIRST trade is a
//   mid-size buy (0.5–2 SOL, not a whale/dev dump and not a dead coin) and
//   whose second trade is also a real buy (>= 0.3 SOL). The bot buys such a
//   coin as soon as its real SOL reserve reaches 2 SOL (so the harness 1%
//   size cap allows a >= 0.02 SOL bite), then exits fast: sell everything
//   at +8%, cut everything at -12%, and force-exit anything still held
//   after 15,000 slots. No trailing stop and no riding: the 2-slot fill
//   latency means a trailing exit fires mid-dump and fills far below the
//   trigger, while a +8% take-profit fires mid-rise and fills at or above
//   it — the offline grid (with both lags modelled) and the local replay
//   both put TP +8% / SL -12% ahead of wider take-profits and of trailing
//   exits, and ahead of unfiltered momentum entries (which lose ~-2.8 SOL
//   on the same dev window). Buy size is 0.20 SOL, clipped by the 1% cap:
//   the big size only lands on burst entries whose reserve is already
//   large, which the backtest shows are the better coins.
//
// Why not momentum: buying after a +25% run-up buys the top — from the fill
// price only ~20% of those coins ever reach +45% before -20%. Why not a
// sniper on every coin: the average coin drifts down from its first trade,
// so unfiltered entries lose ~7% per trade after fees. The first-trade-size
// filter is what turns the edge positive (+1.5% to +3.7% per trade across
// the neighbouring buckets in the offline grid, versus -2.5% unfiltered).
//
// Risk / fee discipline:
//   * Buy size is 0.06 SOL, clipped by the harness 1%-of-real-reserve cap and
//     skipped entirely below 0.02 SOL, so every filled round trip clears the
//     0.01 SOL minimum bar with room for the 1.25% curve fee plus the
//     105,000-lamport tx fee on each side.
//   * Sells are clipped to what the curve's real SOL reserve can actually
//     pay out (a dumped curve holds almost no real SOL, so a whole-position
//     sell would be rejected); a position that big is exited in
//     reserve-sized chunks, and dust too small to clear the tx fee is left
//     for the harness flatten.
//   * At most 5 open positions (the harness cap) and at most 4 new buys per
//     batch, so the 16-order reply cap is never approached.
//   * One entry per coin, ever. A rejected or failed buy frees the coin for
//     a later retry after a 1,000-slot cooldown.
//   * No clock, no randomness, no environment reads: every decision is a pure
//     function of the batches the harness sent, so two runs are byte-identical.
//
// Wire: the bot speaks agent-fun/replay/v2 through the vendored SDK shim
// (vendor/makefun-bot.ts, copied unchanged from the kit). Run it with:
//   node main.ts

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type Fill,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** First trade of a coin must be a buy of this many SOL (lower bound). */
  firstTradeSolMin: number;
  /** First trade of a coin must be below this many SOL (upper bound). */
  firstTradeSolMax: number;
  /** Second trade of a coin must be at least this many SOL. */
  secondTradeSolMin: number;
  /** Real SOL reserve a coin must have reached before we may enter it. */
  minRealReserveSol: number;
  /** Maximum trades seen at entry (skip slow, played-out curves). */
  maxTradesAtEntry: number;
  /** Preferred buy size (lamports). */
  targetBuyLamports: bigint;
  /** Smallest buy worth taking (must clear the 0.01 SOL round-trip bar). */
  minBuyLamports: bigint;
  /** Smallest sell worth sending (quote out must clear the tx fee). */
  minSellQuoteLamports: bigint;
  /** Share of the real SOL reserve one sell may take at most (bps). */
  sellReserveShareBps: number;
  /** Take-profit: sell everything at this gain. */
  tpGain: number;
  /** Hard stop: sell everything at this gain (negative). */
  stopLoss: number;
  /** Force-exit a position held longer than this many slots. */
  maxHoldSlots: number;
  /** Slippage tolerance on buys / sells, in basis points. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** New buys per batch (sells are uncapped within the reply limit). */
  maxBuysPerBatch: number;
}

export const DEFAULT_PARAMS: Params = {
  firstTradeSolMin: 0.5,
  firstTradeSolMax: 2.0,
  secondTradeSolMin: 0.3,
  minRealReserveSol: 2.0,
  maxTradesAtEntry: 60,
  targetBuyLamports: 200_000_000n,
  minBuyLamports: 20_000_000n,
  minSellQuoteLamports: 300_000n,
  sellReserveShareBps: 8_500,
  tpGain: 0.08,
  stopLoss: -0.12,
  maxHoldSlots: 15_000,
  buySlippageBps: 1_000,
  sellSlippageBps: 1_000,
  maxBuysPerBatch: 4,
};

const LAMPORTS_PER_SOL = 1_000_000_000;

/** Per-mint bookkeeping, built only from harness batches. */
interface MintBook {
  firstPrice: number;
  trades: number;
  /** SOL size of the coin's first trade (0 until the first trade). */
  firstTradeSol: number;
  /** SOL size of the coin's second trade (0 until the second trade). */
  secondTradeSol: number;
  lastPrice: number;
  lastTradeSlot: number;
  /** True once this bot has opened a position in the mint (one entry ever). */
  traded: boolean;
  holding: boolean;
  /** Average cost in lamports per token, curve fees included. */
  costPerToken: number;
  tokens: number;
  entrySlot: number;
  /** Earliest slot a rejected/failed buy on this mint may be retried. */
  retryAfterSlot: number;
}

function newBook(): MintBook {
  return {
    firstPrice: 0,
    trades: 0,
    firstTradeSol: 0,
    secondTradeSol: 0,
    lastPrice: 0,
    lastTradeSlot: 0,
    traded: false,
    holding: false,
    costPerToken: 0,
    tokens: 0,
    entrySlot: 0,
    retryAfterSlot: 0,
  };
}

/** Price of a curve in lamports per token, from its virtual reserves. */
function curvePrice(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<string, MintBook>();
  /** client_id -> mint for buys still awaiting their fill. */
  const pendingBuy = new Map<string, string>();
  /** client_id -> sell still awaiting its fill (mint, tokens). */
  const pendingSell = new Map<string, { mint: string; tokens: bigint }>();
  let nextId = 1;

  const bookFor = (mint: string): MintBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = newBook();
      books.set(mint, b);
    }
    return b;
  };

  /** Tokens of this mint already spoken for by sells still in flight. */
  function pendingSellTokens(mint: string): bigint {
    let total = 0n;
    for (const s of pendingSell.values()) if (s.mint === mint) total += s.tokens;
    return total;
  }

  /**
   * Most tokens one sell may take without its quote-out exceeding the
   * curve's real SOL reserve: a bonding curve cannot pay out more real SOL
   * than it holds, so a whole-position sell on a dumped curve is rejected.
   * Selling t tokens pays q = t*vq/(vt+t); capping q at a share of rq gives
   * t <= q*vt/(vq-q*). All integer math, so no float is involved.
   */
  function maxSellTokens(vq: bigint, vt: bigint, rq: bigint): bigint {
    if (vq <= 0n || vt <= 0n || rq <= 0n) return 0n;
    const qStar = (rq * BigInt(p.sellReserveShareBps)) / 10_000n;
    if (vq <= qStar) return 0n;
    return (qStar * vt) / (vq - qStar);
  }

  /** Quote-out (lamports) of selling t tokens at the given reserves. */
  function sellQuoteOut(t: bigint, vq: bigint, vt: bigint): bigint {
    if (t <= 0n || vq <= 0n || vt <= 0n) return 0n;
    return (t * vq) / (vt + t);
  }

  /** Fold this batch's fills into the books (cost basis, retries, closes). */
  function applyFills(fills: readonly Fill[], slot: number): void {
    for (const f of fills) {
      if (f.side === 'buy') {
        const mint = pendingBuy.get(f.client_id);
        if (mint === undefined) continue;
        pendingBuy.delete(f.client_id);
        const b = bookFor(mint);
        if (f.status === 'filled') {
          const tokens = Number(f.token_amount);
          const paid = Number(f.quote_lamports);
          if (tokens > 0) {
            const oldCost = b.costPerToken * b.tokens;
            b.tokens += tokens;
            b.costPerToken = (oldCost + paid) / b.tokens;
            b.holding = true;
          }
        } else {
          // Rejected or failed: nothing was bought. Free the coin for a
          // later retry, but not immediately — a rejected buy is usually a
          // too-small reserve cap, and retrying every batch only spams
          // rejections while the cap is unchanged.
          b.traded = false;
          b.retryAfterSlot = slot + 1_000;
        }
      } else if (f.side === 'sell') {
        pendingSell.delete(f.client_id);
        const b = books.get(f.mint);
        if (b === undefined) continue;
        if (f.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): position gone.
          b.holding = false;
          b.tokens = 0;
        } else if (f.status === 'filled') {
          b.tokens -= Number(f.token_amount);
          if (b.tokens <= 0) {
            b.tokens = 0;
            b.holding = false;
          }
        }
      }
    }
  }

  /** Fold this batch's trades into the per-mint signal state. */
  function applyEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const b = bookFor(e.mint);
      const price = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price <= 0) continue;
      if (b.trades === 0) {
        b.firstPrice = price;
        b.firstTradeSol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
      } else if (b.trades === 1) {
        b.secondTradeSol = Number(e.sol_amount) / LAMPORTS_PER_SOL;
      }
      b.trades += 1;
      b.lastPrice = price;
      b.lastTradeSlot = e.slot;
    }
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    applyFills(batch.fills, batch.slot);
    applyEvents(batch);

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    const maxPositions = state.hello.caps.max_open_positions;

    // ---- exits first: manage what is already held -----------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= 16) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = books.get(mint);
      if (b === undefined || !b.holding || b.costPerToken <= 0 || b.tokens <= 0) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const gain = price / b.costPerToken - 1;
      // Only the tokens not already spoken for by a sell in flight.
      const held = pos.token_amount - pendingSellTokens(mint);
      if (held <= 0n) continue;

      let sell: bigint | null = null;
      if (gain >= p.tpGain) {
        sell = held; // take-profit: bank the early rise in full
      } else if (gain <= p.stopLoss) {
        sell = held; // hard stop
      } else if (batch.slot - b.entrySlot > p.maxHoldSlots) {
        sell = held; // stale position: free the slot for fresh coins
      }
      if (sell === null || sell <= 0n) continue;
      // Clip the sell to what the curve's real SOL reserve can actually
      // pay out, and skip dust whose proceeds would not clear the tx fee.
      const cap = maxSellTokens(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        curve.real_quote_reserves,
      );
      if (cap <= 0n) continue;
      if (sell > cap) sell = cap;
      if (sellQuoteOut(sell, curve.virtual_quote_reserves, curve.virtual_token_reserves) < p.minSellQuoteLamports) {
        continue;
      }
      const id = `s${nextId++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: sell,
        max_slippage_bps: p.sellSlippageBps,
      });
      pendingSell.set(id, { mint, tokens: sell });
    }

    // ---- entries: selective early sniper only ---------------------------
    let budget = state.freeCashLamports();
    let openCount = state.committedPositionCount();
    let buys = 0;
    for (const [mint, curve] of state.curves) {
      if (orders.length >= 16 || buys >= p.maxBuysPerBatch) break;
      if (openCount >= maxPositions) break;
      if (curve.complete) continue;
      const b = books.get(mint);
      if (b === undefined || b.traded || b.holding) continue;
      if (batch.slot < b.retryAfterSlot) continue;
      if (b.trades < 2 || b.trades > p.maxTradesAtEntry) continue;
      // Organic early pump only: mid-size first buy, real second buy.
      if (b.firstTradeSol < p.firstTradeSolMin || b.firstTradeSol >= p.firstTradeSolMax) continue;
      if (b.secondTradeSol < p.secondTradeSolMin) continue;
      // Liquid enough to take a >= 0.02 SOL bite under the 1% reserve cap.
      if (Number(curve.real_quote_reserves) < p.minRealReserveSol * LAMPORTS_PER_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < p.minBuyLamports) continue;
      const size = cap < p.targetBuyLamports ? cap : p.targetBuyLamports;
      if (budget < size + txFee) continue;

      const id = `b${nextId++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: size,
        max_slippage_bps: p.buySlippageBps,
      });
      pendingBuy.set(id, mint);
      b.traded = true;
      b.entrySlot = batch.slot;
      budget -= size + txFee;
      openCount += 1;
      buys += 1;
    }

    return orders;
  }

  return {
    onBatch(state, batch) {
      return onBatch(state, batch);
    },
  };
}

// Run as the entrypoint only when executed directly (`node main.ts`); when
// imported (e.g. by an offline backtest driver) the bot is inert.
const argv1 = process.argv[1] ?? '';
if (argv1.endsWith('/main.ts') || argv1.endsWith('\\main.ts') || argv1 === 'main.ts') {
  await runBot(createBot());
}
