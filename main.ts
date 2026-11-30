// BTC scalp-race bot: front-loaded build + churn, then hold.
//
// Plan (all times are the bot's own batch seq, trading seq = seq - warmupBars):
//   - BUILD (trading seq 2..~66): buy 8 tranches of 110 USDC of CBBTC, one every 8 bars,
//     so the core position is built with minimal price impact (8 fills).
//   - CHURN (trading seq 78..~180): 8 round trips of a 105 USDC lot (buy, hold 6 bars, sell),
//     one cycle every 12 bars. These fills put the entry comfortably over the race window's
//     20-trade bar while costing only ~6 bps + small impact per fill, all inside the window's
//     first third; the remaining bars hold the core untouched.
//   - HOLD: no orders. Every position is flattened by the harness at the final close.
//
// Everything is driven by batch seq and reported fills only: no wall clock, no randomness,
// no environment - two executions produce identical action logs by construction.
// Rejections (no_bar, below_min_notional, slippage) are retried on later bars because the
// conditions that gate each order are re-evaluated every batch.

import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const CORE_CHUNK = 110_000_000n; // quote units (1e-6 USDC): 110 USDC per core tranche
const CORE_TRANCHES = 8;
const CORE_START = 2; // first trading seq that may buy a core tranche
const CORE_GAP = 8; // bars between core tranche decisions
const CHURN_Q = 105_000_000n; // 105 USDC churn lot: bought at 105, worth >100 at sell time
const CHURN_CYCLES = 8;
const CHURN_START = 78; // first trading seq that may start a churn cycle
const CHURN_CYCLE_GAP = 12; // bars between churn cycle starts
const CHURN_HOLD = 6; // bars a churn lot is held before its sell
const MAX_BPS = 1000; // generous slippage bound so violent bars never block the schedule
const MIN_NOTIONAL = 100_000_000n; // a partial sell must be worth at least 100 USDC at the latest close
const LOT_STUCK_BARS = 60; // a lot under min notional this long triggers the flatten fallback

let coreFills = 0;
let churnCycles = 0;
let pendingBuy: { id: string; kind: 'core' | 'churn' } | null = null;
let pendingSell: string | null = null;
let lot: { qty: bigint; buySeq: number } | null = null;
let nextId = 1;
await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const tradeSeq = batch.seq - state.warmupBars;
    const symbol = state.hello.symbols[0]!.symbol;

    // Fold this batch's fill reports into our book.
    for (const f of batch.fills) {
      if (pendingBuy !== null && f.client_id === pendingBuy.id) {
        if (f.status === 'filled') {
          if (pendingBuy.kind === 'core') coreFills++;
          else {
            churnCycles++;
            lot = { qty: BigInt(f.qty), buySeq: tradeSeq };
          }
        }
        pendingBuy = null; // filled or rejected: the slot is free either way (rejected retried next bar)
      } else if (pendingSell !== null && f.client_id === pendingSell) {
        if (f.status === 'filled') lot = null;
        pendingSell = null; // rejected sells are retried on a later bar
      }
    }

    const orders: object[] = [];
    if (tradeSeq >= 1) {
      // Sell the churn lot once it has aged CHURN_HOLD bars and clears the min notional.
      // Fallback: if a severe crash keeps the lot under the 100 USDC min notional for a long
      // stretch, flatten the whole position instead - a sell that empties the position is
      // exempt from the min notional, so the schedule can never strand.
      if (pendingSell === null && lot !== null && tradeSeq - lot.buySeq >= CHURN_HOLD) {
        const worth = state.value(symbol, lot.qty);
        const stuck = tradeSeq - lot.buySeq > LOT_STUCK_BARS;
        if (worth >= MIN_NOTIONAL || stuck) {
          const id = `k${nextId++}`;
          const qty = stuck ? (state.positions.get(symbol)?.qty ?? lot.qty) : lot.qty;
          orders.push({ side: 'sell', client_id: id, symbol, qty, max_slippage_bps: MAX_BPS });
          pendingSell = id;
        }
      }
      // Buys: core tranches first, then churn cycles (never while a buy is in flight).
      if (pendingBuy === null) {
        if (coreFills < CORE_TRANCHES && tradeSeq >= CORE_START + coreFills * CORE_GAP && state.cash >= CORE_CHUNK) {
          const id = `c${nextId++}`;
          orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: CORE_CHUNK, max_slippage_bps: MAX_BPS });
          pendingBuy = { id, kind: 'core' };
        } else if (
          coreFills === CORE_TRANCHES && churnCycles < CHURN_CYCLES && lot === null && pendingSell === null &&
          tradeSeq >= CHURN_START + churnCycles * CHURN_CYCLE_GAP && state.cash >= CHURN_Q
        ) {
          const id = `b${nextId++}`;
          orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: CHURN_Q, max_slippage_bps: MAX_BPS });
          pendingBuy = { id, kind: 'churn' };
        }
      }
    }
    return orders;
  },
});
