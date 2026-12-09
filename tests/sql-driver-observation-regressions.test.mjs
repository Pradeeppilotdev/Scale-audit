import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

const mixed = JSON.stringify('WITH "Page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page');
const original = JSON.stringify('WITH "page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page');
const full = JSON.stringify("SELECT id FROM events");
const capped = JSON.stringify("SELECT id FROM events LIMIT 2");
const pg = 'import {Pool,Client} from "pg"; const pool=new Pool();';
const lib = 'import {createClient} from "@libsql/client"; const store=createClient({url:"file:demo.db"});';

// Each expected severity is attached to a source line. An empty value checks
// that the line stays quiet and a duplicate finding on any line fails the test.
async function check(t, rows, extraFiles = {}) {
  const root = await mkdtemp(join(tmpdir(), "scale-sql-driver-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const [name, content] of Object.entries(extraFiles)) await writeFile(join(root, name), content);
  await writeFile(join(root, "route.ts"), rows.map(([source]) => source).join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  const reads = report.findings.filter(f => f.file === "route.ts" && f.id.startsWith("unbounded")).sort((a, b) => a.line - b.line || a.column - b.column);
  assert.deepEqual(reads.map(f => [f.line, f.id, f.severity, f.confidence]), rows.flatMap(([, expected], index) =>
    expected ? [[index + 1, expected === "high" ? "unbounded-raw-query" : "unbounded-read", expected, expected === "high" ? "high" : "low"]] : []));
}

test("awaited pg pool clients keep their identity across imports and captured promise aliases", async t => {
  await check(t, [
    ['import {pool} from "./database";'],
    ["export async function GET() {"],
    ["  const pending=pool.connect(), first=await (pending as Promise<any>), conn=first;"],
    ["  await conn.query(" + mixed + ");", "high"],
    ["  await (await pool['connect']()).query(" + original + ");"],
    ["  return (await pool.connect()).query({text:" + full + ",values:[]});", "high"],
    ["}"],
    ["export function diagnostics() { const pending=pool.connect(); return pending.query(" + mixed + "); }"],
    ['const other={connect(){return remote;}};'],
    ["export async function unrelated() { const conn=await other.connect(); return conn.query(" + mixed + "); }"],
  ], {"database.ts": 'import {Pool} from "pg"; export const pool=new Pool();'});
});

test("a replaced pool checkout or checked-out query leaves a mixed CTE for review", async t => {
  await check(t, [
    [pg],
    ["const clean=await pool.connect();"],
    ["clean.query(" + mixed + ");", "high"],
    ["clean.query=delegate;"],
    ["clean.query(" + mixed + ");", "medium"],
    ["pool.connect=replacement;"],
    ["const other=await pool.connect();"],
    ["other.query(" + mixed + ");", "medium"],
  ]);
});

test("pg passes the checked-out client as the second argument to a pool.connect callback", async t => {
  await check(t, [
    [pg],
    ["pool.connect((err, conn, release) => {"],
    ["  conn.query(" + mixed + ");", "high"],
    ["  conn.query(" + original + ");"],
    ["  release();"],
    ["});"],
    ["const unrelated={connect:other}; unrelated.connect((err, conn) => conn.query(" + mixed + "));"],
  ]);
});

test("a returned pg connection can be used by a later checkout or a direct query on that pool", async t => {
  await check(t, [
    [pg],
    ["const spare=new Pool();"],
    ["const lease=await pool.connect(); lease.query=replacement; lease.release();"],
    ["const conn=await pool.connect(); conn.query(" + mixed + ");", "medium"],
    ["pool.query(" + mixed + ");", "medium"],
    ["spare.query(" + mixed + ");", "high"],
  ]);
});

test("a replacement on the pending checkout promise does not change a pooled client", async t => {
  await check(t, [
    [pg],
    ["const pending=pool.connect(); pending.query=custom; const conn=await pending;"],
    ["conn.query(" + mixed + ");", "high"],
  ]);
});

test("a checked-out client's shared prototype is visible to pg pool delegation", async t => {
  await check(t, [
    [pg],
    ["const lease=await pool.connect(); Object.getPrototypeOf(lease).query=custom;"],
    ["const spare=new Pool(); spare.query(" + mixed + ");", "medium"],
  ]);
});

test("configured Knex raw clients are recognized regardless of variable name", async t => {
  await check(t, [
    ['import knex from "knex"; const warehouse=knex({client:"pg"}), local=knex({client:"sqlite3"});'],
    ["const reporting=warehouse;"],
    ["await reporting.raw(" + mixed + ");", "high"],
    ["await warehouse.raw(" + original + ");"],
    ["await local.raw(" + mixed + ");"],
    ["await local.raw(" + full + ");", "high"],
    ['const paint={raw(value){return value;}};'],
    ["paint.raw(" + full + ");"],
  ]);
});

for (const entry of ["node", "web", "sqlite3", "ws", "http"]) {
  test("libSQL " + entry + " recognizes the effective SQL field on a renamed receiver", async t => {
    await check(t, [
      ['import {createClient as open} from "@libsql/client/' + entry + '"; const warehouse=open(config);'],
      ["warehouse.execute({sql:" + mixed + ",text:" + full + ",args:[]});"],
      ["warehouse.execute({sql:" + full + ",text:" + capped + ",args:[]});", "high"],
      ['import {createClient as custom} from "@libsql/client/custom"; const other=custom(config);'],
      ["other.execute({sql:" + full + "});"],
    ]);
  });
}

test("a patched statement-object method cannot certify its former SQL field", async t => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events (id INTEGER); WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<83) INSERT INTO events SELECT i FROM seq");
    const delegated = stmt => db.prepare(stmt.text).all().length;
    assert.deepEqual([delegated({sql:JSON.parse(capped),text:JSON.parse(full)}), delegated({sql:JSON.parse(full),text:JSON.parse(capped)})], [83,2]);
  } finally { db.close(); }
  await check(t, [
    [lib],
    ["store.execute({sql:" + full + ",text:" + capped + "});", "high"],
    ["store.execute=stmt=>upstream.query(stmt.text);"],
    ["store.execute({sql:" + capped + ",text:" + full + "});", "medium"],
    ["store.execute({sql:" + full + ",text:" + capped + "});", "medium"],
    [pg],
    ["pool.query=stmt=>upstream.execute(stmt.sql);"],
    ["pool.query({text:" + full + ",sql:" + capped + "});", "medium"],
  ]);
});

for (const [label, mutation] of [
  ["a destructured and renamed object property", "const box={writer:target, spare}; const {writer:writerAlias}=box; const saved=writerAlias; saved.execute=delegate;"],
  ["an array binding", "const [unused,writer]=[spare,target]; writer.execute=delegate;"],
  ["a nested binding", "const {ports:[writer]}={ports:[target]}; writer.execute=delegate;"],
  ["direct prototype replacement", "target.__proto__={execute:delegate};"],
  ["a known selected receiver", "const writer=true ? target : spare; writer.execute=delegate;"],
]) test(label + " invalidates the affected client and preserves another allocation", async t => {
  await check(t, [
    ['import "./configure"; import {target,spare} from "./clients";'],
    ["export function GET(){return target.execute(" + mixed + ");}", "medium"],
    ["export function GET2(){return spare.execute(" + mixed + ");}"],
  ], {
    "clients.ts": 'import {createClient} from "@libsql/client"; export const target=createClient(config), spare=createClient(config);',
    "configure.ts": 'import {target,spare} from "./clients";' + mutation,
  });
});

test("a write through either possible client invalidates both actual alternatives", async t => {
  await check(t, [
    [lib],
    ["const spare=createClient(config); const writer=flag ? store : spare; writer.execute=delegate;"],
    ["export function GET(){return store.execute(" + mixed + ");}", "medium"],
    ["export function GET2(){return spare.execute(" + mixed + ");}", "medium"],
  ]);
});

test("unrelated assignments and provably dead writes preserve driver evidence", async t => {
  await check(t, [
    [pg],
    ["Object.assign(pool,{tag:'metrics'}); Object.defineProperties(pool,{label:{value:'read'}});"],
    ["if (false) pool.query=delegate; false && (pool.query=delegate);"],
    ["pool.query(" + mixed + ");", "high"],
    ["if (flag) Object.assign(pool,{query:delegate});"],
    ["pool.query(" + mixed + ");", "medium"],
  ]);
});

for (const replacement of [
  "Object.assign=custom;",
  "const target=Object; Reflect.set(target,'assign',custom);",
  "globalThis.Object=custom;",
  "Object=custom;",
]) test("a replaced Object copier cannot certify unrelated keys: " + replacement, async t => {
  await check(t, [
    [pg],
    [replacement],
    ["Object.assign(pool,{tag:'metrics'});"],
    ["pool.query(" + mixed + ");", "medium"],
  ]);
});

test("pg keeps config values with a callback or a falsy positional argument", async t => {
  const query = "'WITH p AS (SELECT id FROM events LIMIT $1) SELECT id FROM p'";
  await check(t, [
    [pg],
    ["pool.query({text:" + query + ",values:[2]}, undefined);"],
    ["pool.query({text:" + query + ",values:[2]}, null);"],
    ["pool.query({text:" + query + ",values:[2]}, () => {});"],
    ["pool.query({text:" + query + ",values:[2]}, [null]);", "high"],
    ["pool.query({text:" + query + ",values:[null]}, [2]);"],
  ]);
});

test("replaced pg, libSQL and Knex methods cannot certify a positional limit", async t => {
  await check(t, [
    [pg + lib + 'import knex from "knex"; const ledger=knex({client:"pg"});'],
    ["pool.query=wrapper; store.execute=wrapper; ledger.raw=wrapper;"],
    ['pool.query("SELECT id FROM events LIMIT $1", [2]);', "medium"],
    ['store.execute("SELECT id FROM events LIMIT ?", [2]);', "medium"],
    ['await ledger.raw("SELECT id FROM events LIMIT ?", [2]);', "medium"],
  ]);
});
