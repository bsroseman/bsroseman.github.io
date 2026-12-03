// chart.js — the price chart shared by the turn-based game (app.js) and continuous mode (capp.js).
// Pure DOM/SVG rendering: no Firebase, no game state.

import { VALUES } from './engine.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Price chart in the style of a microstructure textbook figure: a shaded bid-to-ask band with a
 * midpoint step line, gridlines every $5 with the two possible values drawn solid, hollow triangles
 * for trades (up = buy, down = sell) sized by order quantity, filled triangles for informed traders
 * when that is known, and a dashed true-value line.
 * tape entries need: price, qty, side, traderUid, traderName, bestBid, bestAsk, and turnNo or n.
 * opts: { informed: Set<uid>, trueValue: number, xLabels: [left, right], maxQty: number, values: number[] }
 */
export function drawChart(svg, tape, opts = {}) {
  if (!svg) return;
  const W = 640, H = 320, L = 52, R = 16, T = 48, B = 36;
  const n = tape.length;
  if (!n) { svg.innerHTML = `<text class="empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">No trades yet</text>`; return; }
  const informed = opts.informed || new Set();
  const [xl, xr] = opts.xLabels || ['First turn', 'Last turn'];
  const maxQty = opts.maxQty || 5;
  const values = opts.values || VALUES;
  const vLo = values[0], vHi = values[values.length - 1];
  const valueSet = new Set(values);
  const vals = [vLo - 1, vHi + 1];
  for (const e of tape) { if (e.bestBid != null) vals.push(e.bestBid - 1); if (e.bestAsk != null) vals.push(e.bestAsk + 1); if (e.price != null) vals.push(e.price); }
  if (opts.trueValue != null) vals.push(opts.trueValue - 2, opts.trueValue + 2);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const slot = (W - L - R) / n;
  const x0 = i => L + slot * i, x1 = i => L + slot * (i + 1), xc = i => L + slot * (i + 0.5);
  const y = v => T + (hi - v) * (H - T - B) / (hi - lo);
  const f = v => v.toFixed(1);
  let out = '';

  // bid-to-ask band and midpoint step line (gridlines come after, so they stay visible through it)
  const quoted = tape.map((e, i) => ({ e, i })).filter(({ e }) => e.bestBid != null && e.bestAsk != null);
  if (quoted.length) {
    const top = quoted.map(({ e, i }) => `L${f(x0(i))},${f(y(e.bestAsk))} L${f(x1(i))},${f(y(e.bestAsk))}`).join(' ');
    const bottom = quoted.slice().reverse().map(({ e, i }) => `L${f(x1(i))},${f(y(e.bestBid))} L${f(x0(i))},${f(y(e.bestBid))}`).join(' ');
    out += `<path class="band" d="M${f(x0(quoted[0].i))},${f(y(quoted[0].e.bestAsk))} ${top} ${bottom} Z"/>`;
    const mid = quoted.map(({ e, i }) => { const m = y((e.bestBid + e.bestAsk) / 2); return `${f(x0(i))},${f(m)} ${f(x1(i))},${f(m)}`; }).join(' ');
    out += `<polyline class="midline" points="${mid}"/>`;
  }

  // gridlines every $5 with a label; the two possible values get a solid, darker line
  for (let v = Math.ceil(lo / 5) * 5; v <= hi; v += 5) {
    const isValue = valueSet.has(v);
    out += `<line class="grid ${isValue ? 'value' : ''}" x1="${L}" x2="${W - R}" y1="${f(y(v))}" y2="${f(y(v))}"/>`;
    out += `<text class="${isValue ? 'value' : ''}" x="${L - 10}" y="${f(y(v) + 4)}" text-anchor="end">$${v}</text>`;
  }

  // true value, when the viewer is allowed to know it
  if (opts.trueValue != null) {
    out += `<line class="truth" x1="${L}" x2="${W - R}" y1="${f(y(opts.trueValue))}" y2="${f(y(opts.trueValue))}"/>`;
    out += `<text class="truth-label" x="${W - R}" y="${f(y(opts.trueValue) - 8)}" text-anchor="end">True value $${opts.trueValue}</text>`;
  }

  // trades as triangles; size grows with quantity, filled when the trader is known to be informed
  const tri = (cx, cy, r, up) => up
    ? `${f(cx)},${f(cy - r)} ${f(cx - r * 0.95)},${f(cy + r * 0.75)} ${f(cx + r * 0.95)},${f(cy + r * 0.75)}`
    : `${f(cx)},${f(cy + r)} ${f(cx - r * 0.95)},${f(cy - r * 0.75)} ${f(cx + r * 0.95)},${f(cy - r * 0.75)}`;
  for (let i = 0; i < n; i++) {
    const e = tape[i];
    if (e.price == null) continue;
    const r = 4 + 2.6 * Math.min(e.qty || 1, maxQty); // 1 share ≈ 6.6, 2 ≈ 9.2, 3 ≈ 11.8
    const filled = informed.has(e.traderUid);
    const id = e.turnNo ?? e.n ?? i + 1;
    out += `<polygon class="tri ${e.side} ${filled ? 'filled' : 'hollow'}" points="${tri(xc(i), y(e.price), r, e.side === 'buy')}">`
      + `<title>#${id} ${esc(e.traderName)} ${e.side === 'buy' ? 'bought' : 'sold'} ${e.qty} @ $${e.price}${filled ? ' (informed)' : ''}</title></polygon>`;
  }

  // x axis labels
  out += `<text x="${L}" y="${H - 10}">${esc(xl)}</text><text x="${W - R}" y="${H - 10}" text-anchor="end">${esc(xr)}</text>`;

  // legend
  let lx = L, ly = 20;
  const item = (shape, label) => { out += shape; out += `<text x="${lx + 14}" y="${ly + 4}">${label}</text>`; lx += 14 + label.length * 7 + 22; };
  item(`<polygon class="tri buy hollow" points="${tri(lx, ly, 6, true)}"/>`, 'Buy');
  item(`<polygon class="tri sell hollow" points="${tri(lx, ly, 6, false)}"/>`, 'Sell');
  if (informed.size) item(`<polygon class="tri buy filled" points="${tri(lx, ly, 6, true)}"/>`, 'Informed');
  item(`<rect class="band" x="${lx - 7}" y="${ly - 5}" width="14" height="10"/>`, 'Bid to ask');

  svg.innerHTML = out;
}
