// BTC scalp-race bot v2: EMA-reversion exits + front-loaded churn + deep-dip scalping.
//
// Plan:
//   - Maintain an EMA over CBBTC closes with period 12 (alpha = 2/13, bigint scaled).
//   - FRONT-LOAD CHURN phase (tradeSeq 2..150): 100 USDC cycling lot. Buy when close < ema*0.999
//     or tradeSeq % 15 == 0. Sell when close >= ema or held >= 8 bars.
//   - DEEP-DIP SCALP phase (tradeSeq >= 151): Buy min(400 USDC, cash) when close <= ema*0.997.
//     Exits at EMA reversion (after a minimum hold of 3 bars), +40 bps take-profit, -300 bps hard stop,
//     -200 bps trailing stop from the lot's peak close, or 60 bars held.
//   - Deterministic, integer bigint math only, single position max, max 16 orders per reply,
//     every buy >= 100 USDC, sells empty position (exempt from min notional).

import { runBars, type BarsState, type Batch } from './vendor/makefun-bars.ts';

const CHURN_LOT = 100_000_000n; // 100 USDC quote units (1e-6)
const MAX_BPS = 1000;
const MIN_NOTIONAL = 100_000_000n;
const EMA_SCALE = 1_000_000_000n;

let emaScaled: bigint | null = null;
let ema: bigint = 0n;
let lot: {
  qty: bigint;
  buySeq: number;
  peakClose: bigint;
  entryPrice: bigint;
  kind: 'churn' | 'deep';
} | null = null;
let pendingBuy: { id: string; kind: 'churn' | 'deep' } | null = null;
let pendingSell: string | null = null;
let nextId = 1;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const tradeSeq = batch.seq - state.warmupBars;
    const symbol = state.hello.symbols[0]!.symbol;
    const sInfo = state.hello.symbols[0]!;

    // 1. Update EMA once per batch with CBBTC bar close BEFORE deciding orders.
    const close = state.close(symbol);
    if (close !== null) {
      if (emaScaled === null) {
        emaScaled = close * EMA_SCALE;
      } else {
        emaScaled = (2n * close * EMA_SCALE + 11n * emaScaled) / 13n;
      }
      ema = (emaScaled + EMA_SCALE / 2n) / EMA_SCALE;

      if (lot !== null) {
        if (close > lot.peakClose) {
          lot.peakClose = close;
        }
      }
    }

    // 2. Fold fill reports into our book.
    for (const f of batch.fills) {
      if (pendingBuy !== null && f.client_id === pendingBuy.id) {
        if (f.status === 'filled') {
          const qty = BigInt(f.qty);
          const price = BigInt(f.price);
          lot = {
            qty,
            buySeq: tradeSeq,
            peakClose: close !== null ? close : price,
            entryPrice: price,
            kind: pendingBuy.kind,
          };
        }
        pendingBuy = null;
      } else if (pendingSell !== null && f.client_id === pendingSell) {
        if (f.status === 'filled') {
          lot = null;
        }
        pendingSell = null;
      }
    }

    // Sync position check
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) {
      lot = null;
    }

    const orders: object[] = [];

    if (tradeSeq >= 1) {
      // Sells: check if we have an open lot/position to exit.
      if (pendingSell === null && lot !== null && close !== null) {
        const age = tradeSeq - lot.buySeq;
        const avgCost = pos && pos.qty > 0n
          ? (pos.cost * 10n ** BigInt(sInfo.qty_scale + sInfo.price_scale)) / (pos.qty * 10n ** BigInt(state.hello.capital.quote_scale))
          : lot.entryPrice;

        let shouldSell = false;
        if (lot.kind === 'churn') {
          shouldSell = close >= ema || age >= 8 || age > 60;
        } else {
          // deep dip scalp
          shouldSell = (close >= ema && age >= 3) || close >= (avgCost * 10040n) / 10000n || close <= (avgCost * 9700n) / 10000n || close <= (lot.peakClose * 9800n) / 10000n || age >= 60;
        }

        if (shouldSell) {
          const id = `s${nextId++}`;
          const qty = pos?.qty ?? lot.qty;
          orders.push({ side: 'sell', client_id: id, symbol, qty, max_slippage_bps: MAX_BPS });
          pendingSell = id;
        }
      }

      // Buys: when no position open and cash >= min notional and no buy pending.
      const hasPosition = pos !== undefined && pos.qty > 0n;
      if (pendingBuy === null && !hasPosition && lot === null) {
        if (tradeSeq <= 150) {
          // Front-load churn phase
          if (state.cash >= CHURN_LOT) {
            const dip = close !== null && ema > 0n && close * 1000n < ema * 999n;
            if (dip || tradeSeq % 15 === 0) {
              const id = `b${nextId++}`;
              orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: CHURN_LOT, max_slippage_bps: MAX_BPS });
              pendingBuy = { id, kind: 'churn' };
            }
          }
        } else {
          // Deep-dip scalp phase (tradeSeq >= 151)
          if (state.cash >= MIN_NOTIONAL) {
            const deepDip = close !== null && ema > 0n && close * 1000n <= ema * 997n;
            if (deepDip) {
              const notional = state.cash < 400_000_000n ? state.cash : 400_000_000n;
              const id = `b${nextId++}`;
              orders.push({ side: 'buy', client_id: id, symbol, notional_quote_units: notional, max_slippage_bps: MAX_BPS });
              pendingBuy = { id, kind: 'deep' };
            }
          }
        }
      }
    }

    return orders;
  },
});
