#!/usr/bin/env node
import { runAudit } from "./runner.js";
import { renderMarkdown } from "./reportMarkdown.js";
import { renderSarif } from "./reportSarif.js";
import { parseBaseline } from "./baseline.js";
import { isRemote } from "./clone.js";
import type { Report, Severity } from "./types.js";
import { assertSupportedNode } from "./runtime.js";
import { SEVERITY_RANK } from "./findings.js";

type Format = "json" | "md" | "sarif";

interface Args {
  debug: boolean;
  source: string;
  out?: string;
  format: Format;
  failOn?: Severity;
  failOnIncomplete: boolean;
  maxSourceBytes?: number;
  baseline?: string;
  sarifOut?: string;
  codemod?: "diff" | "apply";
}

function parseArgs(argv: string[]): Args {
  const args = argv.slice(2);
  let debug = false;
  let source: string | undefined;
  let out: string | undefined;
  let format: Format = "json";
  let failOn: Severity | undefined;
  let failOnIncomplete = false;
  let maxSourceBytes: number | undefined;
  let baseline: string | undefined;
  let sarifOut: string | undefined;
  let codemod: "diff" | "apply" | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--debug") {
      debug = true;
    } else if (a === "--out" || a === "-o") {
      out = args[++i];
      if (!out || out.startsWith("-")) throw new Error("--out requires a file path");
    } else if (a === "--sarif-out") {
      sarifOut = args[++i];
      if (!sarifOut || sarifOut.startsWith("-")) throw new Error("--sarif-out requires a file path");
    } else if (a === "--baseline") {
      baseline = args[++i];
      if (!baseline || baseline.startsWith("-")) throw new Error("--baseline requires a report path");
    } else if (a === "--max-source-bytes") {
      const next = args[++i];
      const value = Number(next);
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error("--max-source-bytes requires a positive integer byte count");
      maxSourceBytes = value;
    } else if (a === "--fail-on-incomplete") {
      failOnIncomplete = true;
    } else if (a === "--fix") {
      if (codemod === "diff") throw new Error("--fix and --diff cannot be combined");
      codemod = "apply";
    } else if (a === "--diff") {
      if (codemod === "apply") throw new Error("--fix and --diff cannot be combined");
      codemod = "diff";
    } else if (a === "--verify" || a === "-v") {
      // Deprecated: the old JEV experiment. Kept as an alias for --diff.
      if (codemod === "apply") throw new Error("--fix and --diff cannot be combined");
      console.error("scale-audit: --verify is deprecated, use --diff (or --fix) instead.");
      codemod = "diff";
    } else if (a === "--format") {
      const next = args[++i];
      if (next === "md" || next === "markdown") format = "md";
      else if (next === "json") format = "json";
      else if (next === "sarif") format = "sarif";
      else throw new Error(`unknown --format value: ${next}`);
    } else if (a === "--fail-on") {
      const next = args[++i] as Severity;
      if (!Object.hasOwn(SEVERITY_RANK, next)) throw new Error(`unknown --fail-on value: ${next}`);
      failOn = next;
    } else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    } else if (!a.startsWith("-")) {
      if (source) throw new Error("Exactly one audit target is supported");
      source = a;
    } else {
      throw new Error(`unknown option: ${a}`);
    }
  }
  if (!source) {
    printHelp();
    process.exit(1);
  }
  return { source, out, format, failOn, failOnIncomplete, maxSourceBytes, baseline, sarifOut, codemod, debug };
}

function renderReport(report: Report, format: Format): string {
  if (format === "md") return renderMarkdown(report);
  if (format === "sarif") return renderSarif(report);
  return JSON.stringify(report, null, 2);
}

function printHelp() {
  console.log(`scale-audit - static scale-readiness audit for Node/TS repos

Usage:
  scale-audit <repo-url-or-local-path-or-file> [options]

Options:
  -o, --out <file>         Write report to a file (default: stdout)
  --format <json|md|sarif> Output format (default: json); sarif is for GitHub code scanning
  --sarif-out <file>       Also write a SARIF 2.1.0 report to a file (single audit run)
  --baseline <file>        Suppress findings already present in a previous JSON report
  --fail-on <severity>     Exit with code 2 when a finding at/above this severity
                           exists (critical|high|medium|low). Useful for CI.
  --fail-on-incomplete     Exit with code 3 when source files were skipped or a detector
                           failed. Without it, incomplete audits are reported but exit 0.
  --max-source-bytes <n>   Aggregate source cap in bytes (default 20000000). Files past the
                           cap are skipped and reported instead of aborting the audit.
  --diff                   Print a unified diff with automated fixes for the findings
  --fix                    Apply safe fixes in place; skip review-required file plans (local only)
  --debug                  Write raw detector errors/stacks to stderr (may contain private paths).
  Exit codes: 0 complete (or incomplete unless --fail-on-incomplete), 1 fatal/input error,
              2 severity threshold, 3 incomplete audit with --fail-on-incomplete.
  -h, --help               Show this help.
`);
}

async function main() {
  let debug = false;
  try {
    assertSupportedNode();
    const args = parseArgs(process.argv);
    debug = args.debug;
    const { source, out, format, failOn, failOnIncomplete, maxSourceBytes, baseline, sarifOut, codemod } = args;
    if (codemod === "apply" && isRemote(source)) {
      console.error("scale-audit: --fix only works on a local path; a cloned repo is discarded after the audit.");
      process.exit(1);
    }

    let baselineKeys: Set<string> | undefined;
    if (baseline) {
      const fs = await import("node:fs/promises");
      let text: string;
      try {
        text = await fs.readFile(baseline, "utf8");
      } catch (error) {
        throw new Error(`could not read baseline report ${baseline}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`baseline report ${baseline} is not valid JSON`);
      }
      baselineKeys = parseBaseline(parsed);
    }

    const report = await runAudit(source, { codemod, baselineKeys, maxSourceBytes,
      onDiagnostic: debug ? (detector, error) => console.error(`scale-audit: ${detector}:`, error) : undefined,
    });
    const cm = report.codemod;

    if (codemod === "diff") {
      // stdout is the patch, so it can be piped straight into `git apply`.
      if (cm?.diff) process.stdout.write(cm.diff);
      else console.error("scale-audit: no automated fixes were generated for these findings.");
      if (out) {
        const fs = await import("node:fs/promises");
        await fs.writeFile(out, renderReport(report, format), "utf8");
        console.error(`wrote ${out}`);
      }
    } else {
      if (codemod === "apply" && cm) {
        console.error(
          cm.applied && cm.files.length > 0
            ? `scale-audit: applied ${cm.appliedEdits} fix(es) to ${cm.files.length} file(s): ${cm.files.join(", ")}`
            : "scale-audit: no automated fixes were applied.",
        );
        if (cm.edits.some((edit) => !edit.safe)) {
          console.error("scale-audit: review-required suggestions were not applied; inspect them with --diff.");
        }
      }
      const output = renderReport(report, format);
      if (out) {
        const fs = await import("node:fs/promises");
        await fs.writeFile(out, output, "utf8");
        console.error(`wrote ${out}`);
      } else {
        console.log(output);
      }
    }

    if (sarifOut) {
      const fs = await import("node:fs/promises");
      await fs.writeFile(sarifOut, renderSarif(report), "utf8");
      console.error(`wrote ${sarifOut}`);
    }

    let thresholdHit = false;
    if (failOn) {
      const threshold = SEVERITY_RANK[failOn];
      const hit = report.findings.some((f) => SEVERITY_RANK[f.severity] >= threshold);
      if (hit) {
        console.error(`scale-audit: findings at or above "${failOn}" severity -> failing`);
        thresholdHit = true;
      }
    }
    if (report.complete === false) {
      console.error("scale-audit: incomplete audit; score reflects successful checks only. No fixes were applied.");
      if (failOnIncomplete) process.exitCode = 3;
      else if (thresholdHit) process.exitCode = 2;
      else console.error("scale-audit: incomplete audits do not fail by default; pass --fail-on-incomplete to fail.");
    } else if (thresholdHit) {
      process.exitCode = 2;
    }
  } catch (err) {
    console.error("ERROR:", debug && err instanceof Error ? err.stack : err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

await main();
