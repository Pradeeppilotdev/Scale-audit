import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

async function audit(t, cases, sqlite = false) {
  const root = await mkdtemp(join(tmpdir(), "scale-sql-clause-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = sqlite ? "pool.execute" : "pool.query";
  const driver = sqlite ? "import {createClient} from '@libsql/client'; const pool = createClient({url:'file:db'});"
    : "import {Pool} from 'pg'; const pool = new Pool();";
  const source = cases.map(([sql, , args], i) =>
    `export function read${i}(input) { return ${target}(${JSON.stringify(sql)}${args ? ", " + args : ""}); }`);
  await writeFile(join(root, "route.ts"), [driver, ...source].join("\n"));
  return runAudit(root);
}

async function verdicts(t, cases, sqlite) {
  const report = await audit(t, cases, sqlite);
  assert.equal(report.complete, true, JSON.stringify(report.detectors));
  const reads = report.findings.filter(f => f.id === "unbounded-read" || f.id === "unbounded-raw-query");
  for (const [i, [sql, severity]] of cases.entries()) {
    assert.deepEqual(reads.filter(f => f.line === i + 2).map(f => f.severity), severity ? [severity] : [], sql);
  }
}

const inherited = (outer, inner, ref = "copy") =>
  `WITH page AS (SELECT id FROM events ${outer}), result AS (WITH ${inner} SELECT id FROM ${ref}) SELECT id FROM result`;
const two = "LIMIT 2";
const copy = "copy AS (SELECT id FROM page)";

test("row-control aliases keep FROM and GROUP BY, and nested CTEs resolve in their declaration scope", async t => {
  const cases = [
    ["SELECT max(id) AS offset FROM events GROUP BY id", "all"],
    ['SELECT max(id) AS "offset" FROM events GROUP BY id', "all"],
    ["SELECT max(id) AS offset FROM events", 1],
    ["SELECT 1 AS offset FROM events", "all"],
    ["SELECT max(id) AS offset FROM events GROUP BY id LIMIT 2", 2],
    [inherited(two, copy), 2], [inherited("", copy), "all"],
    [inherited(two, "page AS (SELECT id FROM events), " + copy), "all"],
    [inherited("", "page AS (SELECT id FROM events LIMIT 2), " + copy), 2],
    ["WITH p AS (WITH p AS (SELECT id FROM events LIMIT 2) SELECT id FROM p) SELECT id FROM p", 2],
    ["WITH p AS (WITH p AS (SELECT id FROM events) SELECT id FROM p) SELECT id FROM p", "all"],
    ["WITH p AS (WITH later AS (SELECT id FROM events LIMIT 2) SELECT id FROM later), later AS (SELECT id FROM events) SELECT id FROM p", 2],
    ["WITH src AS (SELECT id FROM events LIMIT 2), page AS (SELECT id FROM src), result AS (WITH src AS (SELECT id FROM events), " + copy + " SELECT id FROM copy) SELECT id FROM result", 2],
    ["WITH src AS (SELECT id FROM events), page AS (SELECT id FROM src), result AS (WITH src AS (SELECT id FROM events LIMIT 2), " + copy + " SELECT id FROM copy) SELECT id FROM result", "all"],
  ];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events (id INTEGER)");
    const insert = db.prepare("INSERT INTO events VALUES (?)");
    for (const count of [8, 83]) {
      db.exec("DELETE FROM events");
      for (let i = 0; i < count; i++) insert.run(i);
      for (const [sql, rows] of cases) assert.equal(db.prepare(sql).all().length, rows === "all" ? count : rows, sql);
    }
  } finally { db.close(); }
  await verdicts(t, cases.map(([sql, rows]) => [sql, rows === "all" ? "high" : undefined]));
});

test("integer casts and default FETCH counts preserve the actual PostgreSQL row limit", async t => {
  const query = "SELECT id FROM events ";
  await verdicts(t, [
    [query + "LIMIT 2::integer"], [query + "LIMIT CAST(2 AS INTEGER)"],
    [query + "LIMIT $1::int4", undefined, "[2]"], [query + "LIMIT CAST($1 AS BIGINT)", undefined, "[2]"],
    [query + "LIMIT $1::integer", "high", "[null]"], [query + "LIMIT CAST($1 AS INTEGER)", "medium", "[input]"],
    [query + "LIMIT CAST(2 + (SELECT count(*) FROM events) AS INTEGER)", "high"],
    [query + "LIMIT 2::integer + (SELECT count(*) FROM events)", "high"],
    [query + "FETCH FIRST ROW ONLY"], [query + "OFFSET 2 ROWS FETCH NEXT ROW ONLY"],
    [query + "ORDER BY id % 1 FETCH FIRST ROW WITH TIES", "high"],
    [inherited(two, "page AS (SELECT id FROM page)", "page")],
  ]);
});

test("a set-returning ORDER BY can multiply even a scalar aggregate", async t => {
  const orders = [
    ["count(*)"], ["1"], ["n DESC NULLS LAST"], ["count(*) + 1"], ["abs(count(*))"],
    ["coalesce(max(id), 0)"], ["abs((SELECT max(n) FROM generate_series(1,3) s(n)))"],
    ["generate_series(1, count(*)::int)", "high"],
    ["abs(generate_series(1, count(*)::int))", "high"],
    ["count(*) + generate_series(1, count(*)::int)", "high"],
    ["my_schema.abs(count(*))", "medium"], ['"custom_rank"(count(*))', "medium"],
  ];
  const cases = orders.flatMap(([order, severity]) => {
    const select = "SELECT count(*) AS n FROM events ORDER BY " + order;
    return [[select, severity], ["WITH n AS (" + select + ") SELECT * FROM n", severity], [select + " LIMIT 2"]];
  });
  await verdicts(t, [...cases, ["(SELECT 1) ORDER BY generate_series(1,9)", "high"]]);
});

test("SQLite evaluates custom ordering functions as scalar calls", async t => {
  const db = new DatabaseSync(":memory:");
  const sql = "SELECT count(*) FROM events ORDER BY custom_rank(count(*))";
  try {
    db.function("custom_rank", n => n);
    db.exec("CREATE TABLE events (id INTEGER); INSERT INTO events VALUES(1),(2),(3)");
    assert.equal(db.prepare(sql).all().length, 1);
  } finally { db.close(); }
  await verdicts(t, [[sql], ["SELECT id FROM events ORDER BY custom_rank(id)", "high"]], true);
});

for (const [bodyDepth, referenceDepth, complete] of [[4, 4, true], [29, 36, false]]) {
  for (const deepFirst of [false, true]) {
    test(`cached CTE proofs retain the SQL depth limit with depths ${bodyDepth}/${referenceDepth} and deep reference ${deepFirst ? "first" : "last"}`, async t => {
      const nest = (text, levels) => "(".repeat(levels) + text + ")".repeat(levels);
      const query = "SELECT * FROM page";
      const deep = nest(query, referenceDepth);
      const operands = deepFirst ? [deep, query] : [query, deep];
      const sql = "WITH page AS (" + nest("SELECT 1 AS id", bodyDepth) + ") " + operands.join(" UNION ALL ");
      const report = await audit(t, [[sql]]);
      const detector = report.detectors.find(d => d.name === "detectUnboundedReads");
      assert.equal(report.complete, complete);
      if (complete) assert.equal(report.findings.some(f => f.id === "unbounded-raw-query" || f.id === "unbounded-read"), false);
      else assert.equal(detector.reason, "SQL bounds recursion limit exceeded");
    });
  }
}
