// cengine.js — pure game logic. No Firebase, no DOM.
//
// A stock is worth one of six equally likely values ($100 to $150 in $10 steps) and some traders
// are told which. Every trader can hit the market makers' quotes whenever they like until the heat
// clock runs out, and the price keeps moving as the market learns.
//
// The market makers are bots run by the host's referee, unless the host deals that role to
// students. A bot holds a belief over the six values that every share traded updates, and quotes
// the bid and ask at which it expects to break even against a mix of informed and uninformed
// traders, plus an inventory lean and widening because it is hit continuously. Everything is
// deterministic given its inputs so it can be unit-tested (tests/cengine.test.js).
//
// In the code the uninformed role is called 'noise'; on screen it reads "uninformed trader".

export const MODE = 'continuous';
export const VALUES = Object.freeze([100, 110, 120, 130, 140, 150]);
const VLO = VALUES[0], VHI = VALUES[VALUES.length - 1];
export const MID0 = VALUES.reduce((a, v) => a + v, 0) / VALUES.length;

export const DEFAULT_SETTINGS = Object.freeze({
  heatSeconds: 180,     // length of one heat; the clock is visible to everyone
  maxOrder: 3,          // shares per order
  cooldownMs: 1000,     // a trader's next fill waits at least this long after their last one
  posLimit: 0,          // |shares| may not exceed this; 0 = no limit
  commission: 0.20,     // per share, charged to the trader on every fill
  priceStep: 0.5,       // quotes and fills move in half-dollar ticks
  makers: 'bots',       // who makes the market: 'bots' or 'humans' (students dealt the market-maker role)
  numMM: 2,             // human market makers per heat when makers is 'humans'
  quoteSize: 6,         // a human quote's side is good for this many shares before it auto-widens
  quoteWiden: 1,        // $ that side steps away by, once, until the quote is re-posted (0 = never)
  numBots: 2,           // bot market makers; bot i quotes one step wider than bot i-1
  maxSpread: 8,         // cap on any market maker's bid-ask spread (bots before inventory widening)
  botMu: 0,             // share of traders the bots assume are informed; 0 = infer from the announced range
  botSkew: 0.2,         // $ the bots lean their quotes per share of inventory, against the inventory
  botWidenEvery: 10,    // widen each side one step for every this-many shares of |inventory|
  botMaxInv: 40,        // beyond this |inventory| a bot pulls the side that would add to it
  minInformed: 1,
  maxInformed: 3,
  hintAccuracy: 0.75,   // probability that an analyst hint names the true value
  practice: false,
});

export const PHASES = Object.freeze({
  LOBBY: 'lobby',       // players joining, host choosing settings
  TRADING: 'trading',   // clock running, orders accepted
  PAUSED: 'paused',     // host paused; remaining time stored
  ENDED: 'ended',       // clock ran out or host ended it; waiting for reveal
  REVEAL: 'reveal',     // results published
});

export const BOT_NAMES = ['Bot A', 'Bot B', 'Bot C', 'Bot D'];
export const botUid = i => `bot${i + 1}`;
export const isBot = uid => /^bot\d+$/.test(String(uid));

// ---------- settings ----------

export function normalizeSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS, ...input };
  const int = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  s.heatSeconds = int(s.heatSeconds, 10, 3600, 180);
  s.maxOrder = int(s.maxOrder, 1, 100, 3);
  s.cooldownMs = int(s.cooldownMs, 0, 60000, 1000);
  s.posLimit = int(s.posLimit, 0, 100000, 0);
  s.commission = num(s.commission, 0, 10, 0.20);
  s.priceStep = num(s.priceStep, 0.05, 10, 0.5);
  s.makers = s.makers === 'humans' ? 'humans' : 'bots';
  s.numMM = int(s.numMM, 1, 6, 2);
  s.quoteSize = int(s.quoteSize, 0, 1000, 6);
  s.quoteWiden = num(s.quoteWiden, 0, 20, 1);
  s.numBots = int(s.numBots, 1, BOT_NAMES.length, 2);
  s.maxSpread = num(s.maxSpread, 1, 60, 8);
  s.botMu = num(s.botMu, 0, 0.95, 0);
  s.botSkew = num(s.botSkew, 0, 20, 0.2);
  s.botWidenEvery = int(s.botWidenEvery, 1, 1000, 10);
  s.botMaxInv = int(s.botMaxInv, 1, 10000, 40);
  s.minInformed = int(s.minInformed, 0, 50, 1);
  s.maxInformed = int(s.maxInformed, 0, 50, 3);
  if (s.maxInformed < s.minInformed) s.maxInformed = s.minInformed;
  s.hintAccuracy = num(s.hintAccuracy, 0.2, 1, 0.75);
  s.practice = Boolean(s.practice);
  if (s.practice) s.minInformed = s.maxInformed = 0;
  return s;
}

// ---------- prices and quotes ----------

export function roundToStep(price, step = 1) {
  const p = Number(price);
  if (!Number.isFinite(p)) return NaN;
  const r = Math.round(p / step) * step;
  return Number(r.toFixed(6)); // avoid 0.1+0.2 artefacts
}

/**
 * Validate a quote {bid, ask}. Returns {ok, error} or {ok: true, quote: {bid, ask}}.
 * Both sides are required, ask must be above bid, and the spread may not exceed settings.maxSpread.
 */
export function validateQuote(q, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep || 1;
  if (!q || q.bid == null || q.ask == null || q.bid === '' || q.ask === '') {
    return { ok: false, error: 'Post both a bid and an ask.' };
  }
  const bid = roundToStep(q.bid, step);
  const ask = roundToStep(q.ask, step);
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return { ok: false, error: 'Prices must be numbers.' };
  if (bid <= 0 || ask <= 0) return { ok: false, error: 'Prices must be positive.' };
  if (ask <= bid) return { ok: false, error: 'The ask must be above the bid.' };
  const spread = Number((ask - bid).toFixed(6));
  if (spread > settings.maxSpread + 1e-9) {
    return { ok: false, error: `Spread of $${spread} is wider than the $${settings.maxSpread} maximum.` };
  }
  return { ok: true, quote: { bid, ask } };
}

/** One-click quote adjustments used by the market maker screen. */
export function shiftQuote(q, delta, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep || 1;
  return { bid: roundToStep(q.bid + delta * step, step), ask: roundToStep(q.ask + delta * step, step) };
}
export function widenQuote(q, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep || 1;
  return { bid: roundToStep(q.bid - step, step), ask: roundToStep(q.ask + step, step) };
}
export function narrowQuote(q, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep || 1;
  return { bid: roundToStep(q.bid + step, step), ask: roundToStep(q.ask - step, step) };
}

/**
 * From live quotes {uid: {bid, ask}} find the best bid and ask and who is showing them.
 * Ties are returned as multiple uids.
 */
export function bestQuotes(quotes = {}) {
  let bestBid = null, bestAsk = null;
  const bidMakers = [], askMakers = [];
  for (const [uid, q] of Object.entries(quotes || {})) {
    if (!q) continue;
    if (Number.isFinite(q.bid)) {
      if (bestBid === null || q.bid > bestBid) { bestBid = q.bid; bidMakers.length = 0; bidMakers.push(uid); }
      else if (q.bid === bestBid) bidMakers.push(uid);
    }
    if (Number.isFinite(q.ask)) {
      if (bestAsk === null || q.ask < bestAsk) { bestAsk = q.ask; askMakers.length = 0; askMakers.push(uid); }
      else if (q.ask === bestAsk) askMakers.push(uid);
    }
  }
  return { bestBid, bestAsk, bidMakers, askMakers };
}

// ---------- bots: belief over the six values ----------

const uniform = () => VALUES.map(() => 1 / VALUES.length);
const normalize = w => { const t = w.reduce((a, x) => a + x, 0); return t > 0 ? w.map(x => x / t) : uniform(); };
export const expectedValue = belief => Number(VALUES.reduce((a, v, i) => a + v * (belief[i] || 0), 0).toFixed(9));

/** Fresh bot records for a heat: a flat belief and how many steps wider than the benchmark they quote. */
export function makeBots(settings = DEFAULT_SETTINGS) {
  const bots = {};
  for (let i = 0; i < settings.numBots; i++) bots[botUid(i)] = { name: BOT_NAMES[i], belief: uniform(), extra: i };
  return bots;
}

/** Expected share of informed traders, from the public informed range and the number of traders. */
export function informedShare(informedRange, numTraders) {
  if (!informedRange || !numTraders) return 0;
  const mid = ((informedRange.min || 0) + (informedRange.max || 0)) / 2;
  return Math.min(0.95, Math.max(0, mid / numTraders));
}

/** The informed share the bots assume: the host's override, or the midpoint of the announced range. */
export function botMu(settings, informedRange, numTraders) {
  if (settings.botMu > 0) return settings.botMu;
  return informedShare(informedRange, numTraders);
}

/** A bot's expected value given its belief. */
export const botEv = bot => expectedValue(bot?.belief || uniform());

/**
 * Trader model behind the bots' quotes: an order comes from an informed trader with probability mu,
 * who buys only if the value is above the ask and sells only if it is below the bid, and otherwise
 * from a noise trader who buys or sells 50/50. These are P(buy | v) at ask a and P(sell | v) at bid b.
 */
const pBuy = (v, a, mu) => (v > a ? mu : 0) + (1 - mu) / 2;
const pSell = (v, b, mu) => (v < b ? mu : 0) + (1 - mu) / 2;

function condMean(belief, like) {
  let num = 0, den = 0;
  VALUES.forEach((v, i) => { const w = belief[i] * like(v); num += v * w; den += w; });
  return den > 0 ? num / den : expectedValue(belief);
}

/**
 * The zero-expected-profit bid and ask for a belief: the smallest ask on the price grid at or
 * above E[value | someone buys at that ask], and the largest bid at or below E[value | someone sells
 * at that bid]. Found by iterating from the expected value; the conditional means are monotone in
 * the quote so the iteration converges in a few steps. The spread is at least one step and at most
 * maxSpread (shrunk around the expected value when it would be wider).
 */
export function zeroProfitQuote(belief, mu, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep;
  const ev = expectedValue(belief);
  const up = x => Math.ceil(x / step - 1e-9) * step;
  const down = x => Math.floor(x / step + 1e-9) * step;
  let ask = up(ev);
  for (let i = 0; i < 50; i++) { const next = up(condMean(belief, v => pBuy(v, ask, mu))); if (next <= ask) break; ask = next; }
  let bid = down(ev);
  for (let i = 0; i < 50; i++) { const next = down(condMean(belief, v => pSell(v, bid, mu))); if (next >= bid) break; bid = next; }
  if (ask - bid > settings.maxSpread + 1e-9) {
    bid = roundToStep(ev - settings.maxSpread / 2, step);
    ask = roundToStep(bid + settings.maxSpread, step);
  }
  if (ask <= bid) ask = roundToStep(bid + step, step);
  return { bid: roundToStep(bid, step), ask: roundToStep(ask, step) };
}

/**
 * A bot's quote: the zero-profit bid and ask for its belief, then an inventory lean against the
 * position (long → lower prices to attract buyers), widening as |inventory| grows, and past
 * botMaxInv the side that would add to the position is pulled (returned as null).
 * A bot never bids above the highest possible value nor offers below the lowest.
 */
export function botQuote(bot, inv = 0, mu = 0, settings = DEFAULT_SETTINGS) {
  const step = settings.priceStep;
  const base = zeroProfitQuote(bot.belief || uniform(), mu, settings);
  const lean = settings.botSkew * inv;
  const widen = ((bot.extra || 0) + Math.floor(Math.abs(inv) / settings.botWidenEvery)) * step;
  let bid = roundToStep(Math.min(VHI, base.bid - lean - widen), step);
  let ask = roundToStep(Math.max(VLO, base.ask - lean + widen), step);
  if (ask <= bid) ask = roundToStep(bid + step, step);
  if (inv >= settings.botMaxInv) bid = null;
  if (inv <= -settings.botMaxInv) ask = null;
  return { bid, ask };
}

/** Quotes for every bot, keyed by uid, given current positions. */
export function botQuotes(bots, positions = {}, mu = 0, settings = DEFAULT_SETTINGS) {
  const out = {};
  for (const [uid, b] of Object.entries(bots || {})) out[uid] = botQuote(b, positions[uid]?.shares || 0, mu, settings);
  return out;
}

/**
 * Every bot sees every trade and updates its belief share by share: a buy at price p is more likely
 * when the value is above p (informed buyers), a sell at p when it is below. With nobody informed
 * trades carry no information.
 */
export function applyTrade(bots, fill, mu) {
  const like = fill.side === 'buy' ? v => pBuy(v, fill.price, mu) : v => pSell(v, fill.price, mu);
  const next = {};
  for (const [uid, b] of Object.entries(bots || {})) {
    let belief = (b.belief || uniform()).slice();
    for (let i = 0; i < fill.qty; i++) belief = normalize(belief.map((w, j) => w * like(VALUES[j])));
    next[uid] = { ...b, belief };
  }
  return next;
}

/**
 * An analyst hint naming `value` is a signal that is right with probability hintAccuracy and
 * otherwise names one of the other values at random. Every bot updates by Bayes' rule.
 */
export function applyNews(bots, value, settings = DEFAULT_SETTINGS) {
  const a = settings.hintAccuracy, other = (1 - a) / (VALUES.length - 1);
  const next = {};
  for (const [uid, b] of Object.entries(bots || {})) {
    next[uid] = { ...b, belief: normalize((b.belief || uniform()).map((w, j) => w * (VALUES[j] === value ? a : other))) };
  }
  return next;
}

// ---------- human market-maker quotes ----------

/**
 * Book a fill against a human quote. Each side is good for quoteSize shares; when a side has been
 * hit for that many it steps quoteWiden dollars away, once, until the quote is re-posted (which
 * resets the counters). side is the trader's side: a buy hits the ask.
 * Returns {quote, fills} where fills = {bid, ask, widenedBid, widenedAsk}.
 */
export function applyQuoteFill(quote, fills, side, qty, settings = DEFAULT_SETTINGS) {
  const f = { bid: 0, ask: 0, widenedBid: false, widenedAsk: false, ...(fills || {}) };
  const q = { ...quote };
  const key = side === 'buy' ? 'ask' : 'bid';
  const wkey = side === 'buy' ? 'widenedAsk' : 'widenedBid';
  f[key] += qty;
  if (settings.quoteSize > 0 && settings.quoteWiden > 0 && f[key] >= settings.quoteSize && !f[wkey]) {
    f[wkey] = true;
    const step = settings.priceStep;
    if (key === 'ask') q.ask = roundToStep(q.ask + settings.quoteWiden, step);
    else q.bid = roundToStep(q.bid - settings.quoteWiden, step);
  }
  return { quote: q, fills: f };
}

// ---------- positions and P&L ----------

export function emptyPosition() {
  return { shares: 0, cash: 0, fees: 0 };
}

export function pnlAt(pos, value) {
  return (pos?.cash || 0) + (pos?.shares || 0) * value;
}
export function midOf(quotes) {
  const b = bestQuotes(quotes || {});
  if (b.bestBid != null && b.bestAsk != null) return (b.bestBid + b.bestAsk) / 2;
  return b.bestBid ?? b.bestAsk ?? null;
}
/** Mark-to-market P&L at the current midquote, the number RIT would show. */
export function pnlMark(pos, quotes) {
  const m = midOf(quotes);
  return m == null ? null : pnlAt(pos, m);
}

/**
 * Zero-sum check that does not depend on the value: shares across all accounts sum to zero, and
 * cash across all accounts plus the fees collected sums to zero.
 */
export function sumPnl(positions = {}, fees = 0) {
  let shares = 0, cash = fees;
  for (const p of Object.values(positions)) { shares += p?.shares || 0; cash += p?.cash || 0; }
  const z = n => Number(n.toFixed(6)) || 0; // || 0 turns -0 into 0
  return { shares: z(shares), cash: z(cash) };
}

/**
 * Apply a fill. fill = {traderUid, mmUid, side ('buy'|'sell' from the trader's view), qty, price}.
 * The trader pays commission × qty on top. Returns {positions, fee}.
 */
export function applyFill(positions, fill, settings = DEFAULT_SETTINGS) {
  const next = { ...positions };
  const t = { ...emptyPosition(), ...(next[fill.traderUid] || {}) };
  const m = { ...emptyPosition(), ...(next[fill.mmUid] || {}) };
  const sign = fill.side === 'buy' ? 1 : -1;
  const notional = fill.qty * fill.price;
  const fee = Number((fill.qty * settings.commission).toFixed(6));
  t.shares += sign * fill.qty;
  t.cash = Number((t.cash - sign * notional - fee).toFixed(6));
  t.fees = Number((t.fees + fee).toFixed(6));
  m.shares -= sign * fill.qty;
  m.cash = Number((m.cash + sign * notional).toFixed(6));
  next[fill.traderUid] = t;
  next[fill.mmUid] = m;
  return { positions: next, fee };
}

// ---------- orders ----------

/** Milliseconds a trader still has to wait after their last fill before the next one. */
export function cooldownLeft(lastFillTs, now, settings = DEFAULT_SETTINGS) {
  if (lastFillTs == null || !settings.cooldownMs) return 0;
  return Math.max(0, lastFillTs + settings.cooldownMs - now);
}

/**
 * Validate an order against the current public state. Pure; the host calls this.
 * order = {side: 'buy'|'sell', qty, turnNo (= heat number), ts}
 * state = {phase, heat, positions, quotes, settings}
 * Returns {ok: false, error} or {ok: true, fill: {traderUid, mmUid, side, qty, price}, makers}.
 * When several makers tie at the best price, `makers` lists them and fill.mmUid is the first;
 * the caller may pick another.
 */
export function validateOrder(uid, order, state) {
  const { phase, heat, positions = {}, quotes = {}, settings = DEFAULT_SETTINGS } = state;
  if (phase !== PHASES.TRADING) return { ok: false, error: 'The market is not open right now.' };
  if (order == null || typeof order !== 'object') return { ok: false, error: 'Malformed order.' };
  if (order.turnNo !== heat) return { ok: false, error: 'That order was for an earlier heat.' };
  if (order.side !== 'buy' && order.side !== 'sell') return { ok: false, error: 'Order must be buy or sell.' };
  const qty = Number(order.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > settings.maxOrder) {
    return { ok: false, error: `Size must be between 1 and ${settings.maxOrder} shares.` };
  }
  if (settings.posLimit > 0) {
    const pos = positions[uid] || emptyPosition();
    const after = (pos.shares || 0) + (order.side === 'buy' ? qty : -qty);
    if (Math.abs(after) > settings.posLimit && Math.abs(after) > Math.abs(pos.shares || 0)) {
      return { ok: false, error: `Position limit is ${settings.posLimit} shares. That order would take you to ${after > 0 ? 'long' : 'short'} ${Math.abs(after)}.` };
    }
  }
  const best = bestQuotes(quotes);
  const price = order.side === 'buy' ? best.bestAsk : best.bestBid;
  const makers = (order.side === 'buy' ? best.askMakers : best.bidMakers).filter(m => m !== uid);
  if (price == null || !makers.length) return { ok: false, error: 'No market maker is quoting that side right now.' };
  return { ok: true, fill: { traderUid: uid, mmUid: makers[0], side: order.side, qty, price }, makers };
}

// ---------- dealing ----------

/** Deterministic shuffle given an rng() in [0,1). Fisher-Yates. */
export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = a[i]; a[i] = a[j]; a[j] = tmp;
  }
  return a;
}

/**
 * Deal roles for a heat. With bots making the market every human is a trader; with human market
 * makers, numMM of them are dealt 'mm' (host picks first, then at random) and the rest trade.
 * Some traders are informed. The value is drawn uniformly.
 * players: array of uids. opts: {rng, forceRole: {uid, role}, fixedMMs: [uids]}
 * Returns {trueValue, informed, roles: {uid: 'mm'|'informed'|'noise'}, marketMakers, traders}
 */
export function dealRoles(players, settings = DEFAULT_SETTINGS, opts = {}) {
  const rng = opts.rng || Math.random;
  const uids = players.slice();
  if (uids.length < 1) throw new Error('Need at least one player.');
  const force = opts.forceRole && uids.includes(opts.forceRole.uid) ? opts.forceRole : null;

  let mms = [];
  if (settings.makers === 'humans') {
    if (uids.length < 2) throw new Error('Student market makers need at least two players: one to quote and one to trade.');
    const numMM = Math.min(settings.numMM, uids.length - 1);
    mms = (opts.fixedMMs || []).filter(u => uids.includes(u)).slice(0, numMM);
    if (force?.role === 'mm' && !mms.includes(force.uid)) mms = [force.uid, ...mms].slice(0, numMM);
    if (mms.length < numMM) {
      const pool = shuffle(uids.filter(u => !mms.includes(u) && !(force && force.role !== 'mm' && u === force.uid)), rng);
      mms = mms.concat(pool.slice(0, numMM - mms.length));
    }
  }
  const traders = uids.filter(u => !mms.includes(u));

  const lo = Math.min(settings.minInformed, traders.length);
  const hi = Math.min(Math.max(settings.maxInformed, settings.minInformed), traders.length);
  const numInformed = settings.practice ? 0 : lo + Math.floor(rng() * (hi - lo + 1));
  let informed = shuffle(traders, rng).slice(0, numInformed);
  if (force && traders.includes(force.uid)) {
    const isInf = informed.includes(force.uid);
    if (force.role === 'informed' && !isInf) informed = [force.uid, ...informed.filter(u => u !== force.uid).slice(0, Math.max(0, informed.length - 1))];
    if (force.role === 'noise' && isInf) {
      const swap = traders.find(u => !informed.includes(u));
      informed = informed.filter(u => u !== force.uid).concat(swap ? [swap] : []);
    }
  }
  const trueValue = VALUES[Math.min(VALUES.length - 1, Math.floor(rng() * VALUES.length))];
  const roles = {};
  for (const u of mms) roles[u] = 'mm';
  for (const u of traders) roles[u] = informed.includes(u) ? 'informed' : 'noise';
  return { trueValue, informed, roles, marketMakers: mms, traders };
}

/** Analyst hint: names the true value with probability hintAccuracy, otherwise another value at random. */
export function makeHint(trueValue, settings = DEFAULT_SETTINGS, rng = Math.random) {
  const right = rng() < settings.hintAccuracy;
  let value = trueValue;
  if (!right) {
    const others = VALUES.filter(v => v !== trueValue);
    value = others[Math.min(others.length - 1, Math.floor(rng() * others.length))];
  }
  const pct = Math.round(settings.hintAccuracy * 100);
  return { value, text: `Our model says the stock is worth ${fmtMoney(value)}. Analyst notes are right about ${pct}% of the time.` };
}

// ---------- trader statistics ----------

/**
 * Activity statistics per trader from the tape: orders, shares traded, shares bought and sold,
 * round-trip shares (bought and later sold back, or the reverse: min of the two), the largest
 * position held at any point, average buy and sell prices, and fees paid.
 * Returns {uid: stats}. Traders with no fills get a zero row when listed in `uids`. uids in `makerUids`
 * are counted as the market maker of each fill, with the side flipped.
 */
export function traderStats(tape, uids = [], makerUids = new Set()) {
  const out = {};
  const blank = () => ({ orders: 0, volume: 0, bought: 0, sold: 0, buyNotional: 0, sellNotional: 0, roundTrips: 0, peak: 0, fees: 0, avgBuy: null, avgSell: null });
  for (const u of uids) out[u] = blank();
  const entries = (Array.isArray(tape) ? tape : Object.values(tape || {})).slice().sort((a, b) => (a.n - b.n) || (a.ts - b.ts));
  const book = (s, side, e, sharesAfter, fee) => {
    s.orders += 1;
    s.volume += e.qty;
    if (side === 'buy') { s.bought += e.qty; s.buyNotional += e.qty * e.price; }
    else { s.sold += e.qty; s.sellNotional += e.qty * e.price; }
    s.fees = Number((s.fees + fee).toFixed(6));
    if (sharesAfter != null) s.peak = Math.max(s.peak, Math.abs(sharesAfter));
  };
  for (const e of entries) {
    if (e.price == null || !e.traderUid) continue;
    book(out[e.traderUid] || (out[e.traderUid] = blank()), e.side, e, e.traderSharesAfter, e.fee || 0);
    if (e.mmUid && makerUids.has(e.mmUid)) book(out[e.mmUid] || (out[e.mmUid] = blank()), e.side === 'buy' ? 'sell' : 'buy', e, e.mmSharesAfter, 0);
  }
  for (const s of Object.values(out)) {
    s.roundTrips = Math.min(s.bought, s.sold);
    s.avgBuy = s.bought ? Number((s.buyNotional / s.bought).toFixed(4)) : null;
    s.avgSell = s.sold ? Number((s.sellNotional / s.sold).toFixed(4)) : null;
    delete s.buyNotional; delete s.sellNotional;
  }
  return out;
}

// ---------- reveal and season ----------

function rankRows(rows) {
  rows.sort((a, b) => b.pnl - a.pnl);
  let rank = 0, prev = null;
  rows.forEach((r, i) => { if (prev === null || r.pnl !== prev) rank = i + 1; r.rank = rank; prev = r.pnl; });
  return rows;
}

/**
 * Results at the true value. Humans get an overall rank (used for the season) and a rank within
 * role; bots are listed separately with their own rank among bots.
 * players: {uid: {name}}, positions: {uid: pos}, roles: {uid: role}, bots: {uid: {name}}, tape: fills (for stats)
 */
export function buildResults(players, positions, roles, trueValue, bots = {}, tape = []) {
  const makerSet = new Set(Object.keys(roles).filter(u => roles[u] === 'mm'));
  const stats = traderStats(tape, Object.keys(roles), makerSet);
  const human = Object.keys(roles).map(uid => {
    const pos = positions[uid] || emptyPosition();
    return { uid, name: players[uid]?.name || '?', role: roles[uid], shares: pos.shares || 0, cash: pos.cash || 0, fees: pos.fees || 0, pnl: Number(pnlAt(pos, trueValue).toFixed(6)) || 0, stats: stats[uid] };
  });
  rankRows(human);
  human.forEach(r => { r.overall = r.rank; });
  for (const role of ['mm', 'informed', 'noise']) {
    const group = human.filter(r => r.role === role);
    rankRows(group);
    group.forEach(r => { r.roleRank = r.rank; r.roleSize = group.length; });
  }
  const botRows = Object.keys(bots || {}).map(uid => {
    const pos = positions[uid] || emptyPosition();
    return { uid, name: bots[uid].name, role: 'bot', shares: pos.shares || 0, cash: pos.cash || 0, fees: 0, pnl: Number(pnlAt(pos, trueValue).toFixed(6)) || 0 };
  });
  rankRows(botRows);
  const order = { mm: 0, informed: 1, noise: 2 };
  human.sort((a, b) => a.overall - b.overall || order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  for (const r of human) r.rank = r.overall;
  return { human, bots: botRows };
}

/**
 * Season leaderboard in the RITC style: each heat's overall rank is recorded and teams are
 * ordered by average rank (lower is better); ties share a place.
 * season: {uid: {name, heats: {heatNo: {rank, pnl, role}}}}  results: buildResults().human
 */
export function updateSeason(season, results, heatNo) {
  const next = { ...(season || {}) };
  for (const r of results) {
    const rec = { name: r.name, heats: { ...(next[r.uid]?.heats || {}) } };
    rec.heats[heatNo] = { rank: r.overall, pnl: r.pnl, role: r.role };
    next[r.uid] = rec;
  }
  return next;
}

export function seasonTable(season) {
  const rows = Object.entries(season || {}).map(([uid, rec]) => {
    const hs = Object.values(rec.heats || {});
    const n = hs.length;
    const avg = n ? hs.reduce((a, h) => a + h.rank, 0) / n : Infinity;
    const pnl = hs.reduce((a, h) => a + h.pnl, 0);
    return { uid, name: rec.name, heats: n, avgRank: Number(avg.toFixed(3)), totalPnl: Number(pnl.toFixed(2)) };
  }).sort((a, b) => a.avgRank - b.avgRank || b.totalPnl - a.totalPnl || a.name.localeCompare(b.name));
  let place = 0, prev = null;
  rows.forEach((r, i) => { if (prev === null || r.avgRank !== prev) place = i + 1; r.place = place; prev = r.avgRank; });
  return rows;
}

// ---------- export ----------

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** tape: fills in order. meta: {heat, startedAt}. */
export function tapeToCsv(tape, meta = {}) {
  const header = ['heat', 'n', 'clock_time', 'seconds_into_heat', 'trader', 'action', 'shares', 'price', 'market_maker',
    'best_bid', 'best_ask', 'mid', 'fee', 'trader_shares_after', 'trader_cash_after'];
  const lines = [header.join(',')];
  for (const t of tape) {
    const mid = (t.bestBid != null && t.bestAsk != null) ? (t.bestBid + t.bestAsk) / 2 : '';
    const secs = meta.startedAt && t.ts ? ((t.ts - meta.startedAt) / 1000).toFixed(1) : '';
    lines.push([
      meta.heat ?? '', t.n, t.ts ? new Date(t.ts).toISOString() : '', secs, t.traderName, t.side, t.qty, t.price, t.mmName,
      t.bestBid ?? '', t.bestAsk ?? '', mid, t.fee ?? '', t.traderSharesAfter ?? '', t.traderCashAfter ?? '',
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
}

// ---------- misc ----------

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O, to avoid confusion with 1 and 0
export function makeRoomCode(rng = Math.random, len = 4) {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[Math.floor(rng() * CODE_ALPHABET.length)];
  return s;
}

export function fmtMoney(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  const sign = n < 0 ? '−' : '';
  const abs = Math.abs(n);
  return `${sign}$${Number.isInteger(abs) ? abs.toLocaleString() : abs.toFixed(2)}`;
}
export function fmtSigned(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (n === 0) return '$0';
  const abs = Math.abs(n);
  return (n > 0 ? '+' : '−') + '$' + (Number.isInteger(abs) ? abs.toLocaleString() : abs.toFixed(2));
}

export function fmtClock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
