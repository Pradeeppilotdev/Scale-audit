import type { Finding, ScoreInterpretation, Severity } from "./types.js";

const SEVERITY_WEIGHT: Record<Finding["severity"], number> = {
  critical: 20,
  high: 10,
  medium: 5,
  low: 2,
  info: 0,
};

/**
 * One repeated issue class (e.g. 100 unbounded reads) should not dominate the
 * score. Within a family the penalty decays geometrically, so the worst
 * finding counts in full and each further one counts half as much.
 */
const FAMILY_PENALTY_CAP = 20;
const DECAY = 0.5;

/**
 * How much each category matters to scale-readiness.
 *
 * Data access and concurrency break first and hardest, so they dominate the
 * headline score; documentation-level categories barely move it.
 */
const CATEGORY_WEIGHT: Record<string, number> = {
  DB: 4,
  Concurrency: 4,
  Connection: 3,
  Resilience: 3,
  "I/O": 2,
  Correctness: 3,
  Performance: 1,
  Observability: 1,
  Deps: 1,
};

const DEFAULT_CATEGORY_WEIGHT = 1;

export interface CategoryScore {
  category: string;
  /** 0-100; 100 means no scored findings were detected in this category. */
  score: number;
  findings: number;
  /** Penalty points deducted from 100. */
  penalty: number;
  weight: number;
}

/**
 * Score a set of findings.
 *
 * The headline is a weighted average of the per-category scores, not a sum of
 * penalties. Summing penalties made every mature repository score 0, which
 * told the user nothing; averaging per category keeps the number meaningful
 * and shows *where* the risk actually is.
 */
export function scoreFindings(findings: Finding[]): { score: number; categories: CategoryScore[] } {
  const byFamily = new Map<string, Finding[]>();
  for (const f of findings) {
    const key = JSON.stringify([f.category, f.id]);
    const arr = byFamily.get(key) ?? [];
    arr.push(f);
    byFamily.set(key, arr);
  }

  const byCategory = new Map<string, { penalty: number; findings: number }>();
  for (const familyFindings of byFamily.values()) {
    const category = familyFindings[0].category;
    const bucket = byCategory.get(category) ?? { penalty: 0, findings: 0 };
    bucket.penalty += familyPenalty(familyFindings);
    bucket.findings += familyFindings.length;
    byCategory.set(category, bucket);
  }

  // Keep the denominator fixed: adding a newly affected category must never
  // dilute the penalty from existing findings. Unknown categories also add
  // penalties against this same baseline.
  for (const category of Object.keys(CATEGORY_WEIGHT)) {
    if (!byCategory.has(category)) byCategory.set(category, { penalty: 0, findings: 0 });
  }
  const categories: CategoryScore[] = [];
  let weightedPenalty = 0;
  const totalWeight = Object.values(CATEGORY_WEIGHT).reduce((sum, weight) => sum + weight, 0);
  for (const [category, bucket] of byCategory) {
    const weight = CATEGORY_WEIGHT[category] ?? DEFAULT_CATEGORY_WEIGHT;
    const sub = Math.max(0, Math.round(100 - bucket.penalty));
    categories.push({ category, score: sub, findings: bucket.findings, penalty: Math.round(bucket.penalty * 10) / 10, weight });
    weightedPenalty += Math.min(100, bucket.penalty) * weight;
  }

  categories.sort((a, b) => a.score - b.score);
  const score = Math.max(0, Math.min(100, Math.floor(100 - weightedPenalty / totalWeight)));
  return { score, categories };
}

/**
 * The penalty for one issue class.
 *
 * Findings are ordered worst-first; the first counts in full, the second
 * counts half, the third a quarter, and so on. That way a class with one
 * serious problem and a class with two hundred trivial ones end up close,
 * without a single class being able to zero the whole repository.
 */
function effectiveWeight(f: Finding): number {
  return SEVERITY_WEIGHT[f.severity] * (f.confidence === "low" ? 0.5 : 1);
}

export function familyPenalty(findings: Finding[]): number {
  const sorted = [...findings].sort((a, b) => effectiveWeight(b) - effectiveWeight(a));
  let penalty = 0;
  let factor = 1;
  for (const f of sorted) {
    penalty += effectiveWeight(f) * factor;
    factor *= DECAY;
  }
  return Math.min(penalty, FAMILY_PENALTY_CAP);
}

/** Presentation metadata only: this never changes scoring or CI thresholds. */
export function interpretScore(findings: Finding[], complete?: boolean): ScoreInterpretation {
  const bySeverity: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) bySeverity[finding.severity]++;
  const highPriorityFindings = bySeverity.critical + bySeverity.high;
  let reviewMessage: string;
  if (highPriorityFindings) {
    reviewMessage = `${highPriorityFindings} high-priority finding(s) (${bySeverity.critical} critical, ${bySeverity.high} high) require review regardless of the score.`;
  } else if (bySeverity.medium + bySeverity.low) {
    reviewMessage = `${bySeverity.medium + bySeverity.low} medium/low finding(s) remain for review. Runtime capacity and production readiness remain unverified.`;
  } else if (bySeverity.info) {
    reviewMessage = `${bySeverity.info} informational finding(s). No scored findings were detected; runtime capacity and production readiness remain unverified.`;
  } else {
    reviewMessage = "No findings were detected by the current checks. Runtime capacity and production readiness remain unverified.";
  }
  if (complete === false) reviewMessage = `Incomplete audit: some checks failed or source files were skipped. ${reviewMessage}`;
  return {
    model: "weighted-static-findings-v1",
    meaning: "A weighted summary of detected static findings. Runtime capacity and production readiness remain unverified.",
    categoryMeaning: "A category score of 100 means no scored findings were detected in that category. Categories with no findings may still contain unsupported or unresolved risks.",
    calculation: "Category weights use a fixed nine-category baseline. Within each finding family, the worst finding has full weight and subsequent weights halve, capped at 20 penalty points per family. Low-confidence findings receive half weight. Repeated high-severity findings can coexist with a high overall score.",
    familyPenaltyCap: FAMILY_PENALTY_CAP,
    subsequentFindingMultiplier: DECAY,
    bySeverity,
    highPriorityFindings,
    reviewMessage,
  };
}

export interface AuditOptions {
  /** Opt-in local diagnostics. Never included in serialized reports. */
  onDiagnostic?: (detector: string, error: unknown) => void;
  /** "diff" generates a patch, "apply" also writes it to disk. */
  codemod?: "diff" | "apply";
  /** Aggregate source cap; files past it are skipped and the report is incomplete. */
  maxSourceBytes?: number;
  /** Findings already present in a previous report; matching entries are suppressed. */
  baselineKeys?: ReadonlySet<string>;
}
