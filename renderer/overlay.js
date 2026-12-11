const $ = s => document.querySelector(s);
const api = window.vclaude;

const ICON = {
  waiting: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M8 3v6"/><circle cx="8" cy="12.3" r=".6" fill="currentColor"/></svg>',
  thinking: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 1.5l1.4 4.1 4.1 1.4-4.1 1.4L8 12.5 6.6 8.4 2.5 7l4.1-1.4z"/></svg>',
  tool: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M10.5 2.5a3 3 0 00-3.7 3.8L2.5 10.6l2.9 2.9 4.3-4.3a3 3 0 003.8-3.7l-1.9 1.9-1.9-.5-.5-1.9z"/></svg>',
  idle: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4.5" y="4" width="2.2" height="8" rx=".6"/><rect x="9.3" y="4" width="2.2" height="8" rx=".6"/></svg>',
  done: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 8.5l3 3 6-7"/></svg>',
  error: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>'
};
const WORD = { waiting: 'Waiting', thinking: 'Thinking', tool: 'Running', idle: 'Idle', done: 'Done', error: 'Error' };
const RANK = { waiting: 0, error: 1, tool: 2, thinking: 2, idle: 3, done: 4 };
const WINDOW_MS = { fiveHour: 5 * 3600e3, sevenDay: 7 * 86400e3 };
const AUTO_COMPACT_PCT = 83;

let sessions = [];
let limits = null;
let level = 1;
let showMore = false;
let version = '';
let animating = false;
let lastSize = { width: 0, height: 0 };
const prevLevel = { b5: null, b7: null };

/* ---------- format helpers ---------- */

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function fmtK(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'k';
  return '' + n;
}

function dur(ms) {
  ms = Math.max(0, ms);
  const s = Math.floor(ms / 1e3), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(x).padStart(2, '0')}s`;
  return `${x}s`;
}

function lvl(p) {
  if (p >= 85) return 'bad';
  if (p >= 60) return 'warn';
  return '';
}

function toolLabel(tool) {
  if (!tool) return '';
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (!m) return tool;
  return `${m[1]} › ${m[2]}`;
}

function isReduced() {
  return document.body.classList.contains('reduced');
}

/* ---------- limits ---------- */

function pulse(el) {
  el.classList.remove('pulse');
  void el.offsetWidth;
  el.classList.add('pulse');
}

function setBar(el, pct, pacePct) {
  const key = el.id;
  const level = lvl(pct);
  el.className = 'bar ' + level;
  el.querySelector('.f').style.width = Math.min(pct, 100) + '%';
  el.querySelector('.pace').style.left = pacePct + '%';
  if (prevLevel[key] !== null && prevLevel[key] !== level && level) pulse(el);
  prevLevel[key] = level;
}

function clearBar(el, valueEl) {
  el.className = 'bar none';
  el.querySelector('.f').style.width = '0';
  valueEl.textContent = '–';
}

function renderLimit(barSel, valueSel, limit, windowMs, short) {
  const el = $(barSel), valueEl = $(valueSel);
  if (!limit || !Number.isFinite(limit.used_percentage)) return clearBar(el, valueEl);
  const resetMs = limit.resets_at * 1000;
  const left = resetMs - Date.now();
  const pace = Math.min(100, Math.max(0, (windowMs - left) / windowMs * 100));
  setBar(el, limit.used_percentage, pace);
  let text = dur(left);
  if (short) text = text.replace(/ \d+s$/, '');
  valueEl.innerHTML = `<b>${limit.used_percentage.toFixed(0)}%</b> · resets ${text}`;
}

function renderPill() {
  const five = limits && limits.fiveHour;
  const p = $('#pbar');
  if (!five) {
    p.className = 'pbar';
    $('#pnum').textContent = '5h –';
    return;
  }
  p.className = 'pbar ' + lvl(five.used_percentage);
  p.querySelector('i').style.width = Math.min(five.used_percentage, 100) + '%';
  $('#pnum').textContent = '5h ' + five.used_percentage.toFixed(0) + '%';
}

function renderLimits() {
  renderLimit('#b5', '#v5', limits && limits.fiveHour, WINDOW_MS.fiveHour, false);
  renderLimit('#b7', '#v7', limits && limits.sevenDay, WINDOW_MS.sevenDay, true);
  renderPill();
}

/* ---------- rows ---------- */

function rowHTML() {
  return `<div class="main">
  <div class="st"></div>
  <div style="min-width:0"><div class="nm"></div><div class="sub"></div></div>
  <div class="rt"><div class="ctx"><div class="f"></div><div class="cm"></div></div><div class="tm"></div></div>
 </div>`;
}

function subText(s) {
  const w = `<span class="w">${WORD[s.state] || esc(s.state)}</span>`;
  const age = dur(Date.now() - s.since);
  if (s.state === 'waiting') return `${w} ${age}${s.tool ? ` · <code>${esc(toolLabel(s.tool))}</code>` : ''}`;
  if (s.state === 'tool') return `${w} <code>${esc(toolLabel(s.tool))}</code>`;
  if (s.state === 'thinking') return w;
  if (s.state === 'idle') return `${w} ${age}`;
  return `${w} · ${age} ago`;
}

function sorted() {
  return [...sessions].sort((a, b) =>
    (RANK[a.state] ?? 3) - (RANK[b.state] ?? 3) || (a.state === 'waiting' ? a.since - b.since : b.since - a.since));
}

function createRow(s, isFirstPaint) {
  const r = document.createElement('div');
  r.className = 'row' + (isFirstPaint ? '' : ' enter');
  r.dataset.id = s.id;
  r.innerHTML = rowHTML();
  return r;
}

function updateState(r, s) {
  if (r.dataset.s === s.state) return;
  const wasSet = r.dataset.s !== undefined;
  r.dataset.s = s.state;
  r.querySelector('.st').innerHTML = ICON[s.state] || ICON.idle;
  r.style.setProperty('--c', `var(--${s.state in ICON ? s.state : 'idle'})`);
  if (s.state !== 'waiting' || !wasSet) return;
  r.classList.remove('ping');
  void r.offsetWidth;
  r.classList.add('ping');
}

function updateContext(r, s) {
  const cx = r.querySelector('.ctx');
  if (!s.context) {
    cx.className = 'ctx';
    cx.querySelector('.f').style.width = '0';
    r.querySelector('.tm').textContent = '–';
    return;
  }
  const pct = s.context.pct;
  cx.className = 'ctx ' + (pct >= 75 ? 'warn' : '');
  cx.querySelector('.f').style.width = Math.min(pct, 100) + '%';
  cx.querySelector('.cm').style.left = AUTO_COMPACT_PCT + '%';
  r.querySelector('.tm').textContent = `${pct.toFixed(0)}% · ${fmtK(s.context.tokens)}`;
}

function updateRow(r, s) {
  updateState(r, s);
  r.querySelector('.nm').textContent = s.name;
  r.querySelector('.sub').innerHTML = subText(s);
  updateContext(r, s);
}

function flip(rows, first) {
  if (isReduced()) return;
  rows.querySelectorAll('.row').forEach(r => {
    const f = first.get(r.dataset.id);
    if (f === undefined) return;
    const d = f - r.getBoundingClientRect().top;
    if (Math.abs(d) <= 1) return;
    r.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: 250, easing: 'cubic-bezier(0,0,0,1)' });
  });
}

let firstPaint = true;
function renderRows(list) {
  const rows = $('#rows');
  const first = new Map();
  rows.querySelectorAll('.row').forEach(r => first.set(r.dataset.id, r.getBoundingClientRect().top));
  const vis = list.filter(s => s.state !== 'done' || showMore);
  const keep = new Set(vis.map(s => s.id));
  rows.querySelectorAll('.row').forEach(r => { if (!keep.has(r.dataset.id)) r.remove(); });
  vis.forEach(s => {
    let r = rows.querySelector(`.row[data-id="${CSS.escape(s.id)}"]`);
    if (!r) r = createRow(s, firstPaint);
    updateRow(r, s);
    rows.appendChild(r);
  });
  firstPaint = false;
  flip(rows, first);
}

function renderSummary(list) {
  const done = list.filter(s => s.state === 'done').length;
  const live = list.length - done;
  const waiting = list.filter(s => s.state === 'waiting').length;
  const working = list.filter(s => s.state === 'tool' || s.state === 'thinking').length;
  $('#more').textContent = done ? (showMore ? 'Hide finished' : `… ${done} finished`) : '';
  $('#empty').classList.toggle('on', live === 0 && !(showMore && done));
  $('#attn').innerHTML = waiting + '<span class="aw"> waiting</span>';
  $('#attn').classList.toggle('on', waiting > 0);
  $('#ov').classList.toggle('alerting', waiting > 0);
  $('#cnt').textContent = `${live} live`;
  $('#ftr').innerHTML = `<span><i class="d" style="background:var(--waiting)"></i>${waiting} waiting</span><span><i class="d" style="background:var(--tool)"></i>${working} working</span><span class="ver">${version ? 'v' + version : ''}</span>`;
  $('#pdots').innerHTML = list.filter(s => s.state !== 'done').map(s => `<i style="--c:var(--${s.state in ICON ? s.state : 'idle'})"></i>`).join('');
}

function render() {
  const list = sorted();
  renderRows(list);
  renderSummary(list);
}

function tick() {
  document.querySelectorAll('#rows .row').forEach(r => {
    const s = sessions.find(x => x.id === r.dataset.id);
    if (s) r.querySelector('.sub').innerHTML = subText(s);
  });
  renderLimits();
}

/* ---------- window size ---------- */

function measure() {
  const b = document.body.getBoundingClientRect();
  return { width: Math.ceil(b.width), height: Math.ceil(b.height) };
}

function fitWindow() {
  let size = measure();
  if (animating) size = { width: Math.max(size.width, lastSize.width), height: Math.max(size.height, lastSize.height) };
  if (size.width === lastSize.width && size.height === lastSize.height) return;
  lastSize = size;
  api.resize(size.width, size.height);
}

function endAnimation() {
  animating = false;
  fitWindow();
}

/* ---------- level, pin, click-through ---------- */

function setLevel(n, save, instant) {
  if (n === level) return;
  level = n;
  animating = !isReduced() && !instant;
  if (instant) skipTransitions();
  if (n === 1) {
    const margin = 2 * parseFloat(getComputedStyle(document.body).paddingLeft);
    lastSize = { width: Math.max(lastSize.width, 340 + margin), height: lastSize.height };
    api.resize(lastSize.width, lastSize.height);
  }
  $('#ov').classList.toggle('l0', n === 0);
  fitWindow();
  if (animating) setTimeout(endAnimation, 260);
  if (save) api.setLevel(n);
}

function skipTransitions() {
  const ov = $('#ov');
  ov.style.transition = 'none';
  requestAnimationFrame(() => requestAnimationFrame(() => { ov.style.transition = ''; }));
}

function applyUi(ui, instant) {
  if (ui.version) { version = ui.version; render(); }
  $('#bPin').classList.toggle('on', ui.pinned);
  $('#bCT').classList.toggle('on', ui.clickThrough);
  $('#ov').classList.toggle('ct', ui.clickThrough);
  setLevel(ui.level, false, instant);
}

function wireControls() {
  $('#bPin').onclick = () => api.setPinned(!$('#bPin').classList.contains('on'));
  $('#bCT').onclick = () => api.setClickThrough(true);
  $('#bMin').onclick = () => setLevel(0, true);
  $('#more').onclick = () => { showMore = !showMore; render(); };
  const ov = $('#ov');
  let hoverT;
  ov.addEventListener('dblclick', () => { if (level === 0) setLevel(1, true); });
  ov.addEventListener('mouseenter', () => { if (level === 0 && !ov.classList.contains('ct')) hoverT = setTimeout(() => setLevel(1, true), 300); });
  ov.addEventListener('mouseleave', () => clearTimeout(hoverT));
}

function wireMotionPreference() {
  const mq = matchMedia('(prefers-reduced-motion: reduce)');
  const apply = () => document.body.classList.toggle('reduced', mq.matches);
  apply();
  mq.addEventListener('change', apply);
}

/* ---------- start ---------- */

wireMotionPreference();
wireControls();
api.getUi().then(ui => {
  applyUi(ui, true);
  new ResizeObserver(fitWindow).observe($('#ov'));
  api.onUi(next => applyUi(next, false));
});
api.onSnapshot(snap => {
  sessions = snap.sessions || [];
  limits = snap.limits;
  render();
  renderLimits();
});
setInterval(tick, 1000);
render();
renderLimits();
