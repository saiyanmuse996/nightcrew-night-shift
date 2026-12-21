// One NightCrew pass: Scout -> Fixer -> Verifier, three Omega agents over a
// deterministic core. Every step checkpoints to disk before the next starts,
// so kill -9 mid-pass and rerun with the same --run-id resumes without
// redoing finished steps (pull-the-plug).
//
//   node src/pass.mjs [--target <dir>] [--run-id <id>] [--no-llm]
//
// Env: NIGHT_MODEL (default DeepSeek-V4-Flash), NIGHTCREW_USE_TIRION=1 lets
// Fixer hand unfixable findings to headless Tirion, SONAR_TOKEN +
// SONAR_PROJECT_KEY makes Scout also pull SonarQube Cloud open issues.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { scout, applyFix, snapshot, restore, morningReport } from "./lib.mjs";

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const root = resolve(import.meta.dirname, "..");
const target = resolve(arg("--target", join(root, "sample-service")));
const runId = arg("--run-id", `pass-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const runDir = join(root, "runs", runId);
mkdirSync(runDir, { recursive: true });
const ckptPath = join(runDir, "checkpoint.json");
const logPath = join(runDir, "pass.jsonl");
const startedAt = new Date().toISOString();

let ckpt = existsSync(ckptPath) ? JSON.parse(readFileSync(ckptPath, "utf8")) : { runId, startedAt, done: {} };
const save = () => writeFileSync(ckptPath, JSON.stringify(ckpt, null, 2));
function log(event, data = {}) {
  const row = { ts: new Date().toISOString(), runId, event, ...data };
  appendFileSync(logPath, JSON.stringify(row) + "\n");
  console.log(`${row.ts} [${runId}] ${event} ${JSON.stringify(data)}`);
}

// --- Omega agent helper: retry with backoff on 429, degrade to null ---------
let model = null, runAgent = null;
if (!args.includes("--no-llm") && process.env.NIGHTCREW_NO_LLM !== "1") {
  try {
    const keyPath = join(homedir(), ".config/amd-tokenfactory/api-key");
    if (existsSync(keyPath)) {
      ({ runAgent } = await import("@future-agi/omega-core"));
      const { chatCompletionsModel } = await import("@future-agi/omega-core");
      model = chatCompletionsModel({
        id: "amd-free",
        baseUrl: "https://developer.amd.com.cn/radeon/api/v1",
        model: process.env.NIGHT_MODEL || "DeepSeek-V4-Flash",
        apiKey: readFileSync(keyPath, "utf8").trim(),
      });
    }
  } catch (e) { log("llm_unavailable", { error: String(e).slice(0, 200) }); }
}
async function askAgent(id, name, instructions, prompt) {
  if (!model) return null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await runAgent({ id, name, model: model.id, instructions }, prompt, { providers: [model] });
      log("agent_done", { agent: id, attempt, chars: r.content.length });
      return r.content.trim();
    } catch (e) {
      const msg = String(e);
      const wait = msg.includes("429") ? 15000 * attempt : 3000 * attempt;
      log("agent_retry", { agent: id, attempt, waitMs: wait, error: msg.slice(0, 160) });
      if (attempt < 3) await new Promise((r) => setTimeout(r, wait));
    }
  }
  log("agent_gave_up", { agent: id });
  return null; // deterministic core carries on without the model
}

// --- SonarQube Cloud (optional, once the public repo is connected) ----------
async function sonarIssues() {
  const token = process.env.SONAR_TOKEN, project = process.env.SONAR_PROJECT_KEY;
  if (!token || !project) return { issues: [], note: "SonarQube not connected yet (SONAR_TOKEN/SONAR_PROJECT_KEY unset); local Sonar-style checks only" };
  try {
    const res = await fetch(`https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(project)}&resolved=false&ps=50`,
      { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return { issues: [], note: `SonarQube API HTTP ${res.status}` };
    const body = await res.json();
    return { issues: (body.issues || []).map((i) => ({ key: i.key, rule: i.rule, severity: i.severity, message: i.message, component: i.component })), note: `SonarQube Cloud: ${body.total} open issues` };
  } catch (e) { return { issues: [], note: `SonarQube fetch failed: ${String(e).slice(0, 120)}` }; }
}

log("pass_started", { target, resumed: Object.keys(ckpt.done) });

// STEP 1 — Scout (deterministic checks first, LLM only classifies) ----------
if (!ckpt.done.scout) {
  const findings = scout(target);
  const sonar = await sonarIssues();
  const brief = findings.length
    ? await askAgent("scout", "Scout",
        "You are Scout, the triage agent of an unattended night-shift crew. Given deterministic findings, reply with at most 4 short sentences: what matters most tonight and why. Never invent findings.",
        `Findings (security first):\n${findings.map((f) => `- [${f.severity}] ${f.kind}: ${f.title}`).join("\n")}\nSonarQube: ${sonar.note}`)
    : null; // clean pass = heartbeat only, no model call, saves free quota
  ckpt.done.scout = { findings, sonar, brief };
  save();
  log("scout_done", { findings: findings.length, sonarIssues: sonar.issues.length, llmBrief: Boolean(brief) });
} else log("scout_skipped_checkpoint", { findings: ckpt.done.scout.findings.length });

if (process.env.PAUSE_FOR_DRILL === "1" && !ckpt.done.fix) {
  log("drill_pause", { hint: "kill me now, rerun same --run-id without PAUSE_FOR_DRILL" });
  await new Promise((r) => setTimeout(r, 60000));
}

// STEP 2 — Fixer (one finding at a time, snapshot first for rollback) -------
if (!ckpt.done.fix) {
  const { findings } = ckpt.done.scout;
  snapshot(target, join(runDir, "snapshot"));
  const fixed = [], skipped = [];
  // Line edits must go bottom-up per file so earlier line numbers stay valid.
  const ordered = [...findings].sort((a, b) =>
    String(a.fix?.file || "").localeCompare(String(b.fix?.file || "")) || (b.fix?.line || 0) - (a.fix?.line || 0));
  for (const f of ordered) {
    if (f.fix && applyFix(target, f)) { fixed.push(f); log("fix_applied", { id: f.id, kind: f.kind }); }
    else if (!f.fix && process.env.NIGHTCREW_USE_TIRION === "1") {
      const tirion = join(homedir(), ".local/bin/tirion");
      const r = spawnSync(tirion, ["--prompt", `In ${target}, fix this issue with the smallest safe change and keep tests green: ${f.title}`],
        { timeout: 240000, encoding: "utf8", env: { ...process.env, TIRION_BUILD_PROVIDER_PROFILE: "openai_compatible" } });
      if (r.status === 0) { fixed.push(f); log("fix_applied_tirion", { id: f.id }); }
      else { skipped.push({ finding: f, why: `Tirion headless failed (exit ${r.status})` }); log("fix_tirion_failed", { id: f.id, status: r.status }); }
    } else skipped.push({ finding: f, why: f.fix ? "fix did not apply (already changed?)" : "needs refactor; left for Tirion/human" });
  }
  const brief = fixed.length || skipped.length
    ? await askAgent("fixer", "Fixer",
        "You are Fixer on an unattended night-shift crew. Summarize in at most 3 short sentences what was fixed and what was left, honestly. Never claim a fix that is not listed.",
        `Fixed:\n${fixed.map((f) => `- ${f.title}`).join("\n") || "- none"}\nLeft open:\n${skipped.map((s) => `- ${s.finding.title} (${s.why})`).join("\n") || "- none"}`)
    : null;
  ckpt.done.fix = { fixed, skipped, brief };
  save();
  log("fix_done", { fixed: fixed.length, skipped: skipped.length });
} else log("fix_skipped_checkpoint", { fixed: ckpt.done.fix.fixed.length });

// STEP 3 — Verifier (tests + re-scout; gate decides keep vs rollback) -------
if (!ckpt.done.verify) {
  const { readdirSync } = await import("node:fs");
  const testFiles = existsSync(join(target, "test")) ? readdirSync(join(target, "test")).filter((f) => /\.test\.(js|mjs)$/.test(f)).map((f) => join("test", f)) : [];
  const test = spawnSync("node", ["--test", ...testFiles], { cwd: target, encoding: "utf8", timeout: 120000 });
  const testsPass = test.status === 0;
  writeFileSync(join(runDir, "test-output.txt"), `${test.stdout || ""}\n${test.stderr || ""}`);
  const remaining = scout(target);
  const blockers = remaining.filter((f) => f.severity === "critical" || f.severity === "high");
  const pass = testsPass && blockers.length === 0;
  let rolledBack = false;
  if (!testsPass && ckpt.done.fix.fixed.length) {
    restore(target, join(runDir, "snapshot"));
    rolledBack = true;
    log("rollback", { reason: "tests failed after fixes" });
  }
  const gate = { pass, reason: pass
    ? `tests green, no high/critical findings remain (${remaining.length} lower-severity open)`
    : [!testsPass && "tests failed", blockers.length && `${blockers.length} high/critical findings remain`].filter(Boolean).join("; ") };
  const brief = await askAgent("verifier", "Verifier",
    "You are Verifier on an unattended night-shift crew. In at most 3 short sentences give the gate verdict and what a human should look at in the morning. Be honest about failures.",
    `Gate: ${gate.pass ? "PASS" : "FAIL"} (${gate.reason}). Tests: ${testsPass ? "green" : "FAILED"}. Rolled back: ${rolledBack}. Remaining findings:\n${remaining.map((f) => `- [${f.severity}] ${f.title}`).join("\n") || "- none"}`);
  ckpt.done.verify = { testsPass, remaining, gate, rolledBack, brief };
  save();
  log("verify_done", { gate: gate.pass ? "PASS" : "FAIL", testsPass, remaining: remaining.length, rolledBack });
} else log("verify_skipped_checkpoint", { gate: ckpt.done.verify.gate.pass ? "PASS" : "FAIL" });

// STEP 4 — Morning report -----------------------------------------------------
if (!ckpt.done.report) {
  const notes = [ckpt.done.scout.sonar.note];
  for (const [who, brief] of [["Scout", ckpt.done.scout.brief], ["Fixer", ckpt.done.fix.brief], ["Verifier", ckpt.done.verify.brief]])
    if (brief) notes.push(`**${who}:** ${brief}`);
  if (!model) notes.push("LLM briefs skipped (no model/key or --no-llm); deterministic core ran alone.");
  const report = morningReport({
    runId, startedAt: ckpt.startedAt,
    findings: ckpt.done.scout.findings,
    fixed: ckpt.done.fix.fixed,
    skipped: ckpt.done.fix.skipped,
    gate: ckpt.done.verify.gate,
    notes,
  });
  writeFileSync(join(runDir, "morning-report.md"), report);
  writeFileSync(join(root, "runs", "morning-report.md"), report);
  ckpt.done.report = { path: join(runDir, "morning-report.md") };
  save();
  log("report_done", { path: ckpt.done.report.path });
} else log("report_skipped_checkpoint", {});

log("pass_finished", { gate: ckpt.done.verify.gate.pass ? "PASS" : "FAIL" });
process.exit(ckpt.done.verify.gate.pass ? 0 : 2);
