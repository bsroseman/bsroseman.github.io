// chart.js — the price chart. Pure DOM/SVG rendering: no Firebase, no game state.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Price chart in the style of a microstructure textbook figure: a shaded bid-to-ask band with a
 * midpoint step line, gridlines every $5 with the possible values drawn solid, triangles for
 * trades (up = buy, down = sell) sized by order quantity and filled when the trader is known to
 * be informed, and a dashed true-value line. One slot per trade, in order.
 * tape entries need: price, qty, side, traderUid, traderName, bestBid, bestAsk, and n.
 * opts: { informed: Set<uid>, trueValue: number, xLabels: [left, right], maxQty: number, values: number[],
 *         width, height: viewBox size, when it should differ from the 640 by 320 set in the page }
 * Each trade marker carries data-i, its place in the tape, so a page can replay the heat.
 */
export function drawChart(svg, tape, opts = {}) {
  if (!svg) return;
  const W = opts.width || 640, H = opts.height || 320, L = 52, R = 16, T = 48, B = 36;
  if (opts.width || opts.height) svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const n = tape.length;
  if (!n) { svg.innerHTML = `<text class="empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">No trades yet</text>`; return; }
  const informed = opts.informed || new Set();
  const [xl, xr] = opts.xLabels || ['First trade', 'Last trade'];
  const maxQty = opts.maxQty || 5;
  const values = opts.values || [];
  const valueSet = new Set(values);
  const vals = values.length ? [values[0] - 1, values[values.length - 1] + 1] : [];
  for (const e of tape) { if (e.bestBid != null) vals.push(e.bestBid - 1); if (e.bestAsk != null) vals.push(e.bestAsk + 1); if (e.price != null) vals.push(e.price); }
  if (opts.trueValue != null) vals.push(opts.trueValue - 2, opts.trueValue + 2);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const slot = (W - L - R) / n;
  const x0 = i => L + slot * i, x1 = i => L + slot * (i + 1), xc = i => L + slot * (i + 0.5);
  const y = v => T + (hi - v) * (H - T - B) / (hi - lo || 1);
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

  // gridlines every $5; the possible values get a solid, darker line. On a short chart only the
  // possible values are labelled, so the labels never run into each other.
  const tight = y(0) - y(5) < 17;
  for (let v = Math.ceil(lo / 5) * 5; v <= hi; v += 5) {
    const isValue = valueSet.has(v);
    out += `<line class="grid ${isValue ? 'value' : ''}" x1="${L}" x2="${W - R}" y1="${f(y(v))}" y2="${f(y(v))}"/>`;
    if (isValue || !tight || !values.length) out += `<text class="${isValue ? 'value' : ''}" x="${L - 10}" y="${f(y(v) + 4)}" text-anchor="end">$${v}</text>`;
  }

  // Trades as triangles: size grows with quantity, filled when the trader is known to be informed.
  // A long heat has far more trades than pixels, so the markers shrink as the slots narrow, and
  // the informed ones are drawn last so they stay on top.
  const tri = (cx, cy, r, up) => up
    ? `${f(cx)},${f(cy - r)} ${f(cx - r * 0.95)},${f(cy + r * 0.75)} ${f(cx + r * 0.95)},${f(cy + r * 0.75)}`
    : `${f(cx)},${f(cy + r)} ${f(cx - r * 0.95)},${f(cy - r * 0.75)} ${f(cx + r * 0.95)},${f(cy - r * 0.75)}`;
  const k = Math.max(0.5, Math.min(1, slot / 9));
  svg.classList.toggle('dense', k < 0.8);
  const marks = { hollow: '', filled: '' };
  for (let i = 0; i < n; i++) {
    const e = tape[i];
    if (e.price == null) continue;
    const r = k * (3.2 + 1.9 * Math.min(e.qty || 1, maxQty)); // at full size: 1 share ≈ 5.1, 2 ≈ 7, 3 ≈ 8.9
    const kind = informed.has(e.traderUid) ? 'filled' : 'hollow';
    marks[kind] += `<polygon class="tri ${e.side} ${kind}" data-i="${i}" points="${tri(xc(i), y(e.price), r, e.side === 'buy')}">`
      + `<title>#${e.n ?? i + 1} ${esc(e.traderName)} ${e.side === 'buy' ? 'bought' : 'sold'} ${e.qty} @ $${e.price}${kind === 'filled' ? ' (informed)' : ''}</title></polygon>`;
  }

  // True value, when the viewer is allowed to know it: a dashed line under the trades, labelled at
  // whichever end of the chart has fewer trades near the line.
  if (opts.trueValue != null) {
    const v = opts.trueValue, yv = y(v);
    out += `<line class="truth" x1="${L}" x2="${W - R}" y1="${f(yv)}" y2="${f(yv)}"/>`;
    const third = Math.max(1, Math.ceil(n / 3));
    const crowd = part => part.filter(e => e.price != null && Math.abs(y(e.price) - (yv - 12)) < 16).length;
    const left = crowd(tape.slice(0, third)) <= crowd(tape.slice(n - third));
    out += marks.hollow + marks.filled;
    out += `<text class="truth-label" x="${left ? L + 6 : W - R - 2}" y="${f(yv - 7)}" text-anchor="${left ? 'start' : 'end'}">True value $${v}</text>`;
  } else {
    out += marks.hollow + marks.filled;
  }

  // x axis labels
  out += `<text x="${L}" y="${H - 10}">${esc(xl)}</text><text x="${W - R}" y="${H - 10}" text-anchor="end">${esc(xr)}</text>`;

  // legend; "Informed" comes last because it only appears once roles are known
  let lx = L, ly = 20;
  const item = (shape, label, cls = '') => { out += `<g class="lg ${cls}">${shape}<text x="${lx + 14}" y="${ly + 4}">${label}</text></g>`; lx += 14 + label.length * 7 + 22; };
  item(`<polygon class="tri buy hollow" points="${tri(lx, ly, 5.5, true)}"/>`, 'Buy');
  item(`<polygon class="tri sell hollow" points="${tri(lx, ly, 5.5, false)}"/>`, 'Sell');
  item(`<rect class="band" x="${lx - 7}" y="${ly - 5}" width="14" height="10"/>`, 'Bid to ask');
  if (informed.size) item(`<polygon class="tri buy filled" points="${tri(lx, ly, 5.5, true)}"/>`, 'Informed', 'lg-informed');

  svg.innerHTML = out;
}
