const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const STATE_DIR = path.join(CLAUDE_DIR, 'vclaude', 'state');
const STATUS_DIR = path.join(CLAUDE_DIR, 'vclaude', 'status');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const DONE_TTL_MS = 30 * 60e3;
const DEAD_GRACE_MS = 10e3;
const HOTKEY = 'Ctrl+Alt+V';
const DEFAULT_SIZE = { width: 372, height: 300 };

let win = null;
let tray = null;
let prefsFile = '';
let ui = { pinned: true, clickThrough: false, level: 1, x: null, y: null };
let refreshTimer = null;

/* ---------- small file helpers ---------- */

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function listJson(dir, pattern) {
  try { return fs.readdirSync(dir).filter(f => pattern.test(f)); } catch { return []; }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function unlinkQuiet(file) {
  try { fs.unlinkSync(file); } catch {}
}

/* ---------- prefs ---------- */

function loadPrefs() {
  prefsFile = path.join(app.getPath('userData'), 'vclaude-prefs.json');
  const saved = readJson(prefsFile);
  if (!saved) return;
  ui.pinned = saved.pinned !== false;
  ui.level = saved.level === 0 ? 0 : 1;
  ui.x = Number.isFinite(saved.x) ? saved.x : null;
  ui.y = Number.isFinite(saved.y) ? saved.y : null;
}

function savePrefs() {
  writeJsonAtomic(prefsFile, { x: ui.x, y: ui.y, pinned: ui.pinned, level: ui.level });
}

/* ---------- session data ---------- */

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readLiveSessions() {
  const live = new Map();
  for (const f of listJson(SESSIONS_DIR, /^\d+\.json$/)) {
    const s = readJson(path.join(SESSIONS_DIR, f));
    if (!s || !s.sessionId || !isPidAlive(s.pid)) continue;
    live.set(s.sessionId, s);
  }
  return live;
}

function readFolder(dir) {
  const map = new Map();
  for (const f of listJson(dir, /^[\w-]+\.json$/)) {
    const file = path.join(dir, f);
    const data = readJson(file);
    if (!data) continue;
    map.set(f.slice(0, -5), { data, mtime: mtimeOf(file) });
  }
  return map;
}

function markDoneIfDead(id, state, live, now) {
  if (live.has(id) || state.state === 'done') return state;
  if (now - (state.updatedAt || 0) < DEAD_GRACE_MS) return state;
  const next = Object.assign({}, state, { state: 'done', tool: null, since: now, updatedAt: now, event: 'PidGone' });
  writeJsonAtomic(path.join(STATE_DIR, id + '.json'), next);
  return next;
}

function isExpiredDone(state, now) {
  return state.state === 'done' && now - (state.since || 0) > DONE_TTL_MS;
}

function newestLimitsId(statuses) {
  let id = null, t = -1;
  for (const [k, { data, mtime }] of statuses) {
    if (data.rate_limits && mtime > t) { id = k; t = mtime; }
  }
  return id;
}

function limitsOf(status) {
  if (!status) return null;
  const rl = status.data.rate_limits;
  return { fiveHour: rl.five_hour || null, sevenDay: rl.seven_day || null };
}

function cleanStatusFiles(statuses, live, keepId, now) {
  for (const [id, { mtime }] of statuses) {
    if (id === keepId || live.has(id)) continue;
    if (now - mtime < DONE_TTL_MS) continue;
    unlinkQuiet(path.join(STATUS_DIR, id + '.json'));
  }
}

function contextOf(status) {
  const cw = status && status.context_window;
  if (!cw) return null;
  const u = cw.current_usage || {};
  const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
  const size = cw.context_window_size || 0;
  let pct = cw.used_percentage;
  if (!Number.isFinite(pct)) pct = size ? tokens / size * 100 : null;
  if (pct === null) return null;
  return { pct, tokens, size };
}

function buildSession(id, state, liveInfo, status) {
  const cwd = (state && state.cwd) || (liveInfo && liveInfo.cwd) || (status && status.cwd) || '';
  return {
    id,
    name: path.win32.basename(cwd) || id.slice(0, 8),
    state: state ? state.state : 'idle',
    tool: state ? state.tool || null : null,
    since: state ? state.since : (liveInfo && liveInfo.startedAt) || Date.now(),
    context: contextOf(status)
  };
}

function buildSnapshot() {
  const now = Date.now();
  const live = readLiveSessions();
  const states = readFolder(STATE_DIR);
  const statuses = readFolder(STATUS_DIR);
  const sessions = [];
  for (const [id, entry] of states) {
    const state = markDoneIfDead(id, entry.data, live, now);
    if (isExpiredDone(state, now)) {
      unlinkQuiet(path.join(STATE_DIR, id + '.json'));
      continue;
    }
    const status = statuses.get(id);
    sessions.push(buildSession(id, state, live.get(id), status && status.data));
  }
  for (const [id, info] of live) {
    if (states.has(id)) continue;
    const status = statuses.get(id);
    sessions.push(buildSession(id, null, info, status && status.data));
  }
  const limitsId = newestLimitsId(statuses);
  cleanStatusFiles(statuses, live, limitsId, now);
  return { sessions, limits: limitsOf(statuses.get(limitsId)), at: now };
}

function pushSnapshot() {
  if (!win || win.isDestroyed()) return;
  const snap = buildSnapshot();
  win.webContents.send('snapshot', snap);
  updateTrayTooltip(snap);
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(pushSnapshot, 150);
}

function watchFolder(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.watch(dir, () => scheduleRefresh());
  } catch {}
}

/* ---------- window ---------- */

function isOnSomeDisplay(x, y) {
  return screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return x >= a.x && y >= a.y && x + 40 <= a.x + a.width && y + 20 <= a.y + a.height;
  });
}

function startPosition() {
  if (ui.x !== null && ui.y !== null && isOnSomeDisplay(ui.x, ui.y)) return { x: ui.x, y: ui.y };
  const a = screen.getPrimaryDisplay().workArea;
  return { x: a.x + a.width - DEFAULT_SIZE.width - 24, y: a.y + 24 };
}

function createWindow() {
  const pos = startPosition();
  win = new BrowserWindow({
    x: pos.x, y: pos.y,
    width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height,
    frame: false, transparent: true, hasShadow: false, backgroundColor: '#00000000',
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, show: false, title: 'VClaude',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  setTimeout(showOnce, 2000);
  win.on('moved', rememberPosition);
  win.webContents.on('did-finish-load', pushSnapshot);
  applyUi();
}

let shown = false;
function showOnce() {
  if (shown || !win || win.isDestroyed()) return;
  shown = true;
  win.showInactive();
}

function rememberPosition() {
  const b = win.getBounds();
  ui.x = b.x;
  ui.y = b.y;
  savePrefs();
}

function resizeTo(w, h) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  if (b.width === width && b.height === height) return;
  win.setBounds({ x: b.x, y: b.y, width, height });
  setTimeout(showOnce, 30);
}

/* ---------- ui state (pin, click-through, level) ---------- */

function applyUi() {
  if (!win || win.isDestroyed()) return;
  if (ui.pinned) win.setAlwaysOnTop(true, 'screen-saver');
  else win.setAlwaysOnTop(false);
  if (ui.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
}

function uiPayload() {
  return { pinned: ui.pinned, clickThrough: ui.clickThrough, level: ui.level, version: app.getVersion() };
}

function sendUi() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('ui', uiPayload());
}

function setUi(patch) {
  Object.assign(ui, patch);
  applyUi();
  sendUi();
  savePrefs();
  rebuildTrayMenu();
}

/* ---------- tray ---------- */

function trayImage() {
  const size = 32, r = 8;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.max(r - x, 0, x - (size - 1 - r));
      const dy = Math.max(r - y, 0, y - (size - 1 - r));
      const inside = dx * dx + dy * dy <= r * r;
      const i = (y * size + x) * 4;
      buf[i] = 0x52; buf[i + 1] = 0x7a; buf[i + 2] = 0xe0; buf[i + 3] = inside ? 255 : 0;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
}

function toggleVisible() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible()) win.hide();
  else win.showInactive();
  rebuildTrayMenu();
}

/* Unpackaged app: Windows must start electron.exe with the project folder as argument. */
function loginItemOptions() {
  if (app.isPackaged) return { path: process.execPath, args: [] };
  return { path: process.execPath, args: [app.getAppPath()] };
}

function isStartWithWindows() {
  return app.getLoginItemSettings(loginItemOptions()).openAtLogin;
}

function toggleStartWithWindows() {
  app.setLoginItemSettings({ ...loginItemOptions(), openAtLogin: !isStartWithWindows() });
  rebuildTrayMenu();
}

function rebuildTrayMenu() {
  if (!tray) return;
  const visible = win && !win.isDestroyed() && win.isVisible();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: visible ? 'Hide' : 'Show', click: toggleVisible },
    { label: 'Pin', type: 'checkbox', checked: ui.pinned, click: () => setUi({ pinned: !ui.pinned }) },
    { label: 'Click-through (' + HOTKEY + ')', type: 'checkbox', checked: ui.clickThrough, click: () => setUi({ clickThrough: !ui.clickThrough }) },
    { label: 'Start with Windows', type: 'checkbox', checked: isStartWithWindows(), click: toggleStartWithWindows },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]));
}

function updateTrayTooltip(snap) {
  if (!tray) return;
  const waiting = snap.sessions.filter(s => s.state === 'waiting').length;
  tray.setToolTip(waiting ? 'VClaude - ' + waiting + ' waiting' : 'VClaude');
}

function createTray() {
  tray = new Tray(trayImage());
  tray.setToolTip('VClaude');
  tray.on('click', toggleVisible);
  rebuildTrayMenu();
}

/* ---------- ipc ---------- */

function registerIpc() {
  ipcMain.handle('get-ui', () => uiPayload());
  ipcMain.on('resize', (_e, size) => size && resizeTo(size.width, size.height));
  ipcMain.on('set-pinned', (_e, on) => setUi({ pinned: !!on }));
  ipcMain.on('set-click-through', (_e, on) => setUi({ clickThrough: !!on }));
  ipcMain.on('set-level', (_e, level) => setUi({ level: level === 0 ? 0 : 1 }));
}

function registerHotkey() {
  const ok = globalShortcut.register(HOTKEY, () => setUi({ clickThrough: !ui.clickThrough }));
  if (!ok) console.error('VClaude: could not register ' + HOTKEY);
}

/* ---------- start ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win && !win.isDestroyed()) win.showInactive(); });
  app.whenReady().then(() => {
    loadPrefs();
    registerIpc();
    createWindow();
    createTray();
    registerHotkey();
    [STATE_DIR, STATUS_DIR, SESSIONS_DIR].forEach(watchFolder);
    setInterval(pushSnapshot, 5000);
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
}
