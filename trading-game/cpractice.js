// cpractice.js — solo practice: you and four computer traders play one short heat in this tab.
// The computer traders are not all alike. The one dealt the informed role trades on what it
// knows and the rest trade at random, so the order flow carries the same signal it does in a
// real room. The heat reveals itself when the clock runs out. Nothing is saved.

import * as C from './cengine.js';

export const DUMMY_NAMES = ['Computer1', 'Computer2', 'Computer3', 'Computer4'];

export function dummyPlayers() {
  return Object.fromEntries(DUMMY_NAMES.map((name, i) => [`dummy${i + 1}`, { name, online: true }]));
}

// A two-minute heat. The bots are told that a tenth of the order flow is informed, which makes them
// slow enough to learn that a value far from $125 takes most of a minute to be priced in: time to
// read who is trading and act on it. (Simulated: copying the one-way trader earns a little,
// clicking at random loses, and a market maker who never moves the quote is run over.)
export const PRACTICE_SETTINGS = Object.freeze({ ...C.DEFAULT_SETTINGS, heatSeconds: 120, botMu: 0.1 });

// How long a computer trader waits between orders, in milliseconds: [shortest, longest].
export const PACE = Object.freeze({ informed: [3500, 6500], noise: [5000, 11000] });

/**
 * The order a computer trader sends when its turn comes up, or null to sit this one out.
 *  - informed: buys while the best ask plus the fee is below the value, sells while the best bid
 *    less the fee is above it, and otherwise waits. It never trades the wrong way, which is what
 *    gives it away to anyone watching who trades.
 *  - uninformed ('noise'): buys or sells at random, leaning back toward flat once its position is large.
 * Pure, so it can be unit-tested.
 */
export function dummyOrder({ role, trueValue, quotes, shares = 0, settings = C.DEFAULT_SETTINGS, rng = Math.random }) {
  const qty = 1 + Math.floor(rng() * Math.min(3, settings.maxOrder));
  if (role === 'informed') {
    if (trueValue == null) return null;
    const { bestBid, bestAsk } = C.bestQuotes(quotes || {});
    if (bestAsk != null && bestAsk + settings.commission < trueValue) return { side: 'buy', qty };
    if (bestBid != null && bestBid - settings.commission > trueValue) return { side: 'sell', qty };
    return null;
  }
  const cap = settings.posLimit > 0 ? settings.posLimit / 2 : 10;
  const flatten = Math.abs(shares) >= cap && rng() < 0.7;
  const side = flatten ? (shares > 0 ? 'sell' : 'buy') : (rng() < 0.5 ? 'buy' : 'sell');
  return { side, qty };
}

/**
 * Drive the computer traders against a referee wired to `db`. role: 'noise' | 'informed' | 'mm' for the human (youUid).
 * Exactly one trader knows the value: you when you practise as the informed trader, otherwise one
 * of the computers. As a market maker you quote alone (no bots).
 * pace/schedule/cancel/rng are injectable for tests.
 */
export function runPractice({ db, referee, code, youUid, role, settings = {}, pace = PACE, rng = Math.random, schedule = setTimeout, cancel = clearTimeout }) {
  const base = `rooms/${code}`;
  const s = C.normalizeSettings({
    ...PRACTICE_SETTINGS, ...settings, practice: false,
    minInformed: 1, maxInformed: 1,
    makers: role === 'mm' ? 'humans' : 'bots', numMM: 1,
  });
  const timers = new Set();
  const done = new Set();
  let stopped = false;
  const rand = (a, b) => a + Math.floor(rng() * (b - a + 1));

  function delay(ms, fn) {
    const h = schedule(() => { timers.delete(h); if (!stopped) fn(); }, ms);
    timers.add(h);
  }
  function once(key, ms, fn) {
    if (done.has(key)) return;
    done.add(key);
    delay(ms, fn);
  }
  function clearTimers() {
    for (const h of timers) cancel(h);
    timers.clear();
  }

  // each computer trader acts at a random moment, then schedules its next turn
  function dummyLoop(uid) {
    const room = db.read(base);
    if (!room?.meta || room.meta.phase !== C.PHASES.TRADING) return;
    const dummyRole = room.host?.roles?.[uid] === 'informed' ? 'informed' : 'noise';
    if (!room.requests?.orders?.[uid]) {
      const o = dummyOrder({
        role: dummyRole, trueValue: room.host?.trueValue, quotes: room.public?.quotes,
        shares: room.public?.positions?.[uid]?.shares || 0, settings: s, rng,
      });
      if (o) db.set(`${base}/requests/orders/${uid}`, { ...o, turnNo: room.meta.round || 1, ts: db.now() });
    }
    delay(rand(...pace[dummyRole]), () => dummyLoop(uid));
  }

  function react(room) {
    if (stopped || !room?.meta) return;
    const phase = room.meta.phase;
    const heat = room.meta.round || 1;
    if (phase === C.PHASES.TRADING) {
      for (const uid of Object.keys(dummyPlayers())) once(`loop:${heat}:${uid}`, rand(1000, 4000), () => dummyLoop(uid));
    }
    if (phase === C.PHASES.ENDED) once(`reveal:${heat}`, 800, () => referee.reveal().catch(() => {}));
  }

  const unsub = db.subscribe(base, react);

  async function start() {
    await referee.startHeat({ settings: s, forceRole: { uid: youUid, role } });
  }
  async function restart() {
    clearTimers();
    done.clear();
    const phase = () => db.read(`${base}/meta/phase`);
    if ([C.PHASES.TRADING, C.PHASES.PAUSED].includes(phase())) await referee.endHeat();
    if ([C.PHASES.ENDED, C.PHASES.REVEAL].includes(phase())) await referee.newHeat();
    await start();
  }
  function stop() { stopped = true; clearTimers(); unsub(); }

  return { start, restart, stop, settings: s };
}
