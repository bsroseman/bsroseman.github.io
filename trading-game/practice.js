// practice.js — solo practice mode. Fills the other seats with dummy players so one
// person can learn the screens before class. The dummies are simple but not blind:
// market makers post a plain opening quote and lean it with the order flow (see chooseShift);
// informed traders lean towards the true value and noise traders chase the recent
// tape, each 80% of the time (see chooseSide). Nothing saved.

import * as E from './engine.js';

// How often a dummy trader goes the way its signal points. The rest of the time it
// goes the other way, so the order flow hints at the value without giving it away.
export const FOLLOW_PROB = 0.8;

// Net direction of the last `n` fills on the tape: +1 per buy, -1 per sell.
// Passes and skips are ignored.
export function recentFlow(tape, n = 3) {
  return Object.values(tape || {})
    .filter(e => e.side === 'buy' || e.side === 'sell')
    .sort((a, b) => (a.turnNo - b.turnNo) || (a.ts - b.ts))
    .slice(-n)
    .reduce((acc, e) => acc + (e.side === 'buy' ? 1 : -1), 0);
}

// How a dummy market maker reacts in the quote window after each turn. It moves its
// quote one step with the trade just done (a buy lifts it, a sell lowers it) some of the
// time, occasionally against it, and otherwise leaves it alone, so quotes drift towards
// the value rather than jumping there. After a pass there is nothing to lean on, so it
// mostly sits still with an occasional random step.
export const MM_FOLLOW_PROB = 0.4;
export const MM_CONTRA_PROB = 0.1;
export const MM_IDLE_PROB = 0.2;

// Side of the most recent tape entry: +1 for a buy, -1 for a sell, 0 for a pass, a skip or an empty tape.
export function lastTurnDirection(tape) {
  const entries = Object.values(tape || {}).sort((a, b) => (a.turnNo - b.turnNo) || (a.ts - b.ts));
  const last = entries[entries.length - 1];
  return last?.side === 'buy' ? 1 : last?.side === 'sell' ? -1 : 0;
}

/** Steps (+1, -1 or 0) a dummy market maker shifts its quote by in this window. */
export function chooseShift({ tape, rng = Math.random, followProb = MM_FOLLOW_PROB, contraProb = MM_CONTRA_PROB, idleProb = MM_IDLE_PROB }) {
  const lean = lastTurnDirection(tape);
  const r = rng();
  if (lean === 0) return r < idleProb ? (rng() < 0.5 ? -1 : 1) : 0;
  if (r < followProb) return lean;
  if (r < followProb + contraProb) return -lean;
  return 0;
}

/**
 * Pick buy or sell for a dummy trader.
 *  - informed: lean towards the true value relative to the current midpoint
 *    (value above mid -> buy, below -> sell);
 *  - noise: lean the way the last three fills went (majority of buys -> buy);
 *  - no lean (mid equals value, recent flow balanced, empty tape): 50-50.
 * With a lean, the dummy follows it with probability followProb, else goes against it.
 */
export function chooseSide({ role, trueValue, mid, tape, rng = Math.random, followProb = FOLLOW_PROB }) {
  let lean = 0;
  if (role === 'informed' && trueValue != null && mid != null) lean = Math.sign(trueValue - mid);
  else if (role === 'noise') lean = Math.sign(recentFlow(tape));
  if (lean === 0) return rng() < 0.5 ? 'buy' : 'sell';
  const follow = rng() < followProb;
  return (lean > 0) === follow ? 'buy' : 'sell';
}

// nine dummies + you = 2 market makers and 8 traders, whichever seat you take
export const DUMMY_NAMES = Array.from({ length: 9 }, (_, i) => `Computer${i + 1}`);

export function dummyPlayers() {
  return Object.fromEntries(DUMMY_NAMES.map((name, i) => [`dummy${i + 1}`, { name, online: true }]));
}

export const PRACTICE_SETTINGS = Object.freeze({ ...E.DEFAULT_SETTINGS, laps: 5 });

/**
 * Drive the dummy players against a referee that is already wired to `db`.
 * role: 'noise' | 'informed' | 'mm' for the human player (youUid).
 * schedule/cancel/rng are injectable for tests.
 */
export function runPractice({ db, referee, code, youUid, role, settings = {}, rng = Math.random, schedule = setTimeout, cancel = clearTimeout }) {
  const base = `rooms/${code}`;
  const s = E.normalizeSettings({ ...PRACTICE_SETTINGS, ...settings });
  const timers = new Set();
  const done = new Set();
  let stopped = false;

  const rand = (a, b) => a + Math.floor(rng() * (b - a + 1));
  const isDummy = uid => uid !== youUid;
  const ts = () => db.now();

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

  // ---- dummy behaviours (each re-reads the database when it fires) ----

  function openingQuote(uid, i) {
    const room = db.read(base);
    if (room?.meta?.phase !== E.PHASES.QUOTING || room.requests?.pending?.[uid]) return;
    const half = Math.min(i % 2 === 0 ? 2 : 3, Math.floor(s.maxSpread / 2));
    const fair = (E.VALUES[0] + E.VALUES[1]) / 2;
    db.set(`${base}/requests/pending/${uid}`, { bid: fair - half, ask: fair + half, ts: ts() });
  }

  function placeOrder(uid, turnNo) {
    const room = db.read(base);
    const pub = room?.public || {};
    if (room?.meta?.phase !== E.PHASES.TRADING || !pub.turn || pub.turn.turnNo !== turnNo) return;
    if ((pub.turnOrder || [])[pub.turn.index] !== uid) return;
    const pos = pub.positions?.[uid] || { passLeft: 0 };
    let order;
    if ((pos.passLeft || 0) > 0 && rng() < 0.15) {
      order = { side: 'pass', turnNo, ts: ts() };
    } else {
      const best = E.bestQuotes(pub.quotes || {});
      const mid = best.bestBid != null && best.bestAsk != null ? (best.bestBid + best.bestAsk) / 2 : null;
      // practice runs against the in-memory store, so the dummies can read the host record
      const side = chooseSide({ role: room.host?.roles?.[uid], trueValue: room.host?.trueValue, mid, tape: pub.tape, rng });
      const makers = side === 'buy' ? best.askMakers : best.bidMakers;
      if (!makers.length) return;
      order = { side, qty: rand(1, s.maxShares), mmUid: makers[rand(0, makers.length - 1)], turnNo, ts: ts() };
    }
    db.set(`${base}/requests/orders/${uid}`, order);
  }

  function maybeNudge(uid) {
    const room = db.read(base);
    const live = room?.public?.quotes?.[uid];
    if (!live) return;
    const delta = chooseShift({ tape: room.public?.tape, rng });
    if (delta === 0) return;
    const nq = E.shiftQuote(live, delta, s);
    if (E.validateQuote(nq, s).ok) db.set(`${base}/requests/pending/${uid}`, { ...nq, ts: ts() });
  }

  function react(room) {
    if (stopped || !room?.meta) return;
    const phase = room.meta.phase;
    const round = room.meta.round || 1;
    const pub = room.public || {};
    const dummyMMs = Object.keys(pub.marketMakers || {}).filter(isDummy);

    if (phase === E.PHASES.QUOTING) {
      dummyMMs.forEach((uid, i) => once(`open:${round}:${uid}`, rand(700, 1500), () => openingQuote(uid, i)));
    }
    if (phase === E.PHASES.TRADING && pub.turn) {
      const cur = (pub.turnOrder || [])[pub.turn.index];
      if (cur && isDummy(cur)) once(`order:${round}:${pub.turn.turnNo}`, rand(1200, 2400), () => placeOrder(cur, pub.turn.turnNo));
    }
    if (phase === E.PHASES.WINDOW && pub.windowEndsAt) {
      for (const uid of dummyMMs) once(`nudge:${round}:${pub.windowEndsAt}:${uid}`, 0, () => maybeNudge(uid));
    }
    if (phase === E.PHASES.ENDED) {
      once(`reveal:${round}`, 1000, () => referee.reveal().catch(() => {}));
    }
  }

  const unsub = db.subscribe(base, react);

  async function start() {
    const fixedMMs = role === 'mm' ? [youUid] : [];
    await referee.startRound({ fixedMMs, settings: s, forceRole: { uid: youUid, role } });
  }

  async function restart() {
    clearTimers();
    const phase = () => db.read(`${base}/meta/phase`);
    if ([E.PHASES.QUOTING, E.PHASES.TRADING, E.PHASES.WINDOW, E.PHASES.PAUSED].includes(phase())) await referee.endRound();
    if ([E.PHASES.ENDED, E.PHASES.REVEAL].includes(phase())) await referee.newRound();
    await start();
  }

  function stop() {
    stopped = true;
    clearTimers();
    unsub();
  }

  return { start, restart, stop, settings: s };
}
