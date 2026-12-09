import ts from "typescript";
import { AnalysisBudget, AnalysisLimitError } from "../analysisBudget.js";
import { bindingWriteIndex, checkerFor, currentImportedBinding, lexicalValue, symbolOf } from "../bindings.js";
import { StaticValueCache, staticExpression } from "../staticValues.js";
import { drizzleAllocation, sqlMethodUnchanged } from "./common.js";

export interface RawQuery {
  name?: string;
  sql: string | null;
  parameter?: (position: number, spelling?: string) => number | null | undefined;
}

export type SqlRowBound = "bounded" | "unbounded" | "uncertain" | "runtime";
type DrizzleDialect = "postgres" | "sqlite" | undefined;
type ClassifySql = (sql: string, dialect: () => DrizzleDialect, parameter?: RawQuery["parameter"]) => SqlRowBound;

export function sqlWorkBudget(length: number): AnalysisBudget {
  return new AnalysisBudget("SQL bounds", Math.min(10_000_000, Math.max(50_000, length * 10)));
}

const sqlValues = new StaticValueCache("preserve");

/** JavaScript substitutes plain template strings before the driver sees any bindings. */
export function interpolatedSql(template: ts.TemplateExpression): string | null {
  const sf = template.getSourceFile(), budget = bindingWriteIndex(sf).budget;
  const work = sqlWorkBudget(sf.text.length);
  const chunks = [template.head.text];
  work.take(template.head.text.length);
  for (const span of template.templateSpans) {
    const value = staticExpression(span.expression, new Set(), budget, sqlValues);
    if (!value) return null;
    const integer = sqlInteger(value);
    const text = ts.isStringLiteralLike(value) ? value.text : integer !== undefined ? String(integer)
      : value.kind === ts.SyntaxKind.TrueKeyword ? "true" : value.kind === ts.SyntaxKind.FalseKeyword ? "false" : undefined;
    if (text === undefined) return null;
    work.take(text.length + span.literal.text.length);
    chunks.push(text, span.literal.text);
  }
  return chunks.join("");
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)
    || ts.isNonNullExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
  return expression;
}

const literalIntegers = new WeakMap<ts.Node, number | null | undefined>();
function sqlInteger(value: ts.Node): number | null | undefined {
  if (!literalIntegers.has(value)) literalIntegers.set(value, readInteger(value));
  return literalIntegers.get(value);
}

function readInteger(value: ts.Node): number | null | undefined {
  if (value.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isStringLiteralLike(value) && /^[+-]?\d+$/.test(value.text)) {
    const integer = Number(value.text);
    return Number.isSafeInteger(integer) ? integer : undefined;
  }
  let sign = 1;
  if (ts.isPrefixUnaryExpression(value)) {
    if (value.operator !== ts.SyntaxKind.MinusToken && value.operator !== ts.SyntaxKind.PlusToken) return;
    sign = value.operator === ts.SyntaxKind.MinusToken ? -1 : 1;
    value = unwrap(value.operand);
  }
  if (!ts.isNumericLiteral(value)) return;
  const integer = sign * Number(value.text);
  return Number.isSafeInteger(integer) ? integer : undefined;
}

// SQL objects and parameter arrays are mutable even when their binding is const.
// Index local references once, including shorthand fields and named exports.
type LocalDeclaration = ts.VariableDeclaration | ts.FunctionDeclaration;
const referenceIndexes = new WeakMap<ts.SourceFile, Map<LocalDeclaration, ts.Identifier[]>>();
export function localUses(declaration: LocalDeclaration): ts.Identifier[] | undefined {
  if (ts.isVariableDeclaration(declaration)) {
    if (!(declaration.parent.flags & ts.NodeFlags.Const) || !declaration.initializer || !ts.isIdentifier(declaration.name)) return;
    const statement = declaration.parent.parent;
    if (!ts.isVariableStatement(statement) || statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return;
  } else if (!declaration.name || declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return;
  const sf = declaration.getSourceFile();
  let index = referenceIndexes.get(sf);
  if (!index) {
    const budget = bindingWriteIndex(sf).budget;
    index = new Map();
    const pending: ts.Node[] = [sf];
    while (pending.length) {
      budget.take();
      const node = pending.pop()!;
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const symbol = ts.isExportSpecifier(parent) ? checkerFor(sf).getExportSpecifierLocalTargetSymbol(parent) : symbolOf(node);
        const local = symbol?.valueDeclaration;
        if (local && (ts.isVariableDeclaration(local) || ts.isFunctionDeclaration(local)) && local.name !== node && local.getSourceFile() === sf) {
          const uses = index.get(local);
          if (uses) uses.push(node); else index.set(local, [node]);
        }
      }
      ts.forEachChild(node, child => { pending.push(child); });
    }
    referenceIndexes.set(sf, index);
  }
  return index.get(declaration) ?? [];
}

function parameterLiteral(arg: ts.Expression): ts.ArrayLiteralExpression | ts.ObjectLiteralExpression | undefined {
  let expr = unwrap(arg);
  const budget = bindingWriteIndex(arg.getSourceFile()).budget;
  const seen = new Set<ts.Node>();
  while (ts.isIdentifier(expr)) {
    budget.take();
    const local = symbolOf(expr)?.valueDeclaration;
    if (!local || !ts.isVariableDeclaration(local) || !local.initializer || seen.has(local)) return;
    const uses = localUses(local);
    if (!uses || uses.length !== 1 || uses[0] !== expr) return;
    seen.add(local);
    expr = unwrap(local.initializer);
  }
  return ts.isArrayLiteralExpression(expr) || ts.isObjectLiteralExpression(expr) ? expr : undefined;
}

type BindingDriver = "postgres" | "libsql" | "knex";
type ArgumentKey = string | number;

// Record only fields whose final value is visible. A computed key or a
// spread can overwrite earlier fields; later explicit fields restore them.
function namedArguments(object: ts.ObjectLiteralExpression, budget: AnalysisBudget, driver: BindingDriver): Map<string, ts.Node | undefined> {
  const fields = new Map<string, ts.Node | undefined>();
  for (const property of object.properties) {
    budget.take();
    if (ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name)) {
      // On libSQL, an unseen ":cap" field can also set the binding "cap".
      if (driver === "libsql") return new Map();
      budget.take(fields.size);
      fields.clear();
    } else if (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)) {
      if (driver === "libsql" && property.name.text === "__proto__") return new Map();
      fields.set(property.name.text, ts.isPropertyAssignment(property) ? property.initializer
        : ts.isShorthandPropertyAssignment(property) ? property.name : undefined);
    }
  }
  return fields;
}

export function preparedQuery(sql: string, args?: ts.Expression, driver?: BindingDriver): RawQuery {
  if (!args || !driver) return { sql, parameter: args ? () => undefined : undefined };
  const budget = bindingWriteIndex(args.getSourceFile()).budget;
  let literal: ReturnType<typeof parameterLiteral> | null, named: Map<string, ts.Node | undefined> | undefined;
  const capture = () => {
    if (literal === undefined) {
      literal = parameterLiteral(args) ?? null;
      if (literal && ts.isObjectLiteralExpression(literal)) named = namedArguments(literal, budget, driver);
    }
  };
  // Resolve only used values. A spread can change every subsequent array slot.
  let prefix = 0;
  const captured = new Map<ArgumentKey, ts.Node | undefined>();
  function valueAt(key: ArgumentKey): ts.Node | undefined {
    if (captured.has(key)) return captured.get(key);
    let element: ts.Node | undefined;
    if (typeof key === "string") element = named?.get(key);
    else if (literal && ts.isArrayLiteralExpression(literal) && key >= 1 && key <= literal.elements.length) {
      while (prefix < key && !ts.isSpreadElement(literal.elements[prefix])) { budget.take(); prefix++; }
      if (key <= prefix) element = literal.elements[key - 1];
    }
    const value = element && staticExpression(element, new Set(), budget, sqlValues);
    captured.set(key, value);
    return value;
  }
  const integerAt = (key: ArgumentKey) => {
    const value = valueAt(key);
    if (driver === "postgres" && value && (ts.isVoidExpression(value) || ts.isOmittedExpression(value)
      || ts.isIdentifier(value) && value.text === "undefined" && !lexicalValue(value))) return null;
    return value && sqlInteger(value);
  };
  if (driver === "knex") {
    capture();
    return literal ? knexQuery(sql, named, valueAt, integerAt) : { sql, parameter: () => undefined };
  }
  // libSQL accepts bare and sigil-prefixed field names. Ambiguous spellings
  // can be resolved differently by adapters, so leave their value unknown.
  let byName: Map<string, string | undefined> | undefined;
  return { sql, parameter: (position, spelling) => {
    capture();
    if (!named) return integerAt(position);
    if (driver !== "libsql" || !spelling || !/^[:@$]/.test(spelling)) return;
    if (!byName) {
      byName = new Map();
      for (const key of named.keys()) {
        budget.take();
        const name = key.replace(/^[:@$]/, "");
        byName.set(name, byName.has(name) ? undefined : key);
      }
    }
    const key = byName.get(spelling.slice(1));
    return key === undefined ? undefined : integerAt(key);
  } };
}

function primitiveData(value: ts.Node): boolean {
  return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value)
    || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword
    || ts.isPrefixUnaryExpression(value) || ts.isTypeOfExpression(value);
}

/** Knex consumes identifier bindings before the SQL reaches the database.
 * Number the remaining values explicitly, including those following an
 * identifier or a placeholder inside SQL quotes that Knex also processes. */
function knexQuery(sql: string, named: Map<string, ts.Node | undefined> | undefined,
  valueAt: (key: ArgumentKey) => ts.Node | undefined, integerAt: (key: ArgumentKey) => number | null | undefined): RawQuery {
  const work = sqlWorkBudget(sql.length);
  work.take(sql.length);
  const tokens = named ? /\\?(?::(\w+):(?=::)|:(\w+):(?!:)|:(\w+))/g : /\\?\?\??/g;
  const keys: ArgumentKey[] = [], chunks: string[] = [];
  let end = 0, consumed = 0;
  for (const match of sql.matchAll(tokens)) {
    work.take();
    const spelling = match[0];
    chunks.push(sql.slice(end, match.index));
    end = match.index + spelling.length;
    if (spelling.startsWith("\\")) {
      chunks.push(spelling.slice(1));
      continue;
    }
    const key: ArgumentKey = named ? match[1] ?? match[2] ?? match[3] : ++consumed;
    if (typeof key === "string" && !named?.has(key)) { chunks.push(spelling); continue; }
    const value = valueAt(key);
    if (spelling === "??" || spelling.endsWith(":")) {
      if (!value || !ts.isStringLiteralLike(value)) return { sql: null };
      work.take(value.text.length);
      if (value.text !== "*" && !/^[\p{L}_][\p{L}\p{M}\p{N}_$]*(?:\.(?:[\p{L}_][\p{L}\p{M}\p{N}_$]*|\*))*$/u.test(value.text)) return { sql: null };
      const identifier = value.text.split(".").map(part => part === "*" ? part : '"' + part + '"').join(".");
      work.take(identifier.length);
      chunks.push(identifier);
    } else {
      // A Knex value may be a Raw or QueryBuilder that contributes SQL of
      // its own. Only primitive values are guaranteed to stay parameters.
      if (!value || !primitiveData(value)) return { sql: null };
      keys.push(key);
      const token = "?" + keys.length;
      work.take(token.length);
      chunks.push(token);
    }
  }
  chunks.push(sql.slice(end));
  return { sql: chunks.join(""), parameter: (position, spelling) =>
    spelling === "?" + position && position <= keys.length ? integerAt(keys[position - 1]) : undefined };
}

export function isDrizzleSql(tag: ts.Expression): boolean {
  const binding = currentImportedBinding(tag);
  return binding?.name === "sql" && (binding.module === "drizzle-orm" || binding.module.startsWith("drizzle-orm/"));
}

/** Prisma binds primitive interpolations as values. An opaque interpolation can also be a SQL fragment. */
export function boundTemplate(template: ts.TemplateExpression): RawQuery {
  const sf = template.getSourceFile(), budget = bindingWriteIndex(sf).budget, work = sqlWorkBudget(sf.text.length);
  const chunks = [template.head.text];
  work.take(template.head.text.length);
  for (const span of template.templateSpans) {
    const value = staticExpression(span.expression, new Set(), budget, sqlValues);
    if (!value) return { sql: null };
    const part = boundPrimitive(value);
    if (part === undefined) return { sql: null };
    work.take(part.length + span.literal.text.length);
    chunks.push(part, span.literal.text);
  }
  return { sql: chunks.join(""), parameter: () => undefined };
}

function boundPrimitive(value: ts.Node): string | undefined {
  const integer = sqlInteger(value);
  if (integer !== undefined) return integer === null ? " NULL " : " " + integer + " ";
  // Coercion yields a primitive on successful evaluation. Its value may
  // still be unknown as a LIMIT, but it cannot insert SQL into a predicate.
  if (primitiveData(value)) return " ? ";
}

function drizzleExecutor(call: ts.CallExpression) {
  const member = call.expression;
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return;
  const method = ts.isPropertyAccessExpression(member) ? member.name.text
    : ts.isStringLiteralLike(member.argumentExpression) ? member.argumentExpression.text : undefined;
  if (method !== "execute" && method !== "all" && method !== "values" && method !== "run") return;
  const factory = drizzleAllocation(member.expression);
  if (!factory) return;
  const module = currentImportedBinding(factory.expression)?.module.split("/")[1] ?? "";
  const dialect = /^(?:pglite|node-postgres|postgres-js|neon-http|neon-serverless)$/.test(module) ? "postgres" as const
    : /^(?:libsql|better-sqlite3|bun-sqlite|d1|expo-sqlite|sql-js)$/.test(module) ? "sqlite" as const : undefined;
  if ((method === "all" || method === "values") && dialect !== "sqlite") return;
  // Drizzle's libSQL session returns a ResultSet with rows from run().
  if (method === "run" && module !== "libsql") return;
  return { method, receiver: member.expression, factory, dialect };
}

// Following the uses as well as the initializer prevents a later append(), a
// write through an alias, or an opaque consumer from leaving stale SQL text.
const protectedFragments = new WeakMap<ts.Node, boolean>();
function fragmentIsStable(value: ts.Expression, budget: AnalysisBudget): boolean {
  const visited = new Set<ts.Node>();
  const pending: ts.Node[] = [value];
  const escaped = () => { protectedFragments.set(value, false); return false; };
  while (pending.length) {
    budget.take();
    const node = pending.pop()!;
    if (visited.has(node) || protectedFragments.get(node) === true) continue;
    if (protectedFragments.get(node) === false) return escaped();
    visited.add(node);
    const p = node.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === node) {
      const uses = localUses(p);
      if (!uses) return escaped();
      for (const use of uses) { budget.take(); pending.push(use); }
    } else if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isTypeAssertionExpression(p)
      || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p)) {
      pending.push(p);
    } else if (ts.isTemplateSpan(p) && p.expression === node && ts.isTaggedTemplateExpression(p.parent.parent) && isDrizzleSql(p.parent.parent.tag)) {
      pending.push(p.parent.parent);
    } else if (ts.isCallExpression(p) && p.arguments[0] === node) {
      const executor = drizzleExecutor(p);
      if (!executor || !sqlMethodUnchanged(executor.receiver, executor.method, executor.factory)) return escaped();
    } else if (!ts.isExpressionStatement(p)) {
      return escaped();
    }
  }
  for (const entry of visited) protectedFragments.set(entry, true);
  return true;
}

// Each call still needs its own method identity and finding location. A stable
// capture can share its verdict within the same source budget and dialect.
// Keeping only verdicts avoids retaining expanded SQL strings in memory.
const executedBounds = new WeakMap<ts.SourceFile, WeakMap<ts.Node, Map<DrizzleDialect, SqlRowBound>>>();

export function drizzleRowBound(call: ts.CallExpression, classify: ClassifySql, localSqlTags: boolean): SqlRowBound | undefined {
  const executor = drizzleExecutor(call);
  if (!executor) {
    // An injected client can execute a real fragment even when its driver
    // cannot be resolved. Building or returning the fragment alone is quiet.
    const member = call.expression;
    if (!ts.isPropertyAccessExpression(member) || (member.name.text !== "execute" && member.name.text !== "all") || !call.arguments[0]) return;
    const arg = unwrap(call.arguments[0]);
    if (!ts.isTaggedTemplateExpression(arg) && !(localSqlTags && ts.isIdentifier(arg))) return;
    const value = ts.isTaggedTemplateExpression(arg) ? arg : staticExpression(arg, new Set(), bindingWriteIndex(arg.getSourceFile()).budget, sqlValues);
    if (value && ts.isTaggedTemplateExpression(value) && isDrizzleSql(value.tag)) return "runtime";
    return;
  }
  const { receiver, method, factory, dialect } = executor;
  if (!call.arguments[0] || !sqlMethodUnchanged(receiver, method, factory)) return "runtime";
  const arg = unwrap(call.arguments[0]), sf = call.getSourceFile(), budget = bindingWriteIndex(sf).budget;
  const root = staticExpression(arg, new Set(), budget, sqlValues);
  if (!root || !(ts.isStringLiteralLike(root) || ts.isTaggedTemplateExpression(root) && isDrizzleSql(root.tag))) return "runtime";
  let byRoot = executedBounds.get(sf);
  if (!byRoot) { byRoot = new WeakMap(); executedBounds.set(sf, byRoot); }
  const byDialect = byRoot.get(root);
  const known = byDialect?.get(dialect);
  if (known) return known;
  let bound: SqlRowBound;
  if (ts.isStringLiteralLike(root)) {
    bound = classify(root.text, () => dialect);
  } else {
    const plan = fragmentPlan(root, budget, 0);
    bound = plan.parts ? classify(renderFragment(plan, sf), () => dialect, () => undefined) : "runtime";
  }
  if (byDialect) byDialect.set(dialect, bound); else byRoot.set(root, new Map([[dialect, bound]]));
  return bound;
}

function renderFragment(plan: FragmentPlan, sf: ts.SourceFile): string {
  // Only materialize the executed query. Empty shared fragments cost no
  // expansion, and a huge result fails the existing limit before allocation.
  const work = sqlWorkBudget(sf.text.length);
  work.take(plan.length);
  const chunks: string[] = [];
  const pending: (string | FragmentPlan)[] = [plan];
  while (pending.length) {
    work.take();
    const part = pending.pop()!;
    if (typeof part === "string") chunks.push(part);
    else if (part.length && part.parts) {
      for (let i = part.parts.length - 1; i >= 0; i--) pending.push(part.parts[i]);
    }
  }
  return chunks.join("");
}

interface FragmentPlan { parts?: (string | FragmentPlan)[]; length: number; depth: number }
const fragmentPlans = new WeakMap<ts.TaggedTemplateExpression, FragmentPlan>();

function fragmentPlan(tag: ts.TaggedTemplateExpression, budget: AnalysisBudget, depth: number): FragmentPlan {
  budget.take();
  const known = fragmentPlans.get(tag);
  if (depth + (known?.depth ?? 0) > 64) throw new AnalysisLimitError("SQL bounds recursion limit exceeded");
  if (known) return known;
  const parts: (string | FragmentPlan)[] = [];
  const plan: FragmentPlan = { length: 0, depth: 0 };
  if (fragmentIsStable(tag, budget)) {
    plan.parts = parts;
    const template = tag.template;
    const first = ts.isNoSubstitutionTemplateLiteral(template) ? template.text : template.head.text;
    if (first) { parts.push(first); plan.length = first.length; }
    if (ts.isTemplateExpression(template)) for (const span of template.templateSpans) {
      const value = staticExpression(span.expression, new Set(), budget, sqlValues);
      let part: string | FragmentPlan | undefined;
      if (value && ts.isTaggedTemplateExpression(value) && isDrizzleSql(value.tag)) {
        const nested = fragmentPlan(value, budget, depth + 1);
        plan.depth = Math.max(plan.depth, nested.depth + 1);
        if (nested.parts) part = nested;
      } else if (value) part = boundPrimitive(value);
      if (part === undefined) { plan.parts = undefined; break; }
      if (part.length) { parts.push(part); plan.length += part.length; }
      if (span.literal.text) { parts.push(span.literal.text); plan.length += span.literal.text.length; }
    }
  }
  fragmentPlans.set(tag, plan);
  return plan;
}
