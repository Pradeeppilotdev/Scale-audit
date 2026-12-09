import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

const pg = "import {Pool} from 'pg'; const pool=new Pool();";
const libsql = "import {createClient} from '@libsql/client'; const client=createClient({url:'file:test.db'});";
const drizzle = "import {sql} from 'drizzle-orm'; import {drizzle} from 'drizzle-orm/pglite'; const db=drizzle(engine);";
const high = ["unbounded-raw-query", "high"];
const review = ["unbounded-read", "medium"];
const builderHigh = ["unbounded-read", "high"];

async function check(t, setup, cases) {
  const root = await mkdtemp(join(tmpdir(), "scale-sql-execution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = [setup, ...cases.map(([body], i) => `export function read${i}() { ${body} }`)];
  await writeFile(join(root, "route.ts"), source.join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  const reads = report.findings.filter(f => ["unbounded-raw-query", "unbounded-read"].includes(f.id));
  for (const [i, [body, expected]] of cases.entries()) {
    assert.deepEqual(reads.filter(f => f.line === i + 2).map(f => [f.id, f.severity]), expected ? [expected] : [], body);
  }
  assert.ok(reads.every(f => f.line > 1), JSON.stringify(reads));
}

test("PostgreSQL limits use the actual bound argument, including statement objects", async t => {
  const outer = '"SELECT id FROM events LIMIT $1"';
  const inner = `'WITH "page" AS (SELECT id FROM events LIMIT $1) SELECT * FROM page'`;
  await check(t, pg, [
    [`return pool.query(${outer}, [null]);`, high],
    [`return pool.query(${outer}, [size]);`, review],
    [`return pool.query(${outer}, [2]);`],
    [`return pool.query(${inner}, [2]);`],
    [`return pool.query(${inner}, ["2"]);`],
    [`return pool.query({text:${inner}, values:[2]});`],
    [`return pool.query({text:${inner}, values:[2]}, [null]);`, high],
    [`return pool.query({text:${inner}, values:[null], values:[2]});`],
    [`return pool.query({...options, text:${inner}});`, review],
    [`const args=[2]; return pool.query(${inner}, args);`],
    [`const args=[2]; args[0]=null; return pool.query(${inner}, args);`, review],
    [`const args=[2]; const alias=args; alias[0]=null; return pool.query(${inner}, args);`, review],
    [`return pool.query(${inner}, [...other, 2]);`, review],
    [`return pool.query(${inner}, [2, ...other]);`],
    [`return pool.query("SELECT id FROM events WHERE id > $2 LIMIT $1", [null, 0]);`, high],
    [`return pool.query("SELECT id FROM events LIMIT 0 + (SELECT count(*) FROM events)");`, high],
    ["const cap='NULL'; return pool.query(`SELECT id FROM events LIMIT ${cap}`, [2]);", high],
    ["return pool.query(`SELECT id FROM events LIMIT ${dynamicSql}`, [2]);", review],
    ["const cap=2; return pool.query(`SELECT id FROM events LIMIT ${cap}`);"],
  ]);
});

test("a supplied parameter on an unidentified SQL client requests review only when the cap depends on it", async t => {
  await check(t, "import client from './wrapper';", [
    ["return client.query('SELECT * FROM events LIMIT $1', [2]);", review],
    ["return client.query({text:'SELECT * FROM events LIMIT $1', values:[2]});", review],
    ["return client.query('SELECT * FROM events WHERE id > $1', [2]);", high],
    ["return client.query('SELECT * FROM events WHERE id > $1 LIMIT 2', [2]);"],
  ]);
});

test("SQLite statement limits agree with measured result counts as the table grows", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const cases = [
    ["SELECT * FROM events LIMIT ?", [-1], high],
    ['WITH "page" AS (SELECT id FROM events LIMIT ?) SELECT * FROM page', [2]],
    ["SELECT * FROM events WHERE id > ?1 LIMIT ?2", [0, 2]],
    ["SELECT * FROM events WHERE id > ?1 LIMIT ?2", [0, -1], high],
    ["SELECT * FROM events LIMIT 0 + (SELECT count(*) FROM events)", [], high],
  ];
  db.exec("CREATE TABLE events(id INTEGER)");
  for (const n of [8, 83]) {
    db.exec("DELETE FROM events");
    const insert = db.prepare("INSERT INTO events VALUES (?)");
    for (let i = 1; i <= n; i++) insert.run(i);
    for (const [query, args, expected] of cases) {
      assert.equal(db.prepare(query).all(...args).length, expected ? n : 2, query);
    }
  }
  await check(t, libsql, cases.map(([query, args, expected]) =>
    [`return client.execute({sql:${JSON.stringify(query)},args:${JSON.stringify(args)}});`, expected]));
});

test("Drizzle compiles SQL at the executor and preserves fragment boundaries", async t => {
  await check(t, drizzle, [
    ["const unused=sql`SELECT * FROM events`; return [];"],
    ["const base=sql`SELECT * FROM events`; return db.execute(sql`${base} LIMIT 2`);"],
    ["const base=sql`SELECT * FROM events`; const copy=base; const page=sql`${copy} LIMIT 2`; return db.execute(page);"],
    ["const base=sql`SELECT * FROM events`; return db.execute(base);", high],
    ["return db.execute(sql`SELECT * FROM events`);", high],
    ["return db.execute(sql`SELECT * FROM events LIMIT 2`);"],
    ["const n=2; return db.execute(sql`SELECT * FROM events LIMIT ${n}`);"],
    ["return db.execute(sql`SELECT * FROM events LIMIT ${null}`);", high],
    ["const part=sql`SELECT * FROM events LIMIT 2`; return db.execute(sql`${part}; SELECT * FROM other`);", high],
    ["const base=sql`SELECT * FROM events LIMIT 2`; const copy=base; copy.append(sql` UNION ALL SELECT * FROM events`); return db.execute(base);", review],
    ["const base=sql`SELECT * FROM events LIMIT 2`; unknown({base}); return db.execute(base);", review],
    ["return db.execute(dynamicStatement);", review],
    ["const base=sql`SELECT * FROM events`; function injected(store){return store.execute(base);} return injected(other);", review],
    ["function injected(store){return store.execute(sql`SELECT * FROM events`);} return injected(other);", review],
  ]);
});

test("Drizzle SQLite reads fragments at all() and values(), including aliased imports", async t => {
  await check(t, "import {sql as statement} from 'drizzle-orm'; import {drizzle as open} from 'drizzle-orm/libsql'; const store=open(engine);", [
    ["const base=statement`SELECT * FROM users`; return store.all(statement`${base} LIMIT 2`);"],
    ["return store.values(statement`SELECT * FROM users`);", high],
    ["return store.all(statement`SELECT * FROM users`);", high],
    ["return store.get(statement`SELECT * FROM users`);"],
  ]);
});

test("SQL builder zero limits and Knex first are judged by the proven receiver", async t => {
  await check(t, drizzle + " import knex from 'knex'; const warehouse=knex({client:'pg'});", [
    ["return db.select().from(events).limit(0);"],
    ["return db.select().from(events).limit(2);"],
    ["return db.select().from(events);", builderHigh],
    ["return warehouse.select('id').from('events').limit(0);"],
    ["return warehouse.select('id').from('events').first();"],
    ["return warehouse.select('id').from('events').first('id');"],
    ["return warehouse.select('id').from('events');", builderHigh],
    ["return warehouse.select('id').from('events').limit(dynamic);", review],
    ["return warehouse('events').select('id');", builderHigh],
    ["return warehouse('events').select('id').first();"],
    ["const limit=0; return db.select().from(events).limit(limit);"],
  ]);
});

test("a replaced select method gives up a SQL builder's zero-row and one-row guarantees", async t => {
  await check(t, drizzle + " import knex from 'knex'; const warehouse=knex({client:'pg'}); db.select=replacement; warehouse.select=replacement;", [
    ["return db.select().from(events).limit(0);", review],
    ["return warehouse.select('id').from('events').first();", review],
  ]);
});

test("tagged Prisma limits use bound scalars and preserve uncertainty for SQL fragments", async t => {
  await check(t, "import prisma from './db';", [
    ["return prisma.$queryRaw`WITH page AS (SELECT * FROM events LIMIT ${2}) SELECT * FROM page`;"],
    ["return prisma.$queryRaw`SELECT * FROM events LIMIT ${null}`;", high],
    ["return prisma.$queryRaw`SELECT * FROM events ${fragment}`;", review],
  ]);
});

test("shared empty Drizzle fragments preserve the final statement under the existing work limit", async t => {
  const fragments = ["const f0=sql``;"];
  for (let i = 1; i <= 22; i++) fragments.push("const f" + i + "=sql`${f" + (i-1) + "}${f" + (i-1) + "}`;");
  await check(t, drizzle + fragments.join(""), [
    ["return db.execute(sql`SELECT * FROM events ${f22} LIMIT 2`);"],
    ["return db.execute(sql`SELECT * FROM events ${f22}`);", high],
  ]);
});

for (const kind of ["expansion", "depth with a warm fragment"]) {
  test("Drizzle retains the SQL " + kind + " limit", async t => {
    const root = await mkdtemp(join(tmpdir(), "scale-fragment-work-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = [drizzle, "const f0=sql` `;"];
    const expansion = kind === "expansion", count = expansion ? 20 : 65;
    for (let i = 1; i <= count; i++) {
      const previous = "${f" + (i - 1) + "}";
      source.push("const f" + i + "=sql`" + (expansion ? previous + previous : previous) + "`;");
    }
    if (!expansion) source.push("export function warm(){ return db.execute(f64); }");
    source.push("export function deep(){ return db.execute(f" + count + "); }");
    await writeFile(join(root, "route.ts"), source.join("\n"));
    const report = await runAudit(root);
    assert.equal(report.complete, false);
    const failure = report.detectors.find(d => d.name === "detectUnboundedReads");
    assert.equal(failure.status, "failed");
    assert.match(failure.reason, expansion ? /SQL bounds.*work budget/ : /SQL bounds.*recursion limit/);
  });
}
