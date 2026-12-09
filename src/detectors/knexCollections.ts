import ts from "typescript";
import { bindingWriteIndex, statementList, symbolOf } from "../bindings.js";
import { StaticValueCache, staticExpression } from "../staticValues.js";
import { isExpressionWrapper } from "./common.js";
import { localUses } from "./sqlExpressions.js";

const combinators = new Set(["all", "allSettled", "any", "race"]);
const collections = new WeakMap<ts.Expression, boolean>();
const captures = new StaticValueCache("preserve");

export function promiseMethod(call: ts.CallExpression): string | undefined {
  const method = call.expression;
  if (!ts.isPropertyAccessExpression(method) || !ts.isIdentifier(method.expression)) return;
  if (method.expression.text === "Promise" && !symbolOf(method.expression)) return method.name.text;
}

/** Promise combinators assimilate each array element. Returning the array itself leaves its builders lazy. */
export function knexCollectionConsumed(collection: ts.Expression): boolean {
  const cached = collections.get(collection);
  if (cached !== undefined) return cached;
  const budget = bindingWriteIndex(collection.getSourceFile()).budget;
  const pending: ts.Expression[] = [collection];
  const seen = new Set<ts.Expression>();
  const unknownUses: ts.Node[] = [];
  let firstRead: ts.CallExpression | undefined;
  while (pending.length) {
    budget.take();
    const value = pending.pop()!;
    if (seen.has(value)) continue;
    seen.add(value);
    const parent = value.parent;
    if (isExpressionWrapper(parent)) {
      pending.push(parent);
    } else if (ts.isVariableDeclaration(parent) && parent.initializer === value) {
      const uses = localUses(parent);
      if (!uses) unknownUses.push(parent);
      else for (const use of uses) { budget.take(); pending.push(use); }
    } else if (ts.isCallExpression(parent) && parent.arguments[0] === value && combinators.has(promiseMethod(parent) ?? "")) {
      if (staticExpression(value, new Set(), budget, captures) === collection
        && (!firstRead || parent.pos < firstRead.pos)) firstRead = parent;
    } else if (!ts.isVoidExpression(parent) && !ts.isExpressionStatement(parent)) {
      unknownUses.push(parent);
    }
  }
  // An opaque use before consumption could replace or remove an element.
  const block = firstRead && statementList(firstRead);
  const consumed = !!firstRead && unknownUses.every(use => {
    budget.take();
    return use.pos > firstRead!.end && statementList(use) === block;
  });
  collections.set(collection, consumed);
  return consumed;
}
