import { readRepoFile, walkRepo } from "../repoFiles.js";
import ts from "typescript";
import type { Finding } from "../types.js";
import type { FileContext } from "../context.js";
import { lastSegment } from "../context.js";
import { bindingWriteIndex, currentImportedBinding, currentInitializer, definitionOf, lexicalValue, projectFor, symbolOf } from "../bindings.js";
import { conditionNullish, conditionTruth } from "../conditionTruth.js";
import { staticExpression, staticProperties, StaticValueCache } from "../staticValues.js";
import type { AnalysisBudget } from "../analysisBudget.js";

export async function listSourceFiles(root: string): Promise<string[]> {
  const ignoredDirs = new Set([
    "node_modules", "dist", "build", "coverage", "venv", "test", "tests", "__tests__",
    "examples", "example", "docs", "benchmarks", "sandbox",
  ]);
  // Top-level integration/e2e trees are test harnesses by convention. Only
  // skip them at the repository root so a production `src/integration/`
  // directory is still analyzed.
  const ignoredRootDirs = new Set(["integration", "e2e"]);
  const files: string[] = [];
  for await (const { rel, directory } of walkRepo(root, {
    ignore: (rel, directory) => (directory && ignoredDirs.has(rel.split("/").at(-1)!))
      || (directory && !rel.includes("/") && ignoredRootDirs.has(rel))
      || /\.(test|spec)\./.test(rel),
  })) {
    if (directory || !/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(rel) || /\.d\.(?:ts|mts|cts)$/.test(rel)) continue;
    files.push(rel);
    if (files.length > 20_000) throw new Error("Repository source file count exceeds limit of 20000");
  }
  return files.sort();
}

export async function readFileSafe(root: string, rel: string): Promise<string | null> {
  return readRepoFile(root, rel);
}

export function parseSource(rel: string, content: string, module = /\.(mts|mjs)$/.test(rel)): ts.SourceFile | null {
  try {
    // Module context must be present during parsing: otherwise `await (x)` in
    // an import-free ESM file is parsed as a call to an identifier named await.
    const options: ts.CreateSourceFileOptions = { languageVersion: ts.ScriptTarget.Latest };
    if (module) {
      options.impliedNodeFormat = ts.ModuleKind.ESNext;
      options.setExternalModuleIndicator = file => { Object.assign(file, { externalModuleIndicator: true }); };
    }
    return ts.createSourceFile(rel, content, options, true, scriptKindOf(rel));
  } catch {
    return null;
  }
}

/**
 * Pick the right ScriptKind per extension.
 *
 * `.js` must be parsed as JS (not TS): the TypeScript parser enables JSX for
 * ScriptKind.JS, so JSX in a Next.js `pages/` file parses instead of silently
 * degrading into error nodes.
 */
export function scriptKindOf(rel: string): ts.ScriptKind {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (rel.endsWith(".js") || rel.endsWith(".mjs") || rel.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

export function locationOf(sf: ts.SourceFile, node: ts.Node): { line: number; column: number } {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: line + 1, column: character + 1 };
}

/** Reuse the parser's line offsets when extracting many findings from one file. */
export function sourceSnippetAt(source: ts.SourceFile, line: number): string {
  const starts = source.getLineStarts();
  const start = starts[Math.max(0, line - 2)];
  const next = starts[line + 1];
  const end = next === undefined ? source.text.length : next - 1;
  return source.text.slice(start, Math.min(end, start + 500));
}

export function makeFinding(partial: Omit<Finding, "snippet"> & { snippet?: string }): Finding {
  return { snippet: "", ...partial };
}

const PAGINATION_CHAIN = new Set(["limit", "take", "first", "top", "last", "perPage"]);

export function drizzleAllocation(receiver: ts.Expression): ts.CallExpression | undefined {
  const value = sqlAllocation(receiver);
  if (!value || !ts.isCallExpression(value)) return;
  const factory = currentImportedBinding(value.expression);
  if (factory?.name === "drizzle" && factory.module.startsWith("drizzle-orm/")) return value;
}

/** A SQL builder's select arguments are columns. Its chained methods set the cap. */
type SqlBuilder = "knex" | "drizzle" | "unknown";
export function sqlSelectBuilder(node: ts.CallExpression): SqlBuilder | undefined {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "select") return;
  const receiver = node.expression.expression;
  const allocation = sqlAllocation(receiver);
  if (!allocation) return;
  const builder = drizzleAllocation(receiver) ? "drizzle" : isKnexClient(receiver) || knexTableSource(receiver) ? "knex" : undefined;
  if (!builder) return;
  return sqlMethodUnchanged(receiver, "select", allocation) ? builder : "unknown";
}

export function knexTableSource(receiver: ts.Expression): boolean {
  const source = sqlAllocation(receiver);
  return !!source && ts.isCallExpression(source) && isKnexClient(source.expression) && source.arguments.length > 0;
}

/** Inspect the outermost cap first so later chained overrides win. */
export function chainedPagination(node: ts.CallExpression, builder?: SqlBuilder): "bounded" | "unbounded" | "unknown" | undefined {
  if (builder === "unknown") return "unknown";
  let outer: ts.Node = node;
  while (outer.parent && ((ts.isPropertyAccessExpression(outer.parent) && outer.parent.expression === outer)
    || (ts.isCallExpression(outer.parent) && outer.parent.expression === outer))) outer = outer.parent;
  let current: ts.Node = outer;
  while (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
    if (ts.isCallExpression(current)) {
      const expression = current.expression;
      if (ts.isPropertyAccessExpression(expression) && PAGINATION_CHAIN.has(expression.name.text)) {
        // Knex first() takes optional column names and sets LIMIT 1.
        if (builder === "knex" && expression.name.text === "first") return "bounded";
        const arg = current.arguments[0];
        const value = arg && builder ? sqlAllocation(arg) ?? arg : arg;
        if (!value || value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined")) return "unbounded";
        if (!ts.isNumericLiteral(value)) return "unknown";
        const limit = Number(value.text);
        const zeroRows = limit === 0 && builder !== undefined && expression.name.text === "limit";
        return limit > 0 || zeroRows ? "bounded" : "unbounded";
      }
      current = expression;
    } else current = current.expression;
  }
  return undefined;
}

export function hasChainedPagination(node: ts.CallExpression): boolean {
  return chainedPagination(node, sqlSelectBuilder(node)) === "bounded";
}

const STRONG_ORM_METHODS = new Set([
  "select",
  "all",
  "findMany",
  "findAll",
  "findUnique",
  "findUniqueOrThrow",
  "findFirstOrThrow",
  "findByPk",
  "aggregate",
  "count",
  "groupBy",
]);

const AMBIGUOUS_ORM_METHODS = new Set(["find", "findOne", "findFirst", "query"]);

export const DB_RECEIVER = /(^|\.)(prisma|db|database|knex|mongoose|sequelize|orm|connection|manager|(\w+)?repo(sitory)?)(\.|$)/i;

/**
 * Receivers that imply a database/queue client for write calls.
 *
 * Deliberately narrow: "pool" and "client" are excluded because plenty of
 * libraries have their own `pool`/`client` objects that are not databases.
 */
export const DB_WRITE_RECEIVER = /(^|\.)(prisma|db|database|redis|redisClient|knex|sequelize|mongoose|orm|conn|connection|sql)(\.|$)/i;

/**
 * Receiver names that are clearly business logic rather than data access.
 * `UserService.find()` is a very common false positive; `UserRepository.findMany()`
 * is a genuine database read, so "repository" is deliberately absent from this list.
 */
const NON_DATA_RECEIVER = /(Service|Controller|Resolver|Helper|Helpers|Util|Utils|Factory|Builder|Validator|Mapper|Serializer|Presenter|Formatter|Provider|Handler|Middleware|Guard|Strategy|Pipeline)$/;

// A destructured variable captures a stored member, whose identity is checked by writeReceiver.
const sqlValues = new StaticValueCache("preserve");

function sqlAllocation(receiver: ts.Expression): ts.Node | undefined {
  const declaration = ts.isIdentifier(receiver) ? symbolOf(receiver)?.valueDeclaration : undefined;
  const captured = declaration && ts.isVariableDeclaration(declaration) ? currentInitializer(declaration, receiver) : receiver;
  return captured && staticExpression(captured, new Set(), bindingWriteIndex(captured.getSourceFile()).budget, sqlValues);
}

type SqlIdentifierDialect = "postgres" | "sqlite";
type SqlFactory = "Pool" | "Client" | "libsql" | "knex";
const knexDialects = new WeakMap<ts.CallExpression, SqlIdentifierDialect | null>();

function pgConstructor(expression: ts.Expression): "Pool" | "Client" | undefined {
  const imported = currentImportedBinding(expression);
  return imported?.module === "pg" && (imported.name === "Pool" || imported.name === "Client") ? imported.name : undefined;
}

function sqlFactory(value: ts.Node | undefined): SqlFactory | undefined {
  if (!value) return;
  if (ts.isNewExpression(value)) return pgConstructor(value.expression);
  if (!ts.isCallExpression(value)) return;
  const factory = currentImportedBinding(value.expression);
  if (factory?.name === "createClient" && /^@libsql\/client(?:\/(?:node|web|http|ws|sqlite3))?$/.test(factory.module)) return "libsql";
  if (factory?.module === "knex" && ["default", "knex", "*"].includes(factory.name)) return "knex";
}

function checkoutPool(value: ts.Node | undefined): ts.Expression | undefined {
  if (!value) return;
  let call: ts.CallExpression;
  if (ts.isParameter(value)) {
    const callback = value.parent;
    if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters[1] !== value
      || !ts.isCallExpression(callback.parent) || callback.parent.arguments.length !== 1 || callback.parent.arguments[0] !== callback
      || bindingWriteIndex(value.getSourceFile()).writes.has(value)) return;
    call = callback.parent;
  } else {
    if (!ts.isCallExpression(value) || value.arguments.length) return;
    call = value;
  }
  const member = call.expression;
  if (!(ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) || sqlMember(member) !== "connect") return;
  const origin = sqlAllocation(member.expression);
  if (origin && ts.isNewExpression(origin) && pgConstructor(origin.expression) === "Pool") return member.expression;
}

// Pool.connect() returns a promise. Follow the capture at each alias's own
// initializer so that awaiting one alias does not turn the promise itself into a client.
const awaitedSqlValues = new WeakMap<ts.Node, boolean>();
function awaitedSqlValue(receiver: ts.Expression): boolean {
  const budget = bindingWriteIndex(receiver.getSourceFile()).budget, path = new Set<ts.Node>();
  let node: ts.Node | undefined = receiver, awaited = false;
  while (node && !path.has(node)) {
    budget.take();
    const cached = awaitedSqlValues.get(node);
    if (cached !== undefined) { awaited = cached; break; }
    path.add(node);
    if (ts.isAwaitExpression(node)) { awaited = true; break; }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) { node = node.expression; continue; }
    if (!(ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) break;
    const direct: ts.Declaration | undefined = symbolOf(node)?.valueDeclaration;
    const decl: ts.Declaration | undefined = direct && ts.isVariableDeclaration(direct) ? direct : definitionOf(node);
    node = decl && ts.isVariableDeclaration(decl) ? currentInitializer(decl, node) : undefined;
  }
  for (const visited of path) { budget.take(); awaitedSqlValues.set(visited, awaited); }
  return awaited;
}

/** Identify direct and checked-out clients independently of the application's local name. */
export function isPostgresClient(receiver: ts.Expression): boolean {
  const value = sqlAllocation(receiver);
  return !!value && (ts.isNewExpression(value) && !!pgConstructor(value.expression)
    || !!checkoutPool(value) && (ts.isParameter(value) || awaitedSqlValue(receiver)));
}

export function isLibsqlClient(receiver: ts.Expression): boolean {
  return sqlFactory(sqlAllocation(receiver)) === "libsql";
}

/** Knex passes its transaction handle as the first argument of the callback. */
export function knexTransactionReceiver(value: ts.Node): ts.Expression | undefined {
  if (!ts.isParameter(value) || !ts.isIdentifier(value.name) || value.dotDotDotToken) return;
  const callback = value.parent;
  if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters[0] !== value) return;
  const call = callback.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== callback
    || bindingWriteIndex(value.getSourceFile()).writes.has(value)) return;
  const member = call.expression;
  if ((ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member)) && sqlMember(member) === "transaction") return member.expression;
}

const transactionFactories = new WeakMap<ts.ParameterDeclaration, ts.CallExpression | null>();

export function knexClientFactory(receiver: ts.Expression): ts.CallExpression | undefined {
  const path: { parameter: ts.ParameterDeclaration; receiver: ts.Expression; owner: ts.Node }[] = [];
  const seen = new Set<ts.ParameterDeclaration>();
  let value = sqlAllocation(receiver);
  let factory: ts.CallExpression | undefined;
  while (value && ts.isParameter(value)) {
    bindingWriteIndex(value.getSourceFile()).budget.take();
    const known = transactionFactories.get(value);
    if (known !== undefined) { factory = known ?? undefined; break; }
    if (seen.has(value)) break;
    seen.add(value);
    const parent = knexTransactionReceiver(value);
    const owner = parent && sqlAllocation(parent);
    if (!parent || !owner) break;
    path.push({ parameter: value, receiver: parent, owner });
    value = owner;
  }
  if (value && ts.isCallExpression(value) && sqlFactory(value) === "knex") factory = value;
  while (path.length) {
    const entry = path.pop()!;
    if (factory && !sqlMethodUnchanged(entry.receiver, "transaction", entry.owner, "knex")) factory = undefined;
    transactionFactories.set(entry.parameter, factory ?? null);
  }
  return factory;
}

export function isKnexClient(receiver: ts.Expression): boolean {
  return !!knexClientFactory(receiver);
}

// A per-project index keeps a method patched through one alias from acquiring
// driver evidence through another. A direct top-level write only affects later
// top-level calls; functions can be invoked after the patch.
const objectConstructor = Symbol("Object constructor");
const arrayPrototype = Symbol("Array prototype");
type SqlWriteKey = ts.Node | SqlFactory | symbol;
type SqlWrites = Map<SqlWriteKey, Map<string, ts.Statement | null>>;
const sqlMethodWrites = new WeakMap<object, SqlWrites>();
const writeReceivers = new WeakMap<ts.Node, ts.Node | null>();
const writeReceiverFields = new WeakMap<ts.ObjectLiteralExpression | ts.ArrayLiteralExpression, Map<string, ts.Node>>();
const poolClients = new WeakMap<ts.Node, symbol>();

/** Released clients can serve a later checkout from the same pool. */
function clientsOfPool(pool: ts.Node): symbol {
  let key = poolClients.get(pool);
  if (!key) { key = Symbol("checked-out pg clients"); poolClients.set(pool, key); }
  return key;
}

export function sqlMember(value: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  if (ts.isPropertyAccessExpression(value)) return value.name.text;
  return ts.isStringLiteralLike(value.argumentExpression) || ts.isNumericLiteral(value.argumentExpression) ? value.argumentExpression.text : undefined;
}

function storedSqlField(object: ts.Node | undefined, member: string, budget: AnalysisBudget): ts.Expression | undefined {
  if (!object || !(ts.isObjectLiteralExpression(object) || ts.isArrayLiteralExpression(object))) return;
  let fields = writeReceiverFields.get(object);
  if (!fields) {
    fields = ts.isObjectLiteralExpression(object) ? staticProperties(object, budget, new Set(), sqlValues) : new Map<string, ts.Node>();
    if (ts.isArrayLiteralExpression(object)) for (const [i, entry] of object.elements.entries()) {
      budget.take();
      if (ts.isSpreadElement(entry)) break;
      fields.set(String(i), entry);
    }
    writeReceiverFields.set(object, fields);
  }
  const stored = fields.get(member);
  return stored && ts.isExpression(stored) && stored.pos >= 0 ? stored : undefined;
}

const arrayBindingSlots = new WeakMap<ts.BindingElement, string>();
const receiverChoices = new WeakMap<ts.Node, readonly ts.Expression[]>();
const possibleUndefined = new WeakMap<ts.Node, boolean>();

// A default initializer runs on undefined (including an absent property), but not on null.
function writeValueKind(value: ts.Node | undefined): "object" | "null" | "undefined" | undefined {
  if (!value) return;
  if (value.kind === ts.SyntaxKind.NullKeyword) return "null";
  if (ts.isVoidExpression(value) || ts.isIdentifier(value) && value.text === "undefined" && !lexicalValue(value)) return "undefined";
  if (ts.isNewExpression(value) || ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)
    || ts.isFunctionExpression(value) || ts.isArrowFunction(value) || ts.isFunctionDeclaration(value) || sqlFactory(value)) return "object";
}

function maySupplyUndefined(value: ts.Node | undefined, budget: AnalysisBudget): boolean {
  if (!value) return true;
  const pending = [value], seen = new Set<ts.Node>();
  while (pending.length) {
    budget.take();
    const node = pending.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const cached = possibleUndefined.get(node);
    if (cached === false) continue;
    if (cached === true) { possibleUndefined.set(value, true); return true; }
    const kind = writeValueKind(node);
    if (kind === "object" || kind === "null") continue;
    if (!kind && ts.isExpression(node) && conditionNullish(node, budget) === false) continue;
    if (ts.isConditionalExpression(node) || shortCircuitSelection(node)) {
      let unknown = false;
      for (const choice of sqlReceiverChoices(node, budget)!) {
        const result = sqlAllocation(choice);
        if (result) pending.push(result); else unknown = true;
      }
      if (!unknown) continue;
    }
    possibleUndefined.set(value, true);
    return true;
  }
  budget.take(seen.size);
  for (const node of seen) possibleUndefined.set(node, false);
  return false;
}

function destructuredSqlValues(element: ts.BindingElement, budget: AnalysisBudget): ts.Expression[] {
  const path: { field: string; fallback?: ts.Expression }[] = [];
  let binding = element;
  while (!binding.dotDotDotToken) {
    budget.take();
    const pattern = binding.parent;
    let field: string | undefined;
    if (ts.isArrayBindingPattern(pattern)) {
      if (!arrayBindingSlots.has(binding)) for (const [i, entry] of pattern.elements.entries()) {
        budget.take();
        if (ts.isBindingElement(entry)) arrayBindingSlots.set(entry, String(i));
      }
      field = arrayBindingSlots.get(binding);
    } else {
      const name = binding.propertyName ?? binding.name;
      if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) field = name.text;
    }
    if (field === undefined) return [];
    path.push({field, fallback:binding.initializer});
    const parent = pattern.parent;
    if (ts.isBindingElement(parent)) { binding = parent; continue; }
    if (!ts.isVariableDeclaration(parent) || !parent.initializer) return element.initializer ? [element.initializer] : [];
    let values = new Set<ts.Expression | undefined>([parent.initializer]);
    while (path.length) {
      const {field, fallback} = path.pop()!;
      const next = new Set<ts.Expression | undefined>();
      for (const source of values) {
        budget.take();
        const object = source && sqlAllocation(source);
        let stored = storedSqlField(object, field, budget), changed = false;
        const property = stored?.parent;
        if (property && (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
          && property.parent === object && bindingWriteIndex(property.getSourceFile()).writes.has(property)) {
          const current = currentInitializer(property, parent.initializer);
          if (current) stored = current; else changed = true;
        }
        const value = stored && sqlAllocation(stored), kind = writeValueKind(value);
        if (stored && kind !== "undefined") next.add(stored);
        if (fallback && (changed || maySupplyUndefined(value, budget))) next.add(fallback);
        // An opaque parent may supply a nested object with an absent member.
        if (!stored && !fallback && !(object && (ts.isObjectLiteralExpression(object) || ts.isArrayLiteralExpression(object)))) next.add(undefined);
      }
      values = next;
    }
    budget.take(values.size);
    return [...values].filter((value): value is ts.Expression => value !== undefined);
  }
  return [];
}

function shortCircuitSelection(value: ts.Node): value is ts.BinaryExpression {
  return ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    || value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || value.operatorToken.kind === ts.SyntaxKind.BarBarToken);
}

/** Only normal-completion paths that can supply the mutated receiver matter. */
function sqlReceiverChoices(value: ts.Node, budget: AnalysisBudget): readonly ts.Expression[] | undefined {
  const cached = receiverChoices.get(value);
  if (cached) return cached;
  let choices: readonly ts.Expression[];
  if (ts.isBindingElement(value)) choices = destructuredSqlValues(value, budget);
  else if (ts.isConditionalExpression(value)) {
    const truth = conditionTruth(value.condition, budget);
    choices = truth === undefined ? [value.whenTrue, value.whenFalse] : [truth ? value.whenTrue : value.whenFalse];
  } else if (shortCircuitSelection(value)) {
    const left = sqlAllocation(value.left), kind = writeValueKind(left);
    const literal = left && ts.isExpression(left) ? left : value.left;
    let useRight: boolean | undefined;
    if (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      useRight = kind === undefined ? conditionNullish(literal, budget) : kind !== "object";
    } else {
      const truth = kind === undefined ? conditionTruth(literal, budget) : kind === "object";
      if (truth !== undefined) useRight = truth === (value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken);
    }
    choices = useRight === undefined ? [value.left, value.right] : [useRight ? value.right : value.left];
  } else return;
  receiverChoices.set(value, choices);
  return choices;
}

// Follow stored clients for invalidation only. The write index records later
// values assigned into properties as escapes as well. A container cannot
// supply positive evidence about which driver executes a query.
function writeReceiver(target: ts.Expression, budget: AnalysisBudget): ts.Node | undefined {
  let value = sqlAllocation(target);
  const seen = new Set<ts.Node>();
  while (value && (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)
    || ts.isBindingElement(value) || ts.isConditionalExpression(value) || shortCircuitSelection(value))) {
    budget.take();
    if (writeReceivers.has(value)) { value = writeReceivers.get(value) ?? undefined; break; }
    if (seen.has(value)) { value = undefined; break; }
    seen.add(value);
    const choices = sqlReceiverChoices(value, budget);
    if (choices) {
      if (choices.length > 1) break;
      value = choices[0] && sqlAllocation(choices[0]);
      continue;
    }
    if (!(ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))) break;
    const decl = symbolOf(ts.isPropertyAccessExpression(value) ? value : value.argumentExpression)?.valueDeclaration;
    let field = decl && (ts.isPropertyAssignment(decl) ? decl.initializer : ts.isShorthandPropertyAssignment(decl) ? decl.name : undefined);
    if (!field) {
      const member = sqlMember(value);
      if (member !== undefined) field = storedSqlField(sqlAllocation(value.expression), member, budget);
    }
    if (!field) break;
    value = sqlAllocation(field);
  }
  for (const visited of seen) { budget.take(); writeReceivers.set(visited, value ?? null); }
  return value;
}

function sqlGlobalHost(value: ts.Node): boolean {
  return ts.isIdentifier(value) && ["globalThis", "global", "window", "self"].includes(value.text) && !lexicalValue(value);
}

function sqlWriteTarget(value: ts.Node, receiver: ts.Expression, budget: AnalysisBudget): SqlWriteKey | undefined {
  if (ts.isParameter(value) && knexTransactionReceiver(value)) return value;
  if (ts.isIdentifier(value) && value.text === "Object" && !symbolOf(value)) return objectConstructor;
  if (ts.isCallExpression(value) && value.arguments[0]) {
    const callee = sqlAllocation(value.expression);
    if (callee && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      && sqlMember(callee) === "getPrototypeOf" && ts.isIdentifier(callee.expression)
      && (callee.expression.text === "Object" || callee.expression.text === "Reflect") && !symbolOf(callee.expression)) {
      return sqlPrototypeFactory(value.arguments[0], budget);
    }
  }
  const pool = checkoutPool(value);
  // Stored/destructured aliases can still write into a client after the
  // original await is no longer directly visible at the member assignment.
  if (pool && (ts.isParameter(value) || sqlAllocation(receiver) !== value || awaitedSqlValue(receiver))) {
    return clientsOfPool(sqlAllocation(pool)!);
  }
  if (ts.isNewExpression(value) || ts.isCallExpression(value)) return value;
  if (!(ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value))) return;
  const name = sqlMember(value);
  if (name === "Object" && sqlGlobalHost(value.expression)) return objectConstructor;
  if (name === "__proto__") return sqlPrototypeFactory(value.expression, budget);
  if (name !== "prototype") return;
  const imported = pgConstructor(value.expression);
  if (imported) return imported;
  const ctor = writeReceiver(value.expression, budget);
  if (ctor && (ts.isIdentifier(ctor) && ctor.text === "Array" && !lexicalValue(ctor)
    || (ts.isPropertyAccessExpression(ctor) || ts.isElementAccessExpression(ctor)) && sqlMember(ctor) === "Array" && sqlGlobalHost(ctor.expression))) return arrayPrototype;
  if (ctor && (ts.isPropertyAccessExpression(ctor) || ts.isElementAccessExpression(ctor)) && sqlMember(ctor) === "constructor") {
    return sqlPrototypeFactory(ctor.expression, budget);
  }
}

function sqlPrototypeFactory(receiver: ts.Expression, budget: AnalysisBudget): SqlFactory | symbol | undefined {
  const value = writeReceiver(receiver, budget);
  if (value && ts.isArrayLiteralExpression(value)) return arrayPrototype;
  return sqlFactory(value) ?? (checkoutPool(value) ? "Client" : undefined);
}

export const KNEX_AGGREGATES = new Set(["count", "countDistinct", "sum", "sumDistinct", "avg", "avgDistinct", "min", "max"]);
export const KNEX_READ_METHODS = new Set(["select", "from", "fromRaw", "table", "raw", "queryBuilder", "first", "pluck", ...KNEX_AGGREGATES]);
export const KNEX_ARRAY_CALLBACKS = new Set(["map", "flatMap", "forEach", "filter", "some", "every", "find", "findIndex"]);
const sqlMethods = new Set(["query", "execute", "connect", "all", "values", "run", "transaction", "assign", "defineProperties", ...KNEX_READ_METHODS, ...KNEX_ARRAY_CALLBACKS]);

/** Keep known unrelated descriptor/assign keys separate from an opaque escape. */
function writtenSqlMethods(node: ts.Node, target: ts.Expression, name: string | undefined, budget: AnalysisBudget): string[] {
  if (name !== undefined) return name === "__proto__" ? ["*"] : sqlMethods.has(name) ? [name] : [];
  if (!ts.isCallExpression(node) || node.arguments[0] !== target || !ts.isPropertyAccessExpression(node.expression)) return ["*"];
  const callee = node.expression;
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== "Object" || symbolOf(callee.expression)
    || (callee.name.text !== "assign" && callee.name.text !== "defineProperties")) return ["*"];
  // Keep a fallback entry in case this Object method has itself been replaced.
  const keys = new Set(["Object." + callee.name.text]);
  for (let i = 1; i < node.arguments.length; i++) {
    budget.take();
    const source = node.arguments[i];
    if (!ts.isObjectLiteralExpression(source)) return ["*"];
    for (const property of source.properties) {
      budget.take();
      const key = property.name;
      if (!key || !(ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) || key.text === "__proto__") return ["*"];
      if (sqlMethods.has(key.text)) keys.add(key.text);
    }
  }
  return [...keys];
}

interface SqlWriteContext { dead: boolean; statement: ts.Statement | null }
const writeContexts = new WeakMap<ts.Node, SqlWriteContext>();

function sqlWriteContext(node: ts.Node, budget: AnalysisBudget): SqlWriteContext {
  const path: ts.Node[] = [];
  let child = node;
  while (child.parent && !writeContexts.has(child)) {
    budget.take();
    path.push(child);
    child = child.parent;
  }
  let {dead, statement} = writeContexts.get(child) ?? {dead:false, statement:null};
  while (path.length) {
    budget.take();
    child = path.pop()!;
    const parent = child.parent;
    if (ts.isFunctionLike(child) || ts.isClassLike(child)) statement = null;
    else if (ts.isSourceFile(parent) && ts.isStatement(child)) statement = child;
    if (!dead && ts.isIfStatement(parent) && child !== parent.expression) {
      const truth = conditionTruth(parent.expression, budget);
      dead = truth !== undefined && truth !== (child === parent.thenStatement);
    } else if (!dead && ts.isConditionalExpression(parent) && child !== parent.condition) {
      const truth = conditionTruth(parent.condition, budget);
      dead = truth !== undefined && truth !== (child === parent.whenTrue);
    } else if (!dead && ts.isBinaryExpression(parent) && child === parent.right) {
      const op = parent.operatorToken.kind;
      dead = op === ts.SyntaxKind.AmpersandAmpersandToken && conditionTruth(parent.left, budget) === false
        || op === ts.SyntaxKind.BarBarToken && conditionTruth(parent.left, budget) === true
        || op === ts.SyntaxKind.QuestionQuestionToken && conditionNullish(parent.left, budget) === false;
    } else if (!dead && ts.isWhileStatement(parent) && child === parent.statement) {
      dead = conditionTruth(parent.expression, budget) === false;
    } else if (!dead && ts.isForStatement(parent) && parent.condition && (child === parent.statement || child === parent.incrementor)) {
      dead = conditionTruth(parent.condition, budget) === false;
    }
    writeContexts.set(child, {dead, statement});
  }
  return {dead, statement};
}

/** Cache the reachable write keys of each choice, including choices with no client targets. */
function sqlWriteKeys(target: ts.Expression, budget: AnalysisBudget, summaries: WeakMap<ts.Node, ReadonlySet<SqlWriteKey>>): Iterable<SqlWriteKey> {
  const root = writeReceiver(target, budget);
  if (!root) return [];
  const choices = sqlReceiverChoices(root, budget);
  if (!choices) {
    const key = sqlWriteTarget(root, target, budget);
    return key ? [key] : [];
  }
  const known = summaries.get(root);
  if (known) return known;
  type Frame = {value: ts.Node; choices: readonly ts.Expression[]; index: number; keys: Set<SqlWriteKey>; cycle: boolean};
  const frame = (value: ts.Node, choices: readonly ts.Expression[]): Frame => ({value, choices, index:0, keys:new Set(), cycle:false});
  const stack = [frame(root, choices)], active = new Set([root]);
  while (stack.length) {
    budget.take();
    const current = stack[stack.length - 1];
    let nested: ReadonlySet<SqlWriteKey>;
    if (current.index === current.choices.length) {
      active.delete(current.value);
      stack.pop();
      // A back edge can lead to more keys through an ancestor. Only the root's
      // closure is complete for that traversal; independent subtrees are reusable.
      if (!current.cycle || !stack.length) summaries.set(current.value, current.keys);
      if (!stack.length) return current.keys;
      if (current.cycle) stack[stack.length - 1].cycle = true;
      nested = current.keys;
    } else {
      const candidate = current.choices[current.index++];
      const value = writeReceiver(candidate, budget);
      if (!value) continue;
      const alternatives = sqlReceiverChoices(value, budget);
      if (!alternatives) {
        const key = sqlWriteTarget(value, candidate, budget);
        if (key) current.keys.add(key);
        continue;
      }
      if (active.has(value)) { current.cycle = true; continue; }
      const cached = summaries.get(value);
      if (!cached) { active.add(value); stack.push(frame(value, alternatives)); continue; }
      nested = cached;
    }
    budget.take(nested.size);
    for (const key of nested) stack[stack.length - 1].keys.add(key);
  }
  return [];
}

function writesForSqlClients(sf: ts.SourceFile): SqlWrites {
  const project = projectFor(sf), scope = project ?? sf, cached = sqlMethodWrites.get(scope);
  if (cached) return cached;
  const writes: SqlWrites = new Map();
  const targets = new WeakMap<ts.Node, ReadonlySet<SqlWriteKey>>();
  for (const file of project?.sources.values() ?? [sf]) {
    const index = bindingWriteIndex(file);
    for (const { node, receiver: target, name, global } of index.nativeWrites) {
      index.budget.take();
      if (global === "Object" || target && (name === "Object" || name === undefined) && sqlGlobalHost(target)) {
        if (!sqlWriteContext(node, index.budget).dead) writes.set(objectConstructor, new Map([["*", null]]));
        continue;
      }
      if (!target) continue;
      // These capture a value. The write to the stored member is indexed at its own site.
      if (ts.isReturnStatement(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)
        || ts.isShorthandPropertyAssignment(node) || ts.isArrayLiteralExpression(node)) continue;
      if (ts.isLiteralExpression(target) || ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)) continue;
      const members = writtenSqlMethods(node, target, name, index.budget);
      if (!members.length) continue;
      for (const key of sqlWriteKeys(target, index.budget, targets)) {
        index.budget.take(members.length);
        const { dead, statement } = sqlWriteContext(node, index.budget);
        if (dead) continue;
        const methods = writes.get(key) ?? new Map<string, ts.Statement | null>();
        for (const member of members) {
          const first = methods.get(member);
          if (first === undefined) methods.set(member, statement);
          else if (first && (!statement || first.getSourceFile() !== file || statement.pos < first.pos)) {
            methods.set(member, statement && first.getSourceFile() === file ? statement : null);
          }
        }
        writes.set(key, methods);
      }
    }
  }
  sqlMethodWrites.set(scope, writes);
  return writes;
}

export function sqlMethodUnchanged(receiver: ts.Expression, method: string, allocation: ts.Node, factory?: SqlFactory): boolean {
  return unchangedOn(receiver, method, factory ? [allocation, factory] : [allocation]);
}

export function knexMethodUnchanged(receiver: ts.Expression, method: string): boolean {
  const value = sqlAllocation(receiver);
  return !!value && !!knexClientFactory(receiver) && sqlMethodUnchanged(receiver, method, value, "knex");
}

export function knexArrayCallbackUnchanged(receiver: ts.Expression, method: string): boolean {
  return unchangedOn(receiver, method, [arrayPrototype]);
}

function unchangedOn(receiver: ts.Expression, method: string, keys: SqlWriteKey[]): boolean {
  const sf = receiver.getSourceFile(), writes = writesForSqlClients(sf);
  const members = [method, "*"];
  const builtins = writes.get(objectConstructor);
  if (builtins) for (const copy of ["assign", "defineProperties"]) {
    if (builtins.has(copy) || builtins.has("*") || builtins.has("Object.assign") || builtins.has("Object.defineProperties")) members.push("Object." + copy);
  }
  for (const key of keys) for (const member of members) {
    const write = writes.get(key)?.get(member);
    if (write === undefined) continue;
    if (!write || write.getSourceFile() !== sf || write.pos <= receiver.pos ||
        ts.findAncestor(receiver, node => ts.isFunctionLike(node) || ts.isClassLike(node))) return false;
  }
  return true;
}

function knexIdentifierDialect(factory: ts.CallExpression): SqlIdentifierDialect | undefined {
  const cached = knexDialects.get(factory);
  if (cached !== undefined) return cached ?? undefined;
  const options = factory.arguments[0] && asObjectLiteral(factory.arguments[0]);
  let dialect: SqlIdentifierDialect | undefined;
  if (options) {
    const budget = bindingWriteIndex(factory.getSourceFile()).budget;
    // Knex reads the final client option. A later spread or computed key may replace it.
    for (let i = options.properties.length - 1; i >= 0; i--) {
      budget.take();
      const prop = options.properties[i];
      if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) break;
      if (!(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) || prop.name.text !== "client") continue;
      if (ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer)) {
        switch (prop.initializer.text) {
          case "pg": case "postgres": case "postgresql": dialect = "postgres"; break;
          case "sqlite3": case "better-sqlite3": dialect = "sqlite"; break;
        }
      }
      break;
    }
  }
  knexDialects.set(factory, dialect ?? null);
  return dialect;
}

/** Attribute identifier folding to the client that receives this particular query. */
export function sqlIdentifierDialect(receiver: ts.Expression, method: string): SqlIdentifierDialect | undefined {
  const value = sqlAllocation(receiver);
  if (!value) return;
  if (method === "raw") {
    const knex = knexClientFactory(receiver);
    return knex && sqlMethodUnchanged(receiver, method, value, "knex") ? knexIdentifierDialect(knex) : undefined;
  }
  const factory = sqlFactory(value);
  if (method === "query") {
    const checkout = factory ? undefined : checkoutPool(value);
    if (checkout && (ts.isParameter(value) || awaitedSqlValue(receiver))) {
      const pool = sqlAllocation(checkout)!;
      if (sqlMethodUnchanged(checkout, "connect", pool, "Pool") && unchangedOn(receiver, "query", [clientsOfPool(pool), "Client"])) return "postgres";
      return;
    }
    // pg.Pool.query delegates to this.connect(), then to the leased client's query().
    if (factory === "Pool") {
      if (sqlMethodUnchanged(receiver, "connect", value, "Pool") && unchangedOn(receiver, method, [value, "Pool", clientsOfPool(value), "Client"])) return "postgres";
      return;
    }
  }
  if (!factory) return;
  let dialect: SqlIdentifierDialect | undefined;
  if (method === "query" && (factory === "Pool" || factory === "Client")) dialect = "postgres";
  else if (method === "execute" && factory === "libsql") dialect = "sqlite";
  return dialect && sqlMethodUnchanged(receiver, method, value, factory) ? dialect : undefined;
}

/**
 * True when the call is a database read.
 *
 * Capitalised receivers used to be assumed to be models, which flagged every
 * `UserService.find()` in the world. A capitalised receiver now needs evidence:
 * it is a known model (bound to a model factory, imported from an entity/model
 * path, or present in a Prisma schema) or the file imports an ORM.
 */
export function isOrmCall(node: ts.CallExpression, ctx?: FileContext): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const methodName = node.expression.name.getText();
  const receiver = node.expression.expression.getText();
  if (methodName === "select" || methodName === "all") {
    if (methodName === "select" && sqlSelectBuilder(node)) return true;
    const root = /^[A-Za-z_$][\w$]*/.exec(receiver)?.[0];
    const importedDb = root && ctx && [...ctx.imports].some(([module, bindings]) =>
      /^(?:knex|drizzle-orm(?:\/.*)?|kysely|@prisma\/client)$/.test(module) && bindings.has(root));
    if (!DB_RECEIVER.test(receiver) && !importedDb) return false;
  }

  const strong = STRONG_ORM_METHODS.has(methodName);
  const ambiguous = AMBIGUOUS_ORM_METHODS.has(methodName);
  if (!strong && !ambiguous) return false;

  // Array helpers take a callback as first argument; ORM reads never do.
  const first = node.arguments[0];
  if (first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) return false;

  if (methodName === "query" && isPostgresClient(node.expression.expression)) return true;

  // `UserService.find()` and friends are not database reads.
  if (NON_DATA_RECEIVER.test(receiver)) return false;

  if (strong) {
    if (DB_RECEIVER.test(receiver)) return true;
    if (!ctx) return true;
    // Strong method names are distinctive, but still need some signal that this
    // file talks to a database.
    return ctx.hasOrmImport || isKnownModel(receiver, ctx);
  }

  // Bare `client` is ambiguous (Apollo/SDK clients vs node-postgres).
  // Only treat as a DB call when it looks like raw SQL: client.query("...") or
  // client.query({ text: "..." }) — not client.query({ query: gql`...` }).
  if (/(^|\.)client$/.test(receiver)) {
    if (!first) return false;
    if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first) || ts.isTemplateExpression(first)) return true;
    const obj = asObjectLiteral(first);
    return Boolean(
      obj &&
        obj.properties.some(
          (p) =>
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText().replace(/['"]/g, "") === "text",
        ),
    );
  }

  if (DB_RECEIVER.test(receiver)) return true;

  // A capitalised receiver is only a model when we can prove it.
  return ctx ? isKnownModel(receiver, ctx) : /^[A-Z][A-Za-z0-9_]*$/.test(receiver);
}

/** True when the receiver is a model we have evidence for. */
export function isKnownModel(receiver: string, ctx: FileContext): boolean {
  // `mongoose.models.User`, `mongoose.model("User")` accessed off the namespace.
  const viaModels = receiver.match(/(^|\.)models\.([A-Za-z_$][\w$]*)$/);
  if (viaModels) {
    if (ctx.knownModels.has(viaModels[2])) return true;
    if (ctx.schemaModels.has(viaModels[2].toLowerCase())) return true;
    if (ctx.hasOrmImport) return true;
  }

  const seg = lastSegment(receiver);
  if (!seg) return false;
  if (ctx.knownModels.has(seg)) return true;
  if (ctx.schemaModels.has(seg.toLowerCase())) return true;
  return false;
}

export function isExpressionWrapper(node: ts.Node): node is ts.ParenthesizedExpression | ts.AsExpression | ts.TypeAssertion | ts.NonNullExpression | ts.SatisfiesExpression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
}

export function asObjectLiteral(expr: ts.Expression): ts.ObjectLiteralExpression | null {
  let val = expr;
  while (isExpressionWrapper(val)) val = val.expression;
  return ts.isObjectLiteralExpression(val) ? val : null;
}
