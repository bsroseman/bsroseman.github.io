// Drives the referee through whole heats against an in-memory stand-in for the
// Realtime Database. Run with:  node --test tests/   (from the trading-game folder)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReferee } from '../creferee.js';
import * as C from '../cengine.js';
import { createLocalDb } from '../localdb.js';
import { runPractice, dummyPlayers, dummyOrder } from '../cpractice.js';

function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

// ---- fake database: nested object + multi-path update + change listeners ----
function fakeDb() {
  const data = {};
  const listeners = [];
  const clock = { t: 1_700_000_000_000 };
  let n = 0;
  const walk = (path, create) => {
    const parts = path.split('/').filter(Boolean);
    let o = data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') { if (!create) return [null, null]; o[parts[i]] = {}; }
      o = o[parts[i]];
    }
    return [o, parts[parts.length - 1]];
  };
  const assertNoUndefined = (v, at) => {
    if (v === undefined) throw new Error(`undefined written at ${at} (Firebase would reject this)`);
    if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) assertNoUndefined(c, `${at}/${k}`);
  };
  const strip = v => { // Firebase drops nulls inside objects
    if (v && typeof v === 'object') { const o = Array.isArray(v) ? [] : {}; for (const [k, c] of Object.entries(v)) if (c !== null) o[k] = strip(c); return o; }
    return v;
  };
  const prune = (o) => {
    for (const k of Object.keys(o)) {
      if (o[k] && typeof o[k] === 'object') { prune(o[k]); if (!Object.keys(o[k]).length) delete o[k]; }
    }
  };
  return {
    data, clock,
    update: async (obj) => {
      for (const [path, val] of Object.entries(obj)) {
        assertNoUndefined(val, path);
        // database.rules.json grants the host write access to private/<uid> only, not to
        // the private node as a whole; Firebase rejects the entire multi-path update then.
        if (/(^|\/)private\/?$/.test(path)) throw new Error(`PERMISSION_DENIED: write to ${path} (host may only write private/<uid>)`);
        const [o, k] = walk(path, true);
        if (val === null) delete o[k]; else o[k] = strip(structuredClone(val));
      }
      prune(data);
      for (const l of listeners) l();
    },
    pushKey: () => 'k' + String(++n).padStart(5, '0'),
    now: () => clock.t,
    onChange: (l) => listeners.push(l),
    read: (path) => { const [o, k] = walk(path, false); return o ? o[k] ?? null : null; },
  };
}

function harness({ db = fakeDb(), seed = 5, settings = {} } = {}) {
  const timers = [];
  if (!db.read('rooms/R')) {
    db.data.rooms = { R: { meta: { hostUid: 'H', phase: C.PHASES.LOBBY, round: 1, mode: 'continuous', settings: { ...C.DEFAULT_SETTINGS, heatSeconds: 60, ...settings } } } };
  }
  const base = 'rooms/R/';
  const adapter = {
    update: (obj) => db.update(Object.fromEntries(Object.entries(obj).map(([k, v]) => [base + k, v]))),
    pushKey: db.pushKey,
    now: db.now,
  };
  const ref = createReferee({
    hostUid: 'H', db: adapter, rng: seeded(seed),
    schedule: (fn, ms) => { const h = { fn, ms, at: db.clock.t + ms }; timers.push(h); return h; },
    cancel: (h) => { h.cancelled = true; },
    onError: (e) => { throw e; },
  });
  const feed = () => ref.sync({
    meta: db.read(base + 'meta'), pub: db.read(base + 'public') || {}, players: db.read(base + 'players') || {},
    host: db.read(base + 'host'), orders: db.read(base + 'requests/orders') || {}, pending: db.read(base + 'requests/pending') || {},
  });
  db.onChange(feed);
  db.onChange(() => { // zero-sum invariant (including fees) on every write
    const pub = db.read(base + 'public');
    if (pub?.positions) assert.deepEqual(C.sumPnl(pub.positions, pub.fees || 0), { shares: 0, cash: 0 }, 'shares and cash plus fees must sum to zero after every write');
  });
  const h = {
    db, ref, timers,
    pub: () => db.read(base + 'public') || {},
    meta: () => db.read(base + 'meta'),
    priv: (uid) => db.read(base + `private/${uid}`),
    host: () => db.read(base + 'host'),
    addPlayer: async (uid, name) => { await db.update({ [`${base}players/${uid}`]: { name, online: true } }); await ref.idle(); },
    order: async (uid, o) => { db.clock.t += 1001; await db.update({ [`${base}requests/orders/${uid}`]: { turnNo: db.read(base + 'meta').round, ...o, ts: db.clock.t } }); await ref.idle(); },
    quote: async (uid, q) => { db.clock.t += 1; await db.update({ [`${base}requests/pending/${uid}`]: { ...q, ts: db.clock.t } }); await ref.idle(); },
    pendingTimer: () => timers.filter(t => !t.cancelled && !t.fired).pop(),
    fireTimer: async () => {
      const t = h.pendingTimer();
      assert.ok(t, 'expected a timer to be scheduled');
      t.fired = true; db.clock.t = Math.max(db.clock.t, t.at); t.fn(); await ref.idle();
    },
    start: feed,
  };
  return h;
}

async function setupHeat(h, { players = ['P1', 'P2', 'P3', 'P4'], start = {} } = {}) {
  for (const p of players) await h.addPlayer(p, `Name ${p}`);
  h.start(); await h.ref.idle();
  await h.ref.startHeat(start);
  await h.ref.idle();
  return h;
}

// =====================================================================================

test('starting a heat deals roles, seeds bots and quotes, starts the clock, hides the truth', async () => {
  const h = await setupHeat(harness());
  assert.equal(h.meta().phase, C.PHASES.TRADING);
  assert.equal(h.meta().mode, 'continuous');
  const pub = h.pub();
  assert.deepEqual(Object.keys(pub.bots), ['bot1', 'bot2']);
  assert.equal(pub.mu, 0.5, 'the bots assume the midpoint of 1 to 3 informed out of 4');
  assert.deepEqual(pub.quotes.bot1, { bid: 121, ask: 129 }, 'zero-profit quote 117/133 shrunk to the $8 max spread around $125');
  assert.deepEqual(pub.quotes.bot2, { bid: 120.5, ask: 129.5 }, 'bot B one half-dollar tick wider');
  assert.equal(pub.heatEndsAt, pub.heatStartedAt + 60_000);
  assert.equal(Object.keys(pub.positions).length, 6, 'four humans and two bots');
  assert.deepEqual(pub.informedRange, { min: 1, max: 3 });
  assert.ok(!JSON.stringify(pub).includes('trueValue'));
  const hostRec = h.host();
  assert.ok(C.VALUES.includes(hostRec.trueValue));
  for (const p of ['P1', 'P2', 'P3', 'P4']) {
    const pr = h.priv(p);
    if (pr.role === 'informed') assert.equal(pr.trueValue, hostRec.trueValue); else assert.equal(pr.trueValue, undefined);
  }
  assert.ok(h.pendingTimer(), 'the heat clock is scheduled');
  assert.equal(h.pendingTimer().at, pub.heatEndsAt);
});

test('orders fill at the best quote with commission, bots move, bursts are processed in order', async () => {
  const h = await setupHeat(harness());
  await h.order('P1', { side: 'buy', qty: 3 });
  let pub = h.pub();
  assert.equal(pub.positions.P1.shares, 3);
  assert.equal(pub.positions.P1.cash, -(3 * 129 + 0.6), '20 cents a share');
  assert.equal(pub.positions.bot1.shares, -3, 'bot1 had the best ask');
  assert.equal(pub.fees, 0.6);
  assert.ok(C.botEv(pub.bots.bot1) > 135, 'three buys at $129 with half the traders informed point to the top three values');
  assert.deepEqual(pub.quotes.bot1, C.botQuote(pub.bots.bot1, -3, 0.5, C.normalizeSettings({ heatSeconds: 60 })));
  assert.ok(pub.quotes.bot1.ask > 129, 'the ask moved up against the buyer');
  assert.equal(pub.tapeCount, 1);
  const tape = h.ref.tapeArray();
  assert.equal(tape[0].mmName, 'Bot A');
  assert.equal(tape[0].bestAsk, 129);
  assert.deepEqual(pub.last, { price: 129, side: 'buy', qty: 3, ts: tape[0].ts });

  // two orders already waiting when the referee looks: both fill, oldest first
  h.db.clock.t += 1;
  await h.db.update({ 'rooms/R/requests/orders/P2': { side: 'sell', qty: 2, turnNo: 1, ts: h.db.clock.t + 5 }, 'rooms/R/requests/orders/P3': { side: 'sell', qty: 1, turnNo: 1, ts: h.db.clock.t + 1 } });
  await h.ref.idle();
  pub = h.pub();
  assert.equal(pub.tapeCount, 3);
  assert.deepEqual(h.ref.tapeArray().map(e => e.traderName), ['Name P1', 'Name P3', 'Name P2']);
  assert.equal(pub.positions.P2.shares, -2); assert.equal(pub.positions.P3.shares, -1);
  assert.deepEqual(h.db.read('rooms/R/requests/orders'), null, 'slots are cleared');
});

test('bad orders get a private notice and no fill; position limit and stale heat are enforced', async () => {
  const h = await setupHeat(harness({ settings: { posLimit: 5 } }));
  await h.order('P1', { side: 'buy', qty: 3 });
  await h.order('P1', { side: 'buy', qty: 2 });
  await h.order('P1', { side: 'buy', qty: 1 });
  assert.match(h.priv('P1').notice.msg, /Position limit/);
  assert.equal(h.pub().positions.P1.shares, 5);
  await h.order('P1', { side: 'buy', qty: 4 });
  assert.match(h.priv('P1').notice.msg, /between 1 and 3/);
  await h.order('P1', { side: 'sell', qty: 3 });
  await h.order('P1', { side: 'sell', qty: 2 });
  assert.equal(h.pub().positions.P1.shares, 0, 'reducing is always allowed');
  await h.order('P2', { side: 'buy', qty: 1, turnNo: 7 });
  assert.match(h.priv('P2').notice.msg, /earlier heat/);
  assert.equal(h.pub().positions.P2.shares, 0);
});

test('an informed trader hammering the ask is priced out: the ask climbs to the top value', async () => {
  const h = await setupHeat(harness());
  for (let i = 0; i < 17; i++) await h.order('P1', { side: 'buy', qty: 3 });
  const pub = h.pub();
  assert.equal(pub.positions.P1.shares, 51, 'no position limit by default: every order fills');
  assert.ok(C.botEv(pub.bots.bot1) > 148, 'the bots are nearly sure of the top value (buys above $150 carry no information, so it never reaches 150 exactly)');
  assert.ok(C.bestQuotes(pub.quotes).bestAsk >= 150, 'no bot offers below the top value any more');
});

test('cooldown: a second order inside one second waits in the slot while others trade, then fills', async () => {
  const h = await setupHeat(harness());
  await h.order('P1', { side: 'buy', qty: 1 });
  const t1 = h.pub().lastFill.P1;
  assert.equal(t1, h.db.clock.t);
  // 300 ms later P1 tries again and P2 trades: P2 fills, P1 waits
  h.db.clock.t += 300;
  await h.db.update({ 'rooms/R/requests/orders/P1': { side: 'buy', qty: 1, turnNo: 1, ts: h.db.clock.t }, 'rooms/R/requests/orders/P2': { side: 'sell', qty: 1, turnNo: 1, ts: h.db.clock.t + 1 } });
  await h.ref.idle();
  assert.equal(h.pub().positions.P1.shares, 1, 'P1 still has only the first fill');
  assert.equal(h.pub().positions.P2.shares, -1, 'P2 was not held up');
  assert.ok(h.db.read('rooms/R/requests/orders/P1'), 'P1 order still waiting');
  assert.equal(h.db.read('rooms/R/requests/orders/P2'), null);
  const cool = h.pendingTimer();
  assert.equal(cool.at, t1 + 1000, 'a timer is set for the end of the cooldown');
  await h.fireTimer();
  assert.equal(h.pub().positions.P1.shares, 2, 'the waiting order filled when the second was up');
  assert.equal(h.db.read('rooms/R/requests/orders/P1'), null);
  assert.ok(h.pendingTimer().at > cool.at, 'only the heat clock remains');
});

test('the clock ends the heat; reveal ranks humans and updates the season; new heat resets but keeps the season', async () => {
  const h = await setupHeat(harness());
  await h.order('P1', { side: 'buy', qty: 2 });
  await h.order('P2', { side: 'sell', qty: 2 });
  await h.fireTimer();
  assert.equal(h.meta().phase, C.PHASES.ENDED);
  assert.equal(h.pub().heatEndsAt, undefined);
  await h.order('P3', { side: 'buy', qty: 1 });
  assert.equal(h.pub().positions.P3.shares, 0, 'no fills after the bell');
  await h.ref.reveal(); await h.ref.idle();
  assert.equal(h.meta().phase, C.PHASES.REVEAL);
  const rv = h.pub().reveal;
  assert.equal(rv.trueValue, h.host().trueValue);
  assert.equal(rv.results.human.length, 4);
  assert.equal(rv.results.bots.length, 2);
  assert.equal(rv.results.human[0].overall, 1);
  const p1 = rv.results.human.find(r => r.uid === 'P1');
  assert.deepEqual([p1.stats.orders, p1.stats.volume, p1.stats.bought, p1.stats.peak], [1, 2, 2, 2], 'activity statistics ride along');
  const season = h.pub().season;
  assert.equal(Object.keys(season).length, 4);
  assert.equal(season.P1.heats[1].rank, rv.results.human.find(r => r.uid === 'P1').overall);
  await h.ref.newHeat(); await h.ref.idle();
  assert.equal(h.meta().phase, C.PHASES.LOBBY);
  assert.equal(h.meta().round, 2);
  assert.deepEqual(Object.keys(h.pub()), ['season'], 'only the season survives');
  assert.equal(h.priv('P1'), null);
  // second heat: orders must carry the new heat number
  await h.ref.startHeat(); await h.ref.idle();
  await h.order('P1', { side: 'buy', qty: 1 });
  assert.equal(h.pub().positions.P1.shares, 1);
  assert.equal(h.pub().heat, 2);
});

test('pause stores the remaining time and resume restarts the clock from there', async () => {
  const h = await setupHeat(harness());
  h.db.clock.t += 20_000;
  await h.ref.pause(); await h.ref.idle();
  assert.equal(h.meta().phase, C.PHASES.PAUSED);
  assert.equal(h.pub().heatRemainingMs, 40_000);
  assert.ok(!h.pendingTimer(), 'clock timer cancelled');
  await h.order('P1', { side: 'buy', qty: 1 });
  assert.equal(h.pub().positions.P1.shares, 0, 'no trading while paused');
  h.db.clock.t += 100_000;
  await h.ref.resume(); await h.ref.idle();
  assert.equal(h.pub().heatEndsAt, h.db.clock.t + 40_000);
  assert.equal(h.pendingTimer().at, h.db.clock.t + 40_000);
  await h.ref.endHeat(); await h.ref.idle();
  assert.equal(h.meta().phase, C.PHASES.ENDED);
});

test('host reload after the clock expired: a fresh referee ends the heat at once', async () => {
  const h = await setupHeat(harness());
  h.db.clock.t += 61_000;
  const h2 = harness({ db: h.db });
  h2.start(); await h2.ref.idle();
  assert.equal(h2.pendingTimer().ms, 0);
  await h2.fireTimer();
  assert.equal(h2.meta().phase, C.PHASES.ENDED);
});

test('news: free text is recorded; an analyst hint also moves the bots', async () => {
  const h = await setupHeat(harness());
  await h.ref.releaseNews('  Fed holds rates.  '); await h.ref.idle();
  let news = Object.values(h.pub().news);
  assert.equal(news.length, 1);
  assert.equal(news[0].text, 'Fed holds rates.');
  assert.equal(C.botEv(h.pub().bots.bot1), 125, 'plain news does not move the bots');
  await h.ref.releaseHint(); await h.ref.idle();
  news = Object.values(h.pub().news).sort((a, b) => a.ts - b.ts);
  assert.equal(news.length, 2);
  assert.equal(news[1].kind, 'hint');
  assert.ok(C.VALUES.includes(news[1].value));
  const idx = C.VALUES.indexOf(news[1].value);
  assert.ok(Math.abs(h.pub().bots.bot1.belief[idx] - 0.75) < 1e-9, 'a 75%-accurate hint puts 75% on the named value from a flat prior');
  await assert.rejects(h.ref.releaseNews('   '), /Type the news/);
});

test('practice mode: dummies trade against the bots and the heat auto-reveals', async () => {
  const db = createLocalDb({ now: () => clock.t });
  const clock = { t: 1_700_000_000_000 };
  const timers = [];
  const schedule = (fn, ms) => { const h = { fn, at: clock.t + ms }; timers.push(h); return h; };
  const cancel = h => { h.cancelled = true; };
  const code = 'DEMO', base = `rooms/${code}`;
  await db.set(`${base}/meta`, { hostUid: 'host', phase: C.PHASES.LOBBY, round: 1, settings: { ...C.DEFAULT_SETTINGS } });
  await db.update(`${base}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
  const ref = createReferee({
    hostUid: 'host', db: { update: obj => db.update(base, obj), pushKey: () => db.pushKey(), now: () => clock.t },
    schedule, cancel, rng: seeded(9), onError: e => { throw e; },
  });
  db.subscribe(base, room => ref.sync({ meta: room?.meta, pub: room?.public || {}, players: room?.players || {}, host: room?.host, orders: room?.requests?.orders || {} }));
  const pr = runPractice({ db, referee: ref, code, youUid: 'you', role: 'informed', settings: { heatSeconds: 30 }, rng: seeded(2), schedule, cancel });
  await pr.start(); await ref.idle();
  assert.equal(db.read(`${base}/meta/phase`), C.PHASES.TRADING);
  assert.equal(db.read(`${base}/private/you/role`), 'informed');
  assert.ok(db.read(`${base}/private/you/trueValue`));
  // run the fake clock forward, firing timers in time order
  for (let guard = 0; guard < 500 && db.read(`${base}/meta/phase`) !== C.PHASES.REVEAL; guard++) {
    const next = timers.filter(t => !t.cancelled && !t.fired).sort((a, b) => a.at - b.at)[0];
    assert.ok(next, 'a timer should always be pending until the reveal');
    clock.t = Math.max(clock.t, next.at); next.fired = true; next.fn();
    await ref.idle();
  }
  assert.equal(db.read(`${base}/meta/phase`), C.PHASES.REVEAL);
  const pub = db.read(`${base}/public`);
  assert.ok(pub.tapeCount > 3, `dummies traded (${pub.tapeCount} fills)`);
  assert.equal(pub.reveal.results.human.length, 5);
  assert.deepEqual(C.sumPnl(pub.positions, pub.fees), { shares: 0, cash: 0 });
  pr.stop();
});

test('student market makers: quotes go live at once, traders hit them, ties flip a coin, sides auto-widen, re-posting resets', async () => {
  const h = await setupHeat(harness({ settings: { makers: 'humans', numMM: 2 } }), { start: { fixedMMs: ['P1', 'P2'] } });
  const pub = h.pub();
  assert.deepEqual(Object.keys(pub.makers).sort(), ['P1', 'P2']);
  assert.equal(pub.makers.P1.kind, 'human');
  assert.equal(pub.bots, undefined, 'no bots when students make the market');
  assert.equal(pub.quotes, undefined, 'nothing quoted yet');
  assert.deepEqual(pub.traders.sort(), ['P3', 'P4']);
  assert.equal(h.priv('P1').role, 'mm');
  assert.ok(['informed', 'noise'].includes(h.priv('P3').role));
  assert.deepEqual(h.pub().mmHistory, { P1: true, P2: true });

  // nobody quoting: a trader is told so
  await h.order('P3', { side: 'buy', qty: 1 });
  assert.match(h.priv('P3').notice.msg, /No market maker/);
  // a trader cannot post a quote; a too-wide quote is refused
  await h.quote('P3', { bid: 120, ask: 128 });
  assert.match(h.priv('P3').notice.msg, /not a market maker/);
  assert.equal(h.pub().quotes, undefined);
  await h.quote('P1', { bid: 118, ask: 130 });
  assert.match(h.priv('P1').notice.msg, /wider than the \$8 maximum/);
  assert.equal(h.pub().quotes, undefined);
  assert.equal(h.db.read('rooms/R/requests/pending'), null, 'bad requests are cleared');

  // two live quotes, tied on the ask
  await h.quote('P1', { bid: 120, ask: 128 });
  await h.quote('P2', { bid: 121, ask: 128 });
  assert.deepEqual(h.pub().quotes, { P1: { bid: 120, ask: 128 }, P2: { bid: 121, ask: 128 } });
  await h.order('P3', { side: 'buy', qty: 3 });
  let p = h.pub();
  const hit = p.positions.P1.shares === -3 ? 'P1' : 'P2';
  assert.equal(p.positions[hit].shares, -3, 'one of the tied market makers took it');
  assert.equal(p.positions.P3.shares, 3);
  assert.equal(p.positions.P3.cash, -(3 * 128 + 0.6));
  assert.equal(p.positions[hit].cash, 3 * 128, 'the market maker pays no fee');
  assert.equal(p.quoteFills[hit].ask, 3);
  assert.deepEqual(p.quotes[hit], { bid: p.quotes[hit].bid, ask: 128 }, 'not yet widened');
  assert.equal(h.ref.tapeArray()[0].mmSharesAfter, -3);

  // the best bid is P2's 121
  await h.order('P4', { side: 'sell', qty: 2 });
  p = h.pub();
  assert.equal(p.quoteFills.P2.bid, 2);
  assert.equal(p.positions.P2.shares, hit === 'P2' ? -1 : 2);

  // keep lifting the ask until a side has been hit for 6: it steps $1 away, once
  for (let i = 0; i < 4; i++) await h.order(i % 2 ? 'P3' : 'P4', { side: 'buy', qty: 3 });
  p = h.pub();
  const widened = ['P1', 'P2'].filter(u => p.quoteFills[u]?.widenedAsk);
  assert.ok(widened.length >= 1, 'at least one ask auto-widened');
  for (const u of widened) { assert.equal(p.quotes[u].ask, 129); assert.ok(p.quoteFills[u].ask >= 6); }
  // more hits on a widened side do not widen it again
  const before = p.quotes[widened[0]].ask;
  for (let i = 0; i < 3; i++) await h.order('P3', { side: 'buy', qty: 3 });
  p = h.pub();
  assert.equal(p.quotes[widened[0]].ask, before, 'widens only once');
  // re-posting resets the counters
  await h.quote(widened[0], { bid: 124, ask: 131 });
  p = h.pub();
  assert.deepEqual(p.quotes[widened[0]], { bid: 124, ask: 131 });
  assert.equal(p.quoteFills[widened[0]], undefined);

  // a hint is news only: the students' quotes do not move
  const qBefore = h.pub().quotes;
  await h.ref.releaseHint(); await h.ref.idle();
  assert.deepEqual(h.pub().quotes, qBefore);

  // reveal: market makers ranked among market makers, with activity statistics as makers
  await h.ref.endHeat(); await h.ref.idle();
  await h.ref.reveal(); await h.ref.idle();
  const rv = h.pub().reveal;
  const mms = rv.results.human.filter(r => r.role === 'mm');
  assert.equal(mms.length, 2);
  assert.deepEqual(mms.map(r => r.roleSize), [2, 2]);
  assert.ok(mms.some(r => r.stats.volume > 0), 'maker fills counted');
  assert.equal((rv.results.bots || []).length, 0, 'an empty list is dropped by the database');
  assert.equal(rv.makers, 'humans');
  assert.ok(h.pub().season.P1);
});

test('practice as a market maker: dummies hit the student quote, one dummy is informed, auto-reveal', async () => {
  const db = createLocalDb({ now: () => clock.t });
  const clock = { t: 1_700_000_000_000 };
  const timers = [];
  const schedule = (fn, ms) => { const h = { fn, at: clock.t + ms }; timers.push(h); return h; };
  const cancel = h => { h.cancelled = true; };
  const code = 'DEMO', base = `rooms/${code}`;
  await db.set(`${base}/meta`, { hostUid: 'host', phase: C.PHASES.LOBBY, round: 1, settings: { ...C.DEFAULT_SETTINGS } });
  await db.update(`${base}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
  const ref = createReferee({
    hostUid: 'host', db: { update: obj => db.update(base, obj), pushKey: () => db.pushKey(), now: () => clock.t },
    schedule, cancel, rng: seeded(9), onError: e => { throw e; },
  });
  db.subscribe(base, room => ref.sync({ meta: room?.meta, pub: room?.public || {}, players: room?.players || {}, host: room?.host, orders: room?.requests?.orders || {}, pending: room?.requests?.pending || {} }));
  const pr = runPractice({ db, referee: ref, code, youUid: 'you', role: 'mm', settings: { heatSeconds: 30 }, rng: seeded(2), schedule, cancel });
  await pr.start(); await ref.idle();
  assert.equal(db.read(`${base}/private/you/role`), 'mm');
  assert.equal(db.read(`${base}/public/makers/you/kind`), 'human');
  assert.equal(db.read(`${base}/host/informed`).length, 1, 'one dummy knows the value');
  await db.set(`${base}/requests/pending/you`, { bid: 122, ask: 128, ts: clock.t });
  await ref.idle();
  assert.deepEqual(db.read(`${base}/public/quotes/you`), { bid: 122, ask: 128 });
  for (let guard = 0; guard < 500 && db.read(`${base}/meta/phase`) !== C.PHASES.REVEAL; guard++) {
    const next = timers.filter(t => !t.cancelled && !t.fired).sort((a, b) => a.at - b.at)[0];
    assert.ok(next, 'a timer should always be pending until the reveal');
    clock.t = Math.max(clock.t, next.at); next.fired = true; next.fn();
    await ref.idle();
  }
  const pub = db.read(`${base}/public`);
  assert.ok(pub.tapeCount > 3, `dummies traded (${pub.tapeCount} fills)`);
  assert.ok(pub.quoteFills?.you, 'the student quote took fills');
  assert.equal(pub.reveal.results.human.find(r => r.uid === 'you').role, 'mm');
  assert.deepEqual(C.sumPnl(pub.positions, pub.fees), { shares: 0, cash: 0 });
  pr.stop();
});

// ---------- the computer traders in practice mode ----------

test('computer traders: the informed one trades only toward the value, the others at random', () => {
  const d = C.DEFAULT_SETTINGS; // 20 cents a share
  const q = { bot1: { bid: 123, ask: 127 } };
  const inf = (trueValue, quotes = q) => dummyOrder({ role: 'informed', trueValue, quotes, settings: d, rng: seeded(3) });
  assert.equal(inf(140).side, 'buy', 'ask below the value: buy');
  assert.equal(inf(110).side, 'sell', 'bid above the value: sell');
  assert.equal(inf(125), null, 'value inside the spread: no edge, no order');
  assert.equal(inf(127), null, 'an ask at the value leaves nothing after the fee');
  assert.equal(inf(123), null, 'a bid at the value leaves nothing after the fee');
  assert.equal(inf(140, {}), null, 'nobody quoting: wait');
  assert.equal(inf(140, { you: { bid: 123, ask: null } }), null, 'the side it wants has been pulled: wait');
  assert.ok(inf(140).qty >= 1 && inf(140).qty <= 3);
  assert.equal(dummyOrder({ role: 'informed', trueValue: null, quotes: q }), null);

  const rng = seeded(11);
  let buys = 0, sells = 0;
  for (let i = 0; i < 400; i++) { const o = dummyOrder({ role: 'noise', trueValue: 140, quotes: q, settings: d, rng }); o.side === 'buy' ? buys++ : sells++; assert.ok(o.qty >= 1 && o.qty <= 3); }
  assert.ok(buys > 150 && sells > 150, `uninformed orders ignore the value (${buys} buys, ${sells} sells)`);
  let flat = 0;
  for (let i = 0; i < 400; i++) if (dummyOrder({ role: 'noise', quotes: q, shares: 12, settings: d, rng }).side === 'sell') flat++;
  assert.ok(flat > 300, 'a large long position leans toward selling');
});

// one whole practice heat on a fake clock
async function practiceHeat({ role, seed, heatSeconds = 120, quote = null }) {
  const clock = { t: 1_700_000_000_000 };
  const db = createLocalDb({ now: () => clock.t });
  const timers = [];
  const schedule = (fn, ms) => { const h = { fn, at: clock.t + ms }; timers.push(h); return h; };
  const cancel = h => { h.cancelled = true; };
  const base = 'rooms/DEMO';
  await db.set(`${base}/meta`, { hostUid: 'host', phase: C.PHASES.LOBBY, round: 1, settings: { ...C.DEFAULT_SETTINGS } });
  await db.update(`${base}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
  const ref = createReferee({
    hostUid: 'host', db: { update: obj => db.update(base, obj), pushKey: () => db.pushKey(), now: () => clock.t },
    schedule, cancel, rng: seeded(seed), onError: e => { throw e; },
  });
  db.subscribe(base, room => ref.sync({ meta: room?.meta, pub: room?.public || {}, players: room?.players || {}, host: room?.host, orders: room?.requests?.orders || {}, pending: room?.requests?.pending || {} }));
  const pr = runPractice({ db, referee: ref, code: 'DEMO', youUid: 'you', role, settings: { heatSeconds }, rng: seeded(seed + 100), schedule, cancel });
  await pr.start(); await ref.idle();
  if (quote) { await db.set(`${base}/requests/pending/you`, { ...quote, ts: clock.t }); await ref.idle(); }
  for (let guard = 0; guard < 5000 && db.read(`${base}/meta/phase`) !== C.PHASES.REVEAL; guard++) {
    const next = timers.filter(t => !t.cancelled && !t.fired).sort((a, b) => a.at - b.at)[0];
    assert.ok(next, 'a timer should always be pending until the reveal');
    clock.t = Math.max(clock.t, next.at); next.fired = true; next.fn();
    await ref.idle();
  }
  pr.stop();
  return { room: db.read(base), settings: pr.settings };
}

test('practice as an uninformed trader: exactly one computer knows the value, trades only toward it, and comes out ahead', async () => {
  let wins = 0, heats = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { room, settings } = await practiceHeat({ role: 'noise', seed });
    const v = room.host.trueValue, roles = room.host.roles;
    assert.equal(roles.you, 'noise');
    assert.deepEqual(room.public.informedRange, { min: 1, max: 1 });
    const informed = Object.keys(roles).filter(u => roles[u] === 'informed');
    assert.equal(informed.length, 1);
    assert.match(informed[0], /^dummy/);
    const tape = Object.values(room.public.tape || {});
    const mine = tape.filter(e => e.traderUid === informed[0]);
    for (const e of mine) {
      if (e.side === 'buy') assert.ok(e.price + settings.commission < v, `informed buy at ${e.price} with the value at ${v}`);
      else assert.ok(e.price - settings.commission > v, `informed sell at ${e.price} with the value at ${v}`);
    }
    const others = tape.filter(e => e.traderUid !== informed[0]);
    assert.ok(others.some(e => e.side === 'buy') && others.some(e => e.side === 'sell'), 'the uninformed computers trade both ways');
    const row = room.public.reveal.results.human.find(r => r.uid === informed[0]);
    assert.ok(row.pnl >= 0, 'trading only with an edge never loses');
    if (mine.length) { heats++; if (row.overall === 1) wins++; }
    assert.deepEqual(C.sumPnl(room.public.positions, room.public.fees), { shares: 0, cash: 0 });
  }
  assert.ok(heats >= 4 && wins >= heats - 1, `the informed computer tops the table when it has traded (${wins} of ${heats})`);
});

test('practice as the informed trader: you alone know the value', async () => {
  const { room } = await practiceHeat({ role: 'informed', seed: 4, heatSeconds: 40 });
  assert.deepEqual(room.host.informed, ['you']);
  assert.equal(room.private.you.trueValue, room.host.trueValue);
  assert.ok(Object.keys(room.host.roles).filter(u => u !== 'you').every(u => room.host.roles[u] === 'noise'));
});

test('practice as a market maker: a quote that never moves is picked off when the value is far away', async () => {
  let far = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { room } = await practiceHeat({ role: 'mm', seed, quote: { bid: 123, ask: 127 } });
    const v = room.host.trueValue;
    if (Math.abs(v - 125) <= 10) continue;
    far++;
    const you = room.public.reveal.results.human.find(r => r.uid === 'you');
    const informed = room.public.reveal.results.human.find(r => r.role === 'informed');
    assert.ok(informed.pnl > 0, 'the informed computer profits from the stale quote');
    assert.ok(Math.sign(you.shares) === -Math.sign(v - 125), `the market maker ends up on the wrong side (${you.shares} shares, value ${v})`);
    assert.ok(you.pnl < 0, `and loses (${you.pnl})`);
  }
  assert.ok(far >= 2, 'the seeds include heats with a value far from the opening quote');
});
