import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { runAudit } from "../dist/runner.js";

const cli = "dist/cli.js";
const fetchRoute = 'export async function GET(){return fetch("https://example.com");}\n';

async function fixture(fn) {
  const root = await mkdtemp(path.join(tmpdir(), "scale-release-ergonomics-"));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

function run(root, args) {
  return spawnSync(process.execPath, [cli, root, ...args], { encoding: "utf8" });
}

test("incomplete audits are reported but exit 0 unless strict incompleteness is requested", async () => fixture(async (root) => {
  await writeFile(path.join(root, "invalid.ts"), "export const = ;");
  const lenient = run(root, []);
  assert.equal(lenient.status, 0, lenient.stderr);
  assert.equal(JSON.parse(lenient.stdout).complete, false);
  assert.match(lenient.stderr, /incomplete audit/i);
  assert.match(lenient.stderr, /--fail-on-incomplete/);

  const strict = run(root, ["--fail-on-incomplete"]);
  assert.equal(strict.status, 3, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).complete, false);
}));

test("severity thresholds still fail incomplete audits unless strict incompleteness overrides them", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  await writeFile(path.join(root, "invalid.ts"), "export const = ;");

  const threshold = run(root, ["--fail-on", "medium"]);
  assert.equal(threshold.status, 2, threshold.stderr);
  assert.equal(JSON.parse(threshold.stdout).complete, false);

  const strict = run(root, ["--fail-on", "medium", "--fail-on-incomplete"]);
  assert.equal(strict.status, 3, strict.stderr);
}));

test("aggregate source cap skips files past the limit instead of aborting", async () => fixture(async (root) => {
  await writeFile(path.join(root, "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(root, "b.ts"), `export const b = "${"x".repeat(2000)}";\n`);

  const report = await runAudit(root, { maxSourceBytes: 1000 });
  assert.equal(report.coverage.analyzed, 1);
  assert.equal(report.coverage.skipped.length, 1);
  assert.equal(report.coverage.skipped[0].file, "b.ts");
  assert.match(report.coverage.skipped[0].reason, /aggregate source limit of 1000 bytes/i);
  assert.equal(report.complete, false);

  const cli = run(root, ["--max-source-bytes", "1000"]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.coverage.analyzed, 1);
  assert.equal(parsed.complete, false);
  assert.equal(run(root, ["--max-source-bytes", "1000", "--fail-on-incomplete"]).status, 3);
  assert.equal(run(root, ["--max-source-bytes", "nope"]).status, 1);
}));

test("SARIF output follows 2.1.0 and maps findings to rules and locations", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  const result = run(root, ["--format", "sarif"]);
  assert.equal(result.status, 0, result.stderr);
  const sarif = JSON.parse(result.stdout);

  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs.length, 1);
  const runner = sarif.runs[0];
  assert.equal(runner.tool.driver.name, "scale-audit");
  assert.ok(runner.tool.driver.rules.length >= 1);

  const finding = runner.results.find((entry) => entry.ruleId === "outbound-no-timeout");
  assert.ok(finding, "expected an outbound-no-timeout SARIF result");
  assert.equal(finding.level, "warning");
  assert.equal(runner.tool.driver.rules[finding.ruleIndex].id, finding.ruleId);
  assert.equal(finding.locations[0].physicalLocation.artifactLocation.uri, "route.ts");
  assert.ok(finding.locations[0].physicalLocation.region.startLine >= 1);
  assert.match(finding.message.text, /Suggested fix/);
  assert.ok(finding.partialFingerprints["scaleAuditFinding/v1"]);
  assert.equal(runner.invocations[0].executionSuccessful, true);
}));

test("SARIF marks incomplete audits and still emits valid JSON", async () => fixture(async (root) => {
  await writeFile(path.join(root, "invalid.ts"), "export const = ;");
  const result = run(root, ["--format", "sarif"]);
  assert.equal(result.status, 0, result.stderr);
  const sarif = JSON.parse(result.stdout);
  const invocation = sarif.runs[0].invocations[0];
  assert.equal(invocation.executionSuccessful, false);
  assert.equal(invocation.toolExecutionNotifications[0].level, "warning");
}));

test("--sarif-out writes both the human report and SARIF from one audit", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  const markdownPath = path.join(root, "report.md");
  const sarifPath = path.join(root, "report.sarif");
  const result = run(root, ["--format", "md", "--out", markdownPath, "--sarif-out", sarifPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(markdownPath, "utf8"), /Scale-Readiness Report/);
  const sarif = JSON.parse(await readFile(sarifPath, "utf8"));
  assert.equal(sarif.version, "2.1.0");
  assert.ok(sarif.runs[0].results.some((entry) => entry.ruleId === "outbound-no-timeout"));
  assert.equal(run(root, ["--sarif-out"]).status, 1);
}));

test("baseline suppresses acknowledged findings, survives line moves, and unblocks the gate", async () => fixture(async (root) => {
  const route = path.join(root, "route.ts");
  await writeFile(route, fetchRoute);
  const baselinePath = path.join(root, "baseline.json");
  const first = run(root, []);
  assert.equal(first.status, 0, first.stderr);
  const firstReport = JSON.parse(first.stdout);
  assert.ok(firstReport.findings.some((finding) => finding.id === "outbound-no-timeout"));
  await writeFile(baselinePath, JSON.stringify(firstReport));

  // Move the finding down without changing the source line itself.
  await writeFile(route, `// an unrelated header comment\n${fetchRoute}`);
  const second = run(root, ["--baseline", baselinePath, "--fail-on", "medium"]);
  assert.equal(second.status, 0, second.stderr);
  const secondReport = JSON.parse(second.stdout);
  assert.equal(secondReport.findings.length, 0);
  assert.equal(secondReport.score, 100);
  assert.equal(secondReport.baseline.suppressed, 2);
  assert.equal(secondReport.complete, true);
  assert.match(secondReport.notes.join("\n"), /Baseline suppressed 2/);

  const markdown = run(root, ["--format", "md", "--baseline", baselinePath]);
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.match(markdown.stdout, /Baseline: 2 pre-existing finding/);

  // New findings that were not in the baseline still surface.
  await writeFile(path.join(root, "other.ts"), fetchRoute);
  const third = run(root, ["--baseline", baselinePath]);
  const thirdReport = JSON.parse(third.stdout);
  assert.equal(thirdReport.baseline.suppressed, 2);
  assert.ok(thirdReport.findings.some((finding) => finding.id === "outbound-no-timeout" && finding.file === "other.ts"));
}));

test("invalid baseline reports fail as input errors", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  const baselinePath = path.join(root, "baseline.json");
  await writeFile(baselinePath, "{}");
  const result = run(root, ["--baseline", baselinePath]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /findings array/);

  await writeFile(baselinePath, "not json");
  const malformed = run(root, ["--baseline", baselinePath]);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /not valid JSON/);
}));

test("SARIF receives no results for a fully baselined report", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  const baselinePath = path.join(root, "baseline.json");
  const first = JSON.parse(run(root, []).stdout);
  await writeFile(baselinePath, JSON.stringify(first));
  const result = run(root, ["--format", "sarif", "--baseline", baselinePath]);
  assert.equal(result.status, 0, result.stderr);
  const sarif = JSON.parse(result.stdout);
  assert.equal(sarif.runs[0].results.length, 0);
  assert.equal(sarif.runs[0].tool.driver.rules.length, 0);
}));

test("baseline files are read as report JSON from disk without altering the repository", async () => fixture(async (root) => {
  await writeFile(path.join(root, "route.ts"), fetchRoute);
  const baselinePath = path.join(root, "baseline.json");
  const first = run(root, ["--out", path.join(root, "report.json")]);
  assert.equal(first.status, 0, first.stderr);
  const saved = JSON.parse(await readFile(path.join(root, "report.json"), "utf8"));
  await writeFile(baselinePath, JSON.stringify(saved));
  const before = await readFile(path.join(root, "route.ts"), "utf8");
  const second = run(root, ["--baseline", baselinePath]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(path.join(root, "route.ts"), "utf8"), before);
}));
