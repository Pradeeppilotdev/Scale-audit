import { readFile } from "node:fs/promises";
import { AnalysisLimitError } from "./analysisBudget.js";
import { fingerprintRepo } from "./fingerprint.js";
import { resolveRepo } from "./clone.js";
import { detectNPlusOne } from "./detectors/n1.js";
import { detectUnboundedReads } from "./detectors/unbounded.js";
import { detectMissingIndexes } from "./detectors/missingIndex.js";
import { detectInProcessState } from "./detectors/inProcessState.js";
import { detectSyncIo } from "./detectors/syncIo.js";
import { detectOutboundTimeouts } from "./detectors/outboundTimeout.js";
import { detectUnboundedConcurrency } from "./detectors/unboundedConcurrency.js";
import { detectLifecycle } from "./detectors/lifecycle.js";
import { detectFloatingPromises } from "./detectors/floatingPromise.js";
import { detectSequentialAwaits } from "./detectors/sequentialAwait.js";
import { detectPerRequestClients } from "./detectors/perRequestClient.js";
import { detectReliability } from "./detectors/reliability.js";
import { detectQueueBackpressure } from "./detectors/queueBackpressure.js";
import type { Fingerprint, Finding, Report, DetectorStatus } from "./types.js";
import { Workspace } from "./workspace.js";
import { planCodemod, renderDiff, applyPlan, hasHttpEditCandidate } from "./codemod.js";
import { scoreFindings, interpretScore, type AuditOptions } from "./scoring.js";
import { assertSupportedNode } from "./runtime.js";
import { mergeFindings, SEVERITY_RANK } from "./findings.js";
import { findingKey } from "./baseline.js";

// Read our installed package metadata, never the audited project's code.
const analyzerPackage = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as { name: string; version: string };

/**
 * Detectors that need the parsed workspace. They all share one parse pass,
 * so adding a detector no longer costs another full re-parse of the repo.
 */
const DETECTORS = [
  detectNPlusOne,
  detectUnboundedReads,
  detectMissingIndexes,
  detectInProcessState,
  detectSyncIo,
  detectOutboundTimeouts,
  detectUnboundedConcurrency,
  detectLifecycle,
  detectFloatingPromises,
  detectSequentialAwaits,
  detectPerRequestClients,
  detectReliability,
  detectQueueBackpressure,
] as const;

export async function runAudit(input: string, options: AuditOptions = {}): Promise<Report> {
  assertSupportedNode();
  const { root, commit, cleanup, sourceFile } = await resolveRepo(input);
  try {
    const fingerprint = await fingerprintRepo(root, sourceFile);
    const ws = await Workspace.load(root, sourceFile, undefined, { maxSourceBytes: options.maxSourceBytes });

    const findingGroups: Finding[][] = [];
    // Invoke inside promises so synchronous throws are isolated too.
    const results = await Promise.allSettled(DETECTORS.map(d => Promise.resolve().then(() => d(root, ws))));
    const detectors: DetectorStatus[] = results.map((result, index) => {
      if (result.status === "fulfilled") {
        findingGroups.push(result.value);
        return { name: DETECTORS[index].name, status: "complete" };
      }
      // Never expose arbitrary exception text (paths/credentials) in HTTP reports.
      try { options.onDiagnostic?.(DETECTORS[index].name, result.reason); } catch { /* Diagnostics cannot discard a report. */ }
      const reason = result.reason instanceof AnalysisLimitError ? result.reason.message : "Detector failed internally";
      return { name: DETECTORS[index].name, status: "failed", reason };
    });
    const complete = detectors.every(d => d.status === "complete") && ws.coverage.skipped.length === 0 && ws.coverage.analyzed > 0;

    // Dependency-presence advisories are not vulnerability findings.
    findingGroups.push(dependencySignals(fingerprint));
    const merged = mergeFindings(findingGroups);
    merged.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

    // A baseline suppresses findings already acknowledged in an earlier report.
    // Filtering happens before scoring so the gate unblocks, but the report
    // still states how many were filtered so this is never silent.
    const suppressed: Finding[] = [];
    const findings = merged.filter(finding => {
      if (options.baselineKeys?.has(findingKey(finding))) { suppressed.push(finding); return false; }
      return true;
    });

    const { score, categories } = scoreFindings(findings);

    let firstBottleneck: Finding | null = null;
    const order: Finding["severity"][] = ["critical", "high", "medium", "low"];
    for (const sev of order) {
      const f = findings.find((x) => x.severity === sev);
      if (f) { firstBottleneck = f; break; }
    }

    const notes: string[] = [];
    for (const detector of detectors) {
      if (detector.status === "failed") notes.push(`Incomplete audit: ${detector.name} failed (${detector.reason}); its findings were omitted. The score reflects successful checks only.`);
    }
    if (ws.coverage.skipped.length || ws.coverage.analyzed === 0) {
      notes.push(`Incomplete source coverage: analyzed ${ws.coverage.analyzed} of ${ws.coverage.discovered} discovered source files; ${ws.coverage.skipped.length} skipped. The score reflects analyzed files only.`);
    }
    if (options.baselineKeys) {
      notes.push(suppressed.length
        ? `Baseline suppressed ${suppressed.length} pre-existing finding(s); only new findings are scored and reported.`
        : "Baseline supplied; no current findings matched it.");
    }
    if (sourceFile) notes.push("Single-file audit: findings and lifecycle checks are limited to this file; sibling source files were not analyzed.");
    if (!fingerprint.hasTests) notes.push("No tests detected; confidence in findings is lower.");
    if (!fingerprint.hasCI) notes.push("No CI configuration detected.");
    if (fingerprint.sourceFileCount > 20000) notes.push("Large repo; analysis may be incomplete due to caps.");

    const report: Report = {
      schemaVersion: 1,
      analyzer: { name: analyzerPackage.name, version: analyzerPackage.version },
      analysisScope: {
        purpose: "Static evidence of system-design risks in Node.js/TypeScript code",
        limitations: [
          "Complete means eligible source and detector execution completed; unsupported or unresolved runtime behavior may still hide findings.",
          "No deployment topology, production traffic, database query plans, or runtime capacity is verified.",
          "This is not a dependency vulnerability scan, comprehensive security audit, or TypeScript type check.",
        ],
      },
      complete,
      detectors,
      repo: input,
      coverage: ws.coverage,
      commit,
      scannedAt: new Date().toISOString(),
      fingerprint,
      findings,
      score,
      scoreInterpretation: interpretScore(findings, complete),
      firstBottleneck,
      notes,
      summary: buildSummary(findings, categories),
      ...(options.baselineKeys ? { baseline: { suppressed: suppressed.length } } : {}),
    };

    if (options.codemod) {
      let context = ws, httpContextComplete = !sourceFile && complete;
      if (sourceFile && complete && ws.units[0] && hasHttpEditCandidate(ws.units[0].sf, findings)) {
        // An entry outside a one-file audit can configure a shared HTTP
        // client. Read bounded context only for planning, and edit only the
        // selected findings. Detector scope and reported coverage stay local.
        try {
          context = await Workspace.load(root, undefined, ws, { maxSourceBytes: options.maxSourceBytes });
          httpContextComplete = !context.coverage.skipped.length && context.units.some(unit => unit.rel === sourceFile);
        } catch { httpContextComplete = false; }
      }
      const plan = planCodemod(root, findings, context.units.map(unit => unit.sf), httpContextComplete);
      const written = options.codemod === "apply" && complete ? applyPlan(root, plan) : [];
      report.codemod = {
        diff: renderDiff(plan),
        patched: plan.patched,
        unpatched: plan.unpatched,
        edits: plan.files.flatMap((f) => f.edits),
        manual: plan.manual,
        applied: written.length > 0,
        appliedEdits: plan.files.filter((file) => written.includes(file.file)).reduce((total, file) => total + file.edits.length, 0),
        files: written,
      };
    }

    return report;
  } finally {
    await cleanup();
  }
}

function buildSummary(findings: Finding[], categories: ReturnType<typeof scoreFindings>["categories"]): Report["summary"] {
  const bySeverity: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const byConfidence: Record<string, number> = {};
  for (const f of findings) {
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
    byConfidence[f.confidence] = (byConfidence[f.confidence] ?? 0) + 1;
  }
  return { total: findings.length, bySeverity, byCategory, byConfidence, categories };
}

function dependencySignals(fp: Fingerprint): Finding[] {
  const out: Finding[] = [];
  const deps = { ...fp.deps, ...fp.devDeps };
  // Presence alone cannot establish runtime footprint or a scalability defect.
  const heavy = ["moment", "lodash", "request", "bluebird"];
  for (const lib of heavy) {
    if (deps[lib]) {
      out.push({
        id: "heavy-dependency",
        category: "Deps",
        severity: "info",
        confidence: "low",
        file: "package.json",
        line: 1,
        snippet: `"${lib}": "${deps[lib]}"`,
        message: `Review runtime usage of dependency "${lib}"; package presence alone does not establish a scalability problem.`,
        scaleTrigger: "Runtime impact depends on which code is imported, workload, and deployment packaging.",
        suggestedFix: "Locate the owning workspace manifest and measure actual usage/footprint before deciding whether replacement is worthwhile. This advisory is not a vulnerability scan.",
      });
    }
  }
  if (deps["dotenv"] && !fp.hasCI) {
    // not a scale issue; skip
  }
  return out;
}
