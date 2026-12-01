// botmm.js — the optional computer market maker. Runs in the host's browser next to the
// referee, like the practice dummies, but it is a proper player: it joins the room under
// E.BOT_MM_UID, is always dealt the market-maker role, and its P&L shows in the results.
//
// It quotes like the textbook risk-neutral market maker (engine.js, riskNeutralQuote): a
// belief about the value, updated after every trade on the public tape, and a bid and ask
// at which it expects to break even. It only reads public data, so it knows no more than
// a student in the same seat. Everything is recomputed from the tape each time, so a host
// reload loses nothing.

import * as E from './engine.js';

export function botPlayer(ts) {
  return { name: E.BOT_MM_NAME, online: true, joinedAt: ts };
}

/**
 * Drive the computer market maker for room `code`.
 * io: { sub(path, cb) -> unsubscribe, set(path, val), now() } — the same adapter app.js uses.
 * Returns { stop, belief }.
 */
export function runBotMM({ io, code, uid = E.BOT_MM_UID, onError = console.error }) {
  const base = `rooms/${code}`;
  let meta = null, pub = {}, pending = null, stopped = false, lastSent = null;

  function desiredQuote() {
    const s = E.normalizeSettings(meta?.settings || {});
    const mu = s.practice ? 0 : E.informedShare(pub.informedRange, (pub.turnOrder || []).length);
    const p = E.beliefFromTape(pub.tape, mu);
    return { quote: E.riskNeutralQuote(p, mu, s), p, mu };
  }

  function same(a, b) { return !!a && !!b && a.bid === b.bid && a.ask === b.ask; }

  function react() {
    if (stopped || !meta || !pub.marketMakers?.[uid]) return;
    const phase = meta.phase;
    if (![E.PHASES.QUOTING, E.PHASES.TRADING, E.PHASES.WINDOW].includes(phase)) return;
    const { quote } = desiredQuote();
    const live = pub.quotes?.[uid];
    // nothing to do if the market already shows this quote, or we have already asked for it
    if (!pending && same(live, quote)) return;
    if (same(pending, quote) || same(lastSent, quote)) return;
    lastSent = quote;
    Promise.resolve(io.set(`${base}/requests/pending/${uid}`, { ...quote, ts: io.now() })).catch(onError);
  }

  const unsubs = [
    io.sub(`${base}/meta`, v => { meta = v; if (meta?.phase === E.PHASES.LOBBY) lastSent = null; react(); }),
    io.sub(`${base}/public`, v => { pub = v || {}; react(); }),
    io.sub(`${base}/requests/pending/${uid}`, v => { pending = v; if (!v) lastSent = null; react(); }),
  ];

  return {
    stop() { stopped = true; for (const u of unsubs) { try { u(); } catch { /* ignore */ } } },
    /** Current belief and quote, for the host screen. */
    belief() { return meta ? desiredQuote() : null; },
  };
}
