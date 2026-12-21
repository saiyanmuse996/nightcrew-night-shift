import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, cpSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { scout, applyFix, cmpVersion, morningReport, snapshot, restore } from "../src/lib.mjs";

const fixture = resolve(import.meta.dirname, "../fixtures/sample-service");
function freshTarget() {
  const dir = mkdtempSync(join(tmpdir(), "nightcrew-"));
  cpSync(fixture, dir, { recursive: true });
  return dir;
}

test("cmpVersion", () => {
  assert.ok(cmpVersion("4.17.20", "4.17.21") < 0);
  assert.equal(cmpVersion("4.19.2", "4.19.2"), 0);
  assert.ok(cmpVersion("^5.0.0", "4.19.2") > 0);
});

test("scout finds the planted issues, security first, stable ids", () => {
  const dir = freshTarget();
  const a = scout(dir), b = scout(dir);
  assert.deepEqual(a.map((f) => f.id), b.map((f) => f.id));
  const kinds = a.map((f) => f.kind);
  for (const k of ["vulnerable-dependency", "docs-drift", "var-declaration", "loose-equality", "console-log", "unused-variable", "duplicated-code"])
    assert.ok(kinds.includes(k), `missing ${k}: ${kinds}`);
  assert.equal(a[0].severity, "high");
  assert.equal(a.filter((f) => f.kind === "vulnerable-dependency").length, 2);
});

test("fixes are idempotent and leave only the refactor finding", () => {
  const dir = freshTarget();
  const findings = scout(dir);
  const ordered = [...findings].sort((x, y) =>
    String(x.fix?.file || "").localeCompare(String(y.fix?.file || "")) || (y.fix?.line || 0) - (x.fix?.line || 0));
  for (const f of ordered) applyFix(dir, f);
  const after = scout(dir);
  assert.deepEqual(after.map((f) => f.kind), ["duplicated-code"]);
  // second application changes nothing
  for (const f of ordered) applyFix(dir, f);
  assert.deepEqual(scout(dir).map((f) => f.kind), ["duplicated-code"]);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.dependencies.lodash, "4.17.21");
  assert.match(readFileSync(join(dir, "README.md"), "utf8"), /npm run demo:local/);
});

test("snapshot/restore rolls back", () => {
  const dir = freshTarget();
  const snap = join(mkdtempSync(join(tmpdir(), "nightcrew-snap-")), "snap");
  snapshot(dir, snap);
  for (const f of scout(dir)) applyFix(dir, f);
  restore(dir, snap);
  assert.ok(scout(dir).length > 5);
});

test("morning report is honest about open items", () => {
  const md = morningReport({
    runId: "t1", startedAt: "2026-12-21T00:00:00Z",
    findings: [{ id: "abc", severity: "high", title: "x" }],
    fixed: [], skipped: [{ finding: { id: "abc", severity: "high", title: "x" }, why: "needs refactor" }],
    gate: { pass: false, reason: "1 high remains" }, notes: ["n"],
  });
  assert.match(md, /FAIL/);
  assert.match(md, /needs refactor/);
});
