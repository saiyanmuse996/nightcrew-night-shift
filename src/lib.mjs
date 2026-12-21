// NightCrew core: deterministic checks + safe fixes + morning report.
// No LLM in here. Agents (pass.mjs) only classify/summarize what this finds,
// so a dead model or a 429 never stops the night shift.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, cpSync, rmSync, mkdirSync } from "node:fs";
import { join, relative } from "node:path";

// Minimum acceptable versions. Anything below is a finding; `vuln` marks a
// version with a known advisory (lodash <4.17.21: CVE-2021-23337 command
// injection via template; express <4.19.2: CVE-2024-29041 open redirect).
export const DEP_FLOORS = {
  lodash: { floor: "4.17.21", vulnBelow: "4.17.21" },
  express: { floor: "4.19.2", vulnBelow: "4.19.2" },
};

export const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

export function findingId(parts) {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 12);
}

export function cmpVersion(a, b) {
  const pa = a.replace(/^[^\d]*/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^[^\d]*/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function walkJs(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkJs(p, base, out);
    else if (/\.(js|mjs)$/.test(name)) out.push(relative(base, p));
  }
  return out;
}

// Scout's deterministic pass over a target repo. Returns findings sorted
// security-first, each with a stable ID (same issue => same ID every pass).
export function scout(targetDir) {
  const findings = [];
  const pkgPath = join(targetDir, "package.json");
  const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")) : {};

  for (const [name, range] of Object.entries(pkg.dependencies || {})) {
    const rule = DEP_FLOORS[name];
    if (!rule) continue;
    const installed = String(range).replace(/^[^\d]*/, "");
    if (cmpVersion(installed, rule.floor) < 0) {
      const vuln = cmpVersion(installed, rule.vulnBelow) < 0;
      findings.push({
        id: findingId(["dep", name, installed]),
        kind: vuln ? "vulnerable-dependency" : "outdated-dependency",
        severity: vuln ? "high" : "medium",
        title: `${name}@${installed} is below safe floor ${rule.floor}`,
        file: "package.json",
        fix: { type: "bump-dep", name, from: installed, to: rule.floor },
      });
    }
  }

  // README scripts vs package.json scripts (docs drift).
  const readmePath = join(targetDir, "README.md");
  if (existsSync(readmePath)) {
    const readme = readFileSync(readmePath, "utf8");
    const mentioned = [...readme.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
    for (const script of new Set(mentioned)) {
      if (!(pkg.scripts || {})[script]) {
        const near = Object.keys(pkg.scripts || {}).find((s) => s.startsWith(script + ":") || script.startsWith(s + ":"));
        findings.push({
          id: findingId(["readme-script", script]),
          kind: "docs-drift",
          severity: "low",
          title: `README tells users to run "npm run ${script}" but package.json has no such script`,
          file: "README.md",
          fix: near ? { type: "readme-script", from: script, to: near } : null,
        });
      }
    }
  }

  // Sonar-style code smells (the same classes SonarQube flags; when the repo
  // is connected to SonarQube Cloud, Scout also pulls its open issues — see
  // sonarIssues() in pass.mjs — and merges them into this queue).
  for (const rel of walkJs(join(targetDir, "src"), targetDir)) {
    const src = readFileSync(join(targetDir, rel), "utf8");
    const lines = src.split("\n");
    lines.forEach((line, i) => {
      if (/^\s*var\s+/.test(line))
        findings.push(smell(rel, i + 1, "var-declaration", "low", "`var` declaration (Sonar S3504: use let/const)", { type: "replace-line", file: rel, line: i + 1, pattern: "^\\s*var\\s+", replacement: "const " }, line));
      if (/[^=!<>]==[^=]/.test(line) && !line.includes("==="))
        findings.push(smell(rel, i + 1, "loose-equality", "medium", "loose `==` comparison (Sonar S1440)", { type: "replace-in-line", file: rel, line: i + 1, from: "==", to: "===" }, line));
      if (/console\.log\(/.test(line) && !rel.includes("test"))
        findings.push(smell(rel, i + 1, "console-log", "low", "console.log in production code (Sonar S2228)", { type: "remove-line", file: rel, line: i + 1 }, line));
      const unused = line.match(/^\s*const\s+(\w+)\s*=/);
      if (unused && (src.match(new RegExp(`\\b${unused[1]}\\b`, "g")) || []).length === 1)
        findings.push(smell(rel, i + 1, "unused-variable", "low", `unused variable ${unused[1]} (Sonar S1481)`, { type: "remove-line", file: rel, line: i + 1 }, line));
    });
    // Duplicated function bodies.
    const fns = [...src.matchAll(/export function (\w+)\([^)]*\) \{([\s\S]*?)\n\}/g)];
    for (let a = 0; a < fns.length; a++)
      for (let b = a + 1; b < fns.length; b++)
        if (fns[a][2].trim() === fns[b][2].trim() && fns[a][2].trim().length > 40)
          findings.push({
            id: findingId(["dup", rel, fns[a][1], fns[b][1]]),
            kind: "duplicated-code",
            severity: "medium",
            title: `${fns[a][1]} and ${fns[b][1]} have identical bodies (Sonar duplicated blocks)`,
            file: rel,
            fix: null, // needs a human/Tirion refactor, not a blind edit
          });
  }

  findings.sort((x, y) => SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity] || x.id.localeCompare(y.id));
  return findings;
}

function smell(file, line, kind, severity, title, fix, expect) {
  if (expect) fix.expect = expect;
  return { id: findingId([kind, file, String(line), title]), kind, severity, title: `${title} at ${file}:${line}`, file, fix };
}

// Apply one finding's deterministic fix. Idempotent: applying twice is a no-op
// the second time because Scout no longer reports it. Returns true if changed.
export function applyFix(targetDir, finding) {
  const fix = finding.fix;
  if (!fix) return false;
  if (fix.type === "bump-dep") {
    const p = join(targetDir, "package.json");
    const pkg = JSON.parse(readFileSync(p, "utf8"));
    if (!pkg.dependencies?.[fix.name]) return false;
    pkg.dependencies[fix.name] = fix.to;
    writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
    return true;
  }
  if (fix.type === "readme-script") {
    const p = join(targetDir, "README.md");
    const before = readFileSync(p, "utf8");
    const after = before.replace(new RegExp(`npm run ${fix.from}(?![\w:-])`, "g"), `npm run ${fix.to}`);
    if (after === before) return false;
    writeFileSync(p, after);
    return true;
  }
  const p = join(targetDir, fix.file);
  const lines = readFileSync(p, "utf8").split("\n");
  const idx = fix.line - 1;
  if (idx < 0 || idx >= lines.length) return false;
  if (fix.expect && lines[idx] !== fix.expect) return false; // stale finding: line moved/changed, never blind-edit
  if (fix.type === "remove-line") lines.splice(idx, 1);
  else if (fix.type === "replace-line") lines[idx] = lines[idx].replace(new RegExp(fix.pattern), fix.replacement);
  else if (fix.type === "replace-in-line") {
    if (!lines[idx].includes(fix.from)) return false;
    lines[idx] = lines[idx].replace(fix.from, fix.to);
  } else return false;
  writeFileSync(p, lines.join("\n"));
  return true;
}

// Snapshot/restore so Verifier can roll back a fix batch that breaks tests.
export function snapshot(targetDir, snapDir) {
  rmSync(snapDir, { recursive: true, force: true });
  mkdirSync(snapDir, { recursive: true });
  cpSync(targetDir, snapDir, { recursive: true, filter: (s) => !s.includes("node_modules") });
}
export function restore(targetDir, snapDir) {
  for (const name of readdirSync(targetDir)) if (name !== "node_modules") rmSync(join(targetDir, name), { recursive: true, force: true });
  cpSync(snapDir, targetDir, { recursive: true });
}

export function morningReport({ runId, startedAt, findings, fixed, skipped, gate, notes }) {
  const line = (f) => `- [${f.severity}] ${f.title} (\`${f.id}\`)`;
  return `# NightCrew morning report — ${runId}

Started: ${startedAt}
Quality gate: **${gate.pass ? "PASS" : "FAIL"}** — ${gate.reason}

## Fixed tonight (${fixed.length})
${fixed.length ? fixed.map(line).join("\n") : "- nothing needed fixing"}

## Still open (${skipped.length})
${skipped.length ? skipped.map((s) => `${line(s.finding)} — ${s.why}`).join("\n") : "- nothing left open"}

## Scout queue (${findings.length} findings, security first)
${findings.length ? findings.map(line).join("\n") : "- clean: no findings this pass"}

## Notes
${notes.length ? notes.map((n) => `- ${n}`).join("\n") : "- none"}
`;
}
