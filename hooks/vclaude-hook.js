// Claude Code hook: write the session state for the VClaude overlay.
// Always exit 0, never print to stdout, swallow every error.
const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = path.join(os.homedir(), '.claude', 'vclaude', 'state');

function stateFor(event, payload) {
  switch (event) {
    case 'SessionStart': return 'idle';
    case 'UserPromptSubmit': return 'thinking';
    case 'PreToolUse': return 'tool';
    case 'PostToolUse': return 'thinking';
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

function writeAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} }
}

function merge(old, payload, state, now) {
  const next = Object.assign({}, old);
  next.session_id = payload.session_id;
  if (payload.cwd) next.cwd = payload.cwd;
  if (payload.transcript_path) next.transcript_path = payload.transcript_path;
  if (payload.tool_name) next.tool = payload.tool_name;
  if (state !== 'tool' && state !== 'waiting') next.tool = null;
  if (old.state !== state || !old.since) next.since = now;
  next.state = state;
  next.event = payload.hook_event_name;
  next.updatedAt = now;
  return next;
}

function handle(raw) {
  const payload = JSON.parse(raw);
  const id = payload.session_id;
  if (!id || !/^[\w-]+$/.test(id)) return;
  const state = stateFor(payload.hook_event_name, payload);
  if (!state) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = path.join(STATE_DIR, id + '.json');
  writeAtomic(file, merge(readJson(file), payload, state, Date.now()));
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
