// 6-hour unattended launcher: one pass every 15 minutes, timestamped jsonl,
// resumable. State lives in runs/launcher-state.json — if the machine or this
// process dies, rerunning the same command picks up the remaining time
// instead of starting a fresh 6 hours.
//
//   node src/launcher.mjs [--hours 6] [--interval-min 15] [--target <dir>]
//
// A pass that hits model 429s already backs off internally (pass.mjs); the
// launcher additionally stretches the gap after a failed pass so a rate-limit
// wall is never hammered.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const root = resolve(import.meta.dirname, "..");
const hours = Number(arg("--hours", "6"));
const intervalMs = Number(arg("--interval-min", "15")) * 60000;
const target = arg("--target", join(root, "sample-service"));
const runsDir = join(root, "runs");
mkdirSync(runsDir, { recursive: true });
const statePath = join(runsDir, "launcher-state.json");
const logPath = join(runsDir, "launcher.jsonl");

let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
if (!state || state.finishedAt) {
  state = { startedAt: new Date().toISOString(), hours, intervalMin: intervalMs / 60000, passes: [] };
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}
const deadline = new Date(state.startedAt).getTime() + hours * 3600000;
function log(event, data = {}) {
  const row = { ts: new Date().toISOString(), event, ...data };
  appendFileSync(logPath, JSON.stringify(row) + "\n");
  console.log(`${row.ts} [launcher] ${event} ${JSON.stringify(data)}`);
}
log("launcher_started", { startedAt: state.startedAt, deadline: new Date(deadline).toISOString(), passesDone: state.passes.length, target });

let consecutiveFailures = 0;
while (Date.now() < deadline) {
  const n = state.passes.length + 1;
  const runId = `night-${state.startedAt.slice(0, 10)}-pass${String(n).padStart(2, "0")}`;
  const t0 = Date.now();
  const code = await new Promise((res) => {
    const child = spawn("node", [join(root, "src/pass.mjs"), "--target", target, "--run-id", runId],
      { stdio: "inherit", env: process.env });
    child.on("close", res);
    child.on("error", () => res(1));
  });
  state.passes.push({ runId, startedAt: new Date(t0).toISOString(), endedAt: new Date().toISOString(), exitCode: code });
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  log("pass_done", { runId, exitCode: code, passesDone: state.passes.length });
  consecutiveFailures = code === 0 ? 0 : consecutiveFailures + 1;

  const remaining = deadline - Date.now();
  if (remaining <= 0) break;
  // Normal cadence, stretched after failures (429 wall / broken target).
  const gap = Math.min(remaining, intervalMs * (consecutiveFailures ? Math.min(4, 2 ** consecutiveFailures) : 1));
  log("sleeping", { gapMin: Math.round(gap / 6000) / 10, consecutiveFailures });
  await new Promise((r) => setTimeout(r, gap));
}
state.finishedAt = new Date().toISOString();
writeFileSync(statePath, JSON.stringify(state, null, 2));
log("launcher_finished", { passes: state.passes.length, startedAt: state.startedAt, finishedAt: state.finishedAt });
