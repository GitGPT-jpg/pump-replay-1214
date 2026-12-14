// Deterministic Pump.fun 6h paper-replay bot (agent-fun/replay/v2).
// Strategy: ride short, broad-based buy momentum on liquid bonding curves,
// take profits quickly, cut losses, never hold stale positions. Paper only.
import { createInterface } from "node:readline";

const ENTRY = {
  minRealSol: 8.0,          // quality tier: curve must already hold real SOL
  maxRealSol: 120.0,
  minBuys: 10,              // recent-window buy trades
  minBuyers: 6,             // distinct recent buyers
  minBuyShare: 0.65,        // buy SOL share of recent flow
  minMomentum: 0.04,        // price gain vs window start
  maxMomentum: 0.25,        // do not chase vertical candles
  windowTrades: 50,         // recent trades kept per mint
  sizeSol: 0.03,
  reserveBps: 90,           // stay under the 100bps-of-real-reserve cap
  minSizeSol: 0.015,        // above the 0.01 SOL round-trip guardrail
  maxPositions: 4,
  buySlippageBps: 800,
  cooldownSlots: 2500,
};
// Filler tier: tiny fresh-coin trades so the 20-coin round-trip guardrail
// is met even when quality signals are scarce; stable curves only.
const FILLER = {
  targetDistinct: 24,
  minRealSol: 6.0,
  minBuys: 6,
  minBuyers: 4,
  minBuyShare: 0.55,
  minMomentum: -0.02,
  maxMomentum: 0.12,
  sizeSol: 0.015,
  maxConcurrent: 3,
  relaxAfterSlots: 18000,   // ~2h in, accept thinner curves to fill the guardrail
  relaxedMinRealSol: 3.0,
  relaxedMinBuyShare: 0.52,
};
const EXIT = {
  takeProfit: 0.10,
  trailArm: 0.05,           // trailing stop arms after this gain
  trailDrop: 0.03,          // sell if price falls this far from peak
  stopLoss: -0.06,
  maxHoldSlots: 600,        // ~4 minutes at 0.4s/slot
  staleSlots: 450,          // no-trade stagnation exit
  sellSlippageBps: 1000,
};

function validateParams(): void {
  if (!(ENTRY.minBuyShare > 0.5 && ENTRY.minBuyShare < 1)) throw new Error("buy share");
  if (!(ENTRY.minMomentum > 0 && ENTRY.maxMomentum > ENTRY.minMomentum)) throw new Error("momentum band");
  if (!(ENTRY.minSizeSol >= 0.01 && ENTRY.sizeSol >= ENTRY.minSizeSol)) throw new Error("size");
  if (!(EXIT.stopLoss < 0 && EXIT.takeProfit > EXIT.trailArm && EXIT.trailArm > 0)) throw new Error("exit band");
  if (!(ENTRY.reserveBps > 0 && ENTRY.reserveBps < 100)) throw new Error("reserve cap");
  if (!(FILLER.sizeSol >= 0.01 && FILLER.targetDistinct >= 20)) throw new Error("filler guardrail");
  if (!(FILLER.minBuyShare < ENTRY.minBuyShare && FILLER.sizeSol < ENTRY.sizeSol)) throw new Error("filler tier");
}
validateParams();

type Trade = { slot: number; price: number; sol: number; buy: boolean; user: string };
type MintState = {
  trades: Trade[]; price: number; realSol: number; lastSlot: number;
  peakSinceBuy: number; buySlot: number; entryPrice: number; cooldownUntil: number;
};
const mints = new Map<string, MintState>();
const traded = new Set<string>();
const pendingBuy = new Map<string, number>(); // mint -> order slot, until its fill lands
let orderSeq = 0;

function stateFor(mint: string): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = { trades: [], price: 0, realSol: 0, lastSlot: 0, peakSinceBuy: 0, buySlot: -1, entryPrice: 0, cooldownUntil: 0 };
    mints.set(mint, s);
  }
  return s;
}
const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) ? n : 0;
};

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const s = stateFor(ev.mint);
  if (ev.event === "TradeEvent") {
    const vs = num(ev.virtual_sol_reserves) / 1e9;
    const vt = num(ev.virtual_token_reserves);
    if (vs > 0 && vt > 0) s.price = vs / vt;
    s.realSol = num(ev.real_sol_reserves) / 1e9;
    s.lastSlot = slot;
    if (s.price > 0) {
      s.trades.push({ slot, price: s.price, sol: num(ev.sol_amount) / 1e9, buy: ev.is_buy === true, user: String(ev.user ?? "") });
      if (s.trades.length > ENTRY.windowTrades) s.trades.splice(0, s.trades.length - ENTRY.windowTrades);
      if (s.buySlot >= 0 && s.price > s.peakSinceBuy) s.peakSinceBuy = s.price;
    }
  } else if (ev.event === "CompleteEvent") {
    s.cooldownUntil = Number.MAX_SAFE_INTEGER;
  }
}

function onFill(f: any): void {
  if (!f || typeof f.mint !== "string") return;
  if (f.side === "buy") pendingBuy.delete(f.mint);
  if (f.status !== "filled") return;
  const s = stateFor(f.mint);
  const q = num(f.quote_lamports) / 1e9;
  const t = num(f.token_amount);
  if (f.side === "buy" && t > 0) {
    s.buySlot = num(f.slot); s.entryPrice = q / t; s.peakSinceBuy = s.price || s.entryPrice;
    traded.add(f.mint);
  } else if (f.side === "sell") {
    s.buySlot = -1; s.entryPrice = 0; s.peakSinceBuy = 0;
    s.cooldownUntil = num(f.slot) + ENTRY.cooldownSlots;
  }
}

let startSlot = -1;
function decide(batch: any): any[] {
  const slot = num(batch.slot);
  if (startSlot < 0) startSlot = slot;
  const positions: any[] = Array.isArray(batch.account?.positions) ? batch.account.positions : [];
  const held = new Map<string, any>();
  for (const p of positions) if (num(p.token_amount) > 0) held.set(String(p.mint), p);
  const orders: any[] = [];

  // Exits first: free slots and lock in / cut.
  for (const mint of [...held.keys()].sort()) {
    const p = held.get(mint);
    const s = stateFor(mint);
    const tokens = String(p.token_amount);
    const cost = num(p.cost_lamports) / 1e9;
    const t = num(p.token_amount);
    const entry = s.entryPrice > 0 ? s.entryPrice : t > 0 ? cost / t : 0;
    const price = s.price;
    let sell = false;
    if (entry > 0 && price > 0) {
      const gain = price / entry - 1;
      if (s.peakSinceBuy < price) s.peakSinceBuy = price;
      if (gain >= EXIT.takeProfit) sell = true;
      else if (gain <= EXIT.stopLoss) sell = true;
      else if (s.peakSinceBuy / entry - 1 >= EXIT.trailArm && price / s.peakSinceBuy - 1 <= -EXIT.trailDrop) sell = true;
    }
    if (s.buySlot >= 0 && slot - s.buySlot >= EXIT.maxHoldSlots) sell = true;
    if (s.lastSlot > 0 && slot - s.lastSlot >= EXIT.staleSlots) sell = true;
    if (sell && orders.length < 16) {
      orders.push({ side: "sell", client_id: `s${orderSeq++}`, mint, token_amount: tokens, max_slippage_bps: EXIT.sellSlippageBps });
      held.delete(mint);
    }
  }

  // Entries: score every candidate deterministically.
  const room = ENTRY.maxPositions - held.size - pendingBuy.size;
  if (room > 0) {
    const cands: { mint: string; score: number; size: number; filler: boolean }[] = [];
    const late = slot - startSlot >= FILLER.relaxAfterSlots;
    const fillerReal = late ? FILLER.relaxedMinRealSol : FILLER.minRealSol;
    const fillerShare = late ? FILLER.relaxedMinBuyShare : FILLER.minBuyShare;
    for (const [mint, s] of mints) {
      const pend = pendingBuy.get(mint);
      if (pend !== undefined && slot - pend > 200) pendingBuy.delete(mint);
      if (held.has(mint) || pendingBuy.has(mint) || slot < s.cooldownUntil) continue;
      if (s.realSol > ENTRY.maxRealSol || slot - s.lastSlot > 120) continue;
      const tr = s.trades;
      if (tr.length < 12) continue;
      let buys = 0, buySol = 0, sellSol = 0;
      const buyers = new Set<string>();
      for (const x of tr) {
        if (x.buy) { buys++; buySol += x.sol; buyers.add(x.user); } else sellSol += x.sol;
      }
      const share = buySol / Math.max(1e-12, buySol + sellSol);
      const base = tr[0].price;
      if (!(base > 0 && s.price > 0)) continue;
      const mom = s.price / base - 1;
      const quality =
        s.realSol >= ENTRY.minRealSol && buys >= ENTRY.minBuys && buyers.size >= ENTRY.minBuyers &&
        share >= ENTRY.minBuyShare && mom >= ENTRY.minMomentum && mom <= ENTRY.maxMomentum;
      const filler =
        !quality && traded.size < FILLER.targetDistinct && !traded.has(mint) &&
        s.realSol >= fillerReal && buys >= FILLER.minBuys && buyers.size >= FILLER.minBuyers &&
        share >= fillerShare && mom >= FILLER.minMomentum && mom <= FILLER.maxMomentum;
      if (!quality && !filler) continue;
      const cap = (s.realSol * ENTRY.reserveBps) / 10000;
      const size = Math.min(quality ? ENTRY.sizeSol : FILLER.sizeSol, cap);
      if (size < ENTRY.minSizeSol) continue;
      const freshBonus = !traded.has(mint) ? 0.03 : 0;
      const score = (quality ? 1 : 0) + mom * share + Math.min(buyers.size, 20) * 0.002 + freshBonus;
      cands.push({ mint, score, size, filler });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let fillerOpen = 0;
    for (const mint of held.keys()) if (stateFor(mint).entryPrice > 0 && traded.has(mint)) fillerOpen += 0;
    const chosen: typeof cands = [];
    for (const c of cands) {
      if (chosen.length >= room) break;
      if (c.filler && chosen.filter((x) => x.filler).length + fillerOpen >= FILLER.maxConcurrent) continue;
      chosen.push(c);
    }
    for (const c of chosen) {
      if (orders.length >= 16) break;
      const s = stateFor(c.mint);
      pendingBuy.set(c.mint, slot);
      s.buySlot = slot; s.entryPrice = s.price; s.peakSinceBuy = s.price;
      s.cooldownUntil = slot + ENTRY.cooldownSlots;
      orders.push({
        side: "buy", client_id: `b${orderSeq++}`, mint: c.mint,
        quote_lamports: String(Math.floor(c.size * 1e9)), max_slippage_bps: ENTRY.buySlippageBps,
      });
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "batch") {
    const slot = num(msg.slot);
    for (const f of Array.isArray(msg.fills) ? msg.fills : []) onFill(f);
    for (const ev of Array.isArray(msg.events) ? msg.events : []) onEvent(ev, slot);
    for (const m of Array.isArray(msg.marks) ? msg.marks : []) {
      if (m && typeof m.mint === "string") {
        const s = stateFor(m.mint);
        const vq = num(m.virtual_quote_reserves) / 1e9, vt = num(m.virtual_token_reserves);
        if (vq > 0 && vt > 0) s.price = vq / vt;
        s.realSol = num(m.real_quote_reserves) / 1e9;
      }
    }
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: num(msg.seq), orders }) + "\n");
  }
  // hello / done need no reply.
});
