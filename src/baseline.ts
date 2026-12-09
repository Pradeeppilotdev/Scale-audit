import type { Finding } from "./types.js";
import { isRecord } from "./repoFiles.js";

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Identify a finding across audits without line or column numbers, so moving
 * code around does not invalidate a baseline. `snippetAt` includes one line of
 * leading context; the finding's own line is the anchor.
 */
export function findingKey(finding: Pick<Finding, "id" | "file" | "line" | "snippet" | "message">): string {
  const lines = finding.snippet.split(/\r?\n/);
  const index = finding.line > 1 && lines.length > 1 ? 1 : 0;
  const anchor = normalize(lines[index] ?? "") || normalize(finding.snippet) || normalize(finding.message);
  return JSON.stringify([finding.id, finding.file, anchor]);
}

/** Parse a previously written JSON report into suppressible finding keys. */
export function parseBaseline(value: unknown): Set<string> {
  if (!isRecord(value) || !Array.isArray(value.findings)) {
    throw new Error("baseline must be a scale-audit JSON report with a findings array");
  }
  const keys = new Set<string>();
  for (const [index, item] of value.findings.entries()) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.file !== "string"
      || typeof item.snippet !== "string" || typeof item.message !== "string") {
      throw new Error(`baseline findings[${index}] is not a valid finding`);
    }
    keys.add(findingKey({
      id: item.id,
      file: item.file,
      line: typeof item.line === "number" && Number.isSafeInteger(item.line) && item.line > 0 ? item.line : 1,
      snippet: item.snippet,
      message: item.message,
    }));
  }
  return keys;
}
