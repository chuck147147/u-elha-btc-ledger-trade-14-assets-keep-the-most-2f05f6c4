// BTC Ledger bot: slow multi-asset trend following with layered risk control.
//
// How it decides (see STRATEGY.md for the full write-up):
//   - Per asset (ETH, SOL, RAY, quoted in BTC) it tracks EMAs of log closes:
//     fast 16, slow 64, exit 96 candles (15 min each: 4 h / 16 h / 24 h).
//   - Entry, when flat: fast EMA above slow EMA, close above fast EMA, and the
//     close up at least 0.5% over the last 8 candles, and normalized slow-EMA
//     slope over 12 candles is at least 0.40. One buy of 30% of total
//     holdings; at most one position per asset.
//   - Exit, when holding: sell 100% when the close has been below the exit EMA
//     (or fast below slow) for 3 consecutive candles of that asset, or the
//     position has fallen 6% from its peak mark, or 3% below its entry mark.
//   - Portfolio guard: if modelled total holdings fall 6% below their peak,
//     sell everything and take no new entries for 24 steps (6 h).
//   - The bot models its own fills exactly as the ledger does (an order fills
//     at the next candle's open, only when that candle is the very next step),
//     so it always knows its BTC balance, its quantities and its equity.
//   - Deterministic: no randomness, no clock, no I/O besides stdin/stdout.
//     The same candles always give the same decisions.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"},
//     prices decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line:
//     {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Anything else counts as a hold.
//   - Read lines until end of input, then exit.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is).
// Lines are split on "\n" alone; every line read is answered, an empty one
// or one it cannot read with a hold. Nothing is ever written to stderr.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

// Strategy parameters (chosen on the practice window's wide plateau, then
// checked on each half and on a mirror-downtrend copy; see STRATEGY.md).
const FAST_SPAN = 16;
const SLOW_SPAN = 64;
const EXIT_SPAN = 96;
const MOM_LOOKBACK = 8;
const MOM_THRESH = 0.005; // +0.5% over the last 8 candles to enter
const BUY_PCT = 30; // percent of total holdings per entry
const TRAIL_NUM = 94n; // exit when the mark falls below 94% of its peak
const HARD_STOP_NUM = 97n; // exit when the mark falls below 97% of entry
const GUARD_NUM = 94n; // exit all when equity falls below 94% of its peak
const COOLDOWN_STEPS = 24; // no new entries for 6 h after a guard exit
const EXIT_CONFIRM = 3; // exit signal must persist this many candles

const HOLD = '{"action":"hold"}\n';

/** One asset's state. Money is BigInt pBTC; indicator inputs are float log-prices. */
interface AssetState {
  closes: number[];
  slowHistory: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaExit: number | null;
  qty: bigint;
  latest: bigint;
  pending: { side: 'buy' | 'sell'; t: number; spend: bigint; qty: bigint } | null;
  entryMark: bigint;
  peakMark: bigint;
  exitCount: number;
}

const assets = new Map<string, AssetState>();
let balance: bigint = START_PBTC;
let reservedBuys: bigint = 0n; // spends of buys waiting to fill
let peakEquity: bigint = START_PBTC;
let cooldownUntil: number = -1;
let step: number = -1;
let lastT: number = -1;

function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = {
      closes: [], slowHistory: [], emaFast: null, emaSlow: null, emaExit: null,
      qty: 0n, latest: 0n, pending: null, entryMark: 0n, peakMark: 0n, exitCount: 0,
    };
    assets.set(a, s);
  }
  return s;
}

const value = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = balance;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/**
 * Apply the fill of the order decided on this asset's previous line, exactly
 * as the ledger does: it fills at this candle's open only when this is the
 * very next step; when the asset had no candle at the next step the order
 * was rejected and nothing changed (a rejected buy's reserved spend is freed).
 */
function applyFill(s: AssetState, cd: { t: number; o: bigint }): void {
  const p = s.pending;
  if (p === null) return;
  if (cd.t !== p.t + STEP_MS) {
    if (p.side === 'buy') reservedBuys -= p.spend;
    s.pending = null;
    return;
  }
  if (p.side === 'buy') {
    const q = (afterFee(p.spend) * QTY_PER_UNIT) / cd.o;
    if (q > 0n) {
      balance -= p.spend;
      reservedBuys -= p.spend;
      s.qty += q;
      const mark = value(q, cd.o);
      s.entryMark = mark;
      s.peakMark = mark;
    } else {
      reservedBuys -= p.spend;
    }
  } else {
    const gross = value(p.qty, cd.o);
    balance += afterFee(gross);
    s.qty -= p.qty;
    if (s.qty === 0n) {
      s.entryMark = 0n;
      s.peakMark = 0n;
    }
  }
  s.pending = null;
}

/**
 * The decision for one candle line. An unparseable line (never sent by the
 * replay) is answered hold, so the bot stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (tNum !== lastT) {
    step += 1;
    lastT = tNum;
  }
  const s = assetState(asset);
  applyFill(s, { t: tNum, o: BigInt(open) });
  const closeBig = BigInt(close);
  s.latest = closeBig;

  // Indicators on log closes (floats are fine here: they steer, they never move money).
  const logc = Math.log(Number(closeBig));
  s.closes.push(logc);
  if (s.closes.length > 300) s.closes.shift();
  const ema = (prev: number | null, span: number): number => {
    const a = 2 / (span + 1);
    return prev === null ? logc : logc * a + prev * (1 - a);
  };
  s.emaFast = ema(s.emaFast, FAST_SPAN);
  s.emaSlow = ema(s.emaSlow, SLOW_SPAN);
  s.emaExit = ema(s.emaExit, EXIT_SPAN);
  s.slowHistory.push(s.emaSlow);
  if (s.slowHistory.length > 300) s.slowHistory.shift();

  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const mark = s.qty > 0n ? value(s.qty, closeBig) : 0n;
  if (mark > s.peakMark) s.peakMark = mark;

  // Warm-up: the slow EMA needs its full span before any signal is trusted.
  if (s.closes.length < SLOW_SPAN) return HOLD;

  const uptrend = s.emaFast > s.emaSlow && logc > s.emaFast;
  const momN = Math.min(MOM_LOOKBACK, s.closes.length - 1);
  const mom = logc - s.closes[s.closes.length - 1 - momN];
  const slopeK = 12;
  const slowPast = s.slowHistory[s.slowHistory.length - 1 - slopeK];
  const rets = s.closes.slice(-33).slice(1).map((x, i) => x - s.closes.slice(-33)[i]);
  const returnMean = rets.length ? rets.reduce((sum, x) => sum + x, 0) / rets.length : 0;
  const returnVol = rets.length
    ? Math.sqrt(rets.reduce((sum, x) => sum + (x - returnMean) ** 2, 0) / rets.length)
    : 0;
  const slopeRatio = slowPast === undefined ? -Infinity
    : returnVol === 0 ? (s.emaSlow! > slowPast ? Infinity : 0)
    : (s.emaSlow! - slowPast) / (Math.sqrt(slopeK) * returnVol);

  // --- Exits (checked before entries, every candle while holding). ---
  if (s.qty > 0n) {
    const trailHit = mark < (s.peakMark * TRAIL_NUM) / 100n;
    const hardHit = s.entryMark > 0n && mark < (s.entryMark * HARD_STOP_NUM) / 100n;
    const portDD = eq < (peakEquity * GUARD_NUM) / 100n;
    const exitSig = logc < s.emaExit || s.emaFast < s.emaSlow;
    s.exitCount = exitSig ? s.exitCount + 1 : 0;
    if (trailHit || hardHit || portDD || s.exitCount >= EXIT_CONFIRM) {
      if (portDD) cooldownUntil = step + COOLDOWN_STEPS;
      s.pending = { side: 'sell', t: tNum, spend: 0n, qty: s.qty };
      s.exitCount = 0;
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // --- Entries (flat, no order waiting, not in a guard cooldown). ---
  if (s.pending !== null) return HOLD;
  if (step < cooldownUntil) return HOLD;
  if (!uptrend) return HOLD;
  if (mom < MOM_THRESH) return HOLD;
  if (slopeRatio < 0.40) return HOLD;
  // Size the buy at BUY_PCT of total holdings, but never more than the free
  // BTC balance allows (other buys still waiting to fill reserve their spend).
  const E = eq;
  let spend = (E * BigInt(BUY_PCT)) / 100n;
  const free = balance - reservedBuys;
  if (spend > free) spend = free;
  if (spend < (E * 20n) / 100n) return HOLD; // below the minimum trade size
  const pct = Number((spend * 100n) / E);
  if (pct < 20 || pct > 100) return HOLD;
  reservedBuys += spend;
  s.pending = { side: 'buy', t: tNum, spend, qty: 0n };
  return `{"action":"buy","pct":${pct}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
