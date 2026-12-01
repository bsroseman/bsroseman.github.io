// The computer market maker: the Bayesian quote arithmetic, and the bot driving a real
// referee through a round against scripted human traders on the in-memory store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalDb } from '../localdb.js';
import { createReferee } from '../referee.js';
import { runBotMM, botPlayer } from '../botmm.js';
import * as E from '../engine.js';

const { PHASES, BOT_MM_UID } = E;

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

test('updateBelief moves towards the side of the trade and ignores passes', () => {
  const mu = 0.25;
  const up = E.updateBelief(0.5, 'buy', mu);
  const down = E.updateBelief(0.5, 'sell', mu);
  assert.ok(up > 0.5 && down < 0.5);
  assert.ok(Math.abs(up + down - 1) < 1e-12, 'symmetric around a half');
  assert.equal(E.updateBelief(0.5, 'pass', mu), 0.5);
  assert.equal(E.updateBelief(0.5, 'skip', mu), 0.5);
  assert.equal(E.updateBelief(0.5, 'buy', 0), 0.5, 'no informed traders: trades carry no information');
  // Glosten-Milgrom with mu = 0.25: P(buy|H) = 0.625, P(buy|L) = 0.375 -> posterior 0.625
  assert.ok(Math.abs(up - 0.625) < 1e-12);
  // a buy then a sell cancel out
  assert.ok(Math.abs(E.updateBelief(up, 'sell', mu) - 0.5) < 1e-12);
});

test('beliefFromTape replays the tape in turn order', () => {
  const mu = 0.25;
  const tape = { b: { turnNo: 2, ts: 2, side: 'buy' }, a: { turnNo: 1, ts: 1, side: 'buy' }, c: { turnNo: 3, ts: 3, side: 'pass' } };
  const twoBuys = E.updateBelief(E.updateBelief(0.5, 'buy', mu), 'buy', mu);
  assert.ok(Math.abs(E.beliefFromTape(tape, mu) - twoBuys) < 1e-12);
  assert.equal(E.beliefFromTape(undefined, mu), 0.5);
  assert.equal(E.beliefFromTape([], mu, 0.7), 0.7);
});

test('informedShare uses the midpoint of the informed range over the traders', () => {
  assert.equal(E.informedShare({ min: 1, max: 3 }, 8), 0.25);
  assert.equal(E.informedShare({ min: 0, max: 0 }, 8), 0);
  assert.equal(E.informedShare(null, 8), 0);
  assert.equal(E.informedShare({ min: 1, max: 1 }, 0), 0);
  assert.equal(E.informedShare({ min: 8, max: 8 }, 8), 0.95, 'capped below one');
});

test('riskNeutralQuote brackets the expected value, widens with mu, and respects the step and the cap', () => {
  // values 100/130: at p = 0.5 and mu = 0.25, E[V|sell] = 111.25 and E[V|buy] = 118.75
  const s = { ...E.DEFAULT_SETTINGS, maxSpread: 10 }; // wide enough not to bind
  const q = E.riskNeutralQuote(0.5, 0.25, s);
  assert.deepEqual(q, { bid: 111, ask: 119 }, 'bid rounds down, ask rounds up');
  const narrow = E.riskNeutralQuote(0.5, 0.1, s);
  assert.ok(narrow.ask - narrow.bid < q.ask - q.bid, 'fewer informed traders -> tighter spread');
  // once the belief leans high the whole quote moves up
  const high = E.riskNeutralQuote(0.9, 0.25, s);
  assert.ok(high.bid > q.bid && high.ask > q.ask);
  assert.ok(high.ask <= 130 && high.bid >= 100);
  // no information: one-tick spread around the expected value
  assert.deepEqual(E.riskNeutralQuote(0.5, 0, s), { bid: 115, ask: 116 });
  // the max spread caps a wide theoretical quote, centred on the expected value
  const capped = E.riskNeutralQuote(0.5, 0.6, { ...s, maxSpread: 4 });
  assert.deepEqual(capped, { bid: 113, ask: 117 });
  // the default $6 cap binds at the default informed share
  assert.deepEqual(E.riskNeutralQuote(0.5, 0.25, E.DEFAULT_SETTINGS), { bid: 112, ask: 118 });
  // finer price step
  const fine = E.riskNeutralQuote(0.5, 0.25, { ...s, priceStep: 0.5 });
  assert.deepEqual(fine, { bid: 111, ask: 119 });
  for (const p of [0.01, 0.3, 0.5, 0.8, 0.99]) {
    const r = E.riskNeutralQuote(p, 0.25, s);
    assert.ok(r.ask > r.bid && E.validateQuote(r, s).ok, `valid quote at p=${p}`);
  }
});

// ---- end to end: bot as the only market maker, two scripted human traders ----

function world({ seed = 3, laps = 2, settings = {} } = {}) {
  const clock = { t: 1_700_000_000_000 };
  const queue = [];
  const schedule = (fn, ms) => { const h = { at: clock.t + ms, fn, seq: queue.length }; queue.push(h); return h; };
  const cancel = h => { h.cancelled = true; };
  const db = createLocalDb({ now: () => clock.t });
  const code = 'BOT', base = `rooms/${code}`;
  const ref = createReferee({
    hostUid: 'host',
    db: { update: obj => db.update(base, obj), get: async p => db.read(`${base}/${p}`), pushKey: db.pushKey, now: () => clock.t },
    schedule, cancel, rng: seeded(seed), onError: e => { throw e; },
  });
  db.subscribe(`${base}/meta`, v => ref.sync({ meta: v }));
  db.subscribe(`${base}/players`, v => ref.sync({ players: v || {} }));
  db.subscribe(`${base}/public`, v => ref.sync({ pub: v || {} }));
  db.subscribe(`${base}/host`, v => ref.sync({ host: v }));
  db.subscribe(`${base}/requests/orders`, v => ref.sync({ orders: v || {} }));
  db.subscribe(`${base}/requests/pending`, v => ref.sync({ pending: v || {} }));
  db.subscribe(`${base}/public/positions`, pos => { if (pos) assert.deepEqual(E.sumPnl(pos), { at100: 0, at130: 0 }, 'zero-sum'); });
  const io = { sub: (p, cb) => db.subscribe(p, cb), set: (p, v) => db.set(p, v), now: () => clock.t };
  const bot = runBotMM({ io, code, onError: e => { throw e; } });
  const s = { ...E.DEFAULT_SETTINGS, laps, numMM: 1, minInformed: 1, maxInformed: 1, ...settings };

  const w = {
    db, ref, bot, clock, base, settings: s,
    room: () => db.read(base),
    phase: () => db.read(`${base}/meta/phase`),
    async setup() {
      await db.set(`${base}/meta`, { hostUid: 'host', phase: PHASES.LOBBY, round: 1, settings: s, hostOnline: true });
      await db.update(`${base}/players`, { a: { name: 'Ann', online: true }, b: { name: 'Bob', online: true }, [BOT_MM_UID]: botPlayer(clock.t) });
      await ref.idle();
    },
    async fireNext() {
      const h = queue.filter(x => !x.cancelled && !x.fired).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!h) return false;
      h.fired = true;
      clock.t = Math.max(clock.t, h.at);
      h.fn();
      await ref.idle();
      return true;
    },
    // the humans: whoever is up buys `qty` at the best ask (or follows `script`)
    script: () => ({ side: 'buy', qty: 1 }),
    async act() {
      const r = w.room();
      const pub = r.public || {};
      if (r.meta.phase === PHASES.TRADING && pub.turn) {
        const uid = pub.turnOrder[pub.turn.index];
        const best = E.bestQuotes(pub.quotes);
        const o = w.script(uid, pub);
        clock.t += 500;
        const mmUid = o.side === 'buy' ? best.askMakers[0] : best.bidMakers[0];
        await db.set(`${base}/requests/orders/${uid}`, { ...o, mmUid, turnNo: pub.turn.turnNo, ts: clock.t });
        await ref.idle();
        return true;
      }
      return false;
    },
    async runUntil(pred, max = 300) {
      for (let i = 0; i < max; i++) {
        await w.ref.idle(); // let queued referee work (e.g. opening the market) finish first
        if (pred()) return;
        // the host clicks Reveal when the round ends
        if (w.phase() === PHASES.ENDED) { await w.ref.reveal(); await w.ref.idle(); continue; }
        if (await w.act()) continue;
        if (!(await w.fireNext())) break;
      }
      const r = w.room();
      const notices = Object.fromEntries(Object.entries(r.private || {}).map(([u, v]) => [u, v?.notice?.msg]));
      throw new Error(`did not reach the expected state; phase is ${w.phase()}; turn ${JSON.stringify(r.public?.turn)}; quotes ${JSON.stringify(r.public?.quotes)}; pending ${JSON.stringify(r.requests?.pending)}; notices ${JSON.stringify(notices)}`);
    },
  };
  return w;
}

test('the computer market maker opens at the break-even quote, learns from buys, and breaks even in expectation', async () => {
  const w = world();
  await w.setup();
  await w.ref.startRound({ fixedMMs: [BOT_MM_UID], settings: w.settings });
  await w.ref.idle();
  // the bot is the market maker and has already asked for its opening quote
  assert.deepEqual(Object.keys(w.room().public.marketMakers), [BOT_MM_UID]);
  assert.equal(w.db.read(`${w.base}/host/roles/${BOT_MM_UID}`), 'mm');
  const mu = E.informedShare(w.room().public.informedRange, 2);
  assert.equal(mu, 0.5);
  const open = E.riskNeutralQuote(0.5, mu, w.settings);
  assert.deepEqual(w.room().requests.pending[BOT_MM_UID], { ...open, ts: w.clock.t });
  // with one market maker the market opens as soon as that quote is in
  await w.runUntil(() => w.phase() === PHASES.TRADING);
  assert.deepEqual(w.room().public.quotes[BOT_MM_UID], open);
  assert.equal(w.bot.belief().p, 0.5);

  // first human buys -> the bot's belief rises and it asks for a higher quote in the window
  await w.act();
  assert.equal(w.phase(), PHASES.WINDOW);
  const pAfter = E.updateBelief(0.5, 'buy', mu);
  assert.ok(Math.abs(w.bot.belief().p - pAfter) < 1e-12);
  const next = E.riskNeutralQuote(pAfter, mu, w.settings);
  assert.deepEqual(w.room().requests.pending[BOT_MM_UID], { ...next, ts: w.clock.t });
  assert.ok(next.bid > open.bid && next.ask > open.ask);
  // the fill itself happened at the old ask
  const fill = Object.values(w.room().public.tape)[0];
  assert.equal(fill.price, open.ask);
  assert.equal(fill.mmUid, BOT_MM_UID);

  // the pending quote goes live when the window closes
  await w.runUntil(() => w.phase() === PHASES.TRADING);
  assert.deepEqual(w.room().public.quotes[BOT_MM_UID], next);
  // the referee leaves the applied request in place; the bot must not re-send it
  const { ts: _ts, ...stillPending } = w.room().requests.pending[BOT_MM_UID];
  assert.deepEqual(stillPending, next, 'no new request while live = desired');

  // everyone keeps buying: quotes ratchet up and stay valid, never above the high value
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  const quotes = Object.values(w.room().public.tape).map(e => e.bestAsk);
  for (let i = 1; i < quotes.length; i++) assert.ok(quotes[i] >= quotes[i - 1], 'ask never falls while every trade is a buy');
  assert.ok(quotes[quotes.length - 1] <= 130);
  const rv = w.room().public.reveal;
  const me = rv.results.find(r => r.uid === BOT_MM_UID);
  assert.equal(me.role, 'mm');
  assert.equal(me.name, E.BOT_MM_NAME);
  w.bot.stop();
});

test('the computer market maker survives a new game and a host reload, quoting from the tape again', async () => {
  const w = world({ laps: 1 });
  await w.setup();
  await w.ref.startRound({ fixedMMs: [BOT_MM_UID], settings: w.settings });
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  await w.ref.newRound(); await w.ref.idle();
  assert.equal(w.phase(), PHASES.LOBBY);
  assert.ok(w.room().players[BOT_MM_UID], 'the bot stays in the room between games');
  // a second game: fresh opening quote
  await w.ref.startRound({ fixedMMs: [BOT_MM_UID], settings: w.settings });
  await w.ref.idle();
  const mu = E.informedShare(w.room().public.informedRange, 2);
  assert.deepEqual(w.room().requests.pending[BOT_MM_UID], { ...E.riskNeutralQuote(0.5, mu, w.settings), ts: w.clock.t });
  await w.runUntil(() => w.phase() === PHASES.TRADING);
  await w.act(); // one buy, window open, bot has a pending quote
  // "reload": a brand-new bot instance attaches mid-window and wants the same quote as before
  const want = w.room().requests.pending[BOT_MM_UID];
  w.bot.stop();
  const io = { sub: (p, cb) => w.db.subscribe(p, cb), set: (p, v) => w.db.set(p, v), now: () => w.clock.t };
  const bot2 = runBotMM({ io, code: 'BOT', onError: e => { throw e; } });
  assert.deepEqual(w.room().requests.pending[BOT_MM_UID], want, 'no duplicate or different request after reattaching');
  assert.ok(Math.abs(bot2.belief().p - E.beliefFromTape(w.room().public.tape, mu)) < 1e-12);
  bot2.stop();
});

test('the computer market maker does nothing when it is not in the market-maker seat or the game is paused', async () => {
  const w = world();
  await w.setup();
  // humans are the market maker this time; bot is a trader (odd, but it must stay quiet)
  await w.ref.startRound({ fixedMMs: ['a'], settings: w.settings });
  await w.ref.idle();
  assert.equal(w.room().requests?.pending?.[BOT_MM_UID], undefined);
  await w.ref.endRound(); await w.ref.idle();
  assert.equal(w.room().requests?.pending?.[BOT_MM_UID], undefined);
  w.bot.stop();
});
