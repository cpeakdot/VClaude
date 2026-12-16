const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, screen, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { fileURLToPath } = require('url');

/* Demo mode shows fake sessions: it reads and writes nothing in ~/.claude. */
const DEMO = process.argv.includes('--demo');

/* The dev run and the demo run must not share userData or the single-instance lock with the packaged exe. */
function userDataName() {
  if (DEMO) return 'VClaude-demo';
  if (!app.isPackaged) return 'VClaude-dev';
  return null;
}

if (userDataName()) app.setPath('userData', path.join(app.getPath('appData'), userDataName()));

const log = require('electron-log/main');
const { demoSnapshot } = require('./demo');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const STATE_DIR = path.join(CLAUDE_DIR, 'vclaude', 'state');
const STATUS_DIR = path.join(CLAUDE_DIR, 'vclaude', 'status');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const DONE_TTL_MS = 30 * 60e3;
const DEAD_GRACE_MS = 10e3;
const HOTKEY = 'Ctrl+Alt+V';
const DEFAULT_SIZE = { width: 372, height: 300 };
const WATCH_DIRS = [STATE_DIR, STATUS_DIR, SESSIONS_DIR];
const INDEX_FILE = path.join(__dirname, 'renderer', 'index.html');
const MIN_SIZE = 50;
const MAX_SIZE = 4000;
const MINUTE_MS = 60e3;
const MAX_RELOADS_PER_MINUTE = 3;
const ACTIVE_STATES = ['thinking', 'tool', 'waiting'];
const WAITING_CLEAR_MARGIN_MS = 1500;
const ACTIVE_STATUSES = ['busy', 'waiting'];
const START_TIME_TOLERANCE = 10000000n;
const PID_QUERY_TIMEOUT_MS = 10e3;
const PID_RECHECK_MS = 60e3;
const LOCK_STALE_MS = 2000;
const AGENT_HIDE_AFTER_DONE_MS = 5e3;
const AGENT_STALE_MS = 10 * 60e3;
const AGENT_OPEN_STALE_MS = 30 * 60e3; // Same as AGENT_IDLE_KEEP_MS in hooks/vclaude-hook.js.
const AGENT_OPEN_STATES = ['tool', 'waiting'];
const SETTLED_PARENT_STATES = ['idle', 'done', 'error'];
const userNames = new Map();
const quietTimes = new Map();
const OWN_MOVE_TOLERANCE_PX = 2;
const POLL_MS = 5000;
const DEMO_TICK_MS = 1000;

let win = null;
let hotkeyOk = false;
const lastGoodFiles = new Map();
const failedFiles = new Set();
const pidStarts = new Map();
let pidQueryRunning = false;
let pidQueryErrorLogged = false;
let tray = null;
let prefsFile = '';
let ui = { pinned: true, clickThrough: false, level: 1, x: null, y: null };
let refreshTimer = null;
const watchers = new Map();
const watchErrorLoggedAt = new Map();
const closedWatchers = new WeakSet();
let reloadTimes = [];
let reloadOnShow = false;
let fatalShown = false;
let anchor = { x: 0, y: 0 };
let lastOwnPos = null;
let loopErrorLoggedAt = 0;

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

/* PID reuse check: procStart in the session file is the process start time as a Windows FILETIME. */
function isSameProcess(pid, procStart) {
  const entry = pidStarts.get(pid);
  const known = entry && entry.start;
  if (known === undefined || known === '0' || !/^\d+$/.test(String(procStart))) return true;
  const diff = BigInt(known) - BigInt(procStart);
  return (diff < 0n ? -diff : diff) <= START_TIME_TOLERANCE;
}

function isSessionAlive(s) {
  if (!isPidAlive(s.pid)) {
    pidStarts.delete(s.pid);
    return false;
  }
  return isSameProcess(s.pid, s.procStart);
}

/* checks: [{ pid, procStart }] sent to the query. A PID with no output line keeps its last known start, else '0'. */
function parsePidStarts(checks, stdout, now) {
  const starts = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m) starts.set(Number(m[1]), m[2]);
  }
  for (const { pid, procStart } of checks) {
    const prev = pidStarts.get(pid);
    const start = starts.get(pid) || (prev && prev.start) || '0';
    pidStarts.set(pid, { start, checkedAt: now, procStart });
  }
}

function onPidStarts(checks, err, stdout) {
  pidQueryRunning = false;
  if (err && !pidQueryErrorLogged) {
    pidQueryErrorLogged = true;
    log.warn('process start time query failed', err.message);
  }
  parsePidStarts(checks, String(stdout || ''), Date.now());
  scheduleRefresh();
}

/* One batched PowerShell query for the PIDs that need a check. Until it answers, the last known start applies. */
function queryPidStarts(checks) {
  if (pidQueryRunning || !checks.length) return;
  pidQueryRunning = true;
  const pids = checks.map(c => c.pid);
  const script = 'Get-Process -Id ' + pids.join(',') + ' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $(if ($_.StartTime) { $_.StartTime.ToFileTimeUtc() } else { 0 })" }; exit 0';
  const args = ['-NoProfile', '-NonInteractive', '-Command', script];
  execFile('powershell.exe', args, { windowsHide: true, timeout: PID_QUERY_TIMEOUT_MS }, (err, stdout) => runGuarded(() => onPidStarts(checks, err, stdout)));
}

/* Check again when procStart in the session file changed or the last check is older than PID_RECHECK_MS. */
function needsPidCheck(pid, procStart, now) {
  const entry = pidStarts.get(pid);
  if (!entry) return true;
  if (entry.procStart !== procStart) return true;
  return now - entry.checkedAt >= PID_RECHECK_MS;
}

function prunePidStarts(seenPids) {
  for (const pid of pidStarts.keys()) {
    if (!seenPids.has(pid)) pidStarts.delete(pid);
  }
}

function readLiveSessions() {
  const now = Date.now();
  const live = new Map();
  const checks = [];
  const seenPids = new Set();
  for (const f of listJson(SESSIONS_DIR, /^\d+\.json$/)) {
    const file = path.join(SESSIONS_DIR, f);
    const s = readJson(file);
    if (!s || !s.sessionId) continue;
    seenPids.add(s.pid);
    const procStart = String(s.procStart || '');
    if (isPidAlive(s.pid) && needsPidCheck(s.pid, procStart, now)) checks.push({ pid: s.pid, procStart });
    if (!isSessionAlive(s)) continue;
    live.set(s.sessionId, s);
  }
  prunePidStarts(seenPids);
  queryPidStarts(checks);
  return live;
}

/* A file can be missing or half-written while a hook replaces it: use its last good data and read again soon. */
function pruneLastGoodFiles(dir, seenFiles) {
  for (const file of lastGoodFiles.keys()) {
    if (path.dirname(file) === dir && !seenFiles.has(file)) lastGoodFiles.delete(file);
  }
}

function readFolder(dir) {
  const map = new Map();
  const seenFiles = new Set();
  let failed = false;
  for (const f of listJson(dir, /^[\w-]+\.json$/)) {
    const file = path.join(dir, f);
    seenFiles.add(file);
    const data = readJson(file);
    const entry = data ? { data, mtime: mtimeOf(file) } : lastGoodFiles.get(file);
    if (!data && !failedFiles.has(file)) failed = true;
    if (data) failedFiles.delete(file);
    else failedFiles.add(file);
    if (!entry) continue;
    lastGoodFiles.set(file, entry);
    map.set(f.slice(0, -5), entry);
  }
  pruneLastGoodFiles(dir, seenFiles);
  if (failed) scheduleRefresh();
  return map;
}

/* Same lock protocol as hooks/vclaude-hook.js: <file>.lock opened with 'wx', stale after LOCK_STALE_MS. One try only: the main process must not wait. */
function tryLock(lock) {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
  } catch {}
  try { fs.closeSync(fs.openSync(lock, 'wx')); return true; } catch { return false; }
}

function isDeadCandidate(state, now) {
  if (state.state === 'done') return false;
  return now - (state.updatedAt || 0) >= DEAD_GRACE_MS;
}

/* Reads the file again under the lock: a hook can write between the folder scan and now. */
function writeDoneLocked(file, now) {
  const fresh = readJson(file);
  if (!fresh || !isDeadCandidate(fresh, now)) return fresh;
  const next = Object.assign({}, fresh, { state: 'done', tool: null, since: now, updatedAt: now, event: 'PidGone' });
  writeJsonAtomic(file, next);
  return next;
}

/* If the lock is busy, keep the old state: the next poll tries again. */
function markDoneIfDead(id, state, live, now) {
  if (live.has(id) || !isDeadCandidate(state, now)) return state;
  const file = path.join(STATE_DIR, id + '.json');
  const lock = file + '.lock';
  if (!tryLock(lock)) return state;
  try { return writeDoneLocked(file, now) || state; } finally { unlinkQuiet(lock); }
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
  const tokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const size = cw.context_window_size || 0;
  let pct = cw.used_percentage;
  if (!Number.isFinite(pct)) pct = size ? tokens / size * 100 : null;
  if (pct === null) return null;
  return { pct, tokens, size };
}

/*
 * No hook fires after a denied permission or an Esc interrupt, so the hook state can stick.
 * If the session file says "not busy" after the last hook write, show idle.
 * A "waiting" state needs the status change to come WAITING_CLEAR_MARGIN_MS later:
 * a status change at the moment the prompt opens must not clear it.
 */
function settledState(state, liveInfo) {
  if (!state || !liveInfo || !ACTIVE_STATES.includes(state.state)) return state;
  if (typeof liveInfo.status !== 'string' || ACTIVE_STATUSES.includes(liveInfo.status)) return state;
  const margin = state.state === 'waiting' ? WAITING_CLEAR_MARGIN_MS : 0;
  const at = liveInfo.statusUpdatedAt || 0;
  if (at <= (state.updatedAt || 0) + margin) return state;
  return Object.assign({}, state, { state: 'idle', tool: null, since: at });
}

/* A background agent still runs after the parent turn stops: the session file then stays "busy". */
function isSessionBusy(liveInfo) {
  return !!liveInfo && ACTIVE_STATUSES.includes(liveInfo.status);
}

/* The last time the session was not busy. An agent with no event after that time is dead, also when the next turn starts. */
function quietTimeOf(id, liveInfo) {
  if (!liveInfo) {
    quietTimes.delete(id);
    return 0;
  }
  if (typeof liveInfo.status === 'string' && !isSessionBusy(liveInfo)) quietTimes.set(id, liveInfo.statusUpdatedAt || 0);
  return quietTimes.get(id) || 0;
}

/* No hook fires while a tool runs or a permission prompt is open: such an agent can be silent for longer. */
function staleLimitOf(agent) {
  return AGENT_OPEN_STATES.includes(agent.state) ? AGENT_OPEN_STALE_MS : AGENT_STALE_MS;
}

/* No hook fires for a subagent that dies with its parent turn: show it as done. doneAt is when it became stale. */
function settledAgent(agent, parent, isBusy, quietAt, now) {
  if (agent.state === 'done') return agent;
  if ((agent.updatedAt || 0) < quietAt) {
    return Object.assign({}, agent, { state: 'done', tool: null, doneAt: quietAt });
  }
  if (!isBusy && SETTLED_PARENT_STATES.includes(parent.state)) {
    return Object.assign({}, agent, { state: 'done', tool: null, doneAt: parent.since || now });
  }
  const staleAt = (agent.updatedAt || 0) + staleLimitOf(agent);
  if (now < staleAt) return agent;
  return Object.assign({}, agent, { state: 'done', tool: null, doneAt: staleAt });
}

function isAgentVisible(agent, now) {
  return agent.state !== 'done' || now - (agent.doneAt || 0) <= AGENT_HIDE_AFTER_DONE_MS;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/* A hand-edited or broken state file can hold any value: an agent entry that is not an object is skipped. */
function agentsOf(state, isBusy, quietAt, now) {
  const agents = (state && state.agents) || {};
  return Object.keys(agents)
    .filter(id => isObject(agents[id]))
    .map(id => settledAgent(Object.assign({ id }, agents[id]), state, isBusy, quietAt, now))
    .filter(agent => isAgentVisible(agent, now))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* The first cwd that is a non-empty string. A cwd of another type is ignored. */
function cwdOf(state, liveInfo, status) {
  const cwds = [state && state.cwd, liveInfo && liveInfo.cwd, status && status.cwd];
  return cwds.find(cwd => typeof cwd === 'string' && cwd) || '';
}

/* Only a name that the user set ("user"), not a generated one ("auto"). The session file is gone after the end: keep the last name for the done row. */
function userNameOf(id, liveInfo) {
  if (!liveInfo) return userNames.get(id) || '';
  const isUserName = liveInfo.nameSource === 'user' && typeof liveInfo.name === 'string';
  const name = isUserName ? liveInfo.name.trim() : '';
  if (name) userNames.set(id, name);
  else userNames.delete(id);
  return name;
}

/* An idle parent with a running background agent shows the same row as a parent that waits for an agent. */
function withRunningAgents(state, agents) {
  if (!state || state.state !== 'idle') return state;
  if (!agents.some(agent => agent.state !== 'done')) return state;
  return Object.assign({}, state, { state: 'tool', tool: 'Agent' });
}

function buildSession(id, savedState, liveInfo, status) {
  const agents = agentsOf(savedState, isSessionBusy(liveInfo), quietTimeOf(id, liveInfo), Date.now());
  const state = withRunningAgents(savedState, agents);
  const cwd = cwdOf(state, liveInfo, status);
  return {
    id,
    name: userNameOf(id, liveInfo) || path.win32.basename(cwd) || id.slice(0, 8),
    state: (state && state.state) || 'idle',
    tool: state ? state.tool || null : null,
    since: (state && state.since) || (liveInfo && liveInfo.startedAt) || Date.now(),
    context: contextOf(status),
    agents
  };
}

function buildSnapshot() {
  const now = Date.now();
  const live = readLiveSessions();
  const states = readFolder(STATE_DIR);
  const statuses = readFolder(STATUS_DIR);
  const sessions = [];
  for (const [id, entry] of states) {
    const state = settledState(markDoneIfDead(id, entry.data, live, now), live.get(id));
    if (isExpiredDone(state, now)) {
      userNames.delete(id);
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

/* Builds the snapshot and updates the tray. This also runs the state and status file cleanup. */
function refreshSnapshot() {
  const snap = DEMO ? demoSnapshot(Date.now()) : buildSnapshot();
  updateTrayTooltip(snap);
  return snap;
}

/* A hidden window gets no snapshot: the 'show' event sends a fresh one. */
function pushSnapshot() {
  if (!win || win.isDestroyed()) return;
  const snap = refreshSnapshot();
  if (!win.isVisible()) return;
  win.webContents.send('snapshot', snap);
}

/* The first load happens while the window is still hidden: the renderer needs data to size the window. */
function sendFreshSnapshot() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('snapshot', refreshSnapshot());
}

function logLoopError(err) {
  const now = Date.now();
  if (now - loopErrorLoggedAt < MINUTE_MS) return;
  loopErrorLoggedAt = now;
  log.error('refresh failed', err && err.stack || err);
}

/* Wraps the poll, refresh and watcher callbacks: one bad file must not stop the app. The next poll tries again. */
function runGuarded(fn) {
  try { return fn(); } catch (err) { logLoopError(err); return null; }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => runGuarded(pushSnapshot), 150);
}

function pollTick() {
  WATCH_DIRS.forEach(watchFolder);
  pushSnapshot();
}

/* ---------- folder watchers ---------- */

function createFolders() {
  for (const dir of WATCH_DIRS) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { log.warn('mkdir', dir, err.message); }
  }
}

/* Attaches only if the folder exists; the 5 s poll calls it again for missing or closed watchers. */
function watchFolder(dir) {
  if (watchers.has(dir) || !fs.existsSync(dir)) return;
  try {
    const watcher = fs.watch(dir, () => runGuarded(() => onWatchEvent(dir, watcher)));
    watcher.on('error', err => closeWatcher(dir, watcher, err));
    watchers.set(dir, watcher);
  } catch (err) {
    logWatchError(dir, err);
  }
}

/* On Windows a deleted watched folder fires events in a tight loop: close on the first one. */
function onWatchEvent(dir, watcher) {
  if (closedWatchers.has(watcher)) return;
  if (!fs.existsSync(dir)) return closeWatcher(dir, watcher, new Error('folder is gone'));
  scheduleRefresh();
}

function closeWatcher(dir, watcher, err) {
  if (closedWatchers.has(watcher)) return;
  closedWatchers.add(watcher);
  try { watcher.close(); } catch {}
  if (watchers.get(dir) === watcher) watchers.delete(dir);
  logWatchError(dir, err);
}

function logWatchError(dir, err) {
  const now = Date.now();
  if (now - (watchErrorLoggedAt.get(dir) || 0) < MINUTE_MS) return;
  watchErrorLoggedAt.set(dir, now);
  log.warn('watcher', dir, err && err.message);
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
  anchor = pos;
  win = new BrowserWindow({
    x: pos.x, y: pos.y,
    width: DEFAULT_SIZE.width, height: DEFAULT_SIZE.height,
    frame: false, transparent: true, hasShadow: false, backgroundColor: '#00000000',
    resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    skipTaskbar: true, show: false, title: 'VClaude',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadFile(INDEX_FILE);
  setTimeout(showOnce, 2000);
  win.on('moved', onMoved);
  win.on('show', () => runGuarded(sendFreshSnapshot));
  win.webContents.on('did-finish-load', () => runGuarded(sendFreshSnapshot));
  win.webContents.on('render-process-gone', onRenderGone);
  win.webContents.on('will-navigate', blockForeignNavigation);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  applyUi();
}

function isAppUrl(url) {
  try { return path.resolve(fileURLToPath(url)).toLowerCase() === INDEX_FILE.toLowerCase(); } catch { return false; }
}

function blockForeignNavigation(e, url) {
  if (isAppUrl(url)) return;
  e.preventDefault();
}

/* After the reload limit, hide the broken window. The tray Show reloads it once. */
function stopReloads() {
  log.error('render-process-gone: reload limit reached, window hidden until Show');
  reloadOnShow = true;
  win.hide();
  rebuildTrayMenu();
}

function onRenderGone(_e, details) {
  if (details.reason === 'clean-exit') return;
  log.error('render-process-gone', details.reason, details.exitCode);
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  reloadTimes = reloadTimes.filter(t => now - t < MINUTE_MS);
  if (reloadTimes.length >= MAX_RELOADS_PER_MINUTE) return stopReloads();
  reloadTimes.push(now);
  win.webContents.reload();
}

/* Moves the window back inside the nearest display's work area only if its top-left is on no display. A window across two monitors stays. */
function keepOnScreen() {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  if (isOnSomeDisplay(b.x, b.y)) return;
  const next = clampToWorkArea(b);
  win.setPosition(next.x, next.y);
  rememberPosition();
}

/* The first show. A window that stopReloads hid stays hidden until the tray Show. */
let shown = false;
function showOnce() {
  if (shown || !win || win.isDestroyed()) return;
  shown = true;
  if (reloadOnShow) return;
  win.showInactive();
  rebuildTrayMenu();
}

/* Saves the current position as the user anchor. Resizes start from the anchor. */
function rememberPosition() {
  const b = win.getBounds();
  anchor = { x: b.x, y: b.y };
  ui.x = b.x;
  ui.y = b.y;
  savePrefs();
}

/* At 125 % or 150 % display scale, getBounds can differ from the setBounds value by 1 px. */
function isOwnMove(b) {
  if (!lastOwnPos) return false;
  return Math.abs(b.x - lastOwnPos.x) <= OWN_MOVE_TOLERANCE_PX && Math.abs(b.y - lastOwnPos.y) <= OWN_MOVE_TOLERANCE_PX;
}

/* Only a user drag moves the anchor: the first move to the position our own setBounds set is ignored. */
function onMoved() {
  if (!isOwnMove(win.getBounds())) return rememberPosition();
  lastOwnPos = null;
}

/* Keeps the top-left anchor; if the window overflows right or bottom, shifts it left or up. */
function clampToWorkArea(bounds) {
  const a = screen.getDisplayMatching(bounds).workArea;
  const x = Math.max(a.x, Math.min(bounds.x, a.x + a.width - bounds.width));
  const y = Math.max(a.y, Math.min(bounds.y, a.y + a.height - bounds.height));
  return { x, y, width: bounds.width, height: bounds.height };
}

function resizeTo(w, h) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  if (b.width === width && b.height === height) return;
  const next = clampToWorkArea({ x: anchor.x, y: anchor.y, width, height });
  lastOwnPos = { x: next.x, y: next.y };
  win.setBounds(next);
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
  return { pinned: ui.pinned, clickThrough: ui.clickThrough, level: ui.level, version: app.getVersion(), hotkeyOk };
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
  else showWindow();
  rebuildTrayMenu();
}

function showWindow() {
  win.showInactive();
  rebuildTrayMenu();
  if (!reloadOnShow) return;
  reloadOnShow = false;
  win.webContents.reload();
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
    { label: 'Start with Windows', type: 'checkbox', checked: isStartWithWindows(), click: toggleStartWithWindows, visible: !DEMO },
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

function isFromApp(e) {
  return !!e.senderFrame && isAppUrl(e.senderFrame.url);
}

function logDropped(channel, e) {
  log.warn('ipc dropped', channel, e.senderFrame ? e.senderFrame.url : 'no frame');
}

/* ipcMain.on listener: drops messages from any frame that is not the app's own index.html. */
function onFromApp(channel, fn) {
  return (e, arg) => {
    if (!isFromApp(e)) return logDropped(channel, e);
    fn(arg);
  };
}

/* ipcMain.handle listener: a sender that is not the app's own index.html gets a rejected promise. */
function handleFromApp(channel, fn) {
  return (e, arg) => {
    if (isFromApp(e)) return fn(arg);
    logDropped(channel, e);
    throw new Error('sender not allowed');
  };
}

function isValidSize(n) {
  return Number.isFinite(n) && n >= MIN_SIZE && n <= MAX_SIZE;
}

function onResize(size) {
  if (!size || !isValidSize(size.width) || !isValidSize(size.height)) return;
  resizeTo(size.width, size.height);
}

function registerIpc() {
  ipcMain.handle('get-ui', handleFromApp('get-ui', () => uiPayload()));
  ipcMain.on('resize', onFromApp('resize', onResize));
  ipcMain.on('set-pinned', onFromApp('set-pinned', on => setUi({ pinned: !!on })));
  ipcMain.on('set-click-through', onFromApp('set-click-through', on => setUi({ clickThrough: !!on })));
  ipcMain.on('set-level', onFromApp('set-level', level => setUi({ level: level === 0 ? 0 : 1 })));
}

function registerHotkey() {
  hotkeyOk = globalShortcut.register(HOTKEY, () => setUi({ clickThrough: !ui.clickThrough }));
  if (!hotkeyOk) log.error('could not register hotkey ' + HOTKEY);
}

/* A broken app must not keep the single-instance lock: tell the user once and quit. */
function onFatalError(err) {
  log.error('uncaughtException', err);
  if (fatalShown) return;
  fatalShown = true;
  try { dialog.showErrorBox('VClaude', 'VClaude stopped after an error.\n\n' + (err && err.stack || err)); } catch {}
  app.exit(1);
}

function registerErrorLogging() {
  process.on('uncaughtException', onFatalError);
  process.on('unhandledRejection', reason => log.error('unhandledRejection', reason));
}

function registerDisplayEvents() {
  screen.on('display-removed', keepOnScreen);
  screen.on('display-metrics-changed', keepOnScreen);
}

/* Demo mode only pushes the fake snapshot: no folders, no watchers, no PID query. */
function startSnapshotLoop() {
  if (DEMO) {
    setInterval(() => runGuarded(pushSnapshot), DEMO_TICK_MS);
    return;
  }
  createFolders();
  WATCH_DIRS.forEach(watchFolder);
  setInterval(() => runGuarded(pollTick), POLL_MS);
}

/* ---------- start ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win && !win.isDestroyed()) showWindow(); });
  registerErrorLogging();
  app.whenReady().then(() => {
    log.info('start', app.getVersion());
    Menu.setApplicationMenu(null);
    loadPrefs();
    registerIpc();
    createWindow();
    createTray();
    registerHotkey();
    registerDisplayEvents();
    startSnapshotLoop();
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => app.quit());
}
