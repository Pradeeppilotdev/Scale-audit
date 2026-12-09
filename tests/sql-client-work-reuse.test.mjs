import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { AnalysisBudget } from "../dist/analysisBudget.js";
import { bindingWriteIndex } from "../dist/bindings.js";
import { detectUnboundedReads } from "../dist/detectors/unbounded.js";
import { runAudit } from "../dist/runner.js";
import { isUnknownStaticValue, staticExpression, staticProperties, StaticValueCache } from "../dist/staticValues.js";
import { Workspace } from "../dist/workspace.js";

async function project(t, files) {
  const root = await mkdtemp(join(tmpdir(), "scale-sql-work-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(([name, code]) => writeFile(join(root, name), code)));
  return root;
}

function route(queries) {
  return ['import {Pool} from "pg"; const client = new Pool();', ...queries.map((sql, i) =>
    `export function page${i}() { return client.query(${JSON.stringify(sql)}); }`)].join("\n");
}

function initializers(lines) {
  const sf = ts.createSourceFile("fixture.ts", lines.join("\n"), ts.ScriptTarget.Latest, true);
  return sf.statements.filter(ts.isVariableStatement).map(stmt => stmt.declarationList.declarations[0].initializer);
}

// PostgreSQL and SQLite disagree about the mixed-case source in the first
// query, so its bound requires checking the project's driver-method writes.
const queries = [
  'WITH "Page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page',
  'WITH "page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM events',
  'WITH "page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page',
];

async function verifyProject(t, other) {
  const root = await project(t, { "route.ts": route(queries), "settings.ts": other });
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  assert.deepEqual(report.findings.filter(f => f.file === "route.ts" && f.id.startsWith("unbounded"))
    .map(f => [f.line, f.id, f.severity]), [[2, "unbounded-raw-query", "high"], [3, "unbounded-raw-query", "high"]]);
}

test("SQL mutation analysis reuses the common capture behind 650 distinct stored aliases", async t => {
  const unrelated = ["const bucket: Record<string,string> = {};", 'const a0 = "value";'];
  for (let i = 1; i <= 151; i++) unrelated.push(`const a${i} = ${i % 25 ? `a${i - 1}` : `(a${i - 1})`};`);
  for (let i = 0; i < 650; i++) unrelated.push(`const leaf${i} = a151; bucket["k${i}"] = leaf${i};`);
  await verifyProject(t, unrelated.join("\n"));
});

test("SQL mutation analysis reuses shared branches of unrelated configuration spreads", async t => {
  const config = ["const map0 = { leaf: { value: 1 } };"];
  for (let i = 1; i <= 13; i++) {
    config.push(`const left${i} = { ...map${i - 1}, l${i}: { value: 1 } };`,
      `const right${i} = { ...map${i - 1}, r${i}: { value: 2 } };`,
      `const map${i} = { ...left${i}, ...right${i} };`);
  }
  config.push("const portfolio: Record<string, { value: number }> = map13;",
    'export function refresh() { Object.assign(portfolio["leaf"], {value: 2}); }',
    'export function changeMethod(fn) { Reflect.set(portfolio["leaf"], "query", fn); }');
  await verifyProject(t, config.join("\n"));
});

test("650 prepared reads share captured numeric aliases and retain a genuinely uncapped read", async t => {
  const sql = JSON.stringify("WITH page AS (SELECT id FROM events LIMIT $1) SELECT * FROM page");
  const statements = ['import {Pool} from "pg"; const client = new Pool();', "const n0 = 2;"];
  for (let i = 1; i <= 151; i++) statements.push(`const n${i} = ${i % 25 ? `n${i - 1}` : `(n${i - 1})`};`);
  statements.push("export async function readAllPages() {");
  for (let i = 0; i < 650; i++) statements.push(`await client.query(${sql}, [n151]);`);
  statements.push("}");
  statements.push(`export function allRows() { return client.query(${sql}, [null]); }`);
  const root = await project(t, { "route.ts": statements.join("\n") });
  const findings = await detectUnboundedReads(root);
  assert.deepEqual(findings.map(f => [f.line, f.id, f.severity]), [[statements.length, "unbounded-raw-query", "high"]]);
});

for (const first of ["postgres", "sqlite"]) {
  test(`repeated executions share SQL work and keep each driver's CTE verdict with ${first} first`, async t => {
    const text = 'WITH "Page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page /*' + "x".repeat(32_000) + "*/";
    const lines = [
      'import {sql} from "drizzle-orm"; import {drizzle as pg} from "drizzle-orm/pglite"; import {drizzle as lite} from "drizzle-orm/libsql";',
      "const postgres = pg(pgEngine), sqlite = lite(sqliteEngine);",
      "const shared = sql`" + text + "`;",
    ];
    const expected = [];
    for (let i = 0; i < 64; i++) {
      const db = i % 2 === 0 ? first : first === "postgres" ? "sqlite" : "postgres";
      lines.push(`export function read${i}() { return ${db}.execute(shared); }`);
      if (db === "postgres") expected.push([lines.length, "unbounded-raw-query", "high"]);
    }
    const root = await project(t, { "route.ts": lines.join("\n") });
    let units = 0;
    const take = AnalysisBudget.prototype.take;
    AnalysisBudget.prototype.take = function (count = 1) {
      if (this.label === "SQL bounds") units += count;
      return take.call(this, count);
    };
    let findings;
    try { findings = await detectUnboundedReads(root); }
    finally { AnalysisBudget.prototype.take = take; }
    assert.deepEqual(findings.map(f => [f.line, f.id, f.severity]), expected);
    assert.ok(units < text.length * 12, `Two dialects spent ${units} units on ${text.length} SQL characters`);
  });
}

test("a repeated SQL execution rechecks the method at each call before using a prior verdict", async t => {
  const root = await project(t, { "route.ts": [
    'import {drizzle} from "drizzle-orm/pglite"; const db = drizzle(engine);',
    'const statement = "SELECT * FROM events";',
    "db.execute(statement);",
    "db.execute = delegate;",
    "db.execute(statement);",
  ].join("\n") });
  const findings = await detectUnboundedReads(root);
  assert.deepEqual(findings.map(f => [f.line, f.id, f.severity]), [[3, "unbounded-raw-query", "high"], [5, "unbounded-read", "medium"]]);
});

test("literal queries share one method check across SQL values, comments and parameters", async t => {
  async function workFor(source) {
    const root = await project(t, { "route.ts":source, "other.ts":'const other = {}; other.flag = false;' });
    const ws = await Workspace.load(root);
    const { budget } = bindingWriteIndex(ws.units.find(unit => unit.rel === "other.ts").sf);
    const original = budget.take;
    let charged = 0;
    budget.take = function (count = 1) { charged += count; return original.call(this, count); };
    try { assert.deepEqual(await detectUnboundedReads(root, ws), []); }
    finally { budget.take = original; }
    return charged;
  }
  const once = await workFor(route(["SELECT * FROM events LIMIT 2"]));
  const repeated = await workFor(route(["SELECT * FROM events WHERE label = 'starts with a' LIMIT 2", '/* with "Page" */ SELECT * FROM events LIMIT 2'])
    + '\nexport function byId(id) { return client.query("SELECT * FROM events WHERE id = $1 LIMIT 2", [id]); }');
  assert.equal(repeated, once);
});

for (const warm of [false, true]) {
  test(`${warm ? "warm" : "cold"} static alias summaries preserve the 256-node depth limit`, () => {
    const nodes = initializers(['const a0 = "value";', ...Array.from({ length: 256 }, (_, i) => `const a${i + 1} = a${i};`)]);
    const cache = new StaticValueCache();
    const read = index => staticExpression(nodes[index], new Set(), new AnalysisBudget("test"), cache);
    if (warm) assert.equal(read(120).text, "value");
    assert.throws(() => read(256), /Static expression recursion limit exceeded/);
    assert.equal(read(255).text, "value");
    assert.throws(() => read(256), /Static expression recursion limit exceeded/);
  });

  test(`${warm ? "warm" : "cold"} spread summaries preserve the 64-edge depth limit`, () => {
    const nodes = initializers(['const o0 = {field:"value"};', ...Array.from({ length: 65 }, (_, i) => `const o${i + 1} = {...o${i}};`)]);
    const cache = new StaticValueCache();
    const read = index => staticProperties(nodes[index], new AnalysisBudget("test"), new Set(), cache);
    if (warm) assert.equal(read(32).get("field").text, "value");
    assert.throws(() => read(65), /Static metadata recursion limit exceeded/);
    assert.equal(read(64).get("field").text, "value");
    assert.throws(() => read(65), /Static metadata recursion limit exceeded/);
  });

  test(`${warm ? "warm" : "cold"} cyclic alias summaries retain the entire cycle's depth`, () => {
    const cycle = Array.from({ length: 200 }, (_, i) => `const a${i} = a${(i + 1) % 200};`);
    const nodes = initializers([...cycle, "const b0 = a150;", ...Array.from({ length: 57 }, (_, i) => `const b${i + 1} = b${i};`)]);
    const cache = new StaticValueCache();
    const read = index => staticExpression(nodes[index], new Set(), new AnalysisBudget("test"), cache);
    if (warm) assert.ok(isUnknownStaticValue(read(0)));
    assert.throws(() => read(257), /Static expression recursion limit exceeded/);
    assert.ok(isUnknownStaticValue(read(255)));
    assert.throws(() => read(257), /Static expression recursion limit exceeded/);
  });
}

test("reused captures retain write timing and effective spread order", () => {
  const nodes = initializers([
    'let source = {x:"first"};', "const alias = source;", "const early = {...source};",
    'source = {x:"second"};', "const later = {...source};", "const earlyAgain = {...alias};",
    'const restored = {...early, ...unknown, y:"last"};',
  ]);
  const cache = new StaticValueCache();
  const read = index => staticProperties(nodes[index], new AnalysisBudget("test"), new Set(), cache);
  assert.equal(read(3).get("x").text, "second");
  assert.equal(read(2).get("x").text, "first");
  assert.equal(read(4).get("x").text, "first");
  const merged = read(5);
  assert.equal(merged.has("x"), false);
  assert.ok(isUnknownStaticValue(merged.get("*")));
  assert.equal(merged.get("y").text, "last");
  merged.clear();
  assert.equal(read(5).get("y").text, "last");
});

test("cyclic captures and failed work never create a completed spread summary", () => {
  const nodes = initializers(["const base = {a:1, b:2, c:3};", "const merged = {...base, d:4};",
    "const cyclic = {...cyclic};", "const a = b;", "const b = a;"]);
  const cache = new StaticValueCache();
  const read = (index, limit) => staticProperties(nodes[index], new AnalysisBudget("fixture", limit), new Set(), cache);
  assert.throws(() => read(1, 4), /work budget exceeded/);
  assert.deepEqual([...read(1, 200).keys()], ["a", "b", "c", "d"]);
  assert.throws(() => read(1, 0), /work budget exceeded/);
  assert.throws(() => read(2, 200), /Static metadata recursion limit exceeded/);
  assert.throws(() => read(2, 200), /Static metadata recursion limit exceeded/);
  assert.ok(isUnknownStaticValue(staticExpression(nodes[3], new Set(), new AnalysisBudget("fixture"), cache)));
});
