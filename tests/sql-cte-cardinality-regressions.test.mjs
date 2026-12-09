import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

const pg = ["import { Pool } from 'pg'; const client = new Pool();", "client.query"];
const sqlite = ["import { createClient } from '@libsql/client'; const client = createClient({ url: 'file:test' });", "client.execute"];
const unknown = ["import client from './database';", "client.query"];

async function check(t, driver, cases) {
  const dir = await mkdtemp(join(tmpdir(), "scale-cte-cardinality-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = cases.map(([sql, , parameters], i) => {
    const text = JSON.stringify(sql);
    const args = !parameters ? text : driver === sqlite ? `{sql:${text}, args:${parameters}}` : `${text}, ${parameters}`;
    return `export function q${i}(input) { return ${driver[1]}(${args}); }`;
  });
  await writeFile(join(dir, "route.ts"), [driver[0], ...source].join("\n"));
  const report = await runAudit(dir);
  assert.equal(report.complete, true, JSON.stringify(report.detectors));
  const actual = report.findings.filter(f => ["unbounded-read", "unbounded-raw-query"].includes(f.id));
  for (const [i, [sql, severity]] of cases.entries()) {
    assert.deepEqual(actual.filter(f => f.line === i + 2).map(f => f.severity), severity ? [severity] : [], sql);
  }
}

const page = 'WITH "page" AS (SELECT id FROM events LIMIT 2) ';
const base = 'WITH base AS (SELECT id FROM events), "page" AS ';
const only = 'WITH "only" AS (SELECT id FROM events LIMIT 2) SELECT id FROM ONLY events';
const onlyCte = 'WITH "only" AS (SELECT id FROM events), p AS (SELECT id FROM events LIMIT 2) SELECT id FROM ONLY p';
const compound = page + 'SELECT id FROM events UNION SELECT id FROM page INTERSECT SELECT id FROM page';
const ordinary = [
  [base + '(SELECT id FROM base LIMIT 2) SELECT * FROM page', 2],
  [base + '(SELECT COUNT(*) AS n FROM base) SELECT * FROM page', 1],
  [base + '(SELECT id FROM base) SELECT * FROM page', 'all'],
  ['WITH n AS (SELECT COUNT(*) AS n FROM events) SELECT * FROM n', 1],
  ['WITH outer_page AS (WITH inner_page AS (SELECT id FROM events LIMIT 2) SELECT * FROM inner_page) SELECT * FROM outer_page', 2],
  ['WITH RECURSIVE page AS (SELECT id FROM events LIMIT 2) SELECT * FROM page', 2],
  ['WITH RECURSIVE page(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM page WHERE n < (SELECT MAX(id) FROM events)) SELECT * FROM page', 'all'],
  ['WITH page(n) AS (VALUES(1),(2)) SELECT n FROM page', 2],
  ['WITH page(n) AS (VALUES(1),(2)) SELECT n FROM page UNION ALL SELECT id FROM events', 'plusTwo'],
  [page + 'SELECT 1 FROM page', 2],
  [page + 'SELECT id+1 FROM page WHERE id BETWEEN 1 AND 1000', 2],
  [page + 'SELECT *, 1 FROM page WHERE id IN (1,2,3) AND id IS NOT NULL', 2],
  [page + 'SELECT id FROM page WHERE id >= 1 AND id <= 1000', 2],
  [page + 'SELECT page.id FROM page JOIN events ON 1=1', 'twice'],
  ['WITH page AS (SELECT id FROM events LIMIT (2)) SELECT * FROM page', 2],
  [page + 'SELECT * FROM page LIMIT 0 + (SELECT count(*) FROM events)', 2],
  ['WITH page AS (SELECT id FROM events) SELECT * FROM page LIMIT 0 + (SELECT count(*) FROM events)', 'all'],
  [page + 'SELECT id FROM events EXCEPT SELECT id FROM page INTERSECT SELECT id FROM events', 'minusTwo'],
  [page + 'SELECT id FROM page INTERSECT SELECT id FROM events UNION SELECT id FROM events', 'all']
];
const growing = value => typeof value !== "number";

test("SQLite row counts bound the same CTEs and compound expressions that the audit certifies", async t => {
  const cases = [...ordinary, [only, 2], [onlyCte, "all"], [compound, 2]];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events(id)");
    const insert = db.prepare("INSERT INTO events VALUES (?)");
    for (const count of [9, 91]) {
      db.exec("DELETE FROM events");
      for (let id = 1; id <= count; id++) insert.run(id);
      for (const [sql, rows] of cases) {
        const expected = { all: count, plusTwo: count + 2, twice: count * 2, minusTwo: count - 2 }[rows] ?? rows;
        assert.equal(db.prepare(sql).all().length, expected, sql);
      }
    }
  } finally {
    db.close();
  }
  await check(t, sqlite, cases.map(([sql, rows]) => [sql, growing(rows) && "high"]));
});

test("PostgreSQL ONLY, TABLE, row locks, and set precedence preserve the actual relation's bound", async t => {
  await check(t, pg, [
    ...ordinary.map(([sql, rows]) => [sql, growing(rows) && "high"]),
    [only, "high"], [onlyCte], [compound, "high"],
    [page + 'TABLE page'], [page + 'TABLE ONLY page'], [page + 'SELECT * FROM ONLY (page) AS p'],
    [page + 'SELECT * FROM page FOR UPDATE SKIP LOCKED'],
    [page + 'SELECT * FROM page*'], ['TABLE events', "high"], ['TABLE events LIMIT 2'],
    ['WITH p AS (TABLE events LIMIT 2) SELECT * FROM p'],
    [page + '(SELECT * FROM page) UNION ALL (SELECT * FROM page)'],
    [page + '(SELECT * FROM page) UNION ALL (TABLE events)', "high"],
    [base + '(SELECT id FROM base ORDER BY id LIMIT 2 FOR UPDATE SKIP LOCKED) SELECT * FROM page'],
    [base + '(SELECT id FROM base ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 2) SELECT * FROM page'],
    [base + '(SELECT id FROM base ORDER BY id FOR UPDATE SKIP LOCKED) SELECT * FROM page', "high"],
    [base + '(SELECT id FROM base ORDER BY id % 1 FETCH FIRST 2 ROWS WITH TIES) SELECT * FROM page', "high"],
    [page + 'SELECT generate_series(1,(SELECT MAX(id) FROM events)) FROM page', "high"]
  ]);
});

test("unknown drivers request review only when dialect differences change the result", async t => {
  await check(t, unknown, [[only, "medium"], [onlyCte, "medium"], [compound, "medium"],
    [only + " LIMIT 1"], [compound + " LIMIT 2"], [page + "SELECT id FROM events", "high"]]);
});

test("prepared counts use PostgreSQL ordinals and SQLite's actual slot order", async t => {
  const sql = "SELECT id FROM events WHERE COALESCE(CAST($2 AS INTEGER), 1) IS NOT NULL LIMIT $1";
  await check(t, pg, [[sql, undefined, "[2,-1]"], [sql, "high", "[null,2]"],
    [page + "SELECT id FROM page WHERE id = $1", undefined, "[input]"]]);
  await check(t, sqlite, [[sql, "high", "[2,-1]"], [sql, undefined, "[null,2]"],
    [page + "SELECT id FROM page WHERE id = ?", undefined, "[input]"]]);
});
