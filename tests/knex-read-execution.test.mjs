import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

const setup = "import knex from 'knex'; const warehouse = knex({client:'pg'});";
const high = ["unbounded-read", "high"];
const raw = ["unbounded-raw-query", "high"];
const review = ["unbounded-read", "medium"];

async function check(t, rows, imports = setup, files = {}) {
  const root = await mkdtemp(join(tmpdir(), "scale-knex-execution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text);
  const source = [imports, ...rows.map(([body], i) => `export async function read${i}() { ${body} }`)];
  await writeFile(join(root, "route.ts"), source.join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors));
  const actual = report.findings.filter(f => f.id === "unbounded-raw-query" || f.id === "unbounded-read");
  assert.deepEqual(actual.map(f => [f.file, f.line, f.id, f.severity]).sort((a, b) => a[1] - b[1]),
    rows.flatMap(([, expected], i) => expected ? [["route.ts", i + 2, ...expected]] : []));
}

test("Knex uses the last effective limit, including a cleared zero or positive limit", async t => {
  await check(t, [
    ["return warehouse.select('id').from('events').limit(0).clear('limit');", high],
    ["return warehouse.select('id').from('events').limit(2).clear('limit');", high],
    ["return warehouse.select('id').from('events').limit(2).clear('order');"],
    ["return warehouse.select('id').from('events').limit(0).clear('order');"],
    ["return warehouse('events').clear('limit').limit(0);"],
    ["return warehouse('events').first().clear('limit');", high],
    ["return warehouse('events').clear('limit').first();"],
    ["const field = 'limit'; return warehouse('events').limit(2).clear(field);", high],
    ["return warehouse('events').limit(2).clear(field);", review],
    ["return warehouse('events').limit(2).limit(null);"],
  ]);
});

test("Knex-only modules identify direct, renamed and transaction table reads", async t => {
  await check(t, [
    ["return warehouse.select('id').from('events');", high],
    ["const archive = warehouse; return archive('events').where('id', '>', 0);", high],
    ["return warehouse('events').where('id', '>', 0).select('id');", high],
    ["return warehouse.from('events');", high],
    ["return warehouse('events').select('id').where('id', '>', 0);", high],
    ["return warehouse('events').first('id');"],
    ["return warehouse.transaction(async trx => trx.raw('SELECT id FROM events'));", raw],
    ["return warehouse.transaction(trx => trx('events').select('id'));", high],
    ["return warehouse.transaction(trx => trx['raw']('SELECT * FROM events'));", raw],
    ["return warehouse.transaction(trx => trx('events').limit(2));"],
    ["return warehouse.transaction(trx => trx.transaction(nested => nested('events')));", high],
    ["return warehouse.transaction(trx => { const handle=trx; return handle.raw('SELECT * FROM events LIMIT ?', [2]); });"],
    ["return transport.transaction(trx => trx.raw('SELECT id FROM events'));"],
    ["return warehouse.transaction(trx => { trx=unrelated; return trx('events'); });"],
    ["return warehouse('events').update({seen:true});"],
    ["return warehouse('events').count('*');"],
    ["return warehouse('events').count('*').groupBy('id');", high],
  ]);
});

test("Knex reads are attributed to execution, including captured queries, promises and composition", async t => {
  await check(t, [
    ["const unused = warehouse.raw('SELECT id FROM events'); return [];"],
    ["warehouse.raw('SELECT id FROM events');"],
    ["const src = warehouse.raw('SELECT id FROM events'); return warehouse.select('*').from(warehouse.raw('(?) AS page', [src])).limit(2);"],
    ["const src = warehouse.raw('SELECT id FROM events'); return warehouse.select('*').from(warehouse.raw('(?) AS page', [src]));", high],
    ["return warehouse.raw('SELECT id FROM events');", raw],
    ["const src = warehouse.raw('SELECT id FROM events'); const alias=src; return await alias;", raw],
    ["const src = warehouse.raw('SELECT id FROM events'); src.toSQL(); return src;", raw],
    ["return warehouse.select('id').from('events').toSQL();"],
    ["const q = warehouse('events').where({live:1}); return q.toQuery();"],
    ["const q = warehouse('events'); return q.then(handle);", high],
    ["return Promise.all([warehouse.raw('SELECT * FROM events')]);", raw],
    ["const jobs=[warehouse('events')]; const batch=jobs; return Promise.all(batch);", high],
    ["const jobs=[warehouse('events')]; return Promise.allSettled(jobs);", high],
    ["const jobs=[warehouse('events').limit(2)]; return Promise.race(jobs);"],
    ["const jobs=[warehouse('events')]; return jobs;"],
    ["const jobs=[warehouse('events')]; jobs.length=0; return Promise.all(jobs);"],
    ["const jobs=[warehouse('events')]; await Promise.all(jobs); jobs.length=0;", high],
    ["const jobs=[warehouse('events')]; return Promise.resolve(jobs);"],
    ["const jobs=[[warehouse('events')]]; return Promise.all(jobs);"],
    ["return Promise.resolve(warehouse('events'));", high],
    ["{ const Promise = custom; return Promise.resolve(warehouse('events')); }"],
    ["return warehouse('events').then(() => 1);", high],
    ["return flag ? warehouse('events') : [];", high],
    ["return false ? warehouse('events') : [];", undefined],
    ["return warehouse('events') && 1;"],
    ["return false && warehouse('events');"],
    ["return true || warehouse('events');"],
    ["return 1 ?? warehouse('events');"],
    ["return flag && warehouse('events');", high],
    ["return warehouse('events').withSchema('public');", high],
    ["return warehouse('events').modify(configure);", review],
    ["return (warehouse('events') as any).limit(2);"],
    ["return (warehouse('events') as any);", high],
    ["const q = warehouse.select('id').from('events').limit(1); alter(q); return q;", review],
    ["const q = warehouse.select('id').from('events'); q;"],
  ]);
});

test("inspecting a Knex builder alias first preserves the static capture depth limit", async t => {
  for (const warm of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "scale-knex-capture-depth-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const lines = [setup, "const q0 = warehouse('events');"];
    for (let i = 1; i <= 256; i++) lines.push(`const q${i} = q${i - 1};`);
    if (warm) lines.push("export function warm() { return q124; }");
    lines.push("export function deep() { return q256; }");
    await writeFile(join(root, "route.ts"), lines.join("\n"));
    const report = await runAudit(root);
    assert.equal(report.complete, false);
    assert.match(report.detectors.find(d => d.name === "detectUnboundedReads").reason, /Static expression recursion limit/);
  }
});

test("Knex allocations survive an import without granting unrelated selects a database identity", async t => {
  await check(t, [
    ["return storage.select('id').from('events');", high],
    ["return cache.select('id').from('events');"],
  ], "import {warehouse as storage} from './connection'; const cache=external;", {
    "connection.ts": "export {warehouse} from './store';",
    "store.ts": "import connect from 'knex'; export const warehouse=connect({client:'pg'});",
  });
});
