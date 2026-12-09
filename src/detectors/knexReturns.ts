import ts from "typescript";
import { bindingWriteIndex, symbolOf } from "../bindings.js";
import { StaticValueCache, staticExpression } from "../staticValues.js";
import { isExpressionWrapper, KNEX_ARRAY_CALLBACKS, knexArrayCallbackUnchanged, sqlMember } from "./common.js";
import { knexCollectionConsumed, promiseMethod } from "./knexCollections.js";
import { localUses } from "./sqlExpressions.js";

export type KnexReturnSite = ts.ReturnStatement | ts.ArrowFunction;
type Callable = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
interface Helper { returned: ts.Expression; callbackConsumes: boolean }
export const knexCompilers = new Set(["toSQL", "toQuery", "toString"]);
export const knexConsumers = new Set(["then", "catch", "finally", "asCallback", "stream", "pipe"]);
const helpers = new WeakMap<Callable, Helper | null>();
const arrays = new WeakMap<ts.Expression, ts.ArrayLiteralExpression | null>();
const nativeArrayUses = new WeakMap<ts.VariableDeclaration, boolean>();
const callableCaptures = new StaticValueCache("preserve");

function outside(node: ts.Node): ts.Node {
  while (isExpressionWrapper(node.parent)) { bindingWriteIndex(node.getSourceFile()).budget.take(); node = node.parent; }
  return node;
}

function callable(node: ts.Node): node is Callable {
  return ts.isArrowFunction(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node);
}

function methodCall(node: ts.Node): ts.CallExpression | undefined {
  const member = node.parent;
  if ((ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && member.expression === node
    && ts.isCallExpression(member.parent) && member.parent.expression === member) return member.parent;
}

function method(call: ts.CallExpression): string | undefined {
  const member = call.expression;
  if (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) return sqlMember(member);
}

/** Only treat visible, unmodified literal arrays as native callback receivers. */
function literalArray(receiver: ts.Expression): ts.ArrayLiteralExpression | undefined {
  const path = new Set<ts.Expression>(), budget = bindingWriteIndex(receiver.getSourceFile()).budget;
  let current = receiver, result: ts.ArrayLiteralExpression | undefined;
  while (!path.has(current)) {
    budget.take();
    const known = arrays.get(current);
    if (known !== undefined) { result = known ?? undefined; break; }
    path.add(current);
    if (ts.isArrayLiteralExpression(current)) { result = current; break; }
    if (isExpressionWrapper(current)) { current = current.expression; continue; }
    if (!ts.isIdentifier(current)) break;
    const local = symbolOf(current)?.valueDeclaration;
    if (!local || !ts.isVariableDeclaration(local) || !local.initializer) break;
    let intact = nativeArrayUses.get(local);
    if (intact === undefined) {
      intact = localUses(local)?.every(use => {
        budget.take();
        const call = methodCall(outside(use));
        return !!call && KNEX_ARRAY_CALLBACKS.has(method(call) ?? "");
      }) ?? false;
      nativeArrayUses.set(local, intact);
    }
    if (!intact) break;
    current = local.initializer;
  }
  budget.take(path.size);
  for (const entry of path) arrays.set(entry, result ?? null);
  return result;
}

function arrayCallback(at: ts.Node, fn: Callable): boolean | undefined {
  const value = outside(at), call = value.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== value) return;
  const member = call.expression;
  if (!(ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member))) return;
  const name = method(call);
  if (!name || !KNEX_ARRAY_CALLBACKS.has(name)) return;
  const array = literalArray(member.expression);
  if (!array || !knexArrayCallbackUnchanged(member.expression, name)) return;
  if (!array.elements.length) return false;
  if (fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return true;
  return (name === "map" || name === "flatMap") && knexCollectionConsumed(call);
}

function singleResult(fn: Callable): ts.Expression | undefined {
  const body = fn.body;
  if (!body || fn.asteriskToken || fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return;
  let returned: ts.Expression | undefined;
  if (!ts.isBlock(body)) returned = body;
  else {
    for (const statement of body.statements) {
      bindingWriteIndex(body.getSourceFile()).budget.take();
      if (ts.isReturnStatement(statement) && statement === body.statements.at(-1)) returned = statement.expression;
      else if (!ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement) && !ts.isFunctionDeclaration(statement)) return;
    }
  }
  while (returned && isExpressionWrapper(returned)) { bindingWriteIndex(body.getSourceFile()).budget.take(); returned = returned.expression; }
  if (returned && (ts.isCallExpression(returned) || ts.isIdentifier(returned) || ts.isPropertyAccessExpression(returned))) return returned;
}

function knownCallUse(call: ts.CallExpression): boolean {
  const budget = bindingWriteIndex(call.getSourceFile()).budget;
  const pending: ts.Node[] = [call], seen = new Set<ts.Node>();
  while (pending.length) {
    budget.take();
    const value = outside(pending.pop()!);
    if (seen.has(value)) continue;
    seen.add(value);
    const next = methodCall(value), parent = value.parent;
    if (next) {
      const name = method(next) ?? "";
      if (!knexCompilers.has(name) && !knexConsumers.has(name)) pending.push(next);
      continue;
    }
    if (ts.isVariableDeclaration(parent)) {
      const uses = localUses(parent);
      if (!uses) return false;
      for (const use of uses) { budget.take(); pending.push(use); }
    } else if (!(ts.isAwaitExpression(parent) || ts.isReturnStatement(parent) || ts.isArrowFunction(parent)
      || ts.isVoidExpression(parent) || ts.isExpressionStatement(parent) || ts.isArrayLiteralExpression(parent)
      || ts.isCallExpression(parent) && promiseMethod(parent))) return false;
  }
  return true;
}

function inspectHelper(fn: Callable): Helper | undefined {
  const returned = singleResult(fn);
  if (!returned) return;
  const direct = outside(fn), parent = direct.parent;
  let uses: readonly ts.Node[] | undefined;
  if (ts.isFunctionDeclaration(fn)) {
    if (bindingWriteIndex(fn.getSourceFile()).writes.has(fn)) return;
    uses = localUses(fn);
  } else if (ts.isVariableDeclaration(parent) && parent.initializer === direct) uses = localUses(parent);
  else if (ts.isCallExpression(parent) && parent.expression === direct) uses = [direct];
  if (!uses) return;
  const budget = bindingWriteIndex(fn.getSourceFile()).budget, seen = new Set<ts.Node>();
  budget.take(uses.length);
  const pending = [...uses];
  let callbackConsumes = false;
  while (pending.length) {
    budget.take();
    const use = pending.pop()!;
    if (seen.has(use)) continue;
    seen.add(use);
    const value = outside(use), call = value.parent;
    if (ts.isCallExpression(call) && call.expression === value && knownCallUse(call)) continue;
    if (ts.isVariableDeclaration(call) && call.initializer === value) {
      const aliases = localUses(call);
      if (!aliases) return;
      for (const alias of aliases) { budget.take(); pending.push(alias); }
      continue;
    }
    const callback = arrayCallback(value, fn);
    if (callback === undefined) return; // An export or opaque consumer can execute the returned builder.
    callbackConsumes ||= callback;
  }
  return { returned, callbackConsumes };
}

function helper(fn: Callable): Helper | undefined {
  const cached = helpers.get(fn);
  if (cached !== undefined) return cached ?? undefined;
  const result = inspectHelper(fn);
  helpers.set(fn, result ?? null);
  return result;
}

export function knexHelperResult(call: ts.CallExpression): ts.Expression | undefined {
  let expression: ts.Expression = call.expression;
  while (isExpressionWrapper(expression)) { bindingWriteIndex(call.getSourceFile()).budget.take(); expression = expression.expression; }
  let target: ts.Node | undefined = expression;
  if (ts.isIdentifier(expression)) {
    target = symbolOf(expression)?.valueDeclaration;
    if (target && ts.isVariableDeclaration(target)) {
      target = target.initializer;
      if (target && (ts.isIdentifier(target) || isExpressionWrapper(target))) {
        target = staticExpression(expression, new Set(), bindingWriteIndex(call.getSourceFile()).budget, callableCaptures);
      }
    }
  }
  return target && callable(target) ? helper(target)?.returned : undefined;
}

export function knexReturnObserved(site: KnexReturnSite): boolean {
  let fn: ts.Node | undefined = site;
  while (fn && !ts.isFunctionLike(fn)) { bindingWriteIndex(fn.getSourceFile()).budget.take(); fn = fn.parent; }
  if (!fn || !callable(fn)) return true;
  return arrayCallback(fn, fn) ?? helper(fn)?.callbackConsumes ?? true;
}
