// Burst Ladder: a long-only scalp bot for the agent-fun/bars-replay/v1 harness.
//
// Idea (own design, tuned on the kit's frozen 24 h dev window): BTC on 1-minute
// bars moves in bursts separated by flat stretches, and a full-size round trip
// costs ~26-36 bps, so small trades must be cheap and winners must be allowed
// to run. The bot therefore runs two lot types on the same single position:
//
//   - core lots ($150): entered only on a fresh 20-bar breakout while the slow
//     trend (EMA 20 above EMA 90) and 30-bar momentum (> +10 bps) agree; each
//     lot exits at its own take-profit (60 or 120 bps, alternating so half the
//     lots bank early and half ride the big hourly moves) or a 60 bps stop.
//   - scalp lots ($120, at most 2 open): entered on a single strong up bar
//     (> +4 bps) while the fast trend (EMA 8 above EMA 21) is up; each exits
//     at +18 bps or -10 bps. The small size keeps per-trade price impact near
//     1 bp, and $120 (not the $100 minimum) keeps every lot sellable: a lot
//     is worth ~$119.9 right after its buy fills, so a sell of one lot while
//     others are held never trips the harness's $100 minimum-notional rule.
//
// At most 6 lots are open and at most 1 order is sent per reply, so fills are
// never double-counted and a sell's proceeds never fund a buy of the same
// reply. Everything is a pure function of the bars seen so far: no clock, no
// network, no randomness, so two runs on the same data give identical replies.
//
// Dev-window behaviour (local grader, --driver process): net PnL +$7.54,
// 202 trades, max drawdown 0.82%, 0 rejected, guardrails met (see README).
// Offline replay of the same window gives +$7.57 / 202 trades, i.e. the
// local harness and the offline model agree to within a few cents.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- core (breakout) lots -------------------------------------------------
const CORE_CHUNK_USDC = 150;
const CORE_TP_BPS = [60, 120]; // alternating take-profit per core lot
const CORE_SL_BPS = 60;
const CORE_FAST_EMA = 20;
const CORE_SLOW_EMA = 90;
const MOM_LOOKBACK = 30;
const MOM_MIN_BPS = 10;
const BREAKOUT_BARS = 20;
const MAX_LOTS = 6;

// --- scalp lots ------------------------------------------------------------
const SCALP_CHUNK_USDC = 120;
const SCALP_TP_BPS = 18;
const SCALP_SL_BPS = 10;
const SCALP_MAX_OPEN = 2;
const SCALP_FAST_EMA = 8;
const SCALP_SLOW_EMA = 21;
const SCALP_MIN_BAR_BPS = 4;

const MAX_SLIPPAGE_BPS = 150;

interface Ema {
  span: number;
  value: number | null;
}

function emaUpdate(e: Ema, close: number): void {
  if (e.value === null) {
    e.value = close;
    return;
  }
  const k = 2 / (e.span + 1);
  e.value = close * k + e.value * (1 - k);
}

interface Lot {
  id: string;
  qty: bigint;
  entry: number; // fill price in USDC per unit (float, for TP/SL decisions only)
  tpBps: number;
  slBps: number;
  kind: 'core' | 'scalp';
}

interface PendingBuy {
  clientId: string;
  tpBps: number;
  slBps: number;
  kind: 'core' | 'scalp';
}

const lots: Lot[] = [];
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, string>(); // clientId -> lot id
const sellingLotIds = new Set<string>(); // lot ids with a sell still outstanding
let buySeq = 0;
let sellSeq = 0;
let coreLotCount = 0;

const closes: number[] = [];
const highs: number[] = [];
const emaCoreFast: Ema = { span: CORE_FAST_EMA, value: null };
const emaCoreSlow: Ema = { span: CORE_SLOW_EMA, value: null };
const emaScalpFast: Ema = { span: SCALP_FAST_EMA, value: null };
const emaScalpSlow: Ema = { span: SCALP_SLOW_EMA, value: null };

function priceOf(state: BarsState, raw: bigint): number {
  const sym = state.symbols.get(SYMBOL);
  const scale = sym === undefined ? 5 : sym.price_scale;
  return Number(raw) / 10 ** scale;
}

function usdcToUnits(usdc: number): bigint {
  return BigInt(Math.round(usdc * 1_000_000));
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // 1. Reconcile fills: a filled buy opens a lot at its fill price; a filled
    //    sell closes its lot; a rejected order clears its pending record.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        const pending = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && pending !== undefined) {
          lots.push({
            id: fill.client_id,
            qty: BigInt(fill.qty),
            entry: priceOf(state, BigInt(fill.price)),
            tpBps: pending.tpBps,
            slBps: pending.slBps,
            kind: pending.kind,
          });
        }
      } else {
        const lotId = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (lotId !== undefined) sellingLotIds.delete(lotId);
        if (fill.status === 'filled' && lotId !== undefined) {
          const idx = lots.findIndex((l) => l.id === lotId);
          if (idx >= 0) lots.splice(idx, 1);
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    const close = priceOf(state, BigInt(bar.c));
    const high = priceOf(state, BigInt(bar.h));
    closes.push(close);
    highs.push(high);
    emaUpdate(emaCoreFast, close);
    emaUpdate(emaCoreSlow, close);
    emaUpdate(emaScalpFast, close);
    emaUpdate(emaScalpSlow, close);
    const n = closes.length;

    // 2. Exits first: sell the first lot whose take-profit or stop-loss hit at
    //    this close. One order per reply keeps fills unambiguous.
    for (const lot of lots) {
      if (sellingLotIds.has(lot.id)) continue;
      // A sell must be worth at least $100 at the latest close unless it
      // empties the position: skip a lot that dipped under that line while
      // other lots are held (its exit is retried once its value recovers).
      if (lots.length > 1 && state.value(SYMBOL, lot.qty) < usdcToUnits(100)) continue;
      const retBps = ((close - lot.entry) / lot.entry) * 10000;
      if (retBps >= lot.tpBps || retBps <= -lot.slBps) {
        const clientId = `s${++sellSeq}`;
        pendingSells.set(clientId, lot.id);
        sellingLotIds.add(lot.id);
        const order: SellInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty: lot.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        };
        return [order];
      }
    }

    // 3. Entries: never while a buy is still outstanding (its fill price is
    //    unknown until the next batch), and never past the lot cap.
    if (pendingBuys.size > 0 || lots.length >= MAX_LOTS) return [];

    const cash = state.cash;

    // 3a. Core breakout entry: slow trend up, 30-bar momentum positive, and
    //     the close at or above the high of the previous 20 bars.
    if (n > Math.max(CORE_SLOW_EMA, MOM_LOOKBACK) && cash >= usdcToUnits(CORE_CHUNK_USDC)) {
      const slowUp =
        emaCoreFast.value !== null &&
        emaCoreSlow.value !== null &&
        emaCoreFast.value > emaCoreSlow.value;
      const momBps = ((close - closes[n - 1 - MOM_LOOKBACK]) / closes[n - 1 - MOM_LOOKBACK]) * 10000;
      const prevHigh = Math.max(...highs.slice(Math.max(0, n - 1 - BREAKOUT_BARS), n - 1));
      if (slowUp && momBps > MOM_MIN_BPS && close >= prevHigh) {
        const tpBps = CORE_TP_BPS[coreLotCount % CORE_TP_BPS.length]!;
        coreLotCount += 1;
        const clientId = `b${++buySeq}`;
        pendingBuys.set(clientId, { clientId, tpBps, slBps: CORE_SL_BPS, kind: 'core' });
        const order: BuyInput = {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: usdcToUnits(CORE_CHUNK_USDC),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        };
        return [order];
      }
    }

    // 3b. Scalp entry: a strong single up bar while the fast trend is up.
    if (n > SCALP_SLOW_EMA + 1 && cash >= usdcToUnits(SCALP_CHUNK_USDC)) {
      const openScalps = lots.filter((l) => l.kind === 'scalp').length;
      const fastUp =
        emaScalpFast.value !== null &&
        emaScalpSlow.value !== null &&
        emaScalpFast.value > emaScalpSlow.value;
      const barBps = ((close - closes[n - 2]) / closes[n - 2]) * 10000;
      if (openScalps < SCALP_MAX_OPEN && fastUp && barBps > SCALP_MIN_BAR_BPS) {
        const clientId = `b${++buySeq}`;
        pendingBuys.set(clientId, { clientId, tpBps: SCALP_TP_BPS, slBps: SCALP_SL_BPS, kind: 'scalp' });
        const order: BuyInput = {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: usdcToUnits(SCALP_CHUNK_USDC),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        };
        return [order];
      }
    }

    return [];
  },
});
