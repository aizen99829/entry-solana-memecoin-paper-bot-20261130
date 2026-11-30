// Solana memecoin paper-trading bot — 6-hour sprint (pumpfun-replay/v2).
// Deterministic momentum-surge bot: buys fresh bonding-curve tokens whose
// volume and trade counts spike versus their own short history, sizes small,
// and exits fast with tiered take-profits, a trailing guard and a tight stop.
// No system clock, no environment, no Math.random: the only randomness is
// the seed delivered in the hello message. Every decision is a pure function
// of the state the harness hands over.
// SPDX-License-Identifier: MIT

import { runBot } from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------------------
// Tunables (all in SOL / fractions unless noted)
// ---------------------------------------------------------------------------
const STARTING_SOL = 10;
const MAX_POSITIONS = 5;
const ENTRY_SOL = 0.6;
const MIN_ENTRY_SOL = 0.05;
const MAX_ORDERS_PER_BATCH = 16;
const RESERVE_CAP_BPS = 90; // stay under the 100 bps per-order reserve cap
const TP1 = 0.12; // sell half at +12%
const TP2 = 0.25; // sell the rest at +25%
const STOP_LOSS = -0.08; // hard stop at -8%
const TRAIL_TRIGGER = 0.15; // arm the trailing exit once up 15%
const TRAIL_DROP = 0.06; // exit if price slips 6% below its peak
const SURGE_VOLUME = 2.5; // volume must jump >= 2.5x its short baseline
const SURGE_TRADES = 2.0; // trade count must jump >= 2x its baseline
const MIN_MOVE = 0.01; // need at least +1% price momentum on the batch
const MAX_RUNUP = 0.35; // never chase a token already +35% from first sight
const MAX_FALL = -0.15; // never catch a token already -15% from first sight
const MIN_OBSERVATIONS = 2; // never buy on first sight of a token
const MAX_HOLD_BATCHES = 90; // never sit on a position forever
const STALE_BATCHES = 12; // batches without a new high before a fade exit
const FADE_RETURN = 0.02; // fade exit only while the gain is tiny
const VOLUME_FADE = 0.4; // volume below 40% of entry volume = fading
const VOLUME_FADE_STREAK = 3; // consecutive faded batches before exit
const MIN_BATCH_VOLUME_SOL = 0.02; // ignore dust-level activity

// ---------------------------------------------------------------------------
// Deterministic randomness: FNV-1a string hash + mulberry32, seeded only
// from the hello seed. Used solely for stable tie-breaking between tokens.
// ---------------------------------------------------------------------------
function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type Side = "buy" | "sell";

interface Order {
  mint: string;
  side: Side;
  amountSol: number;
}

interface TokenView {
  mint: string;
  price: number;
  volumeSol: number;
  trades: number;
  tokenReserve: number;
  solReserve: number;
}

interface Position {
  mint: string;
  entryPrice: number;
  sizeSol: number;
  tokens: number;
  entryBatch: number;
  peakPrice: number;
  lastHighBatch: number;
  soldHalf: boolean;
  entryVolume: number;
  fadeStreak: number;
}

interface TokenHistory {
  mint: string;
  firstPrice: number;
  prevPrice: number;
  baseVolume: number;
  baseTrades: number;
  baseDeltaVolume: number;
  baseDeltaTrades: number;
  lastRawVolume: number;
  lastRawTrades: number;
  observations: number;
  lastBatch: number;
}

interface BotState {
  seedText: string;
  rng: () => number;
  batchIndex: number;
  cashSol: number;
  positions: Map<string, Position>;
  history: Map<string, TokenHistory>;
  buys: number;
  sells: number;
  skipped: number;
}

const S: BotState = {
  seedText: "default",
  rng: mulberry32(0),
  batchIndex: 0,
  cashSol: STARTING_SOL,
  positions: new Map(),
  history: new Map(),
  buys: 0,
  sells: 0,
  skipped: 0,
};

function resetState(seedText: string, capital: number): void {
  S.seedText = seedText;
  S.rng = mulberry32(hashSeed(seedText));
  S.batchIndex = 0;
  S.cashSol = capital > 0 && Number.isFinite(capital) ? capital : STARTING_SOL;
  S.positions = new Map();
  S.history = new Map();
  S.buys = 0;
  S.sells = 0;
  S.skipped = 0;
}

// ---------------------------------------------------------------------------
// Small safe-access helpers (never throw on odd shapes)
// ---------------------------------------------------------------------------
function asRecord(v: unknown): Record<string, unknown> | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return null;
}

function num(v: unknown, fallback: number): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function firstNum(obj: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      const n = num(obj[k], NaN);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}

function firstStr(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "";
}

function clamp(x: number, lo: number, hi: number): number {
  if (!Number.isFinite(x)) return lo;
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

// ---------------------------------------------------------------------------
// Token normalisation: the harness may name fields several ways, and volume /
// trade counts may be per-batch windows or running totals. We normalise to
// one shape and keep both the raw value and the per-batch delta, so a surge
// is visible under either convention.
// ---------------------------------------------------------------------------
function normalizeToken(raw: unknown): TokenView | null {
  const o = asRecord(raw);
  if (!o) return null;
  const mint = firstStr(o, ["mint", "address", "tokenMint", "token", "id", "mintAddress"]);
  if (!mint) return null;

  const solReserve = firstNum(o, [
    "virtualSolReserves",
    "solReserves",
    "reserveSol",
    "solReserve",
    "sol_reserves",
  ], 0);
  const tokenReserve = firstNum(o, [
    "virtualTokenReserves",
    "tokenReserves",
    "reserveToken",
    "tokenReserve",
    "token_reserves",
  ], 0);

  let price = firstNum(o, ["priceSol", "price", "lastPrice", "currentPrice", "markPrice"], NaN);
  if (!Number.isFinite(price) || price <= 0) {
    if (solReserve > 0 && tokenReserve > 0) price = solReserve / tokenReserve;
  }
  if (!Number.isFinite(price) || price <= 0) return null;

  const buyVol = firstNum(o, ["buyVolumeSol", "buyVolume"], 0);
  const sellVol = firstNum(o, ["sellVolumeSol", "sellVolume"], 0);
  let volumeSol = firstNum(o, ["volumeSol", "volume", "recentVolumeSol", "intervalVolumeSol"], NaN);
  if (!Number.isFinite(volumeSol)) volumeSol = buyVol + sellVol;
  if (!Number.isFinite(volumeSol) || volumeSol < 0) volumeSol = 0;

  const buys = firstNum(o, ["buys", "buyCount", "buyTrades"], 0);
  const sells = firstNum(o, ["sells", "sellCount", "sellTrades"], 0);
  let trades = firstNum(o, ["trades", "tradeCount", "txCount", "numTrades", "transactions"], NaN);
  if (!Number.isFinite(trades)) trades = buys + sells;
  if (!Number.isFinite(trades) || trades < 0) trades = 0;

  return { mint, price, volumeSol, trades, tokenReserve, solReserve };
}

function extractTokens(batch: unknown): TokenView[] {
  const out: TokenView[] = [];
  if (Array.isArray(batch)) {
    for (const item of batch) {
      const t = normalizeToken(item);
      if (t) out.push(t);
    }
    return out;
  }
  const b = asRecord(batch);
  if (!b) return out;
  const lists: unknown[] = [];
  for (const key of ["tokens", "markets", "assets", "snapshot", "data", "updates"]) {
    const v = b[key];
    if (Array.isArray(v)) lists.push(...v);
    else if (v !== null && typeof v === "object") lists.push(...Object.values(v as Record<string, unknown>));
  }
  for (const item of lists) {
    const t = normalizeToken(item);
    if (t) out.push(t);
  }
  // Fallback: a batch made only of trade events still tells us which tokens
  // moved and at what price; aggregate them into one view per token.
  if (out.length === 0 && Array.isArray(b.events)) {
    const agg = new Map<string, { price: number; volume: number; trades: number }>();
    for (const ev of b.events as unknown[]) {
      const e = asRecord(ev);
      if (!e) continue;
      const mint = firstStr(e, ["mint", "address", "tokenMint", "token"]);
      if (!mint) continue;
      const price = firstNum(e, ["priceSol", "price", "lastPrice"], NaN);
      const amt = firstNum(e, ["amountSol", "solAmount", "volumeSol"], 0);
      const cur = agg.get(mint) ?? { price: 0, volume: 0, trades: 0 };
      if (Number.isFinite(price) && price > 0) cur.price = price;
      cur.volume += amt;
      cur.trades += 1;
      agg.set(mint, cur);
    }
    for (const [mint, a] of agg) {
      if (a.price > 0) out.push({ mint, price: a.price, volumeSol: a.volume, trades: a.trades, tokenReserve: 0, solReserve: 0 });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// History + surge signal
// ---------------------------------------------------------------------------
function observe(tok: TokenView): { hist: TokenHistory; volSurge: number; tradeSurge: number; move: number } {
  let hist = S.history.get(tok.mint);
  if (!hist) {
    hist = {
      mint: tok.mint,
      firstPrice: tok.price,
      prevPrice: tok.price,
      baseVolume: Math.max(tok.volumeSol, 0.001),
      baseTrades: Math.max(tok.trades, 1),
      baseDeltaVolume: Math.max(tok.volumeSol, 0.001),
      baseDeltaTrades: Math.max(tok.trades, 1),
      lastRawVolume: tok.volumeSol,
      lastRawTrades: tok.trades,
      observations: 1,
      lastBatch: S.batchIndex,
    };
    S.history.set(tok.mint, hist);
    return { hist, volSurge: 1, tradeSurge: 1, move: 0 };
  }

  const move = hist.prevPrice > 0 ? tok.price / hist.prevPrice - 1 : 0;
  // Per-batch deltas (for running-total conventions) alongside raw windows.
  const deltaVol = Math.max(0, tok.volumeSol - hist.lastRawVolume);
  const deltaTrades = Math.max(0, tok.trades - hist.lastRawTrades);
  const volSurgeRaw = tok.volumeSol / Math.max(hist.baseVolume, 0.001);
  const volSurgeDelta = deltaVol / Math.max(hist.baseDeltaVolume, 0.001);
  const tradeSurgeRaw = tok.trades / Math.max(hist.baseTrades, 1);
  const tradeSurgeDelta = deltaTrades / Math.max(hist.baseDeltaTrades, 1);
  // A genuine surge shows up under at least one convention; take the best
  // reading of each, but require the delta reading to be real flow (not a
  // first-observation artefact) before trusting it.
  const volSurge = hist.observations >= 2 ? Math.max(volSurgeRaw, volSurgeDelta) : volSurgeRaw;
  const tradeSurge = hist.observations >= 2 ? Math.max(tradeSurgeRaw, tradeSurgeDelta) : tradeSurgeRaw;

  // Slow baselines: exponential averages so one hot batch does not move the
  // bar for the next batch, and a cooling token stops qualifying.
  const w = 0.25;
  hist.baseVolume = (1 - w) * hist.baseVolume + w * tok.volumeSol;
  hist.baseTrades = (1 - w) * hist.baseTrades + w * tok.trades;
  if (deltaVol > 0) hist.baseDeltaVolume = (1 - w) * hist.baseDeltaVolume + w * deltaVol;
  if (deltaTrades > 0) hist.baseDeltaTrades = (1 - w) * hist.baseDeltaTrades + w * deltaTrades;
  hist.prevPrice = tok.price;
  hist.lastRawVolume = tok.volumeSol;
  hist.lastRawTrades = tok.trades;
  hist.observations += 1;
  hist.lastBatch = S.batchIndex;
  return { hist, volSurge, tradeSurge, move };
}

interface Candidate {
  tok: TokenView;
  score: number;
  tie: number;
}

// Score a token for entry. Returns null when any discipline rule rejects it.
function scoreEntry(tok: TokenView, obs: { hist: TokenHistory; volSurge: number; tradeSurge: number; move: number }): Candidate | null {
  const { hist, volSurge, tradeSurge, move } = obs;
  if (hist.observations < MIN_OBSERVATIONS) return null;
  if (S.positions.has(tok.mint)) return null;
  if (tok.volumeSol < MIN_BATCH_VOLUME_SOL && volSurge < 4) return null;

  const runup = tok.price / hist.firstPrice - 1;
  if (runup > MAX_RUNUP) return null; // already flown: do not chase
  if (runup < MAX_FALL) return null; // falling knife: do not catch
  if (move < MIN_MOVE && volSurge < 4) return null; // need momentum or an extreme surge

  const hasTradeData = tok.trades > 0 || hist.baseTrades > 1;
  if (volSurge < SURGE_VOLUME) return null;
  if (hasTradeData && tradeSurge < SURGE_TRADES) return null;

  // Score: reward the surge and the fresh move, penalise how far the price
  // already ran from its first sighting. Deterministic tie-break from the
  // hello seed so equal scores always resolve the same way.
  const surgePart = Math.min(volSurge, 8) + Math.min(tradeSurge, 6);
  const movePart = clamp(move, 0, 0.3) * 10;
  const runupPenalty = Math.max(0, runup) * 4;
  const score = surgePart + movePart - runupPenalty;
  if (score <= 0) return null;
  const tie = hashSeed(S.seedText + ":" + tok.mint) % 1000000;
  return { tok, score, tie };
}

// Effective (per-batch) volume of a token right now, for fade detection:
// prefer the delta when the feed looks like running totals, else the window.
function effectiveVolume(tok: TokenView, hist: TokenHistory): number {
  const delta = Math.max(0, tok.volumeSol - hist.lastRawVolume);
  if (hist.observations >= 3 && tok.volumeSol > hist.lastRawVolume && delta < tok.volumeSol * 0.5) {
    return Math.max(delta, 0.001);
  }
  return tok.volumeSol;
}

// ---------------------------------------------------------------------------
// Exits + entries + order construction
// ---------------------------------------------------------------------------
function planExits(tokens: Map<string, TokenView>): Order[] {
  const orders: Order[] = [];
  for (const pos of [...S.positions.values()]) {
    const tok = tokens.get(pos.mint);
    // Token vanished from the feed: hold one more batch only if it just
    // disappeared; a position with no market at all cannot be priced, so we
    // leave it alone rather than guessing an exit.
    if (!tok) continue;
    const price = tok.price;
    if (!(price > 0)) continue;
    const ret = price / pos.entryPrice - 1;
    if (price > pos.peakPrice) {
      pos.peakPrice = price;
      pos.lastHighBatch = S.batchIndex;
    }
    const age = S.batchIndex - pos.entryBatch;
    const hist = S.history.get(pos.mint);
    const effVol = hist ? effectiveVolume(tok, hist) : tok.volumeSol;
    if (effVol < VOLUME_FADE * pos.entryVolume) pos.fadeStreak += 1;
    else pos.fadeStreak = 0;

    let sellTokens = 0;
    let reason = "";
    if (ret <= STOP_LOSS) {
      sellTokens = pos.tokens;
      reason = "stop";
    } else if (!pos.soldHalf && ret >= TP1) {
      sellTokens = pos.tokens * 0.5;
      reason = "tp1";
    } else if (pos.soldHalf && ret >= TP2) {
      sellTokens = pos.tokens;
      reason = "tp2";
    } else if (ret >= TRAIL_TRIGGER && price <= pos.peakPrice * (1 - TRAIL_DROP)) {
      sellTokens = pos.tokens;
      reason = "trail";
    } else if (age >= MAX_HOLD_BATCHES) {
      sellTokens = pos.tokens;
      reason = "maxhold";
    } else if (
      S.batchIndex - pos.lastHighBatch >= STALE_BATCHES &&
      ret < FADE_RETURN &&
      pos.fadeStreak >= 1
    ) {
      sellTokens = pos.tokens;
      reason = "stale";
    } else if (pos.fadeStreak >= VOLUME_FADE_STREAK && ret < FADE_RETURN) {
      sellTokens = pos.tokens;
      reason = "volfade";
    }
    if (sellTokens <= 0) continue;

    const valueSol = sellTokens * price;
    const amountSol = Math.min(valueSol, pos.sizeSol * 2);
    if (amountSol < 0.01) continue;
    // Reserve cap applies to sells too: never offer more tokens than 0.9%
    // of the real reserve in one order.
    let finalTokens = sellTokens;
    let finalAmount = amountSol;
    if (tok.tokenReserve > 0) {
      const maxTokens = (RESERVE_CAP_BPS / 10000) * tok.tokenReserve;
      if (finalTokens > maxTokens && maxTokens > 0) {
        finalTokens = maxTokens;
        finalAmount = finalTokens * price;
      }
    }
    if (finalAmount < 0.01) continue;
    orders.push({ mint: pos.mint, side: "sell", amountSol: Math.floor(finalAmount * 1e6) / 1e6 });
    void reason;
    // Book the exit locally: the harness fills at (or near) this price.
    pos.tokens -= finalTokens;
    pos.sizeSol -= finalAmount;
    if (reason === "tp1") pos.soldHalf = true;
    if (pos.tokens <= 1e-9 || pos.sizeSol <= 0.005) {
      S.positions.delete(pos.mint);
    }
    S.cashSol += finalAmount * (1 - 0.0125);
    S.sells += 1;
  }
  return orders;
}

function sizeEntry(tok: TokenView): number {
  // Base size, then shrink to respect cash and the per-order reserve cap.
  let amount = Math.min(ENTRY_SOL, S.cashSol * 0.5);
  if (tok.tokenReserve > 0 && tok.price > 0) {
    const maxTokens = (RESERVE_CAP_BPS / 10000) * tok.tokenReserve;
    const maxSol = maxTokens * tok.price;
    if (maxSol < amount) amount = maxSol;
  }
  if (amount < MIN_ENTRY_SOL) return 0;
  return Math.floor(amount * 1e6) / 1e6;
}

function planEntries(candidates: Candidate[]): Order[] {
  const orders: Order[] = [];
  const freeSlots = MAX_POSITIONS - S.positions.size;
  if (freeSlots <= 0) return orders;
  const ranked = [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.tie - b.tie;
  });
  for (const cand of ranked) {
    if (orders.length >= freeSlots) break;
    if (S.positions.has(cand.tok.mint)) continue;
    const amount = sizeEntry(cand.tok);
    if (amount <= 0) {
      S.skipped += 1;
      continue;
    }
    const tokens = amount / cand.tok.price;
    orders.push({ mint: cand.tok.mint, side: "buy", amountSol: amount });
    S.positions.set(cand.tok.mint, {
      mint: cand.tok.mint,
      entryPrice: cand.tok.price,
      sizeSol: amount,
      tokens,
      entryBatch: S.batchIndex,
      peakPrice: cand.tok.price,
      lastHighBatch: S.batchIndex,
      soldHalf: false,
      entryVolume: Math.max(cand.tok.volumeSol, 0.001),
      fadeStreak: 0,
    });
    S.cashSol -= amount * (1 + 0.0125);
    S.buys += 1;
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Harness wiring
// ---------------------------------------------------------------------------
function onHello(hello: unknown): void {
  const h = asRecord(hello) ?? {};
  const nested = asRecord(h.state) ?? asRecord(h.config) ?? {};
  const seedRaw =
    h.seed ?? h.seedText ?? nested.seed ?? nested.seedText ?? "default";
  const seedText = typeof seedRaw === "string" && seedRaw.length > 0 ? seedRaw : String(seedRaw ?? "default");
  const capital = firstNum(
    { ...nested, ...h },
    ["capitalSol", "startingSol", "capital", "startingCapitalSol", "initialSol"],
    STARTING_SOL,
  );
  resetState(seedText, capital);
}

function onBatch(batch: unknown): Order[] {
  try {
    S.batchIndex += 1;
    const tokens = extractTokens(batch);
    if (tokens.length === 0) return [];
    const byMint = new Map<string, TokenView>();
    for (const t of tokens) {
      if (!byMint.has(t.mint)) byMint.set(t.mint, t);
    }
    // Exits first (priced off pre-update history), then observe + entries.
    const exitOrders = planExits(byMint);
    const candidates: Candidate[] = [];
    for (const tok of byMint.values()) {
      const obs = observe(tok);
      const cand = scoreEntry(tok, obs);
      if (cand) candidates.push(cand);
    }
    const entryOrders = planEntries(candidates);
    const all = [...exitOrders, ...entryOrders];
    return all.slice(0, MAX_ORDERS_PER_BATCH);
  } catch {
    // Never crash the replay on a weird batch: answer empty and carry on.
    return [];
  }
}

function onDone(_info: unknown): void {
  // Replay over. Positions are marked at final prices by the harness; there
  // is nothing left to trade, so just leave the books as they stand.
  return;
}

const maybePromise: unknown = runBot({ onHello, onBatch, onDone });
if (
  maybePromise !== null &&
  typeof maybePromise === "object" &&
  typeof (maybePromise as { catch?: unknown }).catch === "function"
) {
  (maybePromise as Promise<unknown>).catch(() => {
    process.exitCode = 1;
  });
}
