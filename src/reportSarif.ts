import { createHash } from "node:crypto";
import { findingKey } from "./baseline.js";
import type { Finding, Report, Severity } from "./types.js";

type SarifLevel = "error" | "warning" | "note";

const LEVEL: Record<Severity, SarifLevel> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note",
  info: "note",
};

const HELP_URI = "https://github.com/Pradeeppilotdev/Scale-audit#detectors";

interface Rule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  defaultConfiguration: { level: SarifLevel };
  helpUri: string;
}

function artifactUri(file: string): string {
  return file.split("/").map(encodeURIComponent).join("/");
}

function fingerprint(finding: Finding): string {
  return createHash("sha256").update(findingKey(finding)).digest("hex");
}

/** SARIF rule names are identifiers; derive one from the kebab-case finding id. */
function ruleName(id: string): string {
  const name = id.split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1)).join("");
  return name || "ScaleAuditFinding";
}

/** SARIF 2.1.0 report for GitHub code scanning. */
export function renderSarif(report: Report): string {
  const rules: Rule[] = [];
  const indexes = new Map<string, number>();
  for (const finding of report.findings) {
    if (indexes.has(finding.id)) continue;
    indexes.set(finding.id, rules.length);
    rules.push({
      id: finding.id,
      name: ruleName(finding.id),
      shortDescription: { text: `${finding.category} scale risk` },
      fullDescription: { text: finding.scaleTrigger },
      defaultConfiguration: { level: LEVEL[finding.severity] },
      helpUri: HELP_URI,
    });
  }

  const results = report.findings.map(finding => ({
    ruleId: finding.id,
    ruleIndex: indexes.get(finding.id)!,
    level: LEVEL[finding.severity],
    message: {
      text: `${finding.message}\n\nWhy it matters: ${finding.scaleTrigger}\n\nSuggested fix: ${finding.suggestedFix}`,
    },
    locations: [{
      physicalLocation: {
        artifactLocation: { uri: artifactUri(finding.file) },
        region: {
          startLine: Math.max(1, finding.line),
          startColumn: Math.max(1, finding.column ?? 1),
          ...(finding.snippet ? { snippet: { text: finding.snippet } } : {}),
        },
      },
    }],
    partialFingerprints: { "scaleAuditFinding/v1": fingerprint(finding) },
    properties: { category: finding.category, confidence: finding.confidence, severity: finding.severity },
  }));

  const invocation = report.complete === false
    ? {
        executionSuccessful: false,
        toolExecutionNotifications: [{
          level: "warning",
          message: { text: "Incomplete audit: source files were skipped or detectors failed; findings and score cover analyzed source only." },
        }],
      }
    : { executionSuccessful: true };

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "scale-audit",
          fullName: report.analyzer?.name ?? "scale-audit",
          version: report.analyzer?.version ?? "unknown",
          informationUri: "https://github.com/Pradeeppilotdev/Scale-audit",
          rules,
        },
      },
      columnKind: "utf16CodeUnits",
      invocations: [invocation],
      results,
    }],
  };
  return JSON.stringify(sarif, null, 2);
}
