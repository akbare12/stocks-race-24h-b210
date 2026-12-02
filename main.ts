// Breakout sleeve bot for the stocks race.
// The hello message names NVDAX, QQQX, SPYX and TSLAX; each batch carries
// one bar per symbol plus fills, and this bot answers with orders.
import { runBars } from "./vendor/makefun-bars.ts";
import type { Batch, BarsState, OrderInput } from "./vendor/makefun-bars.ts";

const MIC = 1_000_000n;
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
const BUY_BPS = 60;
const SELL_BPS = 120;
const SLEEVE_BAR = 34;
const SLEEVE_EXIT_BAR = 1308;
const SLEEVE_QQQX = 341n * MIC;
const SLEEVE_SPYX = 342n * MIC;
const BREAKOUT_BAR = 211;
const BREAKOUT_LOOKBACK = 192;
const BREAKOUT_BPS = 33n;
const BREAKOUT_TP_BPS = 134n;
const BREAKOUT_SL_BPS = 108n;
const BREAKOUT_HOLD = 212;
const PACER_BAR = 120;
const PACER_FLIP = 45;
const PACER_NOTIONAL = 6_250_000n;
const FILLED_TARGET = 26;
const RESERVE = 42n * MIC;
const HARD_EXIT_BAR = 1418;

type Kind = "sleeve" | "breakout" | "pacer";
interface Intent {
  kind: Kind;
  symbol: string;
  side: "buy" | "sell";
  bar: number;
}

const highs = new Map<string, bigint[]>();
const pending = new Map<string, Intent>();
const sleeveQty = new Map<string, bigint>();
let sleeveDone = new Set<string>();
let sleeveSold = new Set<string>();
let breakoutSymbol = "";
let breakoutQty = 0n;
let breakoutEntryBar = -1;
let breakoutEntryPrice = 0n;
let breakoutStarted = false;
let breakoutDone = false;
let pacerQty = 0n;
let nextPacerBar = PACER_BAR;
let filled = 0;
let counter = 0;

function clientId(kind: Kind, bar: number): string {
  counter += 1;
  return `${kind[0]}${bar}-${counter}`;
}

function held(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function sellQty(state: BarsState, symbol: string, tracked: bigint): bigint {
  const h = held(state, symbol);
  return tracked < h ? tracked : h;
}

function noteFills(batch: Batch, bar: number): void {
  for (const fill of batch.fills) {
    const intent = pending.get(fill.client_id);
    if (fill.status === "filled") {
      filled += 1;
      if (intent !== undefined) {
        const qty = BigInt(fill.qty);
        if (intent.kind === "sleeve" && intent.side === "buy") {
          sleeveQty.set(intent.symbol, (sleeveQty.get(intent.symbol) ?? 0n) + qty);
          sleeveDone.add(intent.symbol);
        } else if (intent.kind === "sleeve" && intent.side === "sell") {
          sleeveQty.set(intent.symbol, 0n);
          sleeveSold.add(intent.symbol);
        } else if (intent.kind === "breakout" && intent.side === "buy") {
          breakoutSymbol = intent.symbol;
          breakoutQty += qty;
          breakoutEntryBar = intent.bar;
          breakoutEntryPrice = BigInt(fill.price);
        } else if (intent.kind === "breakout" && intent.side === "sell") {
          breakoutQty = 0n;
          breakoutDone = true;
        } else if (intent.kind === "pacer" && intent.side === "buy") {
          pacerQty += qty;
        } else if (intent.kind === "pacer" && intent.side === "sell") {
          pacerQty = 0n;
        }
      }
    } else if (intent !== undefined && intent.kind === "pacer") {
      nextPacerBar = Math.min(nextPacerBar, bar);
    } else if (intent !== undefined && intent.kind === "breakout" && intent.side === "buy") {
      breakoutStarted = false;
    }
    pending.delete(fill.client_id);
  }
}

function hasPending(kind: Kind, symbol: string, side: "buy" | "sell"): boolean {
  for (const intent of pending.values()) {
    if (intent.kind === kind && intent.symbol === symbol && intent.side === side) return true;
  }
  return false;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.seq - state.warmupBars;
    for (const b of batch.bars) {
      const arr = highs.get(b.symbol) ?? [];
      arr.push(BigInt(b.h));
      if (arr.length > BREAKOUT_LOOKBACK + 8) arr.splice(0, arr.length - BREAKOUT_LOOKBACK - 8);
      highs.set(b.symbol, arr);
    }
    noteFills(batch, bar);
    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let plannedSpend = 0n;
    const plannedBySymbol = new Map<string, bigint>();

    const buy = (kind: Kind, symbol: string, notional: bigint): boolean => {
      if (notional < MIC || orders.length >= 16) return false;
      if (plannedSpend + notional > state.cash) return false;
      const id = clientId(kind, bar);
      pending.set(id, { kind, symbol, side: "buy", bar });
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: BUY_BPS,
        client_id: id,
      });
      plannedSpend += notional;
      plannedBySymbol.set(symbol, (plannedBySymbol.get(symbol) ?? 0n) + notional);
      return true;
    };

    const sell = (kind: Kind, symbol: string, qty: bigint): boolean => {
      if (qty <= 0n || orders.length >= 16) return false;
      const id = clientId(kind, bar);
      pending.set(id, { kind, symbol, side: "sell", bar });
      orders.push({
        side: "sell",
        symbol,
        qty,
        max_slippage_bps: SELL_BPS,
        client_id: id,
      });
      return true;
    };

    // Core sleeve: 683 split QQQX 341 / SPYX 342 from bar 34, held to 1308.
    if (bar >= SLEEVE_BAR && bar < SLEEVE_EXIT_BAR) {
      const sleeve: Array<[string, bigint]> = [
        ["QQQX", SLEEVE_QQQX],
        ["SPYX", SLEEVE_SPYX],
      ];
      for (const [symbol, notional] of sleeve) {
        if (!sleeveDone.has(symbol) && !hasPending("sleeve", symbol, "buy")) {
          const room = state.weightRoom(symbol) - (plannedBySymbol.get(symbol) ?? 0n);
          buy("sleeve", symbol, notional < room ? notional : room);
        }
      }
    }
    if (bar >= SLEEVE_EXIT_BAR) {
      for (const symbol of ["QQQX", "SPYX"]) {
        const qty = sleeveQty.get(symbol) ?? 0n;
        if (!sleeveSold.has(symbol) && qty > 0n && !hasPending("sleeve", symbol, "sell")) {
          sell("sleeve", symbol, sellQty(state, symbol, qty));
        }
      }
    }

    // One breakout: from bar 211, strongest close at least 33 bps above
    // its prior 192-bar high, sized by weight room above a 42 reserve.
    if (!breakoutStarted && !breakoutDone && bar >= BREAKOUT_BAR && bar < HARD_EXIT_BAR) {
      let bestSymbol = "";
      let bestExcess = -1;
      for (const symbol of SYMBOLS) {
        const close = state.close(symbol);
        const arr = highs.get(symbol) ?? [];
        if (close === null || arr.length < BREAKOUT_LOOKBACK + 1) continue;
        let priorHigh = 0n;
        for (let i = arr.length - BREAKOUT_LOOKBACK - 1; i < arr.length - 1; i += 1) {
          if (arr[i]! > priorHigh) priorHigh = arr[i]!;
        }
        if (priorHigh <= 0n) continue;
        if (close * 10_000n < priorHigh * (10_000n + BREAKOUT_BPS)) continue;
        const excess = Number(close) / Number(priorHigh);
        if (excess > bestExcess) {
          bestExcess = excess;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== "") {
        const room = state.weightRoom(bestSymbol) - (plannedBySymbol.get(bestSymbol) ?? 0n);
        const cashRoom = state.cash - plannedSpend - RESERVE;
        const notional = room < cashRoom ? room : cashRoom;
        if (notional >= 20n * MIC && buy("breakout", bestSymbol, notional)) {
          breakoutStarted = true;
          breakoutSymbol = bestSymbol;
        }
      }
    }

    // Breakout exit: take profit 134 bps, stop 108 bps, or hold 212 bars.
    if (breakoutQty > 0n && breakoutSymbol !== "" && !hasPending("breakout", breakoutSymbol, "sell")) {
      const close = state.close(breakoutSymbol);
      let exit = bar >= HARD_EXIT_BAR || bar - breakoutEntryBar >= BREAKOUT_HOLD;
      if (close !== null && breakoutEntryPrice > 0n) {
        if (close * 10_000n >= breakoutEntryPrice * (10_000n + BREAKOUT_TP_BPS)) exit = true;
        if (close * 10_000n <= breakoutEntryPrice * (10_000n - BREAKOUT_SL_BPS)) exit = true;
      }
      if (exit) sell("breakout", breakoutSymbol, sellQty(state, breakoutSymbol, breakoutQty));
    }

    // Pacer: flip a 6 SPYX clip every 45 bars from bar 120 until at
    // least 26 orders have filled, then close any pacer clip left open.
    const pacerPending =
      hasPending("pacer", "SPYX", "buy") || hasPending("pacer", "SPYX", "sell");
    if (!pacerPending && pacerQty > 0n && (filled >= FILLED_TARGET || bar >= HARD_EXIT_BAR)) {
      sell("pacer", "SPYX", sellQty(state, "SPYX", pacerQty));
    } else if (!pacerPending && filled < FILLED_TARGET && bar >= nextPacerBar && bar < HARD_EXIT_BAR) {
      let sent = false;
      if (pacerQty > 0n) {
        sent = sell("pacer", "SPYX", sellQty(state, "SPYX", pacerQty));
      } else if (state.cash - plannedSpend >= PACER_NOTIONAL + MIC) {
        sent = buy("pacer", "SPYX", PACER_NOTIONAL);
      }
      if (sent) nextPacerBar = bar + PACER_FLIP;
    }

    return orders.slice(0, 16);
  },
});
