import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AnalysisBudget } from "../dist/analysisBudget.js";
import { detectUnboundedReads } from "../dist/detectors/unbounded.js";
import { runAudit } from "../dist/runner.js";

async function check(t, imports, cases) {
  const dir = await mkdtemp(join(tmpdir(), "scale-prepared-driver-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [imports, ...cases.map(([body], index) => `export async function test${index}(value) { ${body} }`)];
  await writeFile(join(dir, "route.ts"), lines.join("\n"));
  const audit = await runAudit(dir);
  assert.equal(audit.complete, true, JSON.stringify(audit.detectors));
  const findings = audit.findings.filter(f => f.id === "unbounded-read" || f.id === "unbounded-raw-query").sort((a, b) => a.line - b.line);
  assert.deepEqual(findings.map(f => [f.line, f.severity]), cases.flatMap(([, severity], i) => severity ? [[i + 2, severity]] : []));
}

const libsql = "import {createClient} from '@libsql/client'; const db=createClient({url:':memory:'});";
const pg = "import {Pool} from 'pg'; const db=new Pool();";
const knex = "import knex from 'knex'; const warehouse=knex({client:'pg'});";
const drizzle = adapter => `import {drizzle} from 'drizzle-orm/${adapter}'; import {sql} from 'drizzle-orm'; const db=drizzle(connection);`;

test("SQLite treats question marks in bracketed column names as identifiers and binds named limits", async t => {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE events(id INTEGER, "field?" INTEGER)');
  const queries = [
    ["SELECT [field?] FROM events LIMIT ? OFFSET ?", [-1, 0], "high"],
    ["SELECT [field?] FROM events LIMIT ? OFFSET ?", [2, -1]],
    ["SELECT id FROM events LIMIT :cap", { cap: -1 }, "high"],
    ["SELECT id FROM events LIMIT :cap", { cap: 2 }],
    ["SELECT id FROM events WHERE id >= @start LIMIT $cap", { start: 1, $cap: 2 }],
    ["SELECT id FROM events WHERE id >= @start LIMIT :cap", { start: 1, ":cap": -1 }, "high"],
  ];
  const insert = sqlite.prepare("INSERT INTO events VALUES (?, ?)");
  for (const rows of [8, 83]) {
    sqlite.exec("DELETE FROM events");
    for (let i = 1; i <= rows; i++) insert.run(i, i);
    for (const [sql, args, severity] of queries) {
      assert.equal(sqlite.prepare(sql).all(...(Array.isArray(args) ? args : [args])).length, severity ? rows : 2);
    }
  }
  await check(t, libsql, [
    ...queries.map(([sql, args, result]) => [`return db.execute({sql:${JSON.stringify(sql)}, args:${JSON.stringify(args)}});`, result]),
    ["const args={cap:2}; return db.execute('SELECT id FROM events LIMIT :cap', args);"],
    ["return db.execute('SELECT COUNT(*) AS [count?] FROM events');"],
    ["const args={cap:2}; args.cap=-1; return db.execute('SELECT id FROM events LIMIT :cap', args);", "medium"],
    ["return db.execute({ ...value, cap:2, sql:'SELECT id FROM events LIMIT :cap' });", "medium"],
    ["return db.execute({sql:'SELECT id FROM events LIMIT :cap', args:{cap:2,...value}});", "medium"],
    ["return db.execute({sql:'SELECT id FROM events LIMIT :cap', args:{...value,cap:2}});", "medium"],
    ["return db.execute({sql:'SELECT id FROM events LIMIT :cap', args:{get cap(){return 2;}}});", "medium"],
    ["return db.execute({sql:'SELECT id FROM events LIMIT :cap', args:{cap:value}});", "medium"],
    ["return db.execute('SELECT id FROM events LIMIT ?', [undefined]);", "medium"],
  ]);
});

test("node-postgres serializes unshadowed undefined and void to SQL NULL", async t => {
  await check(t, pg, [
    ["return db.query('SELECT id FROM events LIMIT $1', [undefined]);", "high"],
    ["const noCap=undefined; return db.query({text:'SELECT id FROM events LIMIT $1', values:[noCap]});", "high"],
    ["return db.query('SELECT id FROM events LIMIT $1', [void value]);", "high"],
    ["const undefined=2; return db.query('SELECT id FROM events LIMIT $1', [undefined]);"],
    ["function read(undefined){return db.query('SELECT id FROM events LIMIT $1', [undefined]);} return read(value);", "medium"],
    ["return db.query('SELECT ARRAY[$1::integer] FROM events LIMIT $2', [null, 2]);"],
  ]);
});

test("Knex matches named values and consumes each identifier binding once", async t => {
  await check(t, knex, [
    ["return warehouse.raw('SELECT id FROM events LIMIT :cap',{cap:null});", "high"],
    ["return warehouse.raw('SELECT id FROM events LIMIT :cap',{cap:2});"],
    ["return warehouse.raw('SELECT ?? FROM events LIMIT ?', ['id', null]);", "high"],
    ["return warehouse.raw('SELECT ?? FROM events LIMIT ?', ['id', 2]);"],
    ["return warehouse.raw('SELECT ?? FROM events LIMIT ?', ['*', 2]);"],
    ["return warehouse.raw('SELECT id FROM events ?', [warehouse.raw('LIMIT 2')]);", "medium"],
    ["return warehouse.raw('SELECT :field: FROM events WHERE :field: >= :lo LIMIT :cap', {field:'events.id',lo:0,cap:2});"],
    ["return warehouse.raw('SELECT :field: FROM events LIMIT :cap', {field:'id',cap:null});", "high"],
    ["return warehouse.raw('SELECT :field: FROM events LIMIT :cap', {field:value,cap:2});", "medium"],
    ["return warehouse.raw('SELECT id FROM events LIMIT :cap', {cap:value});", "medium"],
    ["return warehouse.raw('SELECT id FROM events LIMIT :cap', {cap:2,...value});", "medium"],
    ["return warehouse.raw('SELECT id FROM events LIMIT :cap', {...value,cap:2});"],
  ]);
});

test("shared Knex identifier text is charged each time it is emitted", async t => {
  const dir = await mkdtemp(join(tmpdir(), "scale-knex-binding-work-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const field = "column".repeat(500);
  for (const copies of [2, 32]) {
    const sql = "SELECT " + Array(copies).fill(":field:").join(",") + " FROM events LIMIT :cap";
    await writeFile(join(dir, "route.ts"), knex +
      `\nexport function read() { return warehouse.raw(${JSON.stringify(sql)}, {field:${JSON.stringify(field)},cap:2}); }\n`);
    const audit = await runAudit(dir);
    assert.equal(audit.complete, copies === 2);
    if (copies === 2) assert.ok(!audit.findings.some(f => f.category === "DB"));
    else assert.match(audit.detectors.find(d => d.name === "detectUnboundedReads").reason, /SQL bounds.*work budget/);
  }
});

test("executions of one captured Knex raw query share SQL work and keep their own findings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "scale-knex-raw-reuse-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sql = "SELECT ?? FROM events /*" + "x".repeat(32_000) + "*/ LIMIT ?";
  const source = [knex, `const growing=warehouse.raw(${JSON.stringify(sql)}, ['id',null]);`,
    `const capped=warehouse.raw(${JSON.stringify(sql)}, ['id',2]);`];
  const expected = [];
  for (let i = 0; i < 128; i++) {
    source.push(`export async function read${i}(){ await capped; return growing; }`);
    expected.push([source.length, "high"]);
  }
  await writeFile(join(dir, "route.ts"), source.join("\n"));
  let work = 0;
  const take = AnalysisBudget.prototype.take;
  t.mock.method(AnalysisBudget.prototype, "take", function (count = 1) {
    if (this.label === "SQL bounds") work += count;
    return take.call(this, count);
  });
  const findings = await detectUnboundedReads(dir);
  assert.deepEqual(findings.map(f => [f.line, f.severity]), expected);
  assert.ok(work < sql.length * 8, `shared SQL charged ${work} units`);
});

test("a cached Knex cap never changes the trust of another alias observation", async t => {
  const imports = knex + "const source=warehouse.raw('SELECT id FROM events LIMIT 2'), alias=source;";
  const observations = [["return alias;"], ["return source;", "medium"]];
  await check(t, imports, observations);
  await check(t, imports, observations.toReversed());
});

test("Drizzle numeric interpolations stay data and LIMIT uses their actual certainty", async t => {
  await check(t, drizzle("pglite"), [
    ["return db.execute(sql`SELECT id FROM events WHERE id >= ${+value}`);", "high"],
    ["const min=+value; return db.execute(sql`SELECT id FROM events WHERE id >= ${min} LIMIT 2`);"],
    ["return db.execute(sql`SELECT id FROM events LIMIT ${+value}`);", "medium"],
    ["return db.execute(sql`SELECT id FROM events LIMIT ${-2}`);", "high"],
    ["return db.execute(sql`SELECT id FROM events ${value}`);", "medium"],
  ]);
});

test("Drizzle libSQL run returns rows and keeps its select/insert distinction", async t => {
  await check(t, drizzle("libsql"), [
    ["const result=await db.run(sql`SELECT id FROM events`); return result.rows;", "high"],
    ["const base=sql`SELECT id FROM events`; return (await db['run'](base)).rows;", "high"],
    ["return (await db.run(sql`SELECT id FROM events LIMIT 2`)).rows;"],
    ["return db.run(sql`INSERT INTO events VALUES (1)`);"],
  ]);
  await check(t, drizzle("better-sqlite3"), [["return db.run(sql`SELECT id FROM events`);"]]);
  await check(t, drizzle("libsql") + "db.run=other;", [["return db.run(sql`SELECT id FROM events LIMIT 2`);", "medium"]]);
});
