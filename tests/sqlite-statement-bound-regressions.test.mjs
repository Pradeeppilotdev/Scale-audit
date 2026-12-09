import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";
import { fingerprintRepo } from "../dist/fingerprint.js";

const setup = [
  `import { DatabaseSync } from "node:sqlite";`,
  `const db = new DatabaseSync("app.db");`,
];

/**
 * Prepared-statement calls are written on one line each. The `.all()` call is
 * the only unbounded-read candidate in the body, so its line identifies it.
 */
async function audit(t, cases) {
  const root = await mkdtemp(join(tmpdir(), "scale-sqlite-statement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = [...setup, ...cases.map(([body], i) => `export function read${i}() { ${body} }`)];
  await writeFile(join(root, "route.ts"), source.join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  const reads = report.findings.filter(f => ["unbounded-read", "unbounded-raw-query"].includes(f.id));
  for (const [i, [body, expected]] of cases.entries()) {
    assert.deepEqual(reads.filter(f => f.line === setup.length + i + 1).map(f => [f.id, f.severity]),
      expected ? [expected] : [], body);
  }
  assert.ok(reads.every(f => f.line > setup.length), JSON.stringify(reads));
}

test("SQLite prepared statements honor explicit limits and schema metadata reads", async t => {
  await audit(t, [
    [`return db.prepare("SELECT * FROM events LIMIT 100").all();`],
    // A DB-shaped local receiver still resolves through its prepared statement.
    [`const db=handle.prepare("SELECT * FROM events LIMIT 100"); return db.all();`],
    [`return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();`],
    [`return db.prepare("SELECT * FROM sqlite_schema").all();`],
    [`return db.prepare("PRAGMA table_info(events)").all();`],
    [`return db.prepare("PRAGMA integrity_check").all();`],
    // A reassigned prepared statement must not inherit the earlier bounded SQL.
    [`let db=handle.prepare("SELECT * FROM events LIMIT 2"); db=handle.prepare("SELECT * FROM events"); return db.all();`,
      ["unbounded-read", "high"]],
    [`return db.prepare("SELECT * FROM events ORDER BY rowid").all();`, ["unbounded-read", "high"]],
    // Only a simple single-table metadata read qualifies.
    [`return db.prepare("SELECT name FROM sqlite_master UNION SELECT name FROM events").all();`,
      ["unbounded-read", "high"]],
    [`return db.prepare("SELECT * FROM sqlite_master WHERE type='table' AND name IN (SELECT name FROM events)").all();`,
      ["unbounded-read", "high"]],
  ]);
});

test("top-level integration and e2e harnesses are excluded from discovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "scale-integration-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "integration"), { recursive: true });
  await mkdir(join(root, "e2e"), { recursive: true });
  await mkdir(join(root, "src", "integration"), { recursive: true });
  const fetchOnce = "export async function GET(){return fetch('https://example.com');}\n";
  await writeFile(join(root, "integration", "restart.mjs"), fetchOnce);
  await writeFile(join(root, "e2e", "flow.ts"), fetchOnce);
  await writeFile(join(root, "src", "integration", "client.ts"), fetchOnce);
  await writeFile(join(root, "index.ts"), "export const ready = true;\n");
  const report = await runAudit(root);
  assert.equal(report.coverage.discovered, 2);
  assert.equal(report.coverage.analyzed, 2);
  assert.ok(report.findings.some(f => f.id === "outbound-no-timeout" && f.file === "src/integration/client.ts"));
  assert.ok(report.findings.every(f => f.file !== "integration/restart.mjs" && f.file !== "e2e/flow.ts"));
});

test("top-level harness packages do not contribute dependencies", async t => {
  const root = await mkdtemp(join(tmpdir(), "scale-harness-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "integration"), { recursive: true });
  await mkdir(join(root, "src", "integration"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "app" }));
  await writeFile(join(root, "integration", "package.json"),
    JSON.stringify({ name: "harness", dependencies: { "better-sqlite3": "^9.0.0" } }));
  await writeFile(join(root, "src", "integration", "package.json"),
    JSON.stringify({ name: "production-integration", dependencies: { pg: "^8.0.0" } }));
  const fp = await fingerprintRepo(root);
  assert.ok(!("better-sqlite3" in fp.deps));
  assert.ok("pg" in fp.deps);
});
