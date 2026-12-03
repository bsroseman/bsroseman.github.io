// cpractice.js — solo practice for CONTINUOUS MODE. The bots already make the market; this
// adds a few dummy traders who hit the quotes at random so the tape and chart are not empty,
// and auto-reveals when the clock runs out. Nothing is saved.

import * as C from './cengine.js';

export const DUMMY_NAMES = ['Computer1', 'Computer2', 'Computer3', 'Computer4'];

export function dummyPlayers() {
  return Object.fromEntries(DUMMY_NAMES.map((name, i) => [`dummy${i + 1}`, { name, online: true }]));
}

export const PRACTICE_SETTINGS = Object.freeze({ ...C.DEFAULT_SETTINGS, heatSeconds: 120 });

/**
 * Drive the dummies against a referee wired to `db`. role: 'noise' | 'informed' | 'mm' for the human (youUid).
 * As a market maker you quote alone (no bots) and one of the dummies is informed.
 * schedule/cancel/rng are injectable for tests.
 */
export function runPractice({ db, referee, code, youUid, role, settings = {}, rng = Math.random, schedule = setTimeout, cancel = clearTimeout }) {
  const base = `rooms/${code}`;
  const s = C.normalizeSettings({
    ...PRACTICE_SETTINGS, ...settings, practice: false,
    minInformed: role === 'noise' ? 0 : 1, maxInformed: 1,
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

  // each dummy trades at a random moment, then schedules its next trade
  function dummyLoop(uid) {
    const room = db.read(base);
    if (!room?.meta || room.meta.phase !== C.PHASES.TRADING) return;
    if (!room.requests?.orders?.[uid]) {
      const pos = room.public?.positions?.[uid] || { shares: 0 };
      // lean toward flattening a big position so the dummies do not pile up at the limit
      const cap = s.posLimit > 0 ? s.posLimit / 2 : 10;
      const flatten = Math.abs(pos.shares) >= cap && rng() < 0.7;
      const side = flatten ? (pos.shares > 0 ? 'sell' : 'buy') : (rng() < 0.5 ? 'buy' : 'sell');
      db.set(`${base}/requests/orders/${uid}`, { side, qty: rand(1, Math.min(3, s.maxOrder)), turnNo: room.meta.round || 1, ts: db.now() });
    }
    delay(rand(1500, 4500), () => dummyLoop(uid));
  }

  function react(room) {
    if (stopped || !room?.meta) return;
    const phase = room.meta.phase;
    const heat = room.meta.round || 1;
    if (phase === C.PHASES.TRADING) {
      for (const uid of Object.keys(dummyPlayers())) once(`loop:${heat}:${uid}`, rand(800, 3000), () => dummyLoop(uid));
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
