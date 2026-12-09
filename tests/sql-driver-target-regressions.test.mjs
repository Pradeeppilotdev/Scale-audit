import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bindingWriteIndex } from "../dist/bindings.js";
import { detectUnboundedReads } from "../dist/detectors/unbounded.js";
import { runAudit } from "../dist/runner.js";
import { Workspace } from "../dist/workspace.js";

const lib = 'import {createClient} from "@libsql/client"; const db=createClient(config), spare=createClient(config);';
const full = '"SELECT id FROM events"', cap = '"SELECT id FROM events LIMIT 2"';

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "scale-sql-targets-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await Promise.all(Object.entries(files).map(([name, code]) => writeFile(join(root, name), code)));
  return root;
}

async function check(t, lines) {
  const root = await fixture(t, {"route.ts": lines.map(([source]) => source).join("\n")});
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  const reads = report.findings.filter(f => f.id === "unbounded-raw-query" || f.id === "unbounded-read");
  assert.deepEqual(reads.map(f => [f.line, f.severity]).sort((a, b) => a[0] - b[0]),
    lines.flatMap(([, severity], i) => severity ? [[i + 1, severity]] : []));
}

test("a replacement invalidates both capped and uncapped literal SQL on only the affected method", async t => {
  await check(t, [
    [lib], ['import {Pool} from "pg"; const pool=new Pool();'],
    ["db.execute(" + full + ");", "high"],
    ["db.execute=() => delegate(" + full + ");"],
    ["db.execute(" + cap + ");", "medium"], ["db.execute(" + full + ");", "medium"],
    ["pool.query(" + full + ");", "high"],
    ['pool["query"]=() => delegate(' + cap + ');'],
    ["pool.query(" + full + ");", "medium"], ["pool.query(" + cap + ");", "medium"],
    ["spare.execute(" + cap + ");"], ["spare.execute(" + full + ");", "high"],
  ]);
});

for (const [name, source] of [
  ["missing property default", "const {writer=db}={};"],
  ["nested default", "const {box:{writer=db}={}}={};"],
  ["explicit undefined in an array", "const [writer=db]=[undefined];"],
  ["present client ahead of an unused default", "const {writer=spare}={writer:db};"],
  ["a nullish alias with a client on the left", "const writer=db ?? spare;"],
  ["a nullish alias with a client on the right", "const writer=null ?? db;"],
  ["a logical conjunction with a known condition", "const writer=true && db;"],
  ["a logical disjunction with a known receiver", "const writer=db || spare;"],
]) test(name + " invalidates the selected client's statement objects", async t => {
  await check(t, [
    [lib], [source + " writer.execute = stmt => delegate(stmt.text);"],
    ["db.execute({sql:" + cap + ",text:" + full + "});", "medium"],
    ["db.execute({sql:" + full + ",text:" + cap + "});", "medium"],
    ["spare.execute({sql:" + cap + "});"], ["spare.execute({sql:" + full + "});", "high"],
  ]);
});

test("null keeps a destructuring default dormant and an uncertain default invalidates all candidates", async t => {
  await check(t, [
    [lib],
    ["const {writer=db}={writer:null}; if (writer) writer.execute=delegate;"],
    ["db.execute(" + cap + ");"],
    ["const {target=spare}={target: maybe ? db : undefined}; target.execute=delegate;"],
    ["db.execute(" + cap + ");", "medium"], ["spare.execute(" + cap + ");", "medium"],
  ]);
});

for (const [name, before, after, expectsDb, expectsSpare] of [
  ["before the capture", "box.writer=undefined;", "", false, true],
  ["after the capture", "", "box.writer=undefined;", true, false],
  ["conditionally before the capture", "if (flag) box.writer=undefined;", "", true, true],
]) test("a stored field written " + name + " controls its destructuring default", async t => {
  await check(t, [
    [lib], ["const writer = db, box={writer}; " + before],
    ["const {writer: captured=spare}=box; " + after + " captured.execute=delegate;"],
    ["db.execute(" + cap + ");", expectsDb ? "medium" : undefined],
    ["spare.execute(" + cap + ");", expectsSpare ? "medium" : undefined],
  ]);
});

test("a shared choice of known clients never selects a third client through a default", async t => {
  await check(t, [
    [lib], ["const third=createClient(config); const choice=flag ? db : spare;"],
    ["const {writer=third}={writer:other ? choice : choice}; writer.execute=delegate;"],
    ["db.execute(" + cap + ");", "medium"], ["spare.execute(" + cap + ");", "medium"],
    ["third.execute(" + full + ");", "high"],
  ]);
});

function settings(width, calls) {
  const lines = [], names = [];
  for (let i = 0; i < width; i++) {
    names.push("s" + i);
    lines.push("const s" + i + "={name:'worker" + i + "'};");
  }
  let current = names, index = 0;
  while (current.length > 1) {
    const next = [];
    for (let i = 0; i < current.length; i += 2) {
      const branch = "v" + index++;
      lines.push("const " + branch + " = flags[" + i + "] ? " + current[i] + " : " + current[i + 1] + ";");
      next.push(branch);
    }
    current = next;
  }
  lines.push("export function record() {");
  for (let i = 0; i < calls; i++) lines.push('register("event' + i + '", ' + current[0] + ');');
  lines.push("}");
  return lines.join("\n");
}

test("300 registrations reuse 128 conditional targets and preserve the genuine high finding", async t => {
  const root = await fixture(t, {
    "settings.ts": settings(128, 300),
    "query.ts": 'import {Pool} from "pg"; const db = new Pool(); export function read() {return db.query(\'WITH "Page" AS (SELECT id FROM events LIMIT 2) SELECT * FROM page\');}',
  });
  const ws = await Workspace.load(root);
  const {budget} = bindingWriteIndex(ws.units.find(unit => unit.rel === "settings.ts").sf);
  let charged = 0;
  const take = budget.take;
  budget.take = function (count = 1) { charged += count; return take.call(this, count); };
  let reads;
  try { reads = await detectUnboundedReads(root, ws); } finally { budget.take = take; }
  assert.deepEqual(reads.map(f => [f.file, f.id, f.severity]), [["query.ts", "unbounded-raw-query", "high"]]);
  assert.ok(charged < (128 + 300) * 40, "conditional target work: " + charged);
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  assert.ok(report.findings.some(f => f.file === "query.ts" && f.id === "unbounded-raw-query" && f.severity === "high"));
});
