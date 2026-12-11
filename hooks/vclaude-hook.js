// Claude Code hook: write the session state for the VClaude overlay.
// Always exit 0, never print to stdout, swallow every error.
const STARTED_AT = Date.now();
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = path.join(os.homedir(), '.claude', 'vclaude', 'state');
const RENAME_DEADLINE_MS = 60;
const RENAME_WAIT_MS = 15;
const LOCK_DEADLINE_MS = 100;
const LOCK_WAIT_MS = 5;
const LOCK_STALE_MS = 2000;
const FUTURE_LIMIT_MS = 5000;
const AGENT_DONE_KEEP_MS = 60 * 1000;
const AGENT_IDLE_KEEP_MS = 30 * 60 * 1000;
const AGENT_MAX = 20;
const WAIT_TOOLS = ['AskUserQuestion', 'ExitPlanMode'];
const POST_TOOL_EVENTS = ['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'];
const COUNT_RESET_EVENTS = ['UserPromptSubmit', 'Stop', 'StopFailure', 'PostToolBatch'];

function stateFor(event, payload) {
  switch (event) {
    case 'SessionStart': return payload.source === 'compact' ? null : 'idle';
    case 'UserPromptSubmit': return 'thinking';
    case 'PreToolUse': return WAIT_TOOLS.includes(payload.tool_name) ? 'waiting' : 'tool';
    case 'PostToolUse': return 'thinking';
    case 'PostToolUseFailure': return 'thinking';
    case 'PermissionDenied': return 'thinking';
    case 'PostToolBatch': return 'thinking';
    case 'PermissionRequest': return 'waiting';
    case 'Notification': return payload.notification_type === 'permission_prompt' ? 'waiting' : null;
    case 'Stop': return 'idle';
    case 'StopFailure': return 'error';
    case 'SessionEnd': return 'done';
    default: return null;
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/* On Windows a reader with the file open makes rename fail with EPERM/EBUSY: retry a few times. */
function renameWithRetry(from, to) {
  const deadline = Date.now() + RENAME_DEADLINE_MS;
  while (Date.now() < deadline) {
    try { fs.renameSync(from, to); return; } catch { sleepSync(RENAME_WAIT_MS); }
  }
  fs.renameSync(from, to);
}

function writeAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  try { renameWithRetry(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} }
}

function countDelta(event) {
  if (event === 'PreToolUse') return 1;
  if (POST_TOOL_EVENTS.includes(event)) return -1;
  return 0;
}

/* A stored time more than 5 s ahead comes from a clock that jumped back: ignore it, or no event can pass it. */
function trustedTime(time, now) {
  const value = time || 0;
  return value > now + FUTURE_LIMIT_MS ? 0 : value;
}

/* Open tools count. Events older than the last reset do not change it. */
function nextOpenTools(old, event, now) {
  if (COUNT_RESET_EVENTS.includes(event)) return 0;
  const count = old.openTools || 0;
  if (now < trustedTime(old.countResetAt, now)) return count;
  return Math.max(0, count + countDelta(event));
}

/* A late permission Notification is valid only while a tool is still open. */
function isStaleWaiting(event, openTools) {
  return event === 'Notification' && openTools === 0;
}

/* After a tool ends, keep the current state while other tools are still open. */
function keepsState(event, openTools) {
  return POST_TOOL_EVENTS.includes(event) && openTools > 0;
}

function applyState(next, old, payload, state, now) {
  if (payload.tool_name) next.tool = payload.tool_name;
  if (state !== 'tool' && state !== 'waiting') next.tool = null;
  if (old.state !== state || !old.since) next.since = now;
  next.state = state;
  next.event = payload.hook_event_name;
  next.updatedAt = Math.max(now, trustedTime(old.updatedAt, now));
}

/* An older PreToolUse still started a tool: show it over 'thinking', but not over a newer tool or a wait. */
function isLatePreToolUseShown(event, old, now) {
  if (event !== 'PreToolUse') return false;
  if (now < trustedTime(old.countResetAt, now)) return false;
  return old.state === 'thinking';
}

function isOutOfOrder(event, old, now) {
  if (now >= trustedTime(old.updatedAt, now)) return false;
  return !isLatePreToolUseShown(event, old, now);
}

function merge(old, payload, state, now) {
  const event = payload.hook_event_name;
  const next = Object.assign({}, old);
  next.session_id = payload.session_id;
  if (payload.cwd) next.cwd = payload.cwd;
  if (payload.transcript_path) next.transcript_path = payload.transcript_path;
  next.openTools = nextOpenTools(old, event, now);
  if (COUNT_RESET_EVENTS.includes(event)) next.countResetAt = Math.max(trustedTime(old.countResetAt, now), now);
  if (isOutOfOrder(event, old, now)) return next;
  if (isStaleWaiting(event, next.openTools)) return next;
  if (keepsState(event, next.openTools)) return next;
  applyState(next, old, payload, state, now);
  return next;
}

function agentStateFor(event, payload) {
  if (event === 'SubagentStart') return 'thinking';
  if (event === 'SubagentStop') return 'done';
  return stateFor(event, payload);
}

function isAgentKept(agent, now) {
  if (agent.state === 'done') return now - (agent.doneAt || 0) <= AGENT_DONE_KEEP_MS;
  return now - (agent.updatedAt || 0) <= AGENT_IDLE_KEEP_MS;
}

/* Drop old agents, then keep the newest AGENT_MAX by updatedAt. */
function pruneAgents(agents, now) {
  const kept = Object.entries(agents).filter(([, agent]) => isAgentKept(agent, now));
  kept.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(kept.slice(0, AGENT_MAX));
}

/* A late permission Notification is valid only while the agent still runs a tool. */
function isStaleAgentWaiting(event, prev) {
  return event === 'Notification' && prev.state !== 'tool';
}

/* Events inside a subagent carry the parent session_id: store them under agents, not on the parent row. */
function mergeAgent(old, payload, now) {
  const event = payload.hook_event_name;
  const state = agentStateFor(event, payload);
  if (!state) return null;
  const agents = Object.assign({}, old.agents);
  const prev = agents[payload.agent_id] || {};
  if (isOutOfOrder(event, prev, now)) return null;
  if (prev.state === 'done' && event !== 'SubagentStart') return null;
  if (isStaleAgentWaiting(event, prev)) return null;
  const agent = Object.assign({}, prev);
  agent.type = payload.agent_type || prev.type || null;
  agent.tool = state === 'tool' || state === 'waiting' ? payload.tool_name || prev.tool || null : null;
  if (prev.state !== state || !prev.since) agent.since = now;
  agent.state = state;
  agent.updatedAt = Math.max(now, trustedTime(prev.updatedAt, now));
  if (state === 'done') agent.doneAt = now;
  agents[payload.agent_id] = agent;
  return Object.assign({}, old, { session_id: payload.session_id, agents: pruneAgents(agents, now) });
}

function nextData(old, payload, now) {
  if (payload.agent_id) return mergeAgent(old, payload, now);
  const state = stateFor(payload.hook_event_name, payload);
  if (!state) return null;
  return merge(old, payload, state, now);
}

function removeStaleLock(lock) {
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
  } catch {}
}

/* Parallel hooks for one session read and write the same file: a lock file keeps the counts right. */
function acquireLock(lock) {
  removeStaleLock(lock);
  const deadline = Date.now() + LOCK_DEADLINE_MS;
  while (Date.now() < deadline) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); return true; } catch { sleepSync(LOCK_WAIT_MS); }
  }
  return false;
}

function update(file, payload) {
  const data = nextData(readJson(file), payload, STARTED_AT);
  if (!data) return;
  writeAtomic(file, data);
}

function handle(raw) {
  const payload = JSON.parse(raw);
  const id = payload.session_id;
  if (!id || !/^[\w-]+$/.test(id)) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = path.join(STATE_DIR, id + '.json');
  const lock = file + '.lock';
  const locked = acquireLock(lock);
  try { update(file, payload); } finally { if (locked) try { fs.unlinkSync(lock); } catch {} }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  try { handle(input); } catch {}
  process.exit(0);
});
process.stdin.on('error', () => process.exit(0));
setTimeout(() => process.exit(0), 2000).unref();
