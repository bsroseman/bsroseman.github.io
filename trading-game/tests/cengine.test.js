// Unit tests for the game rules. Run with:  node --test tests/   (from the trading-game folder)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../cengine.js';

// the detailed arithmetic below is easier to follow on a $1 grid with a 2-cent fee; the defaults are tested separately
const S = C.normalizeSettings({ priceStep: 1, commission: 0.02 });
const V = C.VALUES;
const LO = V[0], HI = V[V.length - 1];
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test('six equally likely values from $100 to $150; fair value $125', () => {
  assert.deepEqual([...V], [100, 110, 120, 130, 140, 150]);
  assert.equal(C.MID0, 125);
});

test('defaults: half-dollar ticks, 20-cent commission, no position limit; quotes land on the tick', () => {
  const d = C.normalizeSettings();
  assert.equal(d.maxOrder, 3);
  assert.equal(d.cooldownMs, 1000);
  assert.equal(C.cooldownLeft(5000, 5400, d), 600);
  assert.equal(C.cooldownLeft(5000, 6400, d), 0);
  assert.equal(C.cooldownLeft(null, 6400, d), 0);
  assert.equal(C.cooldownLeft(5000, 5400, C.normalizeSettings({ cooldownMs: 0 })), 0);
  assert.equal(d.priceStep, 0.5);
  assert.equal(d.commission, 0.2);
  assert.equal(d.posLimit, 0);
  const q = C.botQuotes(C.makeBots(d), {}, 0.5, d);
  assert.deepEqual(q.bot1, { bid: 121, ask: 129 });
  assert.deepEqual(q.bot2, { bid: 120.5, ask: 129.5 }, 'bot B is one half-dollar tick wider');
  assert.deepEqual(C.zeroProfitQuote(V.map(() => 1 / 6), 0, d), { bid: 125, ask: 125.5 }, 'nobody informed: one tick around the expected value');
  assert.equal(C.applyFill({}, { traderUid: 'T', mmUid: 'bot1', side: 'buy', qty: 3, price: 129 }, d).fee, 0.6);
});

test('settings normalise, no position limit by default, practice removes informed traders', () => {
  assert.equal(S.posLimit, 0);
  const s = C.normalizeSettings({ heatSeconds: '90', maxOrder: 0, posLimit: -3, commission: -1, numBots: 9, minInformed: 3, maxInformed: 1, botMu: 2 });
  assert.equal(s.heatSeconds, 90);
  assert.equal(s.maxOrder, 1);
  assert.equal(s.posLimit, 0);
  assert.equal(s.commission, 0);
  assert.equal(s.numBots, C.BOT_NAMES.length);
  assert.equal(s.maxInformed, 3, 'max is raised to min');
  assert.equal(s.botMu, 0.95);
  const p = C.normalizeSettings({ practice: true, minInformed: 2 });
  assert.equal(p.minInformed, 0); assert.equal(p.maxInformed, 0);
});

test('the informed share the bots assume comes from the range unless the host overrides it', () => {
  assert.equal(C.botMu(S, { min: 1, max: 3 }, 4), 0.5);
  assert.equal(C.botMu(S, { min: 0, max: 0 }, 4), 0);
  assert.equal(C.botMu(C.normalizeSettings({ botMu: 0.3 }), { min: 1, max: 3 }, 4), 0.3);
});

test('zero-profit quote: fixed point of the conditional expectations, capped at the max spread', () => {
  const flat = V.map(() => 1 / 6);
  // half the traders informed, no cap: ask 133 (E[v | buy at 133] = 133), bid 117
  const wide = C.zeroProfitQuote(flat, 0.5, C.normalizeSettings({ maxSpread: 40 }));
  assert.deepEqual(wide, { bid: 117, ask: 133 });
  // default $8 cap shrinks it around $125
  assert.deepEqual(C.zeroProfitQuote(flat, 0.5, S), { bid: 121, ask: 129 });
  // nobody informed: one tick around the expected value
  assert.deepEqual(C.zeroProfitQuote(flat, 0, S), { bid: 125, ask: 126 });
  // belief concentrated on $150: quotes sit at the top
  const sure = [0, 0, 0, 0, 0, 1];
  const q = C.zeroProfitQuote(sure, 0.5, S);
  assert.equal(q.bid, 150); assert.equal(q.ask, 151);
});

test('bots open with a flat belief, one step wider per bot', () => {
  const bots = C.makeBots(S);
  assert.deepEqual(Object.keys(bots), ['bot1', 'bot2']);
  assert.equal(C.botEv(bots.bot1), 125);
  const q = C.botQuotes(bots, {}, 0.5, S);
  assert.deepEqual(q.bot1, { bid: 121, ask: 129 });
  assert.deepEqual(q.bot2, { bid: 120, ask: 130 });
  assert.equal(C.midOf(q), 125);
});

test('a trade updates every bot belief share by share toward the side of the price it happened at', () => {
  let bots = C.makeBots(S);
  bots = C.applyTrade(bots, { side: 'buy', qty: 1, price: 129 }, 0.5);
  // values above 129 get weight .75, the rest .25 → 1/12 each below, 1/4 each above
  assert.ok(near(bots.bot1.belief[0], 1 / 12) && near(bots.bot1.belief[5], 1 / 4));
  assert.ok(near(C.botEv(bots.bot1), 132.5));
  assert.ok(near(C.botEv(bots.bot2), 132.5), 'all bots learn from the public tape');
  // a sell at the same price undoes it
  bots = C.applyTrade(bots, { side: 'sell', qty: 1, price: 129 }, 0.5);
  assert.ok(near(C.botEv(bots.bot1), 125));
  // five more buys at 129 and the bots are nearly sure it is one of the top three
  bots = C.applyTrade(bots, { side: 'buy', qty: 5, price: 129 }, 0.5);
  const top3 = bots.bot1.belief.slice(3).reduce((a, x) => a + x, 0);
  assert.ok(top3 > 0.99);
  assert.ok(near(C.botEv(bots.bot1), 140, 0.2), 'but cannot tell 130, 140 and 150 apart yet');
  // a buy at 141 then separates them
  bots = C.applyTrade(bots, { side: 'buy', qty: 1, price: 141 }, 0.5);
  assert.ok(bots.bot1.belief[5] > bots.bot1.belief[4]);
  // with nobody informed, trades carry no information
  const none = C.applyTrade(C.makeBots(S), { side: 'buy', qty: 5, price: 129 }, 0);
  assert.equal(C.botEv(none.bot1), 125);
});

test('inventory leans the quote, widens the spread, never bids above the top value, and eventually pulls one side', () => {
  const bot = { name: 'x', belief: V.map(() => 1 / 6), extra: 0 };
  const mu = 0.5;
  const flat = C.botQuote(bot, 0, mu, S);
  assert.deepEqual(flat, { bid: 121, ask: 129 });
  // long 10: lean down by 2, one step wider each side
  assert.deepEqual(C.botQuote(bot, 10, mu, S), { bid: 118, ask: 128 });
  // short 10: lean up by 2, one step wider each side
  assert.deepEqual(C.botQuote(bot, -10, mu, S), { bid: 122, ask: 132 });
  // a bot that is sure of the top value and very short still never bids above it
  const sure = { name: 'x', belief: [0, 0, 0, 0, 0.001, 0.999], extra: 0 };
  const q = C.botQuote(sure, -30, mu, S);
  assert.ok(q.bid <= HI, `bid ${q.bid} must not exceed ${HI}`);
  assert.ok(q.ask > q.bid);
  // at the inventory cap the bid is pulled
  const capped = C.botQuote(bot, S.botMaxInv, mu, S);
  assert.equal(capped.bid, null); assert.ok(capped.ask != null);
  const short = C.botQuote(bot, -S.botMaxInv, mu, S);
  assert.equal(short.ask, null); assert.ok(short.bid != null);
});

test('fills move shares and cash, charge commission to the trader only, and stay zero-sum', () => {
  let positions = { T: C.emptyPosition(), bot1: C.emptyPosition() };
  let fees = 0;
  let r = C.applyFill(positions, { traderUid: 'T', mmUid: 'bot1', side: 'buy', qty: 3, price: 129 }, S);
  positions = r.positions; fees += r.fee;
  assert.equal(r.fee, 0.06);
  assert.equal(positions.T.shares, 3); assert.equal(positions.T.cash, -387.06); assert.equal(positions.T.fees, 0.06);
  assert.equal(positions.bot1.shares, -3); assert.equal(positions.bot1.cash, 387);
  assert.deepEqual(C.sumPnl(positions, fees), { shares: 0, cash: 0 });
  r = C.applyFill(positions, { traderUid: 'T', mmUid: 'bot1', side: 'sell', qty: 3, price: 121 }, S);
  positions = r.positions; fees += r.fee;
  assert.equal(positions.T.shares, 0);
  assert.equal(C.pnlAt(positions.T, LO), -24.12, 'round trip loses the spread plus fees');
  assert.equal(C.pnlAt(positions.T, HI), -24.12, 'and the value no longer matters when flat');
  assert.deepEqual(C.sumPnl(positions, fees), { shares: 0, cash: 0 });
});

test('orders are validated: phase, heat, size, optional position limit, available quote', () => {
  const quotes = { bot1: { bid: 121, ask: 129 }, bot2: { bid: 120, ask: 130 } };
  const base = { phase: C.PHASES.TRADING, heat: 1, positions: {}, quotes, settings: S };
  const ok = C.validateOrder('T', { side: 'buy', qty: 2, turnNo: 1 }, base);
  assert.ok(ok.ok);
  assert.deepEqual(ok.fill, { traderUid: 'T', mmUid: 'bot1', side: 'buy', qty: 2, price: 129 });
  assert.equal(C.validateOrder('T', { side: 'buy', qty: 2, turnNo: 1 }, { ...base, phase: C.PHASES.PAUSED }).ok, false);
  assert.match(C.validateOrder('T', { side: 'buy', qty: 2, turnNo: 0 }, base).error, /earlier heat/);
  assert.match(C.validateOrder('T', { side: 'buy', qty: 4, turnNo: 1 }, base).error, /between 1 and 3/);
  assert.match(C.validateOrder('T', { side: 'hold', qty: 1, turnNo: 1 }, base).error, /buy or sell/);
  // no limit by default: a huge position can keep growing
  const huge = { ...base, positions: { T: { shares: 1000, cash: 0, fees: 0 } } };
  assert.ok(C.validateOrder('T', { side: 'buy', qty: 3, turnNo: 1 }, huge).ok);
  // with a limit of 20: 18 long, buying 3 would be 21
  const lim = C.normalizeSettings({ posLimit: 20 });
  const nearLim = { ...base, settings: lim, positions: { T: { shares: 18, cash: 0, fees: 0 } } };
  assert.match(C.validateOrder('T', { side: 'buy', qty: 3, turnNo: 1 }, nearLim).error, /Position limit/);
  assert.ok(C.validateOrder('T', { side: 'buy', qty: 2, turnNo: 1 }, nearLim).ok, 'exactly at the limit is allowed');
  const over = { ...base, settings: lim, positions: { T: { shares: 25, cash: 0, fees: 0 } } };
  assert.ok(C.validateOrder('T', { side: 'sell', qty: 3, turnNo: 1 }, over).ok, 'reducing is always allowed');
  // a pulled side cannot be hit
  const oneSided = { ...base, quotes: { bot1: { ask: 129 }, bot2: { ask: 130 } } };
  assert.match(C.validateOrder('T', { side: 'sell', qty: 1, turnNo: 1 }, oneSided).error, /No market maker/);
  // ties list every maker at the best price
  const tied = { ...base, quotes: { bot1: { bid: 121, ask: 129 }, bot2: { bid: 121, ask: 129 } } };
  assert.deepEqual(C.validateOrder('T', { side: 'sell', qty: 1, turnNo: 1 }, tied).makers, ['bot1', 'bot2']);
});

test('dealing: value drawn uniformly from the six, informed count within range, forced role honoured', () => {
  const rng = seeded(3);
  const seen = new Set();
  for (let i = 0; i < 120; i++) {
    const d = C.dealRoles(['a', 'b', 'c', 'd', 'e'], S, { rng });
    assert.ok(d.informed.length >= 1 && d.informed.length <= 3);
    assert.ok(V.includes(d.trueValue));
    seen.add(d.trueValue);
    assert.equal(Object.keys(d.roles).length, 5);
  }
  assert.equal(seen.size, 6, 'every value comes up');
  const f = C.dealRoles(['a', 'b', 'c'], C.normalizeSettings({ minInformed: 1, maxInformed: 1 }), { rng, forceRole: { uid: 'c', role: 'informed' } });
  assert.deepEqual(f.informed, ['c']);
  const n = C.dealRoles(['a', 'b', 'c'], C.normalizeSettings({ minInformed: 1, maxInformed: 1 }), { rng, forceRole: { uid: 'c', role: 'noise' } });
  assert.ok(!n.informed.includes('c')); assert.equal(n.informed.length, 1);
  assert.deepEqual(C.dealRoles(['a', 'b'], C.normalizeSettings({ practice: true }), { rng }).informed, []);
});

test('hints name the true value at the configured rate, otherwise another value; bots update by Bayes', () => {
  const rng = seeded(11);
  let right = 0;
  for (let i = 0; i < 1000; i++) {
    const h = C.makeHint(140, S, rng);
    assert.ok(V.includes(h.value));
    if (h.value === 140) right++;
  }
  assert.ok(right > 700 && right < 800, `expected ~750 right, got ${right}`);
  const b = C.applyNews(C.makeBots(S), 140, S).bot1.belief;
  assert.ok(near(b[4], 0.75) && near(b[0], 0.05));
  assert.ok(near(C.botEv({ belief: b }), 0.75 * 140 + 0.05 * (100 + 110 + 120 + 130 + 150)));
});

test('results rank humans overall and within role, bots separately; season averages ranks', () => {
  const players = { a: { name: 'Ann' }, b: { name: 'Bob' }, c: { name: 'Cy' } };
  const roles = { a: 'informed', b: 'noise', c: 'noise' };
  const positions = { a: { shares: 10, cash: -1200, fees: 0.2 }, b: { shares: -5, cash: 590, fees: 0.1 }, c: { shares: 0, cash: -4, fees: 0.1 }, bot1: { shares: -5, cash: 614, fees: 0 } };
  const r = C.buildResults(players, positions, roles, HI, { bot1: { name: 'Bot A' } });
  assert.deepEqual(r.human.map(x => [x.name, x.overall, x.roleRank, x.roleSize]), [['Ann', 1, 1, 1], ['Cy', 2, 1, 2], ['Bob', 3, 2, 2]]);
  assert.equal(r.bots[0].pnl, -136);
  let season = C.updateSeason({}, r.human, 1);
  const r2 = C.buildResults(players, { a: { shares: 0, cash: -10 }, b: { shares: 0, cash: 5 }, c: { shares: 0, cash: 5 } }, roles, LO, {});
  assert.deepEqual(r2.human.map(x => [x.name, x.overall]), [['Bob', 1], ['Cy', 1], ['Ann', 3]], 'ties share a rank and the next rank is skipped');
  season = C.updateSeason(season, r2.human, 2);
  const table = C.seasonTable(season);
  assert.deepEqual(table.map(t => [t.name, t.heats, t.avgRank, t.place]), [['Cy', 2, 1.5, 1], ['Ann', 2, 2, 2], ['Bob', 2, 2, 2]]);
});

test('trader statistics from the tape: orders, volume, round trips, peak position, average prices', () => {
  const tape = [
    { n: 1, ts: 1, traderUid: 'a', side: 'buy', qty: 3, price: 129, fee: 0.06, traderSharesAfter: 3 },
    { n: 2, ts: 2, traderUid: 'b', side: 'sell', qty: 2, price: 121, fee: 0.04, traderSharesAfter: -2 },
    { n: 3, ts: 3, traderUid: 'a', side: 'sell', qty: 2, price: 121, fee: 0.04, traderSharesAfter: 1 },
    { n: 4, ts: 4, traderUid: 'a', side: 'buy', qty: 1, price: 130, fee: 0.02, traderSharesAfter: 2 },
  ];
  const st = C.traderStats(tape, ['a', 'b', 'c']);
  assert.deepEqual(st.a, { orders: 3, volume: 6, bought: 4, sold: 2, roundTrips: 2, peak: 3, fees: 0.12, avgBuy: 129.25, avgSell: 121 });
  assert.deepEqual(st.b, { orders: 1, volume: 2, bought: 0, sold: 2, roundTrips: 0, peak: 2, fees: 0.04, avgBuy: null, avgSell: 121 });
  assert.deepEqual(st.c, { orders: 0, volume: 0, bought: 0, sold: 0, roundTrips: 0, peak: 0, fees: 0, avgBuy: null, avgSell: null });
  // and they ride along on the reveal rows
  const r = C.buildResults({ a: { name: 'Ann' }, b: { name: 'Bob' } }, {}, { a: 'noise', b: 'noise' }, 130, {}, tape);
  assert.equal(r.human.find(x => x.uid === 'a').stats.roundTrips, 2);
});

test('csv has one row per fill with seconds into the heat', () => {
  const csv = C.tapeToCsv([{ n: 1, ts: 1000 + 12500, traderName: 'Ann', side: 'buy', qty: 2, price: 129, mmName: 'Bot A', bestBid: 121, bestAsk: 129, fee: 0.04, traderSharesAfter: 2, traderCashAfter: -258.04 }], { heat: 3, startedAt: 1000 });
  const [h, row] = csv.split('\n');
  assert.equal(h.split(',')[0], 'heat');
  assert.equal(row, '3,1,1970-01-01T00:00:13.500Z,12.5,Ann,buy,2,129,Bot A,121,129,125,0.04,2,-258.04');
});

test('clock formatting', () => {
  assert.equal(C.fmtClock(0), '0:00');
  assert.equal(C.fmtClock(61_000), '1:01');
  assert.equal(C.fmtClock(599_400), '10:00');
});

test('human market makers: dealing, quote fills with a one-time auto-widen, maker statistics', () => {
  const rng = seeded(7);
  const hs = C.normalizeSettings({ makers: 'humans', numMM: 2, minInformed: 1, maxInformed: 1 });
  const d = C.dealRoles(['a', 'b', 'c', 'd', 'e'], hs, { rng, fixedMMs: ['c'] });
  assert.equal(d.marketMakers.length, 2);
  assert.ok(d.marketMakers.includes('c'), 'the host pick is honoured');
  assert.deepEqual(d.traders.length, 3);
  for (const u of d.marketMakers) assert.equal(d.roles[u], 'mm');
  assert.ok(d.informed.every(u => d.traders.includes(u)), 'informed traders are traders');
  const f = C.dealRoles(['a', 'b', 'c'], hs, { rng, forceRole: { uid: 'b', role: 'mm' } });
  assert.ok(f.marketMakers.includes('b'));
  assert.equal(C.dealRoles(['a', 'b'], hs, { rng }).marketMakers.length, 1, 'always leaves at least one trader');
  assert.throws(() => C.dealRoles(['a'], hs, { rng }), /at least two/);
  assert.deepEqual(C.dealRoles(['a', 'b', 'c'], S, { rng }).marketMakers, [], 'no human makers with bots');

  // quote fills: each side good for 6 shares, then steps $1 away once; re-posting resets (fills = null)
  const ds = C.normalizeSettings();
  let r = C.applyQuoteFill({ bid: 120, ask: 128 }, null, 'buy', 3, ds);
  assert.deepEqual(r, { quote: { bid: 120, ask: 128 }, fills: { bid: 0, ask: 3, widenedBid: false, widenedAsk: false } });
  r = C.applyQuoteFill(r.quote, r.fills, 'buy', 3, ds);
  assert.deepEqual(r.quote, { bid: 120, ask: 129 });
  assert.equal(r.fills.widenedAsk, true);
  r = C.applyQuoteFill(r.quote, r.fills, 'buy', 2, ds);
  assert.deepEqual(r.quote, { bid: 120, ask: 129 }, 'only once');
  assert.equal(r.fills.ask, 8);
  r = C.applyQuoteFill(r.quote, r.fills, 'sell', 6, ds);
  assert.deepEqual(r.quote, { bid: 119, ask: 129 });
  assert.equal(r.fills.widenedBid, true);
  const off = C.applyQuoteFill({ bid: 120, ask: 128 }, null, 'buy', 9, C.normalizeSettings({ quoteWiden: 0 }));
  assert.deepEqual(off.quote, { bid: 120, ask: 128 }, 'widening can be switched off');

  // maker statistics: the market maker's side is flipped
  const tape = [{ n: 1, ts: 1, traderUid: 'a', mmUid: 'M', side: 'buy', qty: 3, price: 128, fee: 0.6, traderSharesAfter: 3, mmSharesAfter: -3 }];
  const st = C.traderStats(tape, ['a', 'M'], new Set(['M']));
  assert.deepEqual(st.M, { orders: 1, volume: 3, bought: 0, sold: 3, roundTrips: 0, peak: 3, fees: 0, avgBuy: null, avgSell: 128 });
  assert.equal(st.a.bought, 3);
  const res = C.buildResults({ a: { name: 'A' }, M: { name: 'M' } }, { a: { shares: 3, cash: -384.6 }, M: { shares: -3, cash: 384 } }, { a: 'noise', M: 'mm' }, 130, {}, tape);
  const mm = res.human.find(r => r.uid === 'M');
  assert.equal(mm.roleRank, 1); assert.equal(mm.roleSize, 1); assert.equal(mm.stats.sold, 3);
});

// ---------- prices, quotes and small helpers ----------

test('roundToStep lands on the tick', () => {
  assert.equal(C.roundToStep(109.6, 1), 110);
  assert.equal(C.roundToStep(109.26, 0.5), 109.5);
  assert.equal(C.roundToStep(0.1 + 0.2, 0.1), 0.3);
  assert.ok(Number.isNaN(C.roundToStep('x')));
});

test('validateQuote enforces both sides, ordering and the maximum spread', () => {
  const d = C.DEFAULT_SETTINGS; // half-dollar ticks, spread of at most $8
  assert.equal(C.validateQuote({ bid: 123 }).ok, false);
  assert.equal(C.validateQuote({ bid: '', ask: 127 }).ok, false);
  assert.equal(C.validateQuote({ bid: 127, ask: 123 }).ok, false);
  assert.equal(C.validateQuote({ bid: 125, ask: 125 }).ok, false);
  assert.equal(C.validateQuote({ bid: 120, ask: 128.5 }).ok, false, 'spread 8.5 > 8');
  const ok = C.validateQuote({ bid: '121', ask: '129' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.quote, { bid: 121, ask: 129 }, 'strings are coerced');
  assert.deepEqual(C.validateQuote({ bid: 121.26, ask: 124.7 }).quote, { bid: 121.5, ask: 124.5 }, 'prices land on the half-dollar tick');
  assert.equal(C.validateQuote({ bid: 118, ask: 130 }, { ...d, maxSpread: 12 }).ok, true);
});

test('one-click quote buttons move by one tick', () => {
  const q = { bid: 123, ask: 127 };
  assert.deepEqual(C.shiftQuote(q, 1), { bid: 123.5, ask: 127.5 });
  assert.deepEqual(C.shiftQuote(q, -1), { bid: 122.5, ask: 126.5 });
  assert.deepEqual(C.widenQuote(q), { bid: 122.5, ask: 127.5 });
  assert.deepEqual(C.narrowQuote(q), { bid: 123.5, ask: 126.5 });
  assert.equal(C.validateQuote(C.widenQuote({ bid: 121, ask: 129 })).ok, false, 'widening past the $8 maximum is rejected');
});

test('bestQuotes picks the highest bid and lowest ask and reports ties', () => {
  const b = C.bestQuotes({ A: { bid: 123, ask: 127 }, B: { bid: 124, ask: 127 } });
  assert.equal(b.bestBid, 124);
  assert.deepEqual(b.bidMakers, ['B']);
  assert.equal(b.bestAsk, 127);
  assert.deepEqual(b.askMakers, ['A', 'B']);
  assert.deepEqual(C.bestQuotes({}), { bestBid: null, bestAsk: null, bidMakers: [], askMakers: [] });
  assert.deepEqual(C.bestQuotes({ A: { bid: null, ask: 127 } }), { bestBid: null, bestAsk: 127, bidMakers: [], askMakers: ['A'] }, 'a pulled side is skipped');
});

test('shuffle is a permutation', () => {
  const s = C.shuffle([1, 2, 3, 4, 5], seeded(9));
  assert.deepEqual(s.slice().sort(), [1, 2, 3, 4, 5]);
});

test('makeRoomCode avoids ambiguous letters', () => {
  for (let i = 0; i < 50; i++) assert.match(C.makeRoomCode(seeded(i)), /^[ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
});

test('money formatting: whole dollars stay short, cents get two places, signs are explicit', () => {
  assert.equal(C.fmtMoney(125), '$125');
  assert.equal(C.fmtMoney(120.5), '$120.50');
  assert.equal(C.fmtMoney(-3), '\u2212$3');
  assert.equal(C.fmtMoney(null), '\u2014');
  assert.equal(C.fmtSigned(0), '$0');
  assert.equal(C.fmtSigned(12.3), '+$12.30');
  assert.equal(C.fmtSigned(-182.6), '\u2212$182.60');
});
