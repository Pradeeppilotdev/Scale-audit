import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAudit } from "../dist/runner.js";

const setup = "import knex from 'knex'; const warehouse=knex({client:'pg'});";
async function check(t, lines) {
  const root = await mkdtemp(join(tmpdir(), "scale-knex-returns-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, "route.ts"), [setup, ...lines.map(([source]) => source)].join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, true, JSON.stringify(report.detectors.filter(d => d.status !== "complete")));
  const reads = report.findings.filter(f => f.id === "unbounded-raw-query" || f.id === "unbounded-read");
  assert.deepEqual(reads.map(f => [f.line, f.severity]).sort((a, b) => a[0] - b[0]),
    lines.flatMap(([, finding], i) => finding ? [[i + 2, finding]] : []));
}

test("private synchronous factories apply the caller's operations before classifying a read", async t => {
  await check(t, [
    ["function make(){return warehouse('events');}"],
    ["const again=() => make();"],
    ["const same=make; same().toQuery();"],
    ["export function inspect(){return make().toSQL();}"],
    ["log(make().toQuery());"],
    ["export async function bounded(){return await again().limit(2);}"],
    ["export async function unbounded(){return await make();}", "high"],
    ["export function captured(){const q=make(); return q.first();}"],
    ["export function uncapped(){return again().limit(2).clear('limit');}", "high"],
    ["export async function alias(){return await same();}", "high"],
    ["async function assimilate(){return warehouse('events');}", "high"], ["assimilate();"],
  ]);
});

test("exposed and escaped synchronous factories retain coverage at their return", async t => {
  await check(t, [
    ["export function make(){return warehouse('events');}", "high"],
    ["function escaped(){return warehouse('events');}", "high"], ["receiveFactory(escaped);"],
    ["function opaque(){return warehouse('events');}", "high"], ["receiveQuery(opaque());"],
    ["function unknownResult(){return warehouse('events');}", "high"], ["const delegated=unknownResult(); receiveQuery(delegated);"],
    ["function selected(){return warehouse('events');}", "high"], ["export {selected};"],
  ]);
});

test("native collection callbacks only execute lazy read results when their elements are consumed", async t => {
  await check(t, [
    ["[1].map(() => warehouse('events'));"],
    ["await [1].map(() => warehouse('events'));"],
    ["[1].forEach(() => warehouse('events'));"],
    ["[1].filter(() => warehouse('events'));"],
    ["Promise.all([1].map(() => warehouse('events')));", "high"],
    ["Promise.all([1].map(() => warehouse('events').limit(2)));"],
    ["const input=[1]; const pending=input.map(() => warehouse('events'));", "high"], ["Promise.allSettled(pending);"],
    ["function factory(){return warehouse('events');}"], ["[1].map(factory);"],
    ["function consumed(){return warehouse('events');}", "high"], ["Promise.all([1].map(consumed));"],
    ["[1].map(async () => warehouse('events'));", "high"], ["[].map(async () => warehouse('events'));"],
    ["custom.map(() => warehouse('events'));", "high"],
  ]);
});

test("a patched array method cannot certify the callback's returned builder is discarded", async t => {
  await check(t, [
    ["const prototype = Array.prototype; prototype.map=custom;"],
    ["[1].map(() => warehouse('events'));", "high"],
    ["[1].forEach(() => warehouse('events'));"],
  ]);
});

test("many uses of a shared factory and array keep their own final row bounds", async t => {
  await check(t, [
    ["function make(){return warehouse('events');}"], ["const data = [1];"],
    ...Array.from({length:300}, () => ["make().toSQL(); data.map(() => make());"]),
    ["await make().limit(2);"], ["await make();", "high"],
  ]);
});

for (const warm of [false, true]) test((warm ? "warm" : "cold") + " private factory captures retain their static expression depth limit", async t => {
  const root = await mkdtemp(join(tmpdir(), "scale-knex-factory-depth-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const lines = [setup, "function make(){return warehouse('events');}", "const q0=make();"];
  for (let n = 1; n <= 256; n++) lines.push("const q" + n + "=q" + (n - 1) + ";");
  if (warm) lines.push("export function warm(){return q127;}");
  lines.push("export function deep(){return q256;}");
  await writeFile(join(root, "route.ts"), lines.join("\n"));
  const report = await runAudit(root);
  assert.equal(report.complete, false);
  assert.match(report.detectors.find(d => d.name === "detectUnboundedReads").reason, /Static expression recursion limit/);
});
