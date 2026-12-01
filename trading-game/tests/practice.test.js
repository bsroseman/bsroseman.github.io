// Practice mode end to end: the real referee and the dummy players running against the
// in-memory store, with the test acting as the human. Timers are driven by a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalDb } from '../localdb.js';
import { createReferee } from '../referee.js';
import { runPractice, dummyPlayers, PRACTICE_SETTINGS, DUMMY_NAMES, chooseSide, recentFlow, chooseShift, lastTurnDirection } from '../practice.js';
import { PHASES, sumPnl, bestQuotes } from '../engine.js';

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function world(role, seed = 3) {
  const clock = { t: 1_700_000_000_000 };
  const queue = [];
  const schedule = (fn, ms) => { const h = { at: clock.t + ms, fn, seq: queue.length }; queue.push(h); return h; };
  const cancel = h => { h.cancelled = true; };
  const db = createLocalDb({ now: () => clock.t });
  const code = 'DEMO', base = `rooms/${code}`;
  const ref = createReferee({
    hostUid: 'host',
    db: { update: obj => db.update(base, obj), get: async p => db.read(`${base}/${p}`), pushKey: db.pushKey, now: () => clock.t },
    schedule, cancel, rng: seeded(seed), onError: e => { throw e; },
  });
  // the same subscriptions app.js sets up in practice mode
  db.subscribe(`${base}/meta`, v => ref.sync({ meta: v }));
  db.subscribe(`${base}/players`, v => ref.sync({ players: v || {} }));
  db.subscribe(`${base}/public`, v => ref.sync({ pub: v || {} }));
  db.subscribe(`${base}/host`, v => ref.sync({ host: v }));
  db.subscribe(`${base}/requests/orders`, v => ref.sync({ orders: v || {} }));
  db.subscribe(`${base}/requests/pending`, v => ref.sync({ pending: v || {} }));
  db.subscribe(`${base}/public/positions`, pos => { if (pos) assert.deepEqual(sumPnl(pos), { at100: 0, at120: 0 }, 'zero-sum'); });
  const practice = runPractice({ db, referee: ref, code, youUid: 'you', role, rng: seeded(seed + 1), schedule, cancel });

  const w = {
    db, ref, practice, clock, base,
    room: () => db.read(base),
    phase: () => db.read(`${base}/meta/phase`),
    async setup() {
      await db.set(`${base}/meta`, { hostUid: 'host', phase: PHASES.LOBBY, round: 1, settings: { ...PRACTICE_SETTINGS }, hostOnline: true });
      await db.update(`${base}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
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
    // the human: as a trader, buy 1 on every turn; as a market maker, post 108/112 when asked
    async act() {
      const r = w.room();
      const pub = r.public || {};
      if (r.meta.phase === PHASES.QUOTING && role === 'mm' && !r.requests?.pending?.you) {
        clock.t += 500;
        await db.set(`${base}/requests/pending/you`, { bid: 108, ask: 112, ts: clock.t });
        await ref.idle();
        return true;
      }
      if (r.meta.phase === PHASES.TRADING && pub.turn && pub.turnOrder[pub.turn.index] === 'you') {
        const best = bestQuotes(pub.quotes);
        clock.t += 500;
        await db.set(`${base}/requests/orders/you`, { side: 'buy', qty: 1, mmUid: best.askMakers[0], turnNo: pub.turn.turnNo, ts: clock.t });
        await ref.idle();
        return true;
      }
      return false;
    },
    async runUntil(pred, max = 400) {
      for (let i = 0; i < max; i++) {
        if (pred()) return;
        if (await w.act()) continue;
        if (!(await w.fireNext())) break;
      }
      throw new Error(`did not reach the expected state; phase is ${w.phase()}`);
    },
  };
  return w;
}

test('practice as a noise trader runs a whole round against dummies and reveals on its own', async () => {
  const w = world('noise');
  await w.setup();
  await w.practice.start();
  await w.ref.idle();
  assert.equal(w.phase(), PHASES.QUOTING);
  const priv = w.db.read(`${w.base}/private/you`);
  assert.equal(priv.role, 'noise');
  assert.equal(priv.trueValue, undefined);
  assert.equal(Object.keys(w.room().players).length, DUMMY_NAMES.length + 1);

  await w.runUntil(() => w.phase() === PHASES.TRADING);
  assert.equal(Object.keys(w.room().public.quotes).length, 2, 'both dummy market makers opened');

  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  const rv = w.room().public.reveal;
  assert.equal(rv.results.length, 10);
  assert.equal(rv.results.find(r => r.uid === 'you').role, 'noise');
  const tape = Object.values(w.room().public.tape);
  assert.equal(tape.length, 5 * 8, 'five rounds of eight traders');
  assert.ok(tape.some(e => e.traderUid === 'you' && e.side === 'buy'));
  assert.ok(tape.filter(e => e.traderUid !== 'you').every(e => ['buy', 'sell', 'pass'].includes(e.side)));

  // restart deals a fresh round with the same role
  await w.practice.restart();
  await w.ref.idle();
  assert.equal(w.room().meta.round, 2);
  assert.equal(w.phase(), PHASES.QUOTING);
  assert.equal(w.db.read(`${w.base}/private/you`).role, 'noise');
  assert.equal(w.room().public.tape, undefined);
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  w.practice.stop();
});

test('practice as an informed trader shows the true value on the role card', async () => {
  const w = world('informed', 9);
  await w.setup();
  await w.practice.start();
  await w.ref.idle();
  const priv = w.db.read(`${w.base}/private/you`);
  assert.equal(priv.role, 'informed');
  assert.equal(priv.trueValue, w.db.read(`${w.base}/host/trueValue`));
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  assert.equal(w.room().public.reveal.results.find(r => r.uid === 'you').role, 'informed');
  w.practice.stop();
});

test('practice as a market maker waits for your opening quote, then dummies trade against you', async () => {
  const w = world('mm', 5);
  await w.setup();
  await w.practice.start();
  await w.ref.idle();
  assert.ok(w.room().public.marketMakers.you);
  assert.equal(w.db.read(`${w.base}/private/you`).role, 'mm');

  // let the dummy market maker post, but hold back our own quote: the market must not open
  for (let i = 0; i < 3; i++) await w.fireNext();
  assert.equal(w.phase(), PHASES.QUOTING);
  const dummyMM = Object.keys(w.room().public.marketMakers).find(u => u !== 'you');
  assert.ok(w.room().requests.pending[dummyMM], 'dummy posted its opening quote');

  await w.runUntil(() => w.phase() === PHASES.TRADING);
  assert.deepEqual(w.room().public.quotes.you, { bid: 108, ask: 112 });

  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  const tape = Object.values(w.room().public.tape);
  assert.equal(tape.length, 5 * 8);
  assert.ok(tape.some(e => e.mmUid === 'you'), 'at least one dummy traded with the human market maker');
  const you = w.room().public.reveal.results.find(r => r.uid === 'you');
  assert.equal(you.role, 'mm');
  assert.equal(you.roleSize, 2);
  w.practice.stop();
});

test('regression: the referee must exist before the in-memory store fires its first callbacks', async () => {
  // Mirrors enterRoom() in app.js. The store calls back synchronously on subscribe, so a referee
  // created after the subscriptions would never see the lobby and startRound would fail with an
  // "undefined phase" error. This test wires it the way the app does and expects it to work.
  const db = createLocalDb();
  const base = 'rooms/DEMO';
  await db.set(`${base}/meta`, { hostUid: 'host', phase: PHASES.LOBBY, round: 1, settings: { ...PRACTICE_SETTINGS } });
  await db.update(`${base}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
  let referee = null;
  const subs = () => {
    db.subscribe(`${base}/meta`, v => { if (referee) referee.sync({ meta: v }); });
    db.subscribe(`${base}/players`, v => { if (referee) referee.sync({ players: v || {} }); });
    db.subscribe(`${base}/public`, v => { if (referee) referee.sync({ pub: v || {} }); });
  };
  const make = () => createReferee({ hostUid: 'host', db: { update: o => db.update(base, o), get: async p => db.read(`${base}/${p}`), pushKey: db.pushKey, now: db.now }, schedule: () => 0, cancel: () => {} });

  // wrong order: subscriptions before the referee exists -> clear error, not a crash
  subs();
  referee = make();
  await assert.rejects(referee.startRound({ forceRole: { uid: 'you', role: 'noise' } }), /not loaded yet/);

  // right order (what app.js does now): referee first, then subscribe
  referee = make();
  subs();
  await referee.startRound({ forceRole: { uid: 'you', role: 'noise' } });
  assert.equal(db.read(`${base}/meta/phase`), PHASES.QUOTING);
});

test('dummy traders lean on their information: informed towards the value, noise with the tape', () => {
  const follow = () => 0.1;   // below FOLLOW_PROB and below 0.5
  const against = () => 0.9;  // above both
  const fill = (turnNo, side) => ({ turnNo, ts: turnNo, side });

  // informed: value above the midpoint -> buy 80%, sell 20%; below -> the reverse
  assert.equal(chooseSide({ role: 'informed', trueValue: 120, mid: 110, rng: follow }), 'buy');
  assert.equal(chooseSide({ role: 'informed', trueValue: 120, mid: 110, rng: against }), 'sell');
  assert.equal(chooseSide({ role: 'informed', trueValue: 100, mid: 110, rng: follow }), 'sell');
  assert.equal(chooseSide({ role: 'informed', trueValue: 100, mid: 110, rng: against }), 'buy');
  // quotes already at the value: no edge, so a coin flip
  assert.equal(chooseSide({ role: 'informed', trueValue: 120, mid: 120, rng: follow }), 'buy');
  assert.equal(chooseSide({ role: 'informed', trueValue: 120, mid: 120, rng: against }), 'sell');

  // noise: the last three fills decide the lean; passes do not count
  const tape = { a: fill(1, 'sell'), b: fill(2, 'buy'), c: fill(3, 'pass'), d: fill(4, 'buy'), e: fill(5, 'sell'), f: fill(6, 'buy') };
  assert.equal(recentFlow(tape), 1, 'last three fills are buy, sell, buy');
  assert.equal(chooseSide({ role: 'noise', tape, rng: follow }), 'buy');
  assert.equal(chooseSide({ role: 'noise', tape, rng: against }), 'sell');
  assert.equal(recentFlow({ a: fill(1, 'sell'), b: fill(2, 'sell'), c: fill(3, 'buy'), d: fill(4, 'sell') }), -1);
  // balanced or empty tape -> coin flip
  assert.equal(recentFlow({ a: fill(1, 'buy'), b: fill(2, 'sell') }), 0);
  assert.equal(chooseSide({ role: 'noise', tape: { a: fill(1, 'buy'), b: fill(2, 'sell') }, rng: follow }), 'buy');
  assert.equal(chooseSide({ role: 'noise', tape: {}, rng: against }), 'sell');
  assert.equal(chooseSide({ role: 'noise', tape: undefined, rng: follow }), 'buy');

  // the noise rule ignores the value, the informed rule ignores the tape
  assert.equal(chooseSide({ role: 'noise', trueValue: 100, mid: 110, tape, rng: follow }), 'buy');
  assert.equal(chooseSide({ role: 'informed', trueValue: 100, mid: 110, tape, rng: follow }), 'sell');

  // over many draws the follow rate is about 80%
  const rng = seeded(42);
  let buys = 0;
  for (let i = 0; i < 2000; i++) if (chooseSide({ role: 'informed', trueValue: 120, mid: 110, rng }) === 'buy') buys++;
  assert.ok(buys > 1500 && buys < 1700, `expected roughly 1600 buys in 2000, got ${buys}`);
});

test('practice: informed dummies trade towards the true value more often than not', async () => {
  const w = world('noise', 11);
  await w.setup();
  await w.practice.start();
  await w.ref.idle();
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  const { roles, trueValue } = w.db.read(`${w.base}/host`);
  const tape = Object.values(w.room().public.tape).filter(e => e.traderUid !== 'you' && (e.side === 'buy' || e.side === 'sell'));
  const informed = tape.filter(e => roles[e.traderUid] === 'informed');
  assert.ok(informed.length > 0, 'at least one informed dummy traded');
  const right = informed.filter(e => (e.side === 'buy') === (trueValue > (e.bestBid + e.bestAsk) / 2) || (e.bestBid + e.bestAsk) / 2 === trueValue).length;
  assert.ok(right >= informed.length / 2, `informed dummies went the right way ${right} of ${informed.length} times`);
  w.practice.stop();
});

test('dummy market makers lean their quote with the last trade, with some randomness', () => {
  const fill = (turnNo, side) => ({ turnNo, ts: turnNo, side });
  const at = x => () => x;
  const buyLast = { a: fill(1, 'sell'), b: fill(2, 'buy') };
  const sellLast = { a: fill(1, 'buy'), b: fill(2, 'sell') };
  const passLast = { a: fill(1, 'buy'), b: fill(2, 'pass') };

  assert.equal(lastTurnDirection(buyLast), 1);
  assert.equal(lastTurnDirection(sellLast), -1);
  assert.equal(lastTurnDirection(passLast), 0);
  assert.equal(lastTurnDirection({}), 0);
  assert.equal(lastTurnDirection(undefined), 0);

  // follow / against / hold bands after a fill
  assert.equal(chooseShift({ tape: buyLast, rng: at(0.1) }), 1);
  assert.equal(chooseShift({ tape: buyLast, rng: at(0.45) }), -1);
  assert.equal(chooseShift({ tape: buyLast, rng: at(0.7) }), 0);
  assert.equal(chooseShift({ tape: sellLast, rng: at(0.1) }), -1);
  assert.equal(chooseShift({ tape: sellLast, rng: at(0.45) }), 1);
  assert.equal(chooseShift({ tape: sellLast, rng: at(0.7) }), 0);

  // after a pass: mostly hold, sometimes a random step
  assert.equal(chooseShift({ tape: passLast, rng: at(0.5) }), 0);
  assert.equal(chooseShift({ tape: passLast, rng: at(0.1) }), -1, 'second draw 0.1 < 0.5 picks the down step');
  assert.equal(chooseShift({ tape: {}, rng: at(0.9) }), 0);

  // over many windows after buys, the quote drifts up but by well under a tick per trade
  const rng = seeded(7);
  let total = 0;
  for (let i = 0; i < 2000; i++) total += chooseShift({ tape: buyLast, rng });
  assert.ok(total > 400 && total < 800, `expected net drift of about 600 ticks in 2000 windows, got ${total}`);
});

test('practice: dummy market makers move their quotes during a round', async () => {
  const w = world('noise', 13);
  await w.setup();
  await w.practice.start();
  await w.ref.idle();
  await w.runUntil(() => w.phase() === PHASES.TRADING);
  const opening = JSON.stringify(w.room().public.quotes);
  await w.runUntil(() => w.phase() === PHASES.REVEAL);
  assert.notEqual(JSON.stringify(w.room().public.quotes), opening, 'quotes changed over the round');
  w.practice.stop();
});
