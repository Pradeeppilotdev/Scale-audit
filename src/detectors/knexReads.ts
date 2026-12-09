import ts from "typescript";
import { bindingWriteIndex, currentInitializer, definitionOf, symbolOf } from "../bindings.js";
import { conditionNullish, conditionTruth } from "../conditionTruth.js";
import { StaticValueCache, staticExpression } from "../staticValues.js";
import { isExpressionWrapper, isKnexClient, knexMethodUnchanged, KNEX_AGGREGATES, KNEX_READ_METHODS, sqlMember } from "./common.js";
import { knexCollectionConsumed, promiseMethod } from "./knexCollections.js";
import { knexCompilers as compilers, knexConsumers as consumers, knexHelperResult, knexReturnObserved, type KnexReturnSite } from "./knexReturns.js";
import { localUses } from "./sqlExpressions.js";

type Pagination = "bounded" | "unbounded" | "unknown";
interface SelectQuery {
  kind: "select";
  table: boolean;
  pagination: Pagination;
  aggregate: boolean;
  grouped: boolean;
  trusted: boolean;
}
interface RawQuery { kind: "raw"; call: ts.CallExpression; trusted: boolean }
type Query = RawQuery | SelectQuery;

const writes = new Set(["insert", "update", "delete", "del", "truncate", "increment", "decrement", "upsert"]);
const modifiers = new Set(["clone", "as", "select", "columns", "column", "distinct", "distinctOn", "pluck",
  "join", "innerJoin", "leftJoin", "leftOuterJoin", "rightJoin", "rightOuterJoin", "fullOuterJoin", "crossJoin", "joinRaw",
  "orderBy", "orderByRaw", "offset", "withSchema", "clearOrder", "clearWhere", "clearHaving",
  "transacting", "connection", "timeout", "debug", "options", "forShare", "forUpdate", "skipLocked", "noWait"]);

function methodOn(value: ts.Node): string | undefined {
  const member = value.parent;
  if ((ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && member.expression === value
    && ts.isCallExpression(member.parent) && member.parent.expression === member) return sqlMember(member);
}

const observations = new WeakMap<ts.Node, boolean | KnexReturnSite>();
/** Knex builds a thenable. Compilation and interpolation do not execute the inner query. */
function observed(value: ts.Node): boolean | KnexReturnSite {
  const path: ts.Node[] = [];
  let current = value;
  let result: boolean | KnexReturnSite;
  for (;;) {
    const cached = observations.get(current);
    if (cached !== undefined) { result = cached; break; }
    const parent = current.parent;
    path.push(current);
    if (ts.isConditionalExpression(parent) && parent.condition !== current) {
      const truth = conditionTruth(parent.condition, bindingWriteIndex(parent.getSourceFile()).budget);
      if (truth !== undefined && truth !== (current === parent.whenTrue)) { result = false; break; }
      current = parent;
      continue;
    }
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(parent.operatorToken.kind)) {
      const op = parent.operatorToken.kind, budget = bindingWriteIndex(parent.getSourceFile()).budget;
      // A builder is a truthy object. As the left operand of && it is only tested.
      if (current === parent.left && op === ts.SyntaxKind.AmpersandAmpersandToken
        || current === parent.right && (op === ts.SyntaxKind.QuestionQuestionToken ? conditionNullish(parent.left, budget) === false
          : conditionTruth(parent.left, budget) === (op === ts.SyntaxKind.BarBarToken))) { result = false; break; }
      current = parent;
      continue;
    }
    if (isExpressionWrapper(parent)) {
      bindingWriteIndex(current.getSourceFile()).budget.take();
      current = parent;
      continue;
    }
    if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent) && parent.body === current) { result = parent; break; }
    result = ts.isAwaitExpression(parent) || consumers.has(methodOn(current) ?? "")
      || ts.isCallExpression(parent) && parent.arguments[0] === current && promiseMethod(parent) === "resolve"
      || ts.isArrayLiteralExpression(parent) && knexCollectionConsumed(parent);
    break;
  }
  for (const node of path) observations.set(node, result);
  return result;
}

const captures = new WeakMap<ts.VariableDeclaration, ts.Identifier | "multiple" | null>();
/** Another use can mutate this same builder before execution, even through an alias. */
function captureIsStable(declaration: ts.VariableDeclaration, read: ts.Expression): boolean {
  let change = captures.get(declaration);
  if (change === undefined) {
    change = null;
    const uses = localUses(declaration);
    if (!uses) change = "multiple";
    else for (const use of uses) {
      bindingWriteIndex(use.getSourceFile()).budget.take();
      let value: ts.Node = use;
      while (isExpressionWrapper(value.parent)) value = value.parent;
      if (observed(value) || compilers.has(methodOn(value) ?? "") || ts.isVoidExpression(value.parent)) continue;
      if (change) { change = "multiple"; break; }
      change = use;
    }
    captures.set(declaration, change);
  }
  return !change || change === read;
}

const constants = new StaticValueCache("preserve");
function constant(value: ts.Expression | undefined): ts.Node | undefined {
  return value && staticExpression(value, new Set(), bindingWriteIndex(value.getSourceFile()).budget, constants);
}

function applyMethod(query: Query, method: string, call: ts.CallExpression): Query | undefined {
  if (compilers.has(method) || consumers.has(method) || writes.has(method)) return;
  if (query.kind === "raw") return modifiers.has(method) ? query : { ...query, trusted: false };
  if (method === "from" || method === "table" || method === "fromRaw") return { ...query, table: true };
  if (method === "first") return { ...query, pagination: "bounded" };
  if (method === "limit") {
    const value = constant(call.arguments[0]);
    if (value && (ts.isNumericLiteral(value) || ts.isStringLiteralLike(value))) {
      const cap = Number.parseInt(value.text, 10);
      if (Number.isNaN(cap)) return query; // Knex ignores an invalid limit and preserves the previous one.
      return { ...query, pagination: cap >= 0 ? "bounded" : "unbounded" };
    }
    if (!value || value.kind === ts.SyntaxKind.NullKeyword) return query;
    return { ...query, pagination: "unknown" };
  }
  if (method === "clear") {
    const field = constant(call.arguments[0]);
    if (!field || !ts.isStringLiteralLike(field)) return { ...query, trusted: false };
    if (field.text === "limit") return { ...query, pagination: "unbounded" };
    if (field.text === "group") return { ...query, grouped: false };
    if (field.text === "columns" || field.text === "select") return { ...query, aggregate: false };
    return query;
  }
  if (KNEX_AGGREGATES.has(method)) return { ...query, aggregate: true };
  if (method === "groupBy" || method === "groupByRaw") return { ...query, grouped: true };
  if (method === "clearGroup") return { ...query, grouped: false };
  if (method === "clearSelect") return { ...query, aggregate: false };
  if (modifiers.has(method) || /^(?:(?:or|and)?where|(?:or|and)?having)/i.test(method)) return query;
  // Plugins and callbacks such as modify() can change the operation or its limit.
  return { ...query, trusted: false };
}

const queries = new WeakMap<ts.Expression, Query | null>();
const select: SelectQuery = { kind: "select", table: false, pagination: "unbounded", aggregate: false, grouped: false, trusted: true };

/** Resolve a consumed expression back to its Knex allocation. Cache each suffix of the receiver chain. */
function queryOf(expression: ts.Expression): Query | undefined {
  const path: { node: ts.Expression; method?: string; declaration?: ts.VariableDeclaration }[] = [];
  const visited = new Set<ts.Expression>();
  let current = expression, result: Query | undefined;
  for (;;) {
    const cached = queries.get(current);
    if (cached !== undefined) { result = cached ?? undefined; break; }
    if (visited.has(current)) break;
    visited.add(current);
    bindingWriteIndex(current.getSourceFile()).budget.take();
    const step: (typeof path)[number] = { node: current };
    path.push(step);
    if (isExpressionWrapper(current)) { current = current.expression; continue; }
    if (ts.isIdentifier(current) || ts.isPropertyAccessExpression(current)) {
      const local = symbolOf(current)?.valueDeclaration;
      const decl = local && ts.isVariableDeclaration(local) ? local : definitionOf(current);
      if (!decl || !ts.isVariableDeclaration(decl)) break;
      const value = currentInitializer(decl, current);
      if (!value) break;
      step.declaration = decl;
      current = value;
      continue;
    }
    if (!ts.isCallExpression(current)) break;
    const callee = current.expression;
    if ((ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee)) && current.arguments.length && isKnexClient(callee)) {
      result = { ...select, table: true };
      break;
    }
    if (!(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
      const returned = knexHelperResult(current);
      if (!returned) break;
      current = returned;
      continue;
    }
    const method = sqlMember(callee);
    if (!method) break;
    if (KNEX_READ_METHODS.has(method) && isKnexClient(callee.expression)) {
      const trusted = knexMethodUnchanged(callee.expression, method);
      if (method === "raw") result = { kind: "raw", call: current, trusted };
      else {
        result = { ...select, trusted };
        if (method !== "queryBuilder") result = applyMethod(result, method, current);
      }
      break;
    }
    step.method = method;
    current = callee.expression;
  }
  while (path.length) {
    const { node, method, declaration } = path.pop()!;
    if (result && method && ts.isCallExpression(node)) result = applyMethod(result, method, node);
    if (result && declaration) {
      // Validate the capture with the same depth-aware resolver as other SQL
      // values. A previously inspected alias cannot shorten the proof.
      const origin = constant(node);
      if (!origin || !ts.isCallExpression(origin)) result = undefined;
      else if (result.trusted && !captureIsStable(declaration, node)) result = { ...result, trusted: false };
    }
    queries.set(node, result ?? null);
  }
  return result;
}

export function observedKnexQuery(node: ts.Node): { raw: ts.CallExpression; trusted: boolean } | { pagination: Pagination } | undefined {
  if (!(ts.isCallExpression(node) || ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) return;
  const observation = observed(node);
  if (!observation) return;
  const query = queryOf(node);
  if (!query || observation !== true && !knexReturnObserved(observation)) return;
  if (query.kind === "raw") return { raw: query.call, trusted: query.trusted };
  if (query.table) return { pagination: !query.trusted ? "unknown" : query.aggregate && !query.grouped ? "bounded" : query.pagination };
}

/** The executed builder is reported once, with its final cap, at the consuming expression. */
export function isKnexSelect(node: ts.CallExpression): boolean {
  return ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "select" && queryOf(node)?.kind === "select";
}
