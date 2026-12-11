/* Fake, neutral sessions for `--demo`. The snapshot has the same shape as buildSnapshot in main.js. */

const STEP_MS = 4000;
const MINUTE_MS = 60e3;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const SIZE_1M = 1000000;
const SIZE_200K = 200000;

const startedAt = Date.now();
const fiveHourResetsAt = startedAt + 2 * HOUR_MS + 10 * MINUTE_MS;
const sevenDayResetsAt = startedAt + 3 * DAY_MS;

const ACME_TOOLS = ['mcp__github__create_pull_request', 'mcp__github__create_pull_request', 'Read', 'Edit', 'Bash', 'Grep'];
const EXPLORE_TOOLS = ['Grep', 'Read', 'Glob', 'Read'];
const DOCS_PHASES = [
  { state: 'waiting', tool: 'Bash' },
  { state: 'waiting', tool: 'Bash' },
  { state: 'waiting', tool: 'Bash' },
  { state: 'tool', tool: 'Bash' },
  { state: 'tool', tool: 'Edit' },
  { state: 'thinking', tool: null }
];
const AGENT_CYCLE_STEPS = 6;
const PIXEL_CYCLE_STEPS = 60;

function stepOf(now) {
  return Math.max(0, Math.floor((now - startedAt) / STEP_MS));
}

function stepStart(step) {
  return startedAt + step * STEP_MS;
}

/* Start of the run of steps that share the same value: timers keep running across them. */
function runStart(step, period) {
  return stepStart(step - (step % period));
}

function context(tokens, size) {
  return { pct: tokens / size * 100, tokens, size };
}

function limit(pct, resetsAt) {
  return { used_percentage: pct, resets_at: Math.floor(resetsAt / 1000) };
}

function agent(id, type, state, tool, since, extra) {
  return Object.assign({ id, type, state, tool, since, updatedAt: since }, extra);
}

/* Explore runs a tool. On the last step of each cycle it is done, and the next cycle starts a new Explore. */
function exploreAgent(step, now) {
  const cycle = Math.floor(step / AGENT_CYCLE_STEPS);
  const inCycle = step % AGENT_CYCLE_STEPS;
  const id = 'demo-explore-' + cycle;
  const since = stepStart(step - inCycle) - 20e3;
  if (inCycle === AGENT_CYCLE_STEPS - 1) return agent(id, 'Explore', 'done', null, since, { updatedAt: now - 1500, doneAt: now - 1500 });
  return agent(id, 'Explore', 'tool', EXPLORE_TOOLS[inCycle % EXPLORE_TOOLS.length], stepStart(step), { updatedAt: now - 500 });
}

function acmeApi(step, now) {
  const tool = ACME_TOOLS[step % ACME_TOOLS.length];
  const tokens = 380000 + step * 600;
  return {
    id: 'demo-acme-api',
    name: 'acme-api',
    state: 'tool',
    tool,
    since: stepStart(step) - 3e3,
    context: context(tokens, SIZE_1M),
    agents: [
      exploreAgent(step, now),
      agent('demo-general', 'general-purpose', 'thinking', null, startedAt - 95e3, { updatedAt: now - 2000 })
    ]
  };
}

function docsSite(step) {
  const phase = DOCS_PHASES[step % DOCS_PHASES.length];
  const since = phase.state === 'waiting' ? runStart(step, DOCS_PHASES.length) - 18e3 : stepStart(step);
  return {
    id: 'demo-docs-site',
    name: 'docs-site',
    state: phase.state,
    tool: phase.tool,
    since,
    context: context(44000 + step * 150, SIZE_200K),
    agents: []
  };
}

/* Tokens grow from 71 % towards the 83 % compact mark, then the cycle starts again. */
function pixelGarden(step, now) {
  const inCycle = step % PIXEL_CYCLE_STEPS;
  return {
    id: 'demo-pixel-garden',
    name: 'pixel-garden',
    state: 'thinking',
    tool: null,
    since: runStart(step, PIXEL_CYCLE_STEPS) - 47e3,
    context: context(142000 + inCycle * 300, SIZE_200K),
    agents: [agent('demo-pixel-plan', 'Plan', 'done', null, now - 70e3, { updatedAt: now - 2500, doneAt: now - 2500 })]
  };
}

function settled(id, name, state, since, tokens, size) {
  return { id, name, state, tool: null, since, context: context(tokens, size), agents: [] };
}

function demoSnapshot(now) {
  const step = stepOf(now);
  const sessions = [
    acmeApi(step, now),
    docsSite(step),
    pixelGarden(step, now),
    settled('demo-data-pipeline', 'data-pipeline', 'idle', startedAt - 12 * MINUTE_MS, 61000, SIZE_200K),
    settled('demo-mobile-app', 'mobile-app', 'done', startedAt - 4 * MINUTE_MS, 98000, SIZE_200K)
  ];
  const limits = {
    fiveHour: limit(42 + Math.min(step * 0.05, 6), fiveHourResetsAt),
    sevenDay: limit(61 + Math.min(step * 0.01, 3), sevenDayResetsAt)
  };
  return { sessions, limits, at: now };
}

module.exports = { demoSnapshot };
