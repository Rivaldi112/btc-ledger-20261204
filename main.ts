// BTC Ledger bot: Donchian breakout with trailing stop and a probe trade.
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Per asset (ETH, SOL, RAY quoted in BTC), buy 33% of total holdings when
//     the close breaks above the highest close of the previous 95 candles by
//     more than 0.8% (a 96-candle Donchian breakout with a band).
//   - Exit 100% on a 5% trailing stop from the highest close since entry, or
//     when the close breaks below the lowest close of the previous 95 candles
//     by more than 0.8%.
//   - Probe: if no trade has filled by step 96, buy 20% of the asset with the
//     best 48-step momentum, so the entry always clears the one-trade bar
//     even in a window with no breakout.
//   - Buys are sized to the BTC actually available (never more than the
//     balance less buys already waiting to fill), so the replay never rejects
//     one for insufficient BTC.
//
// The bot mirrors the replay's ledger from the line feed alone: it tracks the
// BTC balance and each position, applying each pending order's fill when the
// asset's next line arrives (fills happen at that candle's open). All money
// math is exact BigInt; no float ever touches a price or a balance. The bot
// is a pure function of the input lines, so its two runs always agree.

const STEP_MS = 15 * 60_000;
const PBTC_PER_BTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const START_PBTC = PBTC_PER_BTC;

const N = 96; // Donchian lookback: previous N-1 closes, current close excluded.
const BAND_NUM = 8n; // 0.8% band: entry needs close * 1000 > high * 1008.
const BAND_DEN = 1000n;
const TRAIL_NUM = 95n; // 5% trailing stop: exit when close * 100 < peak * 95.
const TRAIL_DEN = 100n;
const BUY_PCT = 33;
const PROBE_PCT = 20;
const PROBE_STEP = 96;
const MOM_N = 48;

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend (pBTC), or a sell's quantity. */
  amount: bigint;
  /** Close time (ms) of the step the order was decided on. */
  t: number;
  /** True once the order's BTC side was applied at a new step's start. */
  btcApplied: boolean;
  /** A sell's estimated proceeds (pBTC), until its line corrects them. */
  estProceeds: bigint;
}

interface AssetState {
  hist: bigint[]; // closes, in order, as lines arrive
  qty: bigint;
  latest: bigint; // latest close seen
  peak: bigint; // highest close since entry (0 when flat)
  pending: Pending | null;
}

const states = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  states.set(a, { hist: [], qty: 0n, latest: 0n, peak: 0n, pending: null });
}

let btc = START_PBTC;
let trades = 0;
let probed = false;
let t0: number | null = null;
let lastT: number | null = null;

/** Total holdings E: BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const s of states.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

/** Largest whole pct in [20, 100] whose spend fits the BTC actually free. */
function affordablePct(wantPct: number): number | null {
  const e = equity();
  let waiting = 0n;
  for (const s of states.values()) {
    const p = s.pending;
    if (p !== null && p.side === 'buy' && !p.btcApplied) waiting += p.amount;
  }
  const avail = btc - waiting;
  if (avail <= 0n) return null;
  let pct = (avail * 100n) / e;
  if (pct > BigInt(wantPct)) pct = BigInt(wantPct);
  if (pct < 20n) return null;
  return Number(pct);
}

function maxOf(xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x < m) m = x;
  return m;
}

/**
 * One step's start: every pending order decided on the previous step has
 * filled at this step's opens in the replay, so apply the BTC side now. A
 * buy's BTC falls by its spend exactly; a sell's BTC rises by proceeds
 * estimated at the last close (corrected when that asset's line arrives).
 */
function applyStepStart(): void {
  for (const s of states.values()) {
    const p = s.pending;
    if (p === null || p.btcApplied) continue;
    if (p.side === 'buy') {
      btc -= p.amount;
    } else {
      p.estProceeds = afterFee(value(p.amount, s.latest));
      btc += p.estProceeds;
    }
    p.btcApplied = true;
  }
}

/**
 * Finalize this asset's pending order on its next line: the fill happened at
 * this candle's open. A buy adds its quantity; a sell corrects the BTC by
 * (exact proceeds - estimate) and drops the quantity. A line later than the
 * very next step means the order was rejected (no candle): undo its BTC side.
 */
function finalizePending(a: Asset, t: number, open: bigint): void {
  const s = states.get(a)!;
  const p = s.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
      if (q > 0n) {
        s.qty += q;
        trades += 1;
      }
      // A zero-quantity buy is rejected at the fill and takes no BTC: the
      // spend applied at the step's start comes back.
      else btc += p.amount;
    } else {
      const gross = value(p.amount, open);
      const exact = afterFee(gross);
      btc += exact - p.estProceeds;
      s.qty -= p.amount;
      trades += 1;
    }
  } else if (t > p.t + STEP_MS) {
    // No candle at the next step: the order never filled.
    if (p.side === 'buy') btc += p.amount;
    else btc -= p.estProceeds;
  }
  s.pending = null;
}

function decide(a: Asset, t: number): object {
  const s = states.get(a)!;
  const h = s.hist;
  const close = s.latest;
  const held = s.qty > 0n;
  const step = t0 === null ? 0 : Math.round((t - t0) / STEP_MS);

  if (held) {
    if (close > s.peak) s.peak = close;
    if (close * TRAIL_DEN < s.peak * TRAIL_NUM) {
      const want = (equity() * 100n) / 100n;
      const q = (want * QTY_PER_UNIT) / close;
      if (q === 0n) return { action: 'hold' };
      const amount = q >= s.qty ? s.qty : q;
      s.pending = { side: 'sell', amount, t, btcApplied: false, estProceeds: 0n };
      return { action: 'sell', pct: 100 };
    }
    if (h.length >= N) {
      const lo = minOf(h.slice(h.length - N, h.length - 1));
      if (close * BAND_DEN < lo * (BAND_DEN - BAND_NUM)) {
        const want = equity();
        const q = (want * QTY_PER_UNIT) / close;
        if (q === 0n) return { action: 'hold' };
        const amount = q >= s.qty ? s.qty : q;
        s.pending = { side: 'sell', amount, t, btcApplied: false, estProceeds: 0n };
        return { action: 'sell', pct: 100 };
      }
    }
    return { action: 'hold' };
  }

  // Flat: the probe guarantees the one-trade bar in a window with no signal.
  if (!probed && step >= PROBE_STEP && trades === 0 && h.length >= MOM_N) {
    let best: Asset | null = null;
    let bestNum = 0n;
    let bestDen = 1n;
    for (const aa of ASSETS) {
      const hh = states.get(aa)!.hist;
      if (hh.length < MOM_N) continue;
      const num = hh[hh.length - 1]!;
      const den = hh[hh.length - MOM_N]!;
      // num/den > bestNum/bestDen, exactly: num * bestDen > bestNum * den.
      if (best === null || num * bestDen > bestNum * den) {
        best = aa;
        bestNum = num;
        bestDen = den;
      }
    }
    if (best !== null && best === a) {
      probed = true;
      const p = affordablePct(PROBE_PCT);
      if (p === null) return { action: 'hold' };
      const spend = (equity() * BigInt(p)) / 100n;
      s.pending = { side: 'buy', amount: spend, t, btcApplied: false, estProceeds: 0n };
      s.peak = close;
      return { action: 'buy', pct: p };
    }
    return { action: 'hold' };
  }

  if (h.length >= N) {
    const hi = maxOf(h.slice(h.length - N, h.length - 1));
    if (close * BAND_DEN > hi * (BAND_DEN + BAND_NUM)) {
      const p = affordablePct(BUY_PCT);
      if (p === null) return { action: 'hold' };
      const spend = (equity() * BigInt(p)) / 100n;
      s.pending = { side: 'buy', amount: spend, t, btcApplied: false, estProceeds: 0n };
      s.peak = close;
      return { action: 'buy', pct: p };
    }
  }
  return { action: 'hold' };
}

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

function onLine(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as Asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return { action: 'hold' };
  }
  const a = asset as Asset;
  const s = states.get(a)!;
  const o = BigInt(open);
  const k = BigInt(close);
  if (t0 === null) t0 = t as number;
  if (lastT === null || (t as number) > lastT) {
    if (lastT !== null) applyStepStart();
    lastT = t as number;
  }
  finalizePending(a, t as number, o);
  s.hist.push(k);
  s.latest = k;
  return decide(a, t as number);
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(onLine(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
