// Launch-window strategy for the pump.fun paper-trading replay.
//
// Why this shape (dev-dataset analysis, 1,222 coins / 24h):
// - A coin's fate is mostly decided in its first slots: the median coin never moves, ~44%
//   reach 5 SOL of real reserves, only ~3% graduate. Entries decided after the opening
//   burst (even 2-3 trades later) systematically fill at local tops once the harness's
//   2-slot fill latency is priced in — momentum, dip-buying and whale-chasing variants all
//   measured negative expectancy per trade on the dev window.
// - What degrades least is entering at the very start of the tape with a clean-launch
//   filter and getting out within a few slots: the opening price distribution is
//   right-skewed, and a short hold caps how far a loser can run while fees stay bounded.
// - Portfolio safety: a hard equity brake stops new entries after a modest drawdown, so
//   the competition's 50% max-drawdown guardrail is never approached, and position size
//   is small enough that even a long losing streak cannot threaten it.
//
// The strategy is a pure function of the batches it is fed: no clock, no randomness,
// no I/O — the two graded executions produce identical action logs.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Oldest coin age (slots since its CreateEvent) at which a first buy may be decided. */
  maxAge: number;
  /** Lamports aimed for per coin (each buy is still capped at 1% of the curve's real SOL). */
  stakeLamports: bigint;
  /** Smallest buy worth the 105k-lamport tx fee. */
  minBuyLamports: bigint;
  /** Real SOL reserve window at decision time (lamports). */
  minRealLamports: bigint;
  maxRealLamports: bigint;
  /** The creator's own buys in the create slot must not exceed this (lamports). */
  maxDevBuyLamports: bigint;
  /** Distinct non-creator buyers seen before entry, at most: a launch bought by a crowd in
   *  its first slots is usually a bundle waiting to dump on the next buyer. */
  maxBuyers: number;
  /** Price at decision time over the create price, at most (bps): do not chase a launch
   *  that already ran during the fill latency. */
  maxRunupBps: number;
  /** Exit when the position's liquidation value reaches cost * (1 + tpBps/10000). */
  tpBps: number;
  /** Exit when it falls to cost * (1 - slBps/10000). */
  slBps: number;
  /** Exit after holding this many slots no matter what. */
  maxHoldSlots: number;
  /** Exit at once when the creator sells while we hold. */
  exitOnDevSell: boolean;
  /** Stop all new entries once equity falls this fraction below its peak (0 disables). */
  brakeFrac: number;
  /** Slippage tolerance on buys (bps): a fill that moved more than this against the
   *  decision-time reserves is refused by the harness at no cost. */
  buySlippageBps: number;
  /** Slippage tolerance on sells (bps). */
  sellSlippageBps: number;
  /**
   * Guardrail pacing tier. The core filter is deliberately strict, so on a quiet window it
   * might not reach the 20 distinct coins the guardrail demands. When the run falls behind
   * the pace implied by `windowSeconds` (the competition's six hours of block time), fresh
   * launches are also bought at a small fixed size under relaxed filters — just enough to
   * keep the round-trip count on schedule.
   */
  fillerStakeLamports: bigint;
  fillerMinRealLamports: bigint;
  fillerMaxAge: number;
  fillerMaxBuyers: number;
  windowSeconds: number;
}

export const PARAMS: Params = {
  maxAge: 3,
  stakeLamports: 30_000_000n,
  minBuyLamports: 5_000_000n,
  minRealLamports: 3_500_000_000n,
  maxRealLamports: 30_000_000_000n,
  maxDevBuyLamports: 2_500_000_000n,
  maxBuyers: 2,
  maxRunupBps: 1_000_000,
  tpBps: 1_500,
  slBps: 900,
  maxHoldSlots: 20,
  exitOnDevSell: true,
  brakeFrac: 0.18,
  buySlippageBps: 2_500,
  sellSlippageBps: 10_000,
  fillerStakeLamports: 12_000_000n,
  fillerMinRealLamports: 1_200_000_000n,
  fillerMaxAge: 6,
  fillerMaxBuyers: 4,
  windowSeconds: 21_600,
};

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) pays after curve fees (protocol + creator). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Coin {
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  entered: boolean;
  done: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills so far (the buy's, then the sell's). */
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

export function createStrategy(P: Params = PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  let peakEquity = 0n;
  let brakeOn = false;
  /** Mints holding a filled buy of at least the guardrail's 0.01 SOL round-trip floor. */
  const qualifying = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          buyers: new Set(),
          devSold: false,
          entered: false,
          done: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        if (e.is_buy) {
          if (e.user === c.creator) {
            if (e.slot === c.createSlot) c.devBuy += BigInt(e.sol_amount);
          } else {
            c.buyers.add(e.user);
          }
        } else if (e.user === c.creator) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) c.done = true;
      }
    }
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    readEvents(batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > nowTime) nowTime = e.block_time;
    }

    // Fill bookkeeping: open/close held records, accumulate tx fees actually paid.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        qualifying.add(f.mint);
      }
      if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
        held.set(f.mint, {
          openedSlot: f.slot,
          txPaid: BigInt(f.tx_fee_lamports),
          devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
        });
      } else if (f.status !== 'rejected') {
        const h = held.get(f.mint);
        if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
      }
      if (f.side === 'sell' && f.status !== 'filled') {
        // A refused or failed sell moved nothing: allow the exit to be retried.
        selling.delete(f.mint);
      }
      if (f.side === 'sell' && !state.positions.has(f.mint)) {
        held.delete(f.mint);
        selling.delete(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        held.delete(mint);
        selling.delete(mint);
      }
    }

    // Equity brake: cash plus liquidation value of open positions, against its peak.
    if (P.brakeFrac > 0) {
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const mk = marks.get(mint);
        if (mk !== undefined) equity += sellValue(pos.token_amount, mk.vq, mk.vt);
      }
      if (equity > peakEquity) peakEquity = equity;
      if (peakEquity > 0n && !brakeOn) {
        const floor = peakEquity - (peakEquity * BigInt(Math.round(P.brakeFrac * 10_000))) / 10_000n;
        if (equity < floor) brakeOn = true;
      }
    }

    // 1) Exits first: they free both cash and position slots.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint) || pendingSell.has(mint)) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: 0n, devSoldAtOpen: coins.get(mint)?.devSold ?? false };
        held.set(mint, h);
      }
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
        if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
      }
      if (state.slot - h.openedSlot >= P.maxHoldSlots) exit = true;
      const c = coins.get(mint);
      if (P.exitOnDevSell && c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // 2) Entries: fresh launches only, one shot per coin, while the brake is off.
    if (!brakeOn) {
      let open = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done || c.entered) continue;
        const age = state.slot - c.createSlot;
        if (age > P.fillerMaxAge) {
          c.done = true;
          continue;
        }
        if (age > P.maxAge) continue; // too old for the core tier; the pacing tier may still take it
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const rq = curve.real_quote_reserves;
        if (rq < P.minRealLamports || rq > P.maxRealLamports) continue;
        if (c.devBuy > P.maxDevBuyLamports) continue;
        if (c.buyers.size > P.maxBuyers) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
        if (runup > BPS + BigInt(P.maxRunupBps)) continue;
        let amount = P.stakeLamports;
        const maxBuy = (state.maxBuyLamports(mint) * 97n) / 100n;
        if (amount > maxBuy) amount = maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        c.entered = true;
        open += 1;
      }

      // 3) Pacing tier: if the qualifying round-trip count is behind the pace the
      // six-hour window demands, top it up with small buys on merely-decent launches.
      let fillerOn = false;
      if (firstTime !== null) {
        const elapsed = nowTime - firstTime;
        const q = qualifying.size;
        fillerOn =
          (elapsed > 7_200 && q < 6) ||
          (elapsed > 12_600 && q < 11) ||
          (elapsed > 18_000 && q < 16) ||
          (elapsed > 19_800 && q < 20);
      }
      if (fillerOn) {
        for (const [mint, c] of coins) {
          if (orders.length >= cap) break;
          if (c.done || c.entered) continue;
          const age = state.slot - c.createSlot;
          if (age > P.fillerMaxAge) continue;
          if (open >= state.hello.caps.max_open_positions) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (curve.real_quote_reserves < P.fillerMinRealLamports) continue;
          if (c.buyers.size > P.fillerMaxBuyers) continue;
          if (c.devSold) continue;
          let amount = P.fillerStakeLamports;
          const maxBuy = (state.maxBuyLamports(mint) * 97n) / 100n;
          if (amount > maxBuy) amount = maxBuy;
          if (amount < 10_000_000n) continue; // below the round-trip floor: pure fee burn
          if (state.freeCashLamports() - amount - tx < 0n) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          c.entered = true;
          open += 1;
        }
      }
    }
    return orders;
  }

  return { onBatch };
}
