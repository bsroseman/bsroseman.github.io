// capp.js — browser wiring for CONTINUOUS MODE: Firebase, routing between screens, rendering.
// Game rules live in cengine.js; the host's loop (bots, clock, fills) lives in creferee.js.

import * as C from './cengine.js';
import { createReferee } from './creferee.js';
import { createLocalDb } from './localdb.js';
import { runPractice, dummyPlayers } from './cpractice.js';
import { drawChart } from './chart.js';
import { firebaseConfig } from './firebase-config.js';

// ---------- tiny helpers ----------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const money = C.fmtMoney, signed = C.fmtSigned;
const VALS = C.VALUES, LO = VALS[0], HI = VALS[VALS.length - 1];
const cls = n => (n > 0 ? 'pos' : n < 0 ? 'neg' : '');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

let toastTimer = null;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4500);
}

function showView(name) {
  for (const sec of $$('main > section')) sec.hidden = sec.dataset.view !== name;
  S.view = name;
}

// ---------- state ----------

const S = {
  uid: null, code: null, name: null, mode: null,   // mode: 'player' | 'host' | 'board' | 'practice'
  meta: null, players: {}, pub: {}, priv: null, host: null, orders: {},
  offset: 0, connected: true, view: null,
  unsubs: [], referee: null,
  lastNoticeTs: null, lastNewsTs: null, settingsHeat: null,
  mySlot: null, queue: [], sending: false, sentAt: 0,
  practice: null, practiceRole: null,
  pendingAll: {}, mmFormHeat: null, hostPicks: new Set(),
  hostPrivate: false, // host screen: false = safe to project (no roles, no true value); true = show them
};
let io = null; // data access layer: Firebase in a real room, an in-memory store in practice mode
let fb = null; // firebase modules, loaded only when needed
const serverNow = () => Date.now() + S.offset;

function firebaseIo(rtdb) {
  const { ref, set, update, get, onValue, push, onDisconnect, serverTimestamp } = fb.db;
  return {
    sub: (path, cb) => onValue(ref(rtdb, path), snap => cb(snap.val()), err => { console.error(path, err); toast(`Could not read ${path}: ${err.message}`, 'error'); }),
    set: (path, val) => set(ref(rtdb, path), val),
    update: (path, obj) => update(ref(rtdb, path), obj),
    get: async path => (await get(ref(rtdb, path))).val(),
    pushKey: path => push(ref(rtdb, path)).key,
    onDisconnectSet: (path, val) => onDisconnect(ref(rtdb, path)).set(val),
    ts: () => serverTimestamp(),
    now: serverNow,
  };
}

function localIo(db) {
  return {
    sub: (path, cb) => db.subscribe(path, cb),
    set: (path, val) => db.set(path, val),
    update: (path, obj) => db.update(path, obj),
    get: async path => db.read(path),
    pushKey: () => db.pushKey(),
    onDisconnectSet: () => {},
    ts: () => ({ '.sv': 'timestamp' }),
    now: () => db.now(),
  };
}

// ---------- boot ----------

function configMissing() {
  const c = firebaseConfig || {};
  return !c.apiKey || !c.databaseURL || /PASTE|YOUR_|xxxx/i.test(c.apiKey + c.databaseURL);
}

async function main() {
  bindStatic();
  const practiceRole = new URLSearchParams(location.search).get('practice');
  if (practiceRole) return enterPractice(practiceRole);
  if (configMissing()) {
    $('#setupNotice').hidden = false;
    showView('landing');
    for (const b of ['#btnHost', '#joinForm button']) $(b).disabled = true;
    return;
  }
  const V = '10.14.1';
  const [appMod, authMod, dbMod] = await Promise.all([
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-app.js`),
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-auth.js`),
    import(`https://www.gstatic.com/firebasejs/${V}/firebase-database.js`),
  ]);
  fb = { app: appMod, auth: authMod, db: dbMod };
  const app = fb.app.initializeApp(firebaseConfig);
  const auth = fb.auth.getAuth(app);
  const rtdb = fb.db.getDatabase(app);
  io = firebaseIo(rtdb);
  fb.db.onValue(fb.db.ref(rtdb, '.info/serverTimeOffset'), s => { S.offset = s.val() || 0; });
  fb.db.onValue(fb.db.ref(rtdb, '.info/connected'), s => { S.connected = !!s.val(); renderConn(); });
  let routed = false;
  fb.auth.onAuthStateChanged(auth, user => {
    if (user && !routed) { routed = true; S.uid = user.uid; route().catch(err => fail(err)); }
  });
  try { await fb.auth.signInAnonymously(auth); }
  catch (err) { fail(err, 'Could not sign in. In the Firebase console enable Authentication → Sign-in method → Anonymous.'); }
}

function fail(err, hint) {
  console.error(err);
  const msg = hint || (err && err.message) || String(err);
  $('#connNotice').textContent = msg;
  $('#connNotice').hidden = false;
  showView('landing');
}

async function route() {
  const params = new URLSearchParams(location.search);
  const board = (params.get('board') || '').toUpperCase().trim();
  if (board) return enterRoom(board, 'board');

  const hostRoom = LS.get('tgc.hostRoom');
  if (hostRoom) {
    const meta = await io.get(`rooms/${hostRoom}/meta`);
    if (meta && meta.hostUid === S.uid) return enterRoom(hostRoom, 'host');
    LS.del('tgc.hostRoom');
  }
  const room = LS.get('tgc.room'), name = LS.get('tgc.name');
  if (room && name) {
    const meta = await io.get(`rooms/${room}/meta`);
    if (meta && meta.mode === C.MODE) return joinRoom(room, name);
    LS.del('tgc.room');
  }
  showView('landing');
}

// ---------- joining and hosting ----------

async function joinRoom(code, name) {
  code = code.toUpperCase().trim();
  const meta = await io.get(`rooms/${code}/meta`);
  if (!meta) throw new Error('No game found with that room code.');
  if (meta.mode !== C.MODE) throw new Error('That room is a turn-based game. Open the Trading Game page and join there.');
  if (meta.hostUid === S.uid) {       // the instructor coming back on the same device
    LS.set('tgc.hostRoom', code);
    return enterRoom(code, 'host');
  }
  await io.update(`rooms/${code}/players/${S.uid}`, { name, online: true, joinedAt: io.ts() });
  io.onDisconnectSet(`rooms/${code}/players/${S.uid}/online`, false);
  LS.set('tgc.room', code); LS.set('tgc.name', name);
  S.name = name;
  return enterRoom(code, 'player');
}

async function hostRoom() {
  let code;
  for (let i = 0; i < 20; i++) {
    code = C.makeRoomCode();
    if (!(await io.get(`rooms/${code}/meta`))) break;
  }
  await io.set(`rooms/${code}/meta`, {
    hostUid: S.uid, createdAt: io.ts(), phase: C.PHASES.LOBBY, round: 1, mode: C.MODE,
    settings: { ...C.DEFAULT_SETTINGS }, hostOnline: true,
  });
  LS.set('tgc.hostRoom', code);
  return enterRoom(code, 'host');
}

function sub(path, cb) {
  S.unsubs.push(io.sub(path, cb));
}

function enterRoom(code, mode) {
  S.code = code; S.mode = mode;
  $('#session').hidden = false;
  $('#sessCode').textContent = code;
  $('#sessName').textContent = mode === 'host' ? 'Host' : mode === 'board' ? 'Board' : S.name || '';
  $('#btnLeave').textContent = mode === 'host' ? 'Leave host screen' : 'Leave';

  // Create the referee BEFORE subscribing: the in-memory store used by practice mode fires
  // subscription callbacks synchronously, and the referee must be there to receive them.
  if (mode === 'host' || mode === 'practice') {
    const base = `rooms/${code}`;
    S.referee = createReferee({
      hostUid: mode === 'host' ? S.uid : 'host',
      db: { update: obj => io.update(base, obj), pushKey: () => io.pushKey(`${base}/public/tape`), now: io.now },
      onError: err => { console.error(err); toast(`Referee error: ${err.message}`, 'error'); },
    });
  }

  sub(`rooms/${code}/meta`, v => {
    S.meta = v;
    if (!v) { toast('This room no longer exists.', 'error'); return leave(); }
    if (S.referee) S.referee.sync({ meta: v });
    if (v.phase !== C.PHASES.TRADING) { S.queue = []; }
    render();
  });
  sub(`rooms/${code}/players`, v => { S.players = v || {}; if (S.referee) S.referee.sync({ players: S.players }); render(); });
  sub(`rooms/${code}/public`, v => { S.pub = v || {}; if (S.referee) S.referee.sync({ pub: S.pub }); handleNews(); render(); });

  if (mode === 'player' || mode === 'practice') {
    sub(`rooms/${code}/private/${S.uid}`, v => { S.priv = v; handleNotice(v); render(); });
    sub(`rooms/${code}/requests/orders/${S.uid}`, v => { S.mySlot = v; if (!v) pump(); render(); });
  }
  if (mode === 'host' || mode === 'practice') {
    const base = `rooms/${code}`;
    sub(`${base}/host`, v => { S.host = v; S.referee.sync({ host: v }); render(); });
    sub(`${base}/requests/orders`, v => { S.orders = v || {}; S.referee.sync({ orders: S.orders }); });
    sub(`${base}/requests/pending`, v => { S.pendingAll = v || {}; S.referee.sync({ pending: S.pendingAll }); });
    if (mode === 'host') {
      io.onDisconnectSet(`${base}/meta/hostOnline`, false);
      io.update(`${base}/meta`, { hostOnline: true }).catch(console.error);
    }
  }
}

// ---------- practice mode (no Firebase: everything runs in this tab) ----------

const ROLE_LABEL = { noise: 'an uninformed trader', informed: 'an informed trader', mm: 'the market maker' };

async function enterPractice(role) {
  if (!ROLE_LABEL[role]) role = 'noise';
  const db = createLocalDb();
  io = localIo(db);
  S.uid = 'you'; S.name = 'You'; S.practiceRole = role;
  const code = 'DEMO';
  await io.set(`rooms/${code}/meta`, { hostUid: 'host', createdAt: io.ts(), phase: C.PHASES.LOBBY, round: 1, mode: C.MODE, settings: { ...C.DEFAULT_SETTINGS }, hostOnline: true });
  await io.update(`rooms/${code}/players`, { you: { name: 'You', online: true }, ...dummyPlayers() });
  enterRoom(code, 'practice');
  S.practice = runPractice({ db, referee: S.referee, code, youUid: 'you', role });
  $('#practiceBar').hidden = false;
  try { await S.practice.start(); }
  catch (err) { toast(err.message, 'error'); }
}

function renderPracticeBar() {
  const secs = S.practice?.settings.heatSeconds || 120;
  const who = S.practiceRole === 'mm' ? 'quoting alone for four dummy traders, one of whom knows the value' : 'against two bot market makers and four dummy traders';
  $('#practiceText').textContent = `Practice mode. You are ${ROLE_LABEL[S.practiceRole]}, ${who}. One ${C.fmtClock(secs * 1000)} heat. Nothing is saved.`;
  $('#btnPracticeAgain').textContent = S.meta?.phase === C.PHASES.REVEAL ? 'Play again' : 'Restart';
}

function leave() {
  if (S.mode === 'practice') { location.href = location.pathname; return; }
  for (const u of S.unsubs) { try { u(); } catch { /* ignore */ } }
  S.unsubs = [];
  if (S.referee) { S.referee.destroy(); S.referee = null; }
  if (S.mode === 'player' && S.code) {
    io.update(`rooms/${S.code}/players/${S.uid}`, { online: false }).catch(() => {});
    LS.del('tgc.room');
  }
  if (S.mode === 'host') LS.del('tgc.hostRoom');
  if (S.mode === 'board') { history.replaceState(null, '', location.pathname); }
  Object.assign(S, { code: null, mode: null, meta: null, players: {}, pub: {}, priv: null, host: null, orders: {}, lastNoticeTs: null, lastNewsTs: null, settingsHeat: null, mySlot: null, queue: [], sending: false, pendingAll: {}, mmFormHeat: null });
  S.hostPicks = new Set();
  S.hostPrivate = false;
  $('#session').hidden = true;
  showView('landing');
}

// ---------- static bindings ----------

function bindStatic() {
  $('#joinForm').addEventListener('submit', async ev => {
    ev.preventDefault();
    const name = $('#joinName').value.trim();
    const code = $('#joinCode').value.trim().toUpperCase();
    $('#joinErr').textContent = '';
    if (name.length < 1) return ($('#joinErr').textContent = 'Please enter your name.');
    if (!/^[A-Z]{4}$/.test(code)) return ($('#joinErr').textContent = 'Room codes are four letters.');
    try { await joinRoom(code, name); }
    catch (err) { $('#joinErr').textContent = err.message; }
  });
  $('#btnHost').addEventListener('click', async () => {
    $('#hostStartErr').textContent = '';
    try { await hostRoom(); }
    catch (err) { $('#hostStartErr').textContent = err.message.includes('PERMISSION') ? 'Permission denied. Publish database.rules.json in the Firebase console.' : err.message; }
  });
  $('#linkBoard').addEventListener('click', ev => {
    ev.preventDefault();
    const code = (prompt('Room code for the board:') || '').trim().toUpperCase();
    if (/^[A-Z]{4}$/.test(code)) location.search = `?board=${code}`;
  });
  $('#btnLeave').addEventListener('click', () => {
    if (S.mode === 'host' && !confirm('Leave the host screen? Trading pauses until a host screen is open again. You can come back by hosting from this same browser, or by joining with the room code.')) return;
    leave();
  });
  $('#btnPracticeAgain').addEventListener('click', () => { if (S.practice) S.practice.restart().catch(err => toast(err.message, 'error')); });

  // trader order pad (delegated)
  $('#trPad').addEventListener('click', ev => {
    const b = ev.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.cancel) return cancelQueued();
    if (b.dataset.flatten) return flatten();
    const side = b.dataset.side; if (!side) return;
    enqueueOrder(side, Number(b.dataset.qty));
  });

  // host
  $('#btnStart').addEventListener('click', startHeat);
  $('#settingsForm').elements.makers.addEventListener('change', markMakerGroups);
  $('#hostActions').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-act]'); if (!b) return;
    hostAction(b.dataset.act);
  });
  $('#hostPlayers').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-remove]'); if (!b) return;
    if (!confirm(`Remove ${S.players[b.dataset.remove]?.name || 'this player'} from the room?`)) return;
    S.referee.removePlayer(b.dataset.remove).catch(err => toast(err.message, 'error'));
  });
  $('#newsForm').addEventListener('submit', async ev => {
    ev.preventDefault();
    $('#hostErr').textContent = '';
    try { await S.referee.releaseNews($('#newsText').value); $('#newsText').value = ''; }
    catch (err) { $('#hostErr').textContent = err.message; }
  });
  $('#btnHint').addEventListener('click', async () => {
    $('#hostErr').textContent = '';
    try { await S.referee.releaseHint(); }
    catch (err) { $('#hostErr').textContent = err.message; }
  });

  // market maker quote form and nudge buttons
  $('#mmForm').addEventListener('submit', ev => { ev.preventDefault(); postQuote(currentQuoteInputs()); });
  $('#mmForm').addEventListener('click', ev => {
    const b = ev.target.closest('button[data-q]'); if (!b) return;
    const s = settings();
    const base = currentQuoteInputs();
    if (!C.validateQuote(base, s).ok) return ($('#mmMsg').textContent = 'Type a valid bid and ask first, then use the buttons to nudge them.');
    const q = { up: () => C.shiftQuote(base, 1, s), down: () => C.shiftQuote(base, -1, s), widen: () => C.widenQuote(base, s), narrow: () => C.narrowQuote(base, s) }[b.dataset.q]();
    postQuote(q);
  });
  $('#hostPlayers').addEventListener('change', ev => {
    const cb = ev.target.closest('input[data-pick]'); if (!cb) return;
    if (cb.checked) S.hostPicks.add(cb.dataset.pick); else S.hostPicks.delete(cb.dataset.pick);
  });

  setInterval(tick, 100);
}

// ---------- market maker actions ----------

function currentQuoteInputs() {
  return { bid: Number($('#mmBid').value), ask: Number($('#mmAsk').value) };
}

async function postQuote(q) {
  const v = C.validateQuote(q, settings());
  if (!v.ok) { $('#mmMsg').textContent = v.error; return; }
  $('#mmBid').value = v.quote.bid; $('#mmAsk').value = v.quote.ask;
  $('#mmMsg').textContent = '';
  try { await io.set(`rooms/${S.code}/requests/pending/${S.uid}`, { bid: v.quote.bid, ask: v.quote.ask, ts: io.ts() }); }
  catch (err) { $('#mmMsg').textContent = `Not posted: ${err.message}`; }
}

// ---------- player actions: a local queue feeding the one request slot ----------

function settings() { return C.normalizeSettings(S.meta?.settings || {}); }
const heatNo = () => S.meta?.round || 1;

function enqueueOrder(side, qty) {
  if (S.meta?.phase !== C.PHASES.TRADING) return;
  S.queue.push({ side, qty });
  render();
  pump();
}

/** Submit orders, in chunks of maxOrder, that bring the position (including queued orders) to zero. */
function flatten() {
  const s = settings();
  const pos = S.pub.positions?.[S.uid] || { shares: 0 };
  let net = pos.shares + S.queue.reduce((a, o) => a + (o.side === 'buy' ? o.qty : -o.qty), 0);
  if (S.mySlot) net += S.mySlot.side === 'buy' ? S.mySlot.qty : -S.mySlot.qty;
  if (net === 0) return;
  const side = net > 0 ? 'sell' : 'buy';
  let left = Math.abs(net);
  while (left > 0) { const q = Math.min(left, s.maxOrder); S.queue.push({ side, qty: q }); left -= q; }
  render();
  pump();
}

async function cancelQueued() {
  S.queue = [];
  if (S.mySlot) {
    try { await io.set(`rooms/${S.code}/requests/orders/${S.uid}`, null); }
    catch (err) { toast(`Could not cancel: ${err.message}`, 'error'); }
  }
  render();
}

async function pump() {
  if (S.sending || S.mySlot || !S.queue.length) return;
  if (S.meta?.phase !== C.PHASES.TRADING) { S.queue = []; render(); return; }
  const o = S.queue.shift();
  S.sending = true; S.sentAt = Date.now();
  render();
  try { await io.set(`rooms/${S.code}/requests/orders/${S.uid}`, { side: o.side, qty: o.qty, turnNo: heatNo(), ts: io.ts() }); }
  catch (err) { toast(`Order not sent: ${err.message}`, 'error'); S.queue = []; }
  finally { S.sending = false; render(); }
}

function handleNotice(priv) {
  const n = priv?.notice;
  if (S.lastNoticeTs === null) { S.lastNoticeTs = n?.ts || 0; return; }   // do not replay old notices after a refresh
  if (n && n.ts > S.lastNoticeTs) {
    S.lastNoticeTs = n.ts;
    toast(n.msg, n.kind === 'error' ? 'error' : '');
  }
}

function newsArr() { return Object.values(S.pub.news || {}).sort((a, b) => b.ts - a.ts); }
function handleNews() {
  const latest = newsArr()[0];
  if (S.lastNewsTs === null) { S.lastNewsTs = latest?.ts || 0; return; }
  if (latest && latest.ts > S.lastNewsTs) {
    S.lastNewsTs = latest.ts;
    if (S.mode !== 'host') toast(`News: ${latest.text}`, latest.kind === 'hint' ? 'good' : '');
  }
}

// ---------- host actions ----------

function readSettingsForm() {
  const f = $('#settingsForm');
  const v = name => f.elements[name].value;
  return C.normalizeSettings({
    makers: v('makers'), numMM: v('numMM'), quoteSize: v('quoteSize'), quoteWiden: v('quoteWiden'),
    heatSeconds: v('heatSeconds'), maxOrder: v('maxOrder'), cooldownMs: Number(v('cooldownSec')) * 1000, posLimit: v('posLimit'), commission: v('commission'),
    priceStep: v('priceStep'), numBots: v('numBots'), maxSpread: v('maxSpread'), botMu: Number(v('botMuPct')) / 100, botSkew: v('botSkew'), botMaxInv: v('botMaxInv'),
    hintAccuracy: Number(v('hintPct')) / 100, minInformed: v('minInformed'), maxInformed: v('maxInformed'), practice: f.elements.practice.checked,
  });
}
function fillSettingsForm(s) {
  const f = $('#settingsForm');
  for (const k of ['heatSeconds', 'maxOrder', 'posLimit', 'commission', 'priceStep', 'numBots', 'maxSpread', 'botSkew', 'botMaxInv', 'minInformed', 'maxInformed', 'numMM', 'quoteSize', 'quoteWiden']) f.elements[k].value = s[k];
  f.elements.makers.value = s.makers;
  f.elements.hintPct.value = Math.round(s.hintAccuracy * 100);
  f.elements.botMuPct.value = Math.round(s.botMu * 100);
  f.elements.cooldownSec.value = s.cooldownMs / 1000;
  f.elements.practice.checked = s.practice;
  markMakerGroups();
}
/** Dim the market-maker settings group that the "Who makes the market" choice leaves unused. */
function markMakerGroups() {
  const makers = $('#settingsForm').elements.makers.value;
  for (const fs of $$('#settingsForm fieldset[data-makers]')) fs.classList.toggle('inactive', fs.dataset.makers !== makers);
}

async function startHeat() {
  $('#hostErr').textContent = '';
  const s = readSettingsForm();
  const players = Object.keys(S.players).filter(u => u !== S.uid);
  if (players.length < 1) return ($('#hostErr').textContent = 'You need at least one player before starting.');
  const fixedMMs = [...S.hostPicks].filter(u => players.includes(u));
  if (s.makers === 'humans') {
    if (players.length < 2) return ($('#hostErr').textContent = 'Student market makers need at least two players: one to quote and one to trade.');
    if (fixedMMs.length > s.numMM) return ($('#hostErr').textContent = `You ticked ${fixedMMs.length} market makers but the settings allow ${s.numMM}.`);
  }
  $('#btnStart').disabled = true;
  S.hostPrivate = false; // every heat starts in the projectable view
  try { await S.referee.startHeat({ settings: s, fixedMMs }); S.hostPicks = new Set(); }
  catch (err) { $('#hostErr').textContent = err.message; }
  finally { $('#btnStart').disabled = false; }
}

async function hostAction(act) {
  $('#hostErr').textContent = '';
  try {
    switch (act) {
      case 'private': S.hostPrivate = !S.hostPrivate; return render();
      case 'pause': return await S.referee.pause();
      case 'resume': return await S.referee.resume();
      case 'end': if (confirm('End the heat now?')) return await S.referee.endHeat(); return;
      case 'reveal': return await S.referee.reveal();
      case 'newheat': return await S.referee.newHeat();
      case 'csv': return downloadCsv();
      case 'board': return window.open(`${location.pathname}?board=${S.code}`, '_blank');
    }
  } catch (err) { $('#hostErr').textContent = err.message; }
}

function downloadCsv() {
  const csv = S.referee.csv();
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `continuous-${S.code}-heat${heatNo()}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- rendering ----------

function render() {
  if (!S.mode || !S.meta) return;
  renderConn();
  if (S.mode === 'board') return renderBoard();
  if (S.mode === 'host') return renderHost();
  if (S.mode === 'practice') renderPracticeBar();
  renderPlayer();
}

function renderConn() {
  const el = $('#connNotice');
  if (!S.connected) { el.textContent = 'Connection lost. Reconnecting…'; el.hidden = false; return; }
  if (S.mode === 'player' && S.meta && S.meta.hostOnline === false && S.meta.phase !== C.PHASES.LOBBY) {
    el.textContent = 'The host screen is closed, so orders are not being filled until the instructor reopens it.'; el.hidden = false; return;
  }
  el.hidden = true;
}

const nameOf = uid => S.players?.[uid]?.name || S.pub.makers?.[uid]?.name || S.pub.bots?.[uid]?.name || '?';
const makerUids = () => Object.keys(S.pub.makers || S.pub.bots || {});
const botUids = () => Object.keys(S.pub.bots || {});
const tapeArr = () => Object.values(S.pub.tape || {}).sort((a, b) => (a.n - b.n) || (a.ts - b.ts));
const secsInto = ts => (S.pub.heatStartedAt && ts ? `${Math.max(0, Math.round((ts - S.pub.heatStartedAt) / 1000))}s` : '');

function clockText() {
  const p = S.meta?.phase;
  if (p === C.PHASES.TRADING && S.pub.heatEndsAt) return C.fmtClock(S.pub.heatEndsAt - serverNow());
  if (p === C.PHASES.PAUSED) return C.fmtClock(S.pub.heatRemainingMs || 0);
  if (p === C.PHASES.ENDED || p === C.PHASES.REVEAL) return '0:00';
  return C.fmtClock(settings().heatSeconds * 1000);
}
function clockUrgent() {
  return S.meta?.phase === C.PHASES.TRADING && S.pub.heatEndsAt && S.pub.heatEndsAt - serverNow() <= 15_000;
}

function bannerHtml(opts = {}) {
  const phase = S.meta.phase;
  let klass = 'turn-banner', main = '', extra = '';
  switch (phase) {
    case C.PHASES.LOBBY: main = 'Waiting for the host to start the heat.'; break;
    case C.PHASES.TRADING: klass += ' mine'; main = `Market open <span class="clock inline" data-clock></span>`; extra = `Heat ${heatNo()} · trade whenever you like until the bell`; break;
    case C.PHASES.PAUSED: main = 'Paused by the host'; extra = `<span class="clock inline" data-clock></span> remaining`; break;
    case C.PHASES.ENDED: main = 'The bell has rung'; extra = 'Waiting for the host to reveal the true value.'; break;
    case C.PHASES.REVEAL: main = 'Results are in'; break;
  }
  if (opts.big) klass += ' big';
  return `<div class="${klass}"><div class="main">${main}</div>${extra ? `<div class="sub">${extra}</div>` : ''}</div>`;
}

function quotesHtml() {
  const q = S.pub.quotes || {};
  const best = C.bestQuotes(q);
  const makers = makerUids();
  if (!makers.length) return '<p class="muted">No market makers yet.</p>';
  const rows = makers.map(uid => {
    const x = q[uid] || {};
    const inv = S.pub.positions?.[uid]?.shares || 0;
    const bidC = x.bid != null && x.bid === best.bestBid ? ' best' : '';
    const askC = x.ask != null && x.ask === best.bestAsk ? ' best' : '';
    const none = q[uid] ? 'pulled' : 'no quote yet';
    return `<tr class="${uid === S.uid ? 'me' : ''}"><td>${esc(nameOf(uid))}${uid === S.uid ? ' (you)' : ''} <span class="tiny muted">${inv === 0 ? 'flat' : inv > 0 ? `long ${inv}` : `short ${-inv}`}</span></td>
      <td class="num price bid${bidC}">${x.bid != null ? money(x.bid) : `<span class="muted">${none}</span>`}</td><td class="num price ask${askC}">${x.ask != null ? money(x.ask) : `<span class="muted">${none}</span>`}</td></tr>`;
  }).join('');
  const last = S.pub.last;
  const lastTxt = last ? `Last ${money(last.price)} <span class="tiny muted">(${last.side === 'buy' ? 'buyer' : 'seller'} hit, ${plural(last.qty, 'share')})</span>` : 'No trades yet';
  const nbbo = `<tr class="nbbo"><td>Best <span class="tiny muted">bid / ask</span></td>
      <td class="num price bid">${best.bestBid != null ? money(best.bestBid) : '—'}</td><td class="num price ask">${best.bestAsk != null ? money(best.bestAsk) : '—'}</td></tr>`;
  return `<table class="quotes"><thead><tr><th>Market makers</th><th class="num">Bid</th><th class="num">Ask</th></tr></thead><tbody>${rows}</tbody><tfoot>${nbbo}</tfoot></table>
    <div class="lastpx">${lastTxt}</div>`;
}

function tapeHtml(limit = 80) {
  const rows = tapeArr().slice(-limit).reverse();
  if (!rows.length) return '<p class="muted">No trades yet.</p>';
  return rows.map(e => `<div class="row ${e.side}"><span class="n">${secsInto(e.ts)}</span><span>${esc(e.traderName)} ${e.side === 'buy' ? 'bought' : 'sold'} ${plural(e.qty, 'share')} <span class="tiny muted">from ${esc(e.mmName)}</span></span><span class="p">${money(e.price)}</span></div>`).join('');
}

function myTradesHtml(uid, isMM = false) {
  const rows = tapeArr().filter(e => (isMM ? e.mmUid === uid : e.traderUid === uid)).reverse();
  if (!rows.length) return '<p class="muted">No trades yet.</p>';
  return rows.map(e => {
    const bought = isMM ? e.side === 'sell' : e.side === 'buy';
    const extra = isMM ? ` <span class="tiny muted">${bought ? 'from' : 'to'} ${esc(e.traderName)}</span>` : ` <span class="tiny muted">fee ${money(e.fee || 0)}</span>`;
    return `<div class="row ${bought ? 'buy' : 'sell'}"><span class="n">${secsInto(e.ts)}</span><span>${bought ? 'Bought' : 'Sold'} ${plural(e.qty, 'share')}${extra}</span><span class="p">${money(e.price)}</span></div>`;
  }).join('');
}

function newsHtml(limit = 12) {
  const rows = newsArr().slice(0, limit);
  if (!rows.length) return '<p class="muted">No news yet.</p>';
  return rows.map(n => `<div class="item ${n.kind}"><span class="t">${secsInto(n.ts)}</span><span>${n.kind === 'hint' ? '<b>Analyst</b> · ' : ''}${esc(n.text)}</span></div>`).join('');
}

function bookHtml(uid) {
  const s = settings();
  const pos = S.pub.positions?.[uid] || C.emptyPosition();
  const mark = C.pnlMark(pos, S.pub.quotes);
  const n = Math.abs(pos.shares);
  const posTxt = pos.shares > 0 ? `Long ${plural(n, 'share')}` : pos.shares < 0 ? `Short ${plural(n, 'share')}` : 'Flat';
  const limited = s.posLimit > 0;
  const pct = limited ? Math.min(100, Math.round(100 * n / s.posLimit)) : 0;
  const warn = limited && n >= s.posLimit;
  const limitHtml = limited
    ? `<div class="limitbar" title="${n} of ${s.posLimit}"><div style="width:${pct}%" class="${pct >= 100 ? 'full' : pct >= 75 ? 'high' : ''}"></div></div>
        <div class="tiny muted">Limit ${s.posLimit} · ${warn ? 'at the limit' : `${s.posLimit - n} more allowed`}</div>`
    : '<div class="tiny muted">No position limit</div>';
  return `<div class="book-group">
    <div class="book-title">Position</div>
    <div class="book">
      <div class="stat ${warn ? 'warn' : ''}"><div class="k">Shares</div><div class="v ${cls(pos.shares)}">${posTxt}</div>
        ${limitHtml}</div>
      <div class="stat"><div class="k">Cash</div><div class="v ${cls(pos.cash)}">${signed(pos.cash)}</div><div class="tiny muted">includes fees paid: ${money(pos.fees || 0)}</div></div>
      <div class="stat"><div class="k">P&amp;L at midquote</div><div class="v ${cls(mark)}">${mark == null ? '—' : signed(Number(mark.toFixed(2)))}</div><div class="tiny muted">marked to market, like RIT</div></div>
    </div>
  </div>
  <div class="book-group">
    <div class="book-title">P&amp;L if the stock turns out to be worth…</div>
    <table class="pnlgrid"><thead><tr>${VALS.map(v => `<th class="num">${money(v)}</th>`).join('')}</tr></thead>
      <tbody><tr>${VALS.map(v => { const x = Number(C.pnlAt(pos, v).toFixed(2)); return `<td class="num ${cls(x)}">${signed(x)}</td>`; }).join('')}</tr></tbody></table>
  </div>`;
}

function roleCardHtml(role, trueValue) {
  const s = settings();
  const rg = S.pub.informedRange;
  const nTr = (S.pub.traders || []).length;
  const told = !rg ? ''
    : rg.min === rg.max ? ` Exactly <b>${rg.min}</b> of the ${nTr} traders ${rg.min === 1 ? 'is' : 'are'} informed.`
    : ` Between <b>${rg.min}</b> and <b>${rg.max}</b> of the ${nTr} traders are informed; the exact number was drawn at random.`;
  const muPct = Math.round((S.pub.mu || 0) * 100);
  const mech = `<p class="small muted">The bots quote like a textbook market maker: they start with every value equally likely, treat each share bought as evidence the value is above the price paid and each share sold as evidence it is below (they assume about <b>${muPct}%</b> of traders are informed), and lean against their own inventory. Every fill costs <b>${money(s.commission)}</b> a share. Orders are up to <b>${s.maxOrder}</b> shares${s.cooldownMs > 0 ? `, at most one fill every <b>${s.cooldownMs / 1000}s</b>` : ''}${s.posLimit > 0 ? `, and your position may not exceed <b>${s.posLimit}</b>` : ', with no position limit'}.</p>`;
  if (role === 'mm') {
    return `<div class="role-head"><span class="role-name">Role: Market maker</span><span class="value muted">${money(LO)}–${money(HI)}</span><span class="small muted">Keep a bid and an ask posted, at most ${money(s.maxSpread)} apart. You take the other side of every trade at your price.${told}</span></div>
      <p class="small muted mm-rules">Your quote goes live the moment you post it and stays until you change it. Each side is good for <b>${s.quoteSize}</b> shares; once a side has been hit for that many it steps <b>${money(s.quoteWiden)}</b> away on its own, once, until you re-post. Traders pay ${money(s.commission)} a share in fees; you pay none. If two market makers show the same best price, a coin flip decides who gets the trade.</p>
      <div class="tips">
        <p class="small"><b>When you are long:</b> move both prices down, to attract buyers and discourage sellers.</p>
        <p class="small"><b>When you are short:</b> move both prices up, to attract sellers and discourage buyers.</p>
        <p class="small"><b>When the flow leans one way:</b> shift that way and widen. The informed traders are probably on that side.</p>
        <p class="small"><b>Watch the clock:</b> whatever you hold at the bell is marked at the true value.</p>
      </div>`;
  }
  if (role === 'informed') {
    const tip = `Buy while the ask is below ${money(trueValue)} and sell while the bid is above it. Every share you trade pushes the quotes toward your value, so trading all at once pays the worst prices. Spread it out, and watch the clock: an unfilled edge at the bell is worth nothing.`;
    return `<div class="role-head"><span class="role-name">Role: Informed trader</span><span class="value">${money(trueValue)}</span><span class="small muted">You know the answer. Keep it to yourself.</span></div>
      <p class="small muted mm-rules">Everyone else only knows it is one of ${VALS.map(money).join(', ')}, each equally likely.${told}</p>${mech}<div class="tips"><p class="small"><b>Tip:</b> ${tip}</p></div>`;
  }
  return `<div class="role-head"><span class="role-name">Role: Uninformed trader</span><span class="value muted">${money(LO)}–${money(HI)}</span><span class="small muted">Six values in $10 steps, equally likely. Fair value before trading is ${money(C.MID0)}.${told}</span></div>
    ${mech}<div class="tips">
    <p class="small"><b>Tip:</b> Watch the tape and the price. Informed traders have to trade to profit, and their trades push the bots' prices toward the truth. Analyst hints are right most of the time but not always. Every round trip costs you the spread plus fees, so do not trade just to trade.</p></div>`;
}

// ---- player screens ----

function renderPlayer() {
  const phase = S.meta.phase;
  const role = S.priv?.role;
  if (phase === C.PHASES.LOBBY || !role || S.priv?.heat !== heatNo()) return renderWait();
  if (phase === C.PHASES.REVEAL) { showView('reveal'); $('#rvCard').innerHTML = revealHtml(S.pub.reveal, { me: S.uid }); return; }
  if (role === 'mm') return renderMM();
  renderTrader();
}

function renderWait() {
  showView('wait');
  const names = Object.values(S.players).map(p => `<span class="pill"><span class="dot ${p.online ? 'on' : ''}"></span>${esc(p.name)}</span>`).join('');
  const inHeat = S.meta.phase !== C.PHASES.LOBBY;
  $('#waitMsg').innerHTML = inHeat
    ? `A heat is already in progress. You will be dealt in when the host starts the next one.`
    : `You joined room <b>${esc(S.code)}</b> as <b>${esc(S.name || nameOf(S.uid))}</b>. ${heatNo() > 1 ? `Heat ${heatNo()} is being set up.` : 'Waiting for the host to start.'}`;
  $('#waitPlayers').innerHTML = names;
  $('#waitSeason').innerHTML = S.pub.season ? `<h3>Season so far</h3>${seasonHtml(S.pub.season, S.uid)}` : '';
}

function renderTrader() {
  showView('trader');
  const role = S.priv.role;
  const s = settings();
  $('#trRole').className = `card role-card role-top ${role}`;
  $('#trRole').innerHTML = roleCardHtml(role, S.priv.trueValue);
  $('#trTop').innerHTML = bannerHtml();
  $('#trQuotes').innerHTML = quotesHtml();
  const open = S.meta.phase === C.PHASES.TRADING;
  const best = C.bestQuotes(S.pub.quotes || {});
  const pos = S.pub.positions?.[S.uid] || C.emptyPosition();
  const sizes = Array.from({ length: Math.min(s.maxOrder, 8) }, (_, i) => i + 1);
  if (s.maxOrder > 8) sizes.push(s.maxOrder);
  const coolLeft = C.cooldownLeft(S.pub.lastFill?.[S.uid], serverNow(), s);
  const dis = open && !coolLeft ? '' : 'disabled';
  const at = v => (v != null ? ` ${money(v)}` : '');
  const waiting = S.queue.length + (S.mySlot || S.sending ? 1 : 0);
  $('#trPad').innerHTML = `<div class="sides">
      <div class="side">
        <div class="btns">${sizes.map(n => `<button class="btn sell" data-side="sell" data-qty="${n}" ${dis || (best.bestBid == null ? 'disabled' : '')}>Sell ${n}</button>`).join('')}</div>
        <div class="cap">Sell at best bid${at(best.bestBid)}</div>
      </div>
      <div class="side">
        <div class="btns">${sizes.map(n => `<button class="btn buy" data-side="buy" data-qty="${n}" ${dis || (best.bestAsk == null ? 'disabled' : '')}>Buy ${n}</button>`).join('')}</div>
        <div class="cap">Buy at best ask${at(best.bestAsk)}</div>
      </div>
    </div>
    <div class="row">
      <button class="btn" data-flatten="1" ${dis || (pos.shares === 0 && !waiting ? 'disabled' : '')}>Close position</button>
      ${waiting ? `<span class="small muted">${plural(waiting, 'order')} waiting for the host…</span> <button class="btn small" data-cancel="1">Cancel waiting</button>` : ''}
    </div>`;
  const stale = (S.mySlot || S.sending) && Date.now() - S.sentAt > 6000;
  $('#trMsg').textContent = stale ? 'The host has not picked up your order. Check that the host screen is open.' : coolLeft ? `Next fill in ${(coolLeft / 1000).toFixed(1)}s` : '';
  $('#trBook').innerHTML = bookHtml(S.uid);
  $('#trNews').innerHTML = newsHtml();
  $('#trTrades').innerHTML = myTradesHtml(S.uid);
  drawChart($('#trChart'), tapeArr(), chartOpts());
  $('#trTape').innerHTML = tapeHtml();
}

function renderMM() {
  showView('mm');
  const s = settings();
  $('#mmRole').className = 'card role-card role-top mm';
  $('#mmRole').innerHTML = roleCardHtml('mm');
  $('#mmTop').innerHTML = bannerHtml();
  const live = S.pub.quotes?.[S.uid] || null;
  const f = { bid: 0, ask: 0, widenedBid: false, widenedAsk: false, ...(S.pub.quoteFills?.[S.uid] || {}) };
  const sideBox = (k, label, widened) => `<div class="qbox live"><div class="k">Your live ${label}</div><div class="v">${live && live[k] != null ? money(live[k]) : '—'}</div>
      <div class="tiny ${widened ? 'neg' : 'muted'}">${live ? `${f[k]} of ${s.quoteSize} shares hit${widened ? ` · stepped ${money(s.quoteWiden)} away` : ''}` : 'Not posted yet'}</div></div>`;
  $('#mmQuotes').innerHTML = `<div class="quote-pair">${sideBox('bid', 'bid', f.widenedBid)}${sideBox('ask', 'ask', f.widenedAsk)}</div>${quotesHtml()}`;
  // pre-fill the inputs once per heat so typing is never overwritten
  if (S.mmFormHeat !== heatNo()) {
    S.mmFormHeat = heatNo();
    const half = Math.min(2, s.maxSpread / 2);
    const src = live || { bid: C.roundToStep(C.MID0 - half, s.priceStep), ask: C.roundToStep(C.MID0 + half, s.priceStep) };
    $('#mmBid').value = src.bid; $('#mmAsk').value = src.ask;
    $('#mmMsg').textContent = '';
  }
  const locked = ![C.PHASES.TRADING, C.PHASES.PAUSED].includes(S.meta.phase);
  for (const b of $$('#mmForm button, #mmForm input')) b.disabled = locked;
  $('#mmPost').textContent = live ? 'Post new quote' : 'Post opening quote';
  $('#mmBook').innerHTML = bookHtml(S.uid);
  $('#mmNews').innerHTML = newsHtml();
  $('#mmTrades').innerHTML = myTradesHtml(S.uid, true);
  drawChart($('#mmChart'), tapeArr(), chartOpts());
  $('#mmTape').innerHTML = tapeHtml();
}

// ---- host screen ----

function phaseLabel(p) {
  return { lobby: 'Lobby', trading: 'Trading', paused: 'Paused', ended: 'Heat over', reveal: 'Revealed' }[p] || p;
}

function renderHost() {
  showView('host');
  const phase = S.meta.phase;
  $('#hostCode').textContent = S.code;
  const inLobbyOrReveal = phase === C.PHASES.LOBBY || phase === C.PHASES.REVEAL;
  const priv = S.hostPrivate && !inLobbyOrReveal;
  $('#hostPhase').textContent = `Heat ${heatNo()} · ${phaseLabel(phase)}${priv ? ' · PRIVATE VIEW' : ''}`;
  $('#hostPhase').classList.toggle('private', priv);

  const acts = [];
  // roles and the true value stay hidden until the host asks, so the screen can be projected
  if (!inLobbyOrReveal) acts.push(['private', S.hostPrivate ? 'Hide roles' : 'Show roles (private)', S.hostPrivate ? 'danger' : '']);
  if (phase === C.PHASES.TRADING) acts.push(['pause', 'Pause']);
  if (phase === C.PHASES.PAUSED) acts.push(['resume', 'Resume']);
  if ([C.PHASES.TRADING, C.PHASES.PAUSED].includes(phase)) acts.push(['end', 'End heat', 'danger']);
  if (phase === C.PHASES.ENDED) acts.push(['reveal', 'Reveal', 'primary']);
  if (phase === C.PHASES.REVEAL) acts.push(['newheat', 'New heat', 'primary']);
  if (S.pub.tape) acts.push(['csv', 'Export CSV']);
  acts.push(['board', 'Open board']);
  $('#hostActions').innerHTML = acts.map(([a, l, k = '']) => `<button class="btn ${k}" data-act="${a}">${l}</button>`).join('');

  const inLobby = phase === C.PHASES.LOBBY;
  $('#hostLobby').hidden = !inLobby;
  $('#hostLive').hidden = inLobby;
  $('#hostReveal').hidden = phase !== C.PHASES.REVEAL;

  if (inLobby) {
    if (S.settingsHeat !== heatNo()) { S.settingsHeat = heatNo(); fillSettingsForm(settings()); }
    const players = Object.entries(S.players).filter(([u]) => u !== S.uid);
    $('#hostPlayerCount').textContent = players.length ? `(${players.length})` : '';
    $('#hostPlayers').innerHTML = players.length
      ? players.sort((a, b) => a[1].name.localeCompare(b[1].name)).map(([u, p]) => `<div class="row">
          <span class="dot ${p.online ? 'on' : ''}" title="${p.online ? 'online' : 'offline'}"></span>
          <span class="name">${esc(p.name)} ${S.pub.mmHistory?.[u] ? '<span class="tiny muted">(made markets before)</span>' : ''}</span>
          <label class="small"><input type="checkbox" data-pick="${esc(u)}" ${S.hostPicks.has(u) ? 'checked' : ''}> Market maker</label>
          <button class="btn small" data-remove="${esc(u)}" title="Remove">×</button></div>`).join('')
      : '<p class="muted">Nobody has joined yet.</p>';
    $('#hostSeasonLobby').innerHTML = S.pub.season ? `<h3>Season so far</h3>${seasonHtml(S.pub.season)}` : '';
    return;
  }

  $('#hostBanner').innerHTML = bannerHtml();
  $('#hostQuotes').innerHTML = quotesHtml();
  const live = phase === C.PHASES.TRADING;
  for (const el of $$('#newsForm button, #newsForm input')) el.disabled = !live && !(phase === C.PHASES.PAUSED && el.id !== 'btnHint');
  $('#hostNews').innerHTML = newsHtml();
  $('#hostTally').innerHTML = tallyHtml();
  const z = C.sumPnl(S.pub.positions || {}, S.pub.fees || 0);
  const ok = z.shares === 0 && z.cash === 0;
  $('#hostZero').className = `small zero ${ok ? 'ok' : 'bad'}`;
  $('#hostZero').textContent = ok ? `Zero-sum check: shares sum to 0 and cash plus ${money(S.pub.fees || 0)} of fees sums to $0.` : `Zero-sum check FAILED: ${z.shares} shares / ${signed(z.cash)}.`;
  drawChart($('#hostChart'), tapeArr(), chartOpts());
  $('#hostTape').innerHTML = tapeHtml(200);
  $('#hostSeason').innerHTML = S.pub.season ? seasonHtml(S.pub.season) : '<p class="muted">No heats scored yet.</p>';
  if (phase === C.PHASES.REVEAL) $('#hostReveal').innerHTML = revealHtml(S.pub.reveal, { host: true });
}

function tallyHtml() {
  const roles = S.host?.roles || {};
  const uids = [...makerUids(), ...(S.pub.traders || [])];
  const roleName = { mm: 'Market maker', informed: 'Informed', noise: 'Noise' };
  const dot = u => (C.isBot(u) ? '' : `<span class="dot ${S.players[u]?.online ? 'on' : ''}"></span>`);

  // Projectable view: who is in the heat and what they do, nothing else. Positions, P&L,
  // trader roles, the bots' beliefs and the true value only appear in the private view.
  if (!S.hostPrivate) {
    const rows = uids.map(u => {
      const label = C.isBot(u) ? 'Market maker (bot)' : S.pub.makers?.[u] ? 'Market maker' : 'Trader';
      return `<tr class="${C.isBot(u) ? 'bot' : ''}"><td>${esc(nameOf(u))} ${dot(u)}</td><td class="role">${label}</td></tr>`;
    }).join('');
    return `<table class="tally"><thead><tr><th>Player</th><th>Role</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="tiny muted">Positions, P&amp;L, trader roles and the true value are hidden, so this screen is safe to project. Click <b>Show roles (private)</b> to see them.</p>`;
  }

  const rows = uids.map(u => {
    const pos = S.pub.positions?.[u] || C.emptyPosition();
    const tv = S.host?.trueValue != null ? Number(C.pnlAt(pos, S.host.trueValue).toFixed(2)) : null;
    const mark = C.pnlMark(pos, S.pub.quotes);
    const bot = C.isBot(u);
    const r = roles[u];
    return `<tr class="${bot ? 'bot' : ''}"><td>${esc(nameOf(u))} ${dot(u)}</td>
      <td class="role">${bot ? `Bot <span class="tiny muted">thinks ${money(Math.round(C.botEv(S.pub.bots?.[u]) * 10) / 10)}</span>` : roleName[r] || '—'}${r === 'informed' ? ` (${money(S.host?.trueValue)})` : ''}</td>
      <td class="num">${pos.shares}</td><td class="num">${signed(Number((pos.cash || 0).toFixed(2)))}</td><td class="num">${money(pos.fees || 0)}</td>
      <td class="num ${cls(mark)}">${mark == null ? '—' : signed(Number(mark.toFixed(2)))}</td>
      <td class="num ${cls(tv)}">${tv == null ? '—' : signed(tv)}</td></tr>`;
  }).join('');
  return `<table class="tally"><thead><tr><th>Player</th><th>Role (host only)</th><th class="num">Shares</th><th class="num">Cash</th><th class="num">Fees</th><th class="num">At mid</th><th class="num">At true value</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="tiny muted">True value this heat: <b>${money(S.host?.trueValue)}</b>. Private view: the role column, the bots' beliefs, the last column and this line must not be projected.</p>`;
}

// ---- board ----

function renderBoard() {
  showView('board');
  $('#bdCode').textContent = S.code;
  $('#bdPhase').textContent = `Heat ${heatNo()} · ${phaseLabel(S.meta.phase)}`;
  $('#bdBanner').innerHTML = bannerHtml({ big: true });
  $('#bdQuotes').innerHTML = quotesHtml();
  $('#bdNews').innerHTML = newsHtml(6);
  $('#bdTape').innerHTML = tapeHtml(30);
  drawChart($('#bdChart'), tapeArr(), chartOpts());
  const rv = S.meta.phase === C.PHASES.REVEAL;
  $('#bdReveal').hidden = !rv;
  if (rv) $('#bdReveal').innerHTML = revealHtml(S.pub.reveal, {});
}

// ---- reveal and season ----

function revealHtml(rv, { me } = {}) {
  if (!rv) return '<p class="muted">Waiting for results…</p>';
  const roleName = { mm: 'Market maker', informed: 'Informed', noise: 'Uninformed' };
  const humans = rv.results?.human || [];
  const bots = rv.results?.bots || [];
  const rows = humans.map(r => `<tr class="${r.overall === 1 ? 'rank1' : ''} ${r.uid === me ? 'me' : ''}"><td>${r.overall} of ${humans.length}</td><td>${esc(r.name)}${r.uid === me ? ' (you)' : ''}</td>
      <td>${roleName[r.role] || r.role} <span class="tiny muted">${r.roleRank} of ${r.roleSize}</span></td><td class="num">${r.shares}</td><td class="num">${signed(Number(r.cash.toFixed(2)))}</td><td class="num">${money(r.fees || 0)}</td><td class="num ${cls(r.pnl)}">${signed(Number(r.pnl.toFixed(2)))}</td></tr>`).join('');
  const botRows = bots.map(r => `<tr><td>${esc(r.name)}</td><td class="num">${r.shares}</td><td class="num">${signed(Number(r.cash.toFixed(2)))}</td><td class="num ${cls(r.pnl)}">${signed(Number(r.pnl.toFixed(2)))}</td></tr>`).join('');
  return `<div class="reveal-head"><h2>Heat ${rv.heat || ''} reveal</h2><span class="value">The stock was worth ${money(rv.trueValue)}</span>${rv.practice ? '<span class="pill">Practice heat: nothing scored</span>' : ''}</div>
    <h3>Traders</h3><table><thead><tr><th>Rank</th><th>Player</th><th>Role</th><th class="num">Shares</th><th class="num">Cash</th><th class="num">Fees</th><th class="num">P&amp;L at ${money(rv.trueValue)}</th></tr></thead><tbody>${rows}</tbody></table>
    ${activityHtml(humans, me)}
    ${botRows ? `<h3>Bot market makers</h3><table><thead><tr><th>Bot</th><th class="num">Shares</th><th class="num">Cash</th><th class="num">P&amp;L at ${money(rv.trueValue)}</th></tr></thead><tbody>${botRows}</tbody></table>` : ''}
    ${S.pub.season ? `<h3>Season leaderboard</h3>${seasonHtml(S.pub.season, me)}` : ''}`;
}

function activityHtml(humans, me) {
  const rows = humans.filter(r => r.stats);
  if (!rows.length) return '';
  const avg = v => (v == null ? '—' : money(Number(v.toFixed(2))));
  return `<h3>Trading activity</h3><table class="activity"><thead><tr><th>Player</th><th class="num">Orders</th><th class="num">Shares traded</th><th class="num">Bought</th><th class="num">Sold</th><th class="num" title="Shares bought and later sold back, or the reverse">Round-trip shares</th><th class="num">Largest position</th><th class="num">Avg buy</th><th class="num">Avg sell</th><th class="num">Fees</th></tr></thead><tbody>
    ${rows.map(r => { const s = r.stats; return `<tr class="${r.uid === me ? 'me' : ''}"><td>${esc(r.name)}${r.uid === me ? ' (you)' : ''}</td><td class="num">${s.orders}</td><td class="num">${s.volume}</td><td class="num">${s.bought}</td><td class="num">${s.sold}</td><td class="num">${s.roundTrips}</td><td class="num">${s.peak}</td><td class="num">${avg(s.avgBuy)}</td><td class="num">${avg(s.avgSell)}</td><td class="num">${money(s.fees)}</td></tr>`; }).join('')}</tbody></table>`;
}

function seasonHtml(season, me) {
  const rows = C.seasonTable(season);
  if (!rows.length) return '<p class="muted">No heats scored yet.</p>';
  return `<table class="season"><thead><tr><th>Place</th><th>Player</th><th class="num">Heats</th><th class="num">Average rank</th><th class="num">Total P&amp;L</th></tr></thead><tbody>
    ${rows.map(r => `<tr class="${r.place === 1 ? 'rank1' : ''} ${r.uid === me ? 'me' : ''}"><td>${r.place}</td><td>${esc(r.name)}${r.uid === me ? ' (you)' : ''}</td><td class="num">${r.heats}</td><td class="num">${r.avgRank.toFixed(2)}</td><td class="num ${cls(r.totalPnl)}">${signed(r.totalPnl)}</td></tr>`).join('')}</tbody></table>
    <p class="tiny muted">Scored the way the Rotman competition scores: your rank in each heat is averaged, and the lowest average wins.</p>`;
}

function chartOpts() {
  const base = { xLabels: ['Start of heat', 'End of heat'], maxQty: settings().maxOrder, values: C.VALUES };
  if (S.mode === 'host' && S.hostPrivate && S.host?.roles) {
    const roles = S.host.roles;
    return { ...base, informed: new Set(Object.keys(roles).filter(u => roles[u] === 'informed')), trueValue: S.host.trueValue };
  }
  const rv = S.pub?.reveal;
  if (rv && S.meta?.phase === C.PHASES.REVEAL) return { ...base, informed: new Set(rv.informed || []), trueValue: rv.trueValue };
  return base;
}

// ---- clock ----

function tick() {
  if (!S.meta) return;
  const txt = clockText();
  const urgent = clockUrgent();
  for (const el of $$('[data-clock]')) { el.textContent = txt; el.classList.toggle('urgent', !!urgent); }
  // the order pad shows a stale warning after a few seconds; refresh it without a full render storm
  if (S.view === 'trader' && (S.mySlot || S.sending) && Date.now() - S.sentAt > 6000 && !$('#trMsg').textContent) render();
  if (S.view === 'trader' && S.meta.phase === C.PHASES.TRADING) {
    const last = S.pub.lastFill?.[S.uid];
    if (last != null && serverNow() - last < settings().cooldownMs + 300) render();
  }
}

main().catch(err => fail(err));
