// creferee.js — the host's game loop for CONTINUOUS MODE. Runs only in the host's browser.
//
// Same shape as referee.js: it never touches Firebase directly, is given a tiny `db` adapter
// ({ update(pathsToValues), pushKey(), now() }) and is fed mirrors of the database through sync().
// Rule decisions live in cengine.js; this file sequences them and runs the market makers (bots,
// or students' quotes), the per-trader cooldown and the clock.
//
// All database paths are relative to rooms/<code>/.

import * as C from './cengine.js';

export function createReferee({ hostUid, db, schedule = setTimeout, cancel = clearTimeout, rng = Math.random, onError = console.error }) {
  const m = { meta: null, pub: {}, players: {}, host: null, orders: {}, pending: {} };
  const noticed = {};            // mmUid -> ts of the last bad pending quote we complained about
  let chain = Promise.resolve();
  let timer = null, timerKey = null;
  let coolTimer = null; // re-runs reconcile when a waiting trader's cooldown ends

  const now = () => (db.now ? db.now() : Date.now());
  const phase = () => m.meta?.phase;
  const heat = () => m.meta?.round || 1;
  const settings = () => C.normalizeSettings(m.meta?.settings || {});
  const humansMake = s => s.makers === 'humans';
  const nameOf = uid => m.players?.[uid]?.name || m.pub?.makers?.[uid]?.name || m.pub?.bots?.[uid]?.name || '?';
  const humans = () => Object.keys(m.players || {}).filter(u => u !== hostUid);
  const muNow = s => C.botMu(s, m.pub?.informedRange, (m.pub?.traders || []).length);

  function enqueue(fn, { internal = false } = {}) {
    const p = chain.then(fn);
    chain = p.catch(e => { if (internal) onError(e); });
    return p;
  }
  async function idle() {
    let c;
    do { c = chain; await c; } while (c !== chain);
  }

  /** Feed fresh database state. partial may contain any of: meta, pub, players, host, orders, pending. */
  function sync(partial) {
    for (const k of Object.keys(partial)) m[k] = partial[k] ?? (k === 'meta' || k === 'host' ? null : {});
    enqueue(reconcile, { internal: true });
  }

  // ---------- reconciliation ----------

  async function reconcile() {
    if (phase() === C.PHASES.TRADING && m.pub?.heatEndsAt) ensureTimer(m.pub.heatEndsAt);
    else clearTimer();
    await processQuotes();
    await processOrders();
  }

  function ensureTimer(endsAt) {
    if (timer != null && timerKey === endsAt) return;
    clearTimer();
    timerKey = endsAt;
    timer = schedule(() => { timer = null; enqueue(() => endIfDue(endsAt), { internal: true }); }, Math.max(0, endsAt - now()));
  }
  function clearTimer() {
    if (timer != null) cancel(timer);
    timer = null; timerKey = null;
  }
  async function endIfDue(key) {
    if (phase() !== C.PHASES.TRADING || m.pub?.heatEndsAt !== key) return; // stale timer
    if (now() < key) { timerKey = null; ensureTimer(key); return; }       // fired early (clock skew)
    timerKey = null;
    await db.update(endUpdates());
  }
  function endUpdates() {
    return { 'meta/phase': C.PHASES.ENDED, 'meta/resumePhase': null, 'public/heatEndsAt': null, 'public/heatRemainingMs': null, 'public/heatEndedAt': now(), 'requests/orders': null, 'requests/pending': null };
  }

  function notice(uid, msg, kind = 'error') {
    return { [`private/${uid}/notice`]: { msg, kind, ts: now() } };
  }

  /** Students' quotes: validated and made live at once (human market makers only, while trading). */
  async function processQuotes() {
    const entries = Object.entries(m.pending || {});
    if (!entries.length) return;
    const s = settings();
    const p = phase();
    if (p !== C.PHASES.TRADING && p !== C.PHASES.PAUSED) return; // applied once the market is open
    const updates = {};
    for (const [uid, pq] of entries) {
      if (!humansMake(s) || !m.pub?.makers?.[uid] || m.pub.makers[uid].kind !== 'human') {
        Object.assign(updates, notice(uid, 'You are not a market maker this heat.'), { [`requests/pending/${uid}`]: null });
        continue;
      }
      const v = C.validateQuote(pq, s);
      if (!v.ok) {
        if (pq?.ts && noticed[uid] !== pq.ts) { noticed[uid] = pq.ts; Object.assign(updates, notice(uid, v.error)); }
        updates[`requests/pending/${uid}`] = null;
        continue;
      }
      updates[`public/quotes/${uid}`] = v.quote;
      updates[`public/quoteFills/${uid}`] = null;
      updates[`requests/pending/${uid}`] = null;
      m.pub = { ...m.pub, quotes: { ...(m.pub?.quotes || {}), [uid]: v.quote }, quoteFills: { ...(m.pub?.quoteFills || {}), [uid]: null } };
    }
    m.pending = {};
    await db.update(updates);
  }

  async function processOrders() {
    const entries = Object.entries(m.orders || {}).sort((a, b) => (a[1]?.ts || 0) - (b[1]?.ts || 0));
    const s = settings();
    let soonest = null;
    for (const [uid, order] of entries) {
      if (!m.orders || !(uid in m.orders)) continue;
      // inside the cooldown after this trader's last fill: leave the order waiting, others go ahead
      const wait = phase() === C.PHASES.TRADING ? C.cooldownLeft(m.pub?.lastFill?.[uid], now(), s) : 0;
      if (wait > 0) { soonest = soonest == null ? wait : Math.min(soonest, wait); continue; }
      await handleOrder(uid, order);
    }
    if (soonest != null) scheduleCool(soonest);
  }

  function scheduleCool(ms) {
    if (coolTimer != null) cancel(coolTimer);
    coolTimer = schedule(() => { coolTimer = null; enqueue(reconcile, { internal: true }); }, ms);
  }

  async function handleOrder(uid, order) {
    const s = settings();
    const state = { phase: phase(), heat: heat(), positions: m.pub?.positions || {}, quotes: m.pub?.quotes || {}, settings: s };
    const r = C.validateOrder(uid, order, state);
    const updates = { [`requests/orders/${uid}`]: null };
    delete m.orders[uid];
    if (!r.ok) {
      Object.assign(updates, notice(uid, r.error));
      await db.update(updates);
      return;
    }
    const fill = { ...r.fill };
    if (r.makers.length > 1) {
      if (humansMake(s)) {
        // tied students: a coin flip
        fill.mmUid = r.makers[Math.min(r.makers.length - 1, Math.floor(rng() * r.makers.length))];
      } else {
        // tied bots: the one with the smaller resulting inventory takes it
        const sign = fill.side === 'buy' ? -1 : 1;
        fill.mmUid = r.makers.slice().sort((a, b) => Math.abs((state.positions[a]?.shares || 0) + sign * fill.qty) - Math.abs((state.positions[b]?.shares || 0) + sign * fill.qty))[0];
      }
    }
    const best = C.bestQuotes(state.quotes);
    const { positions, fee } = C.applyFill(state.positions, fill, s);
    const n = (m.pub?.tapeCount || 0) + 1;
    const entry = {
      n, ts: now(), traderUid: uid, traderName: nameOf(uid), side: fill.side, qty: fill.qty, price: fill.price,
      mmUid: fill.mmUid, mmName: nameOf(fill.mmUid), bestBid: best.bestBid, bestAsk: best.bestAsk, fee,
      traderSharesAfter: positions[uid].shares, traderCashAfter: positions[uid].cash, mmSharesAfter: positions[fill.mmUid].shares,
    };
    updates[`public/positions/${uid}`] = positions[uid];
    updates[`public/positions/${fill.mmUid}`] = positions[fill.mmUid];
    updates['public/fees'] = Number(((m.pub?.fees || 0) + fee).toFixed(6));
    updates['public/tapeCount'] = n;
    updates['public/last'] = { price: fill.price, side: fill.side, qty: fill.qty, ts: entry.ts };
    updates[`public/tape/${db.pushKey()}`] = entry;
    updates[`public/lastFill/${uid}`] = entry.ts;
    const mirror = { ...m.pub, positions, fees: updates['public/fees'], tapeCount: n, lastFill: { ...(m.pub?.lastFill || {}), [uid]: entry.ts } };

    if (humansMake(s)) {
      // the student's quote absorbs the fill: counters up, and the hit side may auto-widen
      const q = C.applyQuoteFill(state.quotes[fill.mmUid], m.pub?.quoteFills?.[fill.mmUid], fill.side, fill.qty, s);
      updates[`public/quotes/${fill.mmUid}`] = q.quote;
      updates[`public/quoteFills/${fill.mmUid}`] = q.fills;
      mirror.quotes = { ...(m.pub?.quotes || {}), [fill.mmUid]: q.quote };
      mirror.quoteFills = { ...(m.pub?.quoteFills || {}), [fill.mmUid]: q.fills };
    } else {
      const mu = muNow(s);
      const bots = C.applyTrade(m.pub?.bots || {}, fill, mu);
      const quotes = C.botQuotes(bots, positions, mu, s);
      updates['public/bots'] = bots;
      updates['public/quotes'] = quotes;
      mirror.bots = bots; mirror.quotes = quotes;
    }
    // keep the mirror current so a burst of orders in one pass sees the previous fill
    m.pub = mirror;
    await db.update(updates);
  }

  // ---------- host actions ----------

  function requirePhase(...allowed) {
    const p = phase();
    if (p == null) throw new Error('The room has not loaded yet. Wait a moment and try again.');
    if (!allowed.includes(p)) throw new Error(`Not allowed while the heat is in the "${p}" phase.`);
  }

  function startHeat({ settings: sIn, forceRole = null, fixedMMs = [] } = {}) {
    return enqueue(async () => {
      requirePhase(C.PHASES.LOBBY);
      const s = C.normalizeSettings(sIn || m.meta?.settings || {});
      const players = humans();
      if (!players.length) throw new Error('Nobody has joined yet.');
      const deal = C.dealRoles(players, s, { rng, forceRole, fixedMMs });
      const bots = humansMake(s) ? {} : C.makeBots(s);
      const makers = {};
      for (const u of deal.marketMakers) makers[u] = { name: m.players?.[u]?.name || '?', kind: 'human' };
      for (const [u, b] of Object.entries(bots)) makers[u] = { name: b.name, kind: 'bot' };
      const positions = {};
      for (const u of players) positions[u] = C.emptyPosition();
      for (const u of Object.keys(bots)) positions[u] = C.emptyPosition();
      const t0 = now();
      const h = heat();
      const informedRange = { min: Math.min(s.minInformed, deal.traders.length), max: Math.min(s.maxInformed, deal.traders.length) };
      const mu = C.botMu(s, informedRange, deal.traders.length);
      const updates = {
        'meta/phase': C.PHASES.TRADING,
        'meta/mode': C.MODE,
        'meta/settings': s,
        'meta/resumePhase': null,
        'public/heat': h,
        'public/heatStartedAt': t0,
        'public/heatEndsAt': t0 + s.heatSeconds * 1000,
        'public/heatRemainingMs': null,
        'public/heatEndedAt': null,
        'public/traders': deal.traders,
        'public/makers': makers,
        'public/bots': humansMake(s) ? null : bots,
        'public/quotes': humansMake(s) ? null : C.botQuotes(bots, positions, mu, s),
        'public/quoteFills': null,
        'public/mu': mu,
        'public/positions': positions,
        'public/tape': null,
        'public/tapeCount': 0,
        'public/fees': 0,
        'public/last': null,
        'public/lastFill': null,
        'public/news': null,
        'public/reveal': null,
        'public/informedRange': informedRange,
        'host': { trueValue: deal.trueValue, roles: deal.roles, informed: deal.informed, heat: h },
        'requests': null,
      };
      for (const u of deal.marketMakers) updates[`public/mmHistory/${u}`] = true;
      for (const u of players) {
        const role = deal.roles[u];
        updates[`private/${u}`] = role === 'informed' ? { role, heat: h, trueValue: deal.trueValue } : { role, heat: h };
      }
      for (const k of Object.keys(noticed)) delete noticed[k];
      await db.update(updates);
    });
  }

  function pause() {
    return enqueue(async () => {
      requirePhase(C.PHASES.TRADING);
      const remaining = Math.max(0, (m.pub?.heatEndsAt || now()) - now());
      await db.update({ 'meta/phase': C.PHASES.PAUSED, 'public/heatEndsAt': null, 'public/heatRemainingMs': remaining });
    });
  }

  function resume() {
    return enqueue(async () => {
      requirePhase(C.PHASES.PAUSED);
      const remaining = m.pub?.heatRemainingMs ?? settings().heatSeconds * 1000;
      await db.update({ 'meta/phase': C.PHASES.TRADING, 'public/heatEndsAt': now() + remaining, 'public/heatRemainingMs': null });
    });
  }

  function endHeat() {
    return enqueue(async () => {
      requirePhase(C.PHASES.TRADING, C.PHASES.PAUSED);
      await db.update(endUpdates());
    });
  }

  function reveal() {
    return enqueue(async () => {
      requirePhase(C.PHASES.ENDED);
      if (!m.host?.roles) throw new Error('The host record for this heat is missing, so the reveal cannot be built.');
      const s = settings();
      const results = C.buildResults(m.players || {}, m.pub?.positions || {}, m.host.roles, m.host.trueValue, m.pub?.bots || {}, tapeArray());
      const updates = {
        'public/reveal': { trueValue: m.host.trueValue, informed: m.host.informed || [], results, practice: s.practice, heat: heat(), makers: s.makers },
        'meta/phase': C.PHASES.REVEAL,
      };
      if (!s.practice) updates['public/season'] = C.updateSeason(m.pub?.season || {}, results.human, heat());
      await db.update(updates);
    });
  }

  function newHeat() {
    return enqueue(async () => {
      requirePhase(C.PHASES.REVEAL, C.PHASES.ENDED);
      const updates = {
        'meta/phase': C.PHASES.LOBBY,
        'meta/resumePhase': null,
        'meta/round': heat() + 1,
        'public': { season: m.pub?.season || null, mmHistory: m.pub?.mmHistory || null },
        'host': null,
        'requests': null,
      };
      // The security rules let the host write private/<uid>, not the private node itself
      // (Firebase would reject the whole update), so the role cards are cleared one player
      // at a time: everyone dealt a role this heat, plus anyone still in the room.
      const uids = new Set([...Object.keys(m.host?.roles || {}), ...Object.keys(m.players || {})]);
      for (const u of uids) updates[`private/${u}`] = null;
      await db.update(updates);
    });
  }

  /** Free-text news from the host. The bots do not react to it; only the humans read it. */
  function releaseNews(text) {
    return enqueue(async () => {
      requirePhase(C.PHASES.TRADING, C.PHASES.PAUSED);
      const t = String(text || '').trim().slice(0, 240);
      if (!t) throw new Error('Type the news first.');
      await db.update({ [`public/news/${db.pushKey()}`]: { ts: now(), kind: 'news', text: t } });
    });
  }

  /** An analyst hint: a noisy public signal about the true value. With bots making the market it also moves them. */
  function releaseHint() {
    return enqueue(async () => {
      requirePhase(C.PHASES.TRADING);
      if (m.host?.trueValue == null) throw new Error('No true value on record for this heat.');
      const s = settings();
      const hint = C.makeHint(m.host.trueValue, s, rng);
      const updates = { [`public/news/${db.pushKey()}`]: { ts: now(), kind: 'hint', text: hint.text, value: hint.value } };
      if (!humansMake(s)) {
        const bots = C.applyNews(m.pub?.bots || {}, hint.value, s);
        const quotes = C.botQuotes(bots, m.pub?.positions || {}, muNow(s), s);
        updates['public/bots'] = bots;
        updates['public/quotes'] = quotes;
        m.pub = { ...m.pub, bots, quotes };
      }
      await db.update(updates);
    });
  }

  function removePlayer(uid) {
    return enqueue(async () => {
      requirePhase(C.PHASES.LOBBY);
      await db.update({ [`players/${uid}`]: null });
    });
  }

  // ---------- read helpers ----------

  function tapeArray() {
    return Object.values(m.pub?.tape || {}).sort((a, b) => (a.n - b.n) || (a.ts - b.ts));
  }
  function csv() {
    return C.tapeToCsv(tapeArray(), { heat: heat(), startedAt: m.pub?.heatStartedAt });
  }
  function destroy() { clearTimer(); if (coolTimer != null) cancel(coolTimer); coolTimer = null; }

  return {
    sync, idle, startHeat, pause, resume, endHeat, reveal, newHeat, releaseNews, releaseHint, removePlayer,
    tapeArray, csv, destroy,
    get state() { return m; },
  };
}
