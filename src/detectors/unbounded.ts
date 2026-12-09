import ts from "typescript";
import { AnalysisBudget, AnalysisLimitError } from "../analysisBudget.js";
import { bindingWriteIndex, currentInitializer, lexicalValue, symbolOf } from "../bindings.js";
import { conditionTruth } from "../conditionTruth.js";
import { locationOf, sourceSnippetAt, makeFinding, isOrmCall, chainedPagination, asObjectLiteral, DB_RECEIVER, isKnownModel, isPostgresClient, isLibsqlClient, isKnexClient, knexTableSource, sqlIdentifierDialect, sqlSelectBuilder } from "./common.js";
import type { Finding } from "../types.js";
import type { FileContext } from "../context.js";
import { Workspace } from "../workspace.js";
import { isKnexSelect, observedKnexQuery } from "./knexReads.js";
import { boundTemplate, drizzleRowBound, interpolatedSql, isDrizzleSql, preparedQuery, sqlWorkBudget, type RawQuery, type SqlRowBound } from "./sqlExpressions.js";

const UNIQUE_METHODS = new Set(["findUnique", "findUniqueOrThrow", "findOne", "findByPk", "findByID", "findById", "findFirst", "findFirstOrThrow"]);

/**
 * Scalar aggregates are bounded; groupBy and aggregation pipelines can return
 * one result per input record and still need a result cap.
 */
const AGGREGATE_METHODS = new Set(["count", "countBy", "exists", "sum", "avg", "min", "max"]);

const PAGINATION_KEYS = new Set(["take", "limit", "top", "first", "pageSize", "perPage"]);

interface ClassifiedSql { bound: SqlRowBound; name?: string }
type KnexBounds = WeakMap<ts.CallExpression, ClassifiedSql | null>;

export async function detectUnboundedReads(root: string, ws?: Workspace): Promise<Finding[]> {
  const out: Finding[] = [];
  const workspace = ws ?? (await Workspace.load(root));
  const hasKnex = workspace.units.some(unit => unit.ctx.imports.has("knex"));
  const knex: KnexBounds | undefined = hasKnex ? new WeakMap() : undefined;
  for (const unit of workspace.units) {
    visitNode(unit.sf, unit.sf, unit.rel, unit.ctx, out, knex);
  }
  return out;
}

function classifyRaw(node: ts.Node, raw: RawQuery | ClassifiedSql | null): ClassifiedSql | null {
  if (!raw || "bound" in raw) return raw;
  if (raw.sql === null) return { bound: "runtime", name: raw.name };
  const bound = sqlRowBound(raw.sql, () => {
    const member = ts.isCallExpression(node) ? node.expression : ts.isTaggedTemplateExpression(node) ? node.tag : undefined;
    if (member && (ts.isPropertyAccessExpression(member) || ts.isElementAccessExpression(member))) {
      const method = ts.isPropertyAccessExpression(member) ? member.name.text
        : ts.isStringLiteralLike(member.argumentExpression) ? member.argumentExpression.text : "";
      return sqlIdentifierDialect(member.expression, method);
    }
  }, raw.parameter);
  return { bound, name: raw.name };
}

function classifyKnex(call: ts.CallExpression, trusted: boolean, ctx: FileContext, bounds: KnexBounds): ClassifiedSql | null {
  // The same raw allocation can be read through a different mutable alias.
  // Check each observation before reusing its completed SQL/parameter proof.
  if (!trusted) return { bound: "runtime" };
  const known = bounds.get(call);
  if (known !== undefined) return known;
  const result = classifyRaw(call, rawQueryInfo(call, ctx, true));
  bounds.set(call, result);
  return result;
}

function visitNode(node: ts.Node, sf: ts.SourceFile, rel: string, ctx: FileContext, out: Finding[], knex?: KnexBounds): void {
  const executed = knex ? observedKnexQuery(node) : undefined;
  const raw = knex && executed && "raw" in executed ? classifyKnex(executed.raw, executed.trusted, ctx, knex)
    : classifyRaw(node, rawQueryInfo(node, ctx, false) ?? (ts.isCallExpression(node) ? rawClientQuery(node) : null));
  if (raw) {
    const { bound } = raw;
    if (bound !== "bounded") {
      const { line, column } = locationOf(sf, node);
      const high = bound === "unbounded";
      const message = bound === "runtime" ? "The SQL statement, its row limit, or the number of rows a function returns depends on runtime behavior."
        : bound === "uncertain" ? "The database dialect determines whether this query has a row bound."
        : `The raw SQL query${raw.name ? ` via ${raw.name}` : ""} has no proven bound on the rows it returns.`;
      out.push(makeFinding({
        id: high ? "unbounded-raw-query" : "unbounded-read",
        category: "DB",
        severity: high ? "high" : "medium",
        confidence: high ? "high" : "low",
        file: rel, line, column, message,
        scaleTrigger: "As the underlying tables grow, an unbounded result can exhaust application memory.",
        suggestedFix: high ? "Add a LIMIT/ORDER BY + cursor window, and make sure the query is served by an index."
          : bound === "runtime" ? "Make sure the SQL always includes a LIMIT/parameterised page size."
          : "Verify the query using the configured database dialect or add a limit to the outer query.",
        snippet: sourceSnippetAt(sf, line),
      }));
    }
  } else {
    const builder = executed && "pagination" in executed ? executed.pagination : undefined;
    const methodName = builder ? "select" : ts.isCallExpression(node) ? methodNameOf(node.expression) : "";
    const check = builder ?? (ts.isCallExpression(node) && !(knex && isKnexSelect(node)) && !boundedSqliteStatement(node)
      && isOrmCall(node, ctx)
      && !UNIQUE_METHODS.has(methodName) && !AGGREGATE_METHODS.has(methodName)
      && !(methodName === "aggregate" && node.arguments[0] && asObjectLiteral(node.arguments[0]))
      && !isBuilderOnly(node) ? paginationCheck(node, ctx) : undefined);
    if (check && check !== "bounded") {
      const unknown = check === "unknown";
      const { line, column } = locationOf(sf, node);
      out.push(makeFinding({
        id: "unbounded-read",
        category: "DB",
        severity: unknown ? "medium" : "high",
        confidence: unknown ? "low" : "medium",
        file: rel, line, column,
        message: unknown
          ? `Database read "${methodName}" could not be confirmed as paginated. Verify the effective row limit.`
          : `Database read "${methodName}" appears to have no pagination (take/limit/cursor/skip).`,
        scaleTrigger: "Returns the full table/collection; memory and latency grow with data size.",
        suggestedFix: "Add bounded pagination (take + cursor/skip) with a sensible default cap and enforce max page size.",
        snippet: sourceSnippetAt(sf, line),
      }));
    }
  }
  ts.forEachChild(node, (c) => visitNode(c, sf, rel, ctx, out, knex));
}

/**
 * Accept direct SQL or the driver's statement object. PostgreSQL reads
 * `text` and libSQL reads `sql`. A runtime value leaves pagination unknown.
 */
function rawClientQuery(node: ts.CallExpression): RawQuery | null {
  const member = node.expression;
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return null;
  const method = ts.isPropertyAccessExpression(member) ? member.name.text
    : ts.isStringLiteralLike(member.argumentExpression) ? member.argumentExpression.text : undefined;
  if (method !== "query" && method !== "execute") return null;
  const arg = node.arguments[0];
  const object = arg && asObjectLiteral(arg);
  const namedClient = /(^|\.)client$/.test(member.expression.getText());
  const libsql = method === "execute" && isLibsqlClient(member.expression);
  const postgres = method === "query" && isPostgresClient(member.expression);
  if (!namedClient && !libsql && !postgres) return null;
  if (!arg) return { sql: null };
  // A wrapper may replace a string or select a different field from a statement object.
  if ((postgres || libsql) && !sqlIdentifierDialect(member.expression, method)) return { sql: null };
  if (!object) {
    const sql = sqlText(arg);
    return sql === null ? { sql: null } : preparedQuery(sql, node.arguments[1], postgres ? "postgres" : libsql ? "libsql" : undefined);
  }

  const field = libsql ? "sql" : "text";
  const bindings = libsql ? "args" : "values";
  let hasField = false;
  let sql: string | null = null;
  let args: ts.Expression | undefined;
  for (const prop of object.properties) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) {
      // An explicit later field can restore the statement text after an override.
      sql = null;
      // The spread or computed key may supply bindings for a later literal statement.
      args = object;
      if (libsql) hasField = true;
    } else if (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) {
      if (prop.name.text === field) {
        hasField = true;
        sql = ts.isPropertyAssignment(prop) ? sqlText(prop.initializer) : null;
      } else if (prop.name.text === bindings) {
        args = ts.isPropertyAssignment(prop) ? prop.initializer : ts.isShorthandPropertyAssignment(prop) ? prop.name : object;
      }
    }
  }
  // An object containing only a GraphQL 'query' has no SQL statement field.
  if (!hasField) return null;
  // node-postgres accepts a second positional array even alongside a config object.
  if (postgres && node.arguments[1]) {
    const second = node.arguments[1];
    if (!(ts.isArrowFunction(second) || ts.isFunctionExpression(second)
      || ts.isIdentifier(second) && second.text === "undefined" && !lexicalValue(second))
      && conditionTruth(second, bindingWriteIndex(node.getSourceFile()).budget) !== false) args = second;
  }
  if (args === object && sql !== null) return { sql, parameter: () => undefined };
  return sql === null ? { sql: null } : preparedQuery(sql, args, postgres ? "postgres" : libsql ? "libsql" : undefined);
}

/**
 * Query-builder methods (`select`, `from`, `where`) are not reads by
 * themselves; only the completed chain is. A `select()` that is never part of
 * a chain is not a database read we can reason about.
 */
const BUILDER_METHODS = new Set(["from", "where", "join", "leftJoin", "innerJoin", "rightJoin", "orderBy", "groupBy", "having", "limit", "offset", "take", "skip", "returning"]);

function isBuilderOnly(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  const method = node.expression.name.getText();
  if (method !== "select") return false;
  if (knexTableSource(node.expression.expression)) return false;
  // Only a `select()` that continues into a builder chain is a query.
  let cur: ts.Node = node;
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
      if (BUILDER_METHODS.has(p.name.getText())) return false;
      cur = p;
      continue;
    }
    if (ts.isCallExpression(p) && p.expression === cur) {
      cur = p;
      continue;
    }
    break;
  }
  return true;
}

function methodNameOf(expr: ts.Expression): string {
  if (ts.isPropertyAccessExpression(expr)) return expr.name.getText();
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) return expr.argumentExpression.text;
  if (ts.isIdentifier(expr)) return expr.text;
  return "";
}

const SQLITE_SCHEMA_TABLE = /^(?:sqlite_(?:temp_)?(?:master|schema))$/i;

/**
 * Resolve the statement built by `db.prepare("SQL")` for an `.all()` call.
 * Local immutable aliases are followed; reassigned bindings are left unknown.
 */
function sqlitePreparedSql(expression: ts.Expression): string | null {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)
    || ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression)) expression = expression.expression;
  if (ts.isIdentifier(expression)) {
    const declaration = symbolOf(expression)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration)) {
      const initializer = currentInitializer(declaration, expression);
      return initializer ? sqlitePreparedSql(initializer) : null;
    }
    return null;
  }
  if (!ts.isCallExpression(expression)) return null;
  const member = expression.expression;
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return null;
  if (methodNameOf(member) !== "prepare") return null;
  const arg = expression.arguments[0];
  return arg ? sqlText(arg) : null;
}

/**
 * PRAGMA and sqlite_schema reads are bounded by schema metadata, not user
 * data. Only a single simple SELECT from one schema table qualifies; joins,
 * compounds and nested selects keep the normal unbounded-read analysis.
 */
function sqliteMetadataRead(sql: string): boolean {
  const text = sql.trim().replace(/;\s*$/, "");
  if (/^pragma\b/i.test(text)) return true;
  if (!/^select\b/i.test(text)) return false;
  if (/\bselect\b/i.test(text.slice(6))) return false;
  if (/\b(?:union|intersect|except)\b/i.test(text)) return false;
  const from = /\bfrom\s+([^\s,;]+)/i.exec(text);
  if (!from) return false;
  const name = from[1].replace(/["'`[\]]/g, "");
  if (!SQLITE_SCHEMA_TABLE.test(name)) return false;
  const clause = text.slice(from.index + from[0].length);
  const boundary = /\b(?:where|group\s+by|order\s+by|having|limit|offset|window)\b/i.exec(clause);
  return (boundary ? clause.slice(0, boundary.index) : clause).trim() === "";
}

/**
 * An `.all()` call on a prepared SQLite statement returns bounded rows when
 * the statement has an explicit limit or reads only schema metadata. Without
 * this check the generic ORM path sees only the `.all()` call and reports a
 * false positive even for `... LIMIT 100`.
 */
function boundedSqliteStatement(node: ts.CallExpression): boolean {
  const member = node.expression;
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return false;
  if (methodNameOf(member) !== "all") return false;
  const sql = sqlitePreparedSql(member.expression);
  if (sql === null) return false;
  return sqliteMetadataRead(sql) || sqlRowBound(sql, () => "sqlite") === "bounded";
}

/**
 * Detect raw-SQL entry points whose SQL text is available statically.
 *
 * `prisma.$queryRaw` is a tagged template, not a call expression, so both
 * shapes have to be handled.
 *
 * A method called `raw` is only raw SQL when it hangs off a database-ish
 * receiver *and* the text actually looks like SQL. Plenty of libraries export
 * an unrelated `raw()` helper.
 */
function rawQueryInfo(node: ts.Node, ctx: FileContext, executedKnex: boolean): RawQuery | ClassifiedSql | null {
  if (ts.isTaggedTemplateExpression(node)) {
    const tag = node.tag;
    const name = ts.isPropertyAccessExpression(tag) ? tag.name.getText() : ts.isIdentifier(tag) ? tag.text : "";
    const receiver = ts.isPropertyAccessExpression(tag) ? tag.expression.getText() : "";
    const isPrismaRaw = /^\$(query|execute)Raw/.test(name);
    const isSqlTag = name === "sql";
    if (!isPrismaRaw && !isSqlTag) return null;
    if (isSqlTag && isDrizzleSql(tag)) return null;
    if (!isPrismaRaw && receiver && !DB_RECEIVER.test(receiver)) return null;
    if (isPrismaRaw && ts.isTemplateExpression(node.template)) return { ...boundTemplate(node.template), name };
    const sql = templateText(node.template);
    if (sql === null || !looksLikeSql(sql)) return null;
    return { name: isPrismaRaw ? name : receiver || name, sql };
  }

  if (!ts.isCallExpression(node)) return null;
  const bound = drizzleRowBound(node, sqlRowBound, ctx.imports.has("drizzle-orm") || ctx.imports.has("drizzle-orm/sql"));
  if (bound) return { bound };
  if (!ts.isPropertyAccessExpression(node.expression) && !(executedKnex && ts.isElementAccessExpression(node.expression))) return null;

  const methodName = methodNameOf(node.expression);
  const receiver = node.expression.expression.getText();

  // Prisma $queryRaw`...` / $queryRawUnsafe("...")
  if (/^\$(query|execute)Raw/.test(methodName)) {
    const arg = node.arguments[0];
    if (!arg) return null;
    const sql = sqlText(arg);
    if (sql === null) return { name: methodName, sql: null };
    if (!looksLikeSql(sql)) return null;
    return { name: methodName, sql };
  }
  // knex.raw("SELECT ..."), db.raw(`...`)
  if (methodName === "raw" || methodName === "queryRaw") {
    const target = node.expression.expression;
    const knex = methodName === "raw" && isKnexClient(target);
    if (knex && !executedKnex) return null;
    if (!DB_RECEIVER.test(receiver) && !knex) return null;
    const arg = node.arguments[0];
    if (!arg) return null;
    const sql = sqlText(arg);
    if (sql === null) return knex ? { name: methodName, sql: null } : null;
    if (!looksLikeSql(sql)) return null;
    return { ...preparedQuery(sql, node.arguments[1], knex ? "knex" : undefined), name: methodName };
  }
  return null;
}

/** True when the text plausibly is a SQL statement. */
function looksLikeSql(sql: string): boolean {
  return /\b(select|insert\s+into|update|delete\s+from|with)\b/i.test(sql)
    || /^[\s(]*(?:table\s+\S|values\s*\()/i.test(sql);
}

function templateText(template: ts.TemplateExpression | ts.NoSubstitutionTemplateLiteral): string | null {
  if (ts.isNoSubstitutionTemplateLiteral(template)) return template.text;
  return template.head.text + template.templateSpans.map(span => " ? " + span.literal.text).join("");
}

function sqlText(arg: ts.Expression): string | null {
  while (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg) || ts.isTypeAssertionExpression(arg)
    || ts.isNonNullExpression(arg) || ts.isSatisfiesExpression(arg)) arg = arg.expression;
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) return arg.text;
  if (ts.isTemplateExpression(arg)) return interpolatedSql(arg);
  return null;
}

// Internal IDs preserve the identity of delimited names without exposing their
// contents to keyword matching. The CTE proof only runs on NUL-free SQL input.
const sqlName = "(?:[a-z_][a-z0-9_$]*|\\x00[qb]\\d+\\x00)";
// Literal values never participate in keyword matching. Only SQLite assigns
// an identity to a single-quoted token in a relation-name position.
const sqlString = "\\x00!\\d*\\x00";
const relationName = "(?:" + sqlName + "|" + sqlString + ")";
const columnName = sqlName + "(?:\\s*\\.\\s*" + sqlName + ")?";
const sqlAlias = "(?:\\s+(?:as\\s+)?" + relationName + ")?";
const cteFrom = new RegExp("^(" + relationName + ")" + sqlAlias + "$", "i");
const cteFromOnly = new RegExp("^(?:only|\\x00only\\x00)\\s+(" + relationName + ")" + sqlAlias + "$", "i");
const cteFromWithDescendants = new RegExp("^(" + relationName + ")\\s*\\*" + sqlAlias + "$", "i");
const parenthesizedOnly = new RegExp("\\bonly\\s*\\(\\s*(" + relationName + ")\\s*\\)", "gi");
const operand = "(?:" + columnName + "|" + sqlString + "|[+-]?\\d+(?:\\.\\d+)?|\\?|\\$\\d+|\\x00p\\d+\\x00)";
const cteColumn = new RegExp("^(?:\\*|" + sqlName + "\\s*\\.\\s*\\*|" + operand + "(?:\\s*[+*/%\\-]\\s*" + operand + ")*" + sqlAlias + ")$", "i");
const ctePredicate = new RegExp("(?:not\\s+)?" + operand + "(?:\\s*(?:<>|!=|<=|>=|=|<|>)\\s*" + operand
  + "|\\s+is\\s+(?:not\\s+)?null|\\s+(?:not\\s+)?between\\s+" + operand + "\\s+and\\s+" + operand
  + "|\\s+(?:not\\s+)?in\\s*\\((?:args)?\\))?(?:\\s+(?:and|or)\\s+|$)", "iy");
const orderDirection = "(?:\\s+(?:asc|desc))?(?:\\s+nulls\\s+(?:first|last))?";
const orderColumn = new RegExp("^" + columnName + orderDirection + "$", "i");
const scalarAggregate = "(?:(?:min|max)\\s*\\(\\)|(?:count|sum|avg)\\s*\\((?:args)?\\))(?:\\s+filter\\s*\\(\\))?";
const aggregateColumn = new RegExp("^" + scalarAggregate + "(?:\\s+(?:as\\s+)?(?:\\w+|\\x00[qb]\\d+\\x00))?$", "i");
const scalarSortFunctions = new Set((
  "abs ceil ceiling floor round trunc sign mod power sqrt coalesce nullif greatest least " +
  "lower upper length char_length character_length octet_length trim ltrim rtrim substring substr replace concat concat_ws " +
  "to_char date_trunc date_part extract cast count sum avg min max"
).split(" "));
const sortSyntax = new Set("in any all exists not and or when then else distinct filter over array row".split(" "));
const setReturningFunctions = new Set((
  "generate_series generate_subscripts unnest regexp_matches regexp_split_to_table json_array_elements json_array_elements_text " +
  "jsonb_array_elements jsonb_array_elements_text json_each json_each_text jsonb_each jsonb_each_text json_object_keys jsonb_object_keys"
).split(" "));
enum SortCardinality { Scalar, Unknown, Set }
const sortMarkers = ["", "\0u\0", "\0r\0"];
// A prefix of a LIMIT expression proves nothing about the value of the whole clause.
// The count in SQLite's comma form comes second. A PostgreSQL row lock may follow either cap.
const sqlCount = "(?:\\d+|\\x00p\\d+\\x00)";
const offsetValue = "(?:[+-]?\\d+|\\$\\d+|\\?\\d*|\\x00p\\d+\\x00|null)";
const rowLock = "\\s+for\\s+(?:no\\s+key\\s+update|key\\s+share|update|share)(?:\\s+of\\s+" + columnName
  + "(?:\\s*,\\s*" + columnName + ")*)?(?:\\s+(?:nowait|skip\\s+locked))?";
const trailingRowLocks = new RegExp("(?:" + rowLock + ")+\\s*$", "i");
const trailingLimit = new RegExp("\\b(?:limit\\s+(?:" + offsetValue + "\\s*,\\s*)?(" + sqlCount + ")(?:\\s+offset\\s+" + offsetValue
  + "(?:\\s+rows?)?)?|fetch\\s+(?:first|next)\\s+(?:(" + sqlCount + ")\\s+)?rows?\\s+only)(?:" + rowLock + ")*\\s*$", "i");
const integerType = "(?:pg_catalog\\s*\\.\\s*)?(?:int(?:eger|2|4|8)?|smallint|bigint)";
const castOperand = "(?:[+-]?\\d+|\\x00p\\d+\\x00|null)";
const integerCast = new RegExp("\\bcast\\s*\\(\\s*(" + castOperand + ")\\s+as\\s+" + integerType + "\\s*\\)"
  + "|(" + castOperand + ")\\s*::\\s*" + integerType + "(?![\\w$]|\\s*[.\\[])", "gi");
// Remove only a complete row-clause suffix when proving an independent cap.
// LIMIT and OFFSET can also be result aliases, with FROM or GROUP BY still to come.
const rowTerm = "(?:" + offsetValue + "|all|\\((?:args|\\x00g\\d+\\x00)?(?:\\x00[ur]\\x00)?\\))";
const rowExpression = rowTerm + "(?:\\s*[-+*/%]\\s*" + rowTerm + ")*";
const offsetClause = "offset\\s+" + rowExpression + "(?:\\s+rows?)?";
const fetchClause = "fetch\\s+(?:first|next)\\s+(?:" + rowExpression + "\\s+)?rows?\\s+(?:only|with\\s+ties)";
const trailingRowClauses = new RegExp("\\b(?:limit\\s+" + rowExpression + "(?:\\s*,\\s*" + rowExpression + "|\\s+" + offsetClause + ")?"
  + "|" + offsetClause + "(?:\\s+" + fetchClause + ")?|" + fetchClause + ")(?:" + rowLock + ")*\\s*$", "i");

interface RowSource { name: string; sqliteName?: string | null }
function sourceName(source: RowSource | null | undefined, folding: Folding): string | null | undefined {
  return folding === Folding.Insensitive && source?.sqliteName !== undefined ? source.sqliteName : source?.name;
}

/** Direct columns, a single source and simple filters/order can emit at most
 * one row per input. Functions, joins and dialect-specific clauses need their own proof. */
function directCteSource(branch: string, budget: AnalysisBudget): RowSource | undefined {
  budget.take(branch.length);
  branch = branch.replace(trailingRowLocks, "");
  const select = /^\s*select\s+(?:(?:all|distinct)\s+)?/i.exec(branch);
  const from = /\bfrom\s+/i.exec(branch);
  if (!select || !from || from.index < select[0].length) return undefined;
  const columns = branch.slice(select[0].length, from.index).split(",");
  if (!columns.every(item => cteColumn.test(item.trim()))) return undefined;
  const clauses = branch.slice(from.index + from[0].length).split(/\s+(where|order\s+by)\s+/i);
  const relation = clauses[0].trim();
  const ordinary = cteFrom.exec(relation)?.[1];
  const postgres = cteFromOnly.exec(relation)?.[1] ?? cteFromWithDescendants.exec(relation)?.[1];
  if ((!ordinary || ordinary === "\0!\0") && !postgres) return undefined;
  let index = 1;
  if (clauses[index]?.toLowerCase() === "where") {
    const condition = clauses[index + 1].trim();
    ctePredicate.lastIndex = 0;
    if (!condition) return undefined;
    while (ctePredicate.lastIndex < condition.length) {
      budget.take();
      if (!ctePredicate.test(condition)) return undefined;
    }
    index += 2;
  }
  if (clauses[index] && /^order\s+by$/i.test(clauses[index])) {
    if (!clauses[index + 1].split(",").every(order => orderColumn.test(order.trim()))) return undefined;
    index += 2;
  }
  if (index !== clauses.length) return undefined;
  return postgres ? { name: postgres, sqliteName: ordinary ?? null } : { name: ordinary! };
}

// A mask keeps one database's identifier rules consistent across all operands
// and statements. A cap is certain only when every applicable rule proves it.
enum Folding { Lower = 1, Upper = 2, Insensitive = 4, Exact = 8 }
const allFoldings = Folding.Lower | Folding.Upper | Folding.Insensitive | Folding.Exact;
const runtimeShift = 4;
function parameterBound(value: number | null | undefined, modes: number): number {
  if (value === null || typeof value === "number" && value < 0) return 0;
  return Number.isSafeInteger(value) ? modes | modes << runtimeShift : modes << runtimeShift;
}
type IdentifierKey = (token: string, folding: Folding) => string | undefined;
interface SqlProof { bound: number; depth: number }
const noSqlProof: SqlProof = { bound: 0, depth: 0 };
interface CteReference { token: string; at: number }
interface CteVisibility extends CteReference { change: number }
interface CteBody {
  text?: string;
  order: number;
  scope: CteNames[];
  visible?: CteNames[];
  source?: RowSource | null;
  tokens?: CteReference[];
  sqliteTokens?: CteReference[];
  shadows?: CteVisibility[];
  base?: SqlProof;
  bracketed?: boolean;
  proofs: Map<number, SqlProof>;
}
interface CteNames {
  mode: number;
  folding: Folding;
  byName: Map<string, CteBody>;
  recursive: boolean;
  parent?: CteNames;
  before?: number;
}

/** Group IDs keep each CTE body and parenthesized set operand in its own scope. */
function cteScope(statement: string, groups: readonly string[], modes: readonly number[],
  inherited: CteNames[] | undefined, key: IdentifierKey, budget: AnalysisBudget): { main: number; definitions: CteNames[] } | undefined {
  const start = /^\s*with\s+(?:(recursive)\s+)?/i.exec(statement);
  if (!start) return undefined;
  const recursive = !!start[1];
  const definitions: CteNames[] = inherited
    ? inherited.map(parent => ({ mode: parent.mode, folding: parent.folding, byName: new Map(), parent, recursive }))
    : modes.map(mode => ({ mode, folding: mode & allFoldings || mode >> runtimeShift, byName: new Map(), recursive }));
  const header = new RegExp("(" + relationName + ")\\s*(?:\\((?:args)?\\)\\s*)?as\\s*(?:(?:not\\s+)?materialized\\s*)?\\((?:\\x00g(\\d+)\\x00|args)?\\)", "iy");
  const separator = /\s*,\s*/y;
  let index = start[0].length;
  while (index < statement.length) {
    budget.take();
    header.lastIndex = index;
    const entry = header.exec(statement);
    if (!entry) break;
    index = header.lastIndex;
    const body: CteBody = { text: entry[2] === undefined ? undefined : groups[Number(entry[2])], order: index, scope: definitions, proofs: new Map() };
    for (let i = definitions.length - 1; i >= 0; i--) {
      budget.take();
      const { folding, byName } = definitions[i];
      const name = key(entry[1], folding);
      if (name === undefined || byName.has(name)) definitions.splice(i, 1);
      else byName.set(name, body);
    }
    separator.lastIndex = index;
    if (separator.exec(statement)) { index = separator.lastIndex; continue; }
    if (/^\s*(?:(?:select|table|values|insert|replace|update|delete|merge|create)\b|\(\x00g)/i.test(statement.slice(index))) {
      return { main: index, definitions };
    }
    break;
  }
  return undefined;
}

/** SQLite accepts a single-quoted token as a table name after FROM, JOIN or
 * a table-list comma. A literal in a predicate or aggregate remains data. */
function possibleCteNames(text: string, sqlite: boolean, budget: AnalysisBudget): CteReference[] {
  const names: CteReference[] = [];
  const tableLists = [false];
  let source = false;
  for (const match of text.matchAll(new RegExp(sqlName + "|" + sqlString + "|[(),]", "gi"))) {
    budget.take();
    const token = match[0], depth = tableLists.length - 1;
    if (token === "(") { tableLists.push(source); continue; }
    if (token === ")") { if (depth) tableLists.pop(); source = false; continue; }
    if (token === ",") { source = tableLists[depth]; continue; }
    // PostgreSQL modifiers precede the actual relation; SQLite can resolve
    // these same spellings as CTE names with the following word as an alias.
    if (source && !sqlite && /^(?:only|lateral)$/i.test(token)) continue;
    if (source) names.push({ token, at: match.index });
    source = /^(?:from|join|table)$/i.test(token);
    if (source) tableLists[depth] = true;
    else if (/^(?:select|where|group|having|order|limit|union|intersect|except|window|returning)$/i.test(token)) tableLists[depth] = false;
  }
  return names;
}

/** PostgreSQL's nonrecursive definitions can still see an outer name before
 * the local one becomes visible. SQLite permits recursive references here. */
function cteBinding(name: string, scope: CteNames, budget: AnalysisBudget): CteBody | false | undefined {
  let blocked = false;
  for (let frame: CteNames | undefined = scope; frame; frame = frame.parent) {
    budget.take();
    const body = frame.byName.get(name);
    if (!body) continue;
    if (frame.before === undefined || body.order < frame.before) return body;
    if (frame.recursive || frame.folding === Folding.Insensitive) return false;
    blocked = true;
  }
  return blocked ? false : undefined;
}

/** Compute where each nested WITH introduces a local name. This second look
 * is needed only when a source would otherwise look recursive. The sweep
 * shares scope boundaries across every occurrence of that spelling. */
function localCteVisibility(text: string, budget: AnalysisBudget): CteVisibility[] {
  const closing = new Map<number, number>(), stack: number[] = [];
  const scopes: { start: number; parent?: number }[] = [];
  budget.take(text.length);
  for (const match of text.matchAll(/\bwith\s+(?:(recursive)\s+)?|[()]/gi)) {
    budget.take();
    if (match[0] === "(") stack.push(match.index);
    else if (match[0] === ")") { const open = stack.pop(); if (open !== undefined) closing.set(open, match.index); }
    else scopes.push({ start: match.index + match[0].length, parent: stack.at(-1) });
  }
  const header = new RegExp("(" + relationName + ")\\s*(?:\\(\\s*" + relationName + "(?:\\s*,\\s*" + relationName
    + ")*\\s*\\)\\s*)?as\\s*(?:(?:not\\s+)?materialized\\s*)?\\(", "iy");
  const separator = /\s*,\s*/y, events: CteVisibility[] = [];
  for (const { start, parent } of scopes) {
    const end = parent === undefined ? text.length : closing.get(parent);
    if (end === undefined) continue;
    header.lastIndex = start;
    let entry;
    while ((entry = header.exec(text))) {
      budget.take();
      const after = closing.get(header.lastIndex - 1);
      if (after === undefined) break;
      // A name is definitely local in later definitions and the main query
      // for both recursive and nonrecursive WITH clauses.
      events.push({ token: entry[1], at: after + 1, change: 1 }, { token: entry[1], at: end, change: -1 });
      separator.lastIndex = after + 1;
      if (!separator.exec(text)) break;
      header.lastIndex = separator.lastIndex;
    }
  }
  return events.sort((a, b) => { budget.take(); return a.at - b.at; });
}

function recursiveSource(body: CteBody, refs: CteReference[], scope: CteNames, key: IdentifierKey, budget: AnalysisBudget): boolean {
  let event = 0;
  const active = new Map<string, number>();
  for (const ref of refs) {
    budget.take();
    const id = key(ref.token, scope.folding);
    if (id === undefined) return true;
    if (cteBinding(id, scope, budget) !== false) continue;
    body.shadows ??= /\bwith\b/i.test(body.text!) ? localCteVisibility(body.text!, budget) : [];
    while (event < body.shadows.length && body.shadows[event].at <= ref.at) {
      budget.take();
      const next = body.shadows[event++], name = key(next.token, scope.folding);
      if (name !== undefined) active.set(name, (active.get(name) ?? 0) + next.change);
    }
    if (!active.get(id)) return true;
  }
  return false;
}

function boundedCte(name: string, names: CteNames, key: IdentifierKey,
  analyzeBody: (text: string, scope: CteNames[]) => SqlProof, budget: AnalysisBudget): SqlProof {
  const { mode, folding } = names;
  const path: CteBody[] = [];
  const first = key(name, folding);
  let current = first === undefined ? undefined : cteBinding(first, names, budget);
  let proof = noSqlProof;
  while (current && current.text) {
    budget.take();
    const cached = current.proofs.get(mode);
    if (cached) { proof = cached; break; }
    path.push(current);
    // Analyze the body where it was declared, even if a nested query reaches
    // it through a name that was subsequently shadowed.
    const before = current.order;
    current.visible ??= current.scope.map(scope => ({ ...scope, before }));
    const visible = current.visible.find(scope => scope.mode === mode)!;
    if (current.source === undefined) current.source = directCteSource(current.text, budget) ?? null;
    current.bracketed ??= current.text.includes("\0b");
    const token = sourceName(current.source, folding);
    const source = token && (!current.bracketed || folding === Folding.Insensitive) ? key(token, folding) : undefined;
    const earlier = source === undefined ? undefined : cteBinding(source, visible, budget);
    if (earlier) { current = earlier; continue; }
    // An independent cap also bounds a read of an earlier CTE. A recursive
    // member can run repeatedly, so reject self and forward dependencies.
    const field = folding === Folding.Insensitive && /\b(?:only|lateral)\b/i.test(current.text) ? "sqliteTokens" : "tokens";
    if (!current[field]) {
      budget.take(current.text.length);
      current[field] = possibleCteNames(current.text, field === "sqliteTokens", budget);
    }
    if (!recursiveSource(current, current[field], visible, key, budget)) {
      current.base ??= analyzeBody(current.text, current.visible);
      proof = { bound: current.base.bound & mode, depth: current.base.depth + 1 };
    }
    break;
  }
  for (const body of path) {
    budget.take();
    body.proofs.set(mode, proof);
  }
  return proof;
}

/** Ignore SQL comments, quoted literals and nested subquery limits. */
function sqlRowBound(sql: string, dialect: () => ReturnType<typeof sqlIdentifierDialect>,
  parameter?: RawQuery["parameter"]): "bounded" | "unbounded" | "uncertain" | "runtime" {
  const budget = sqlWorkBudget(sql.length);
  budget.take(sql.length);
  if (sql.includes("\0")) return "unbounded";
  let hasCtes = /\bwith\b/i.test(sql), sawWith = false;
  const markers = new Map<string, string>();
  const spellings = new Map<string, { name: string; quoted: boolean }>();
  let doubleQuoted = false, backtickQuoted = false, sqliteQuoting = false;
  let driver: ReturnType<typeof sqlIdentifierDialect>, checkedDriver = false;
  const getDriver = () => {
    if (!checkedDriver) { driver = dialect(); checkedDriver = true; }
    return driver;
  };
  const marker = (spelling: string, quote = "") => {
    let token = markers.get(spelling);
    if (!token) {
      token = (quote === "'" ? "\0!" : quote === "[" ? "\0b" : "\0q") + markers.size + "\0";
      markers.set(spelling, token);
      let name = quote ? spelling.slice(1, -1) : spelling;
      if (quote && quote !== "[") name = name.replaceAll(quote + quote, quote);
      spellings.set(token, { name, quoted: !!quote });
    }
    return token;
  };
  const bareName = /[\p{L}_][\p{L}\p{M}\p{N}_$]*/uy;
  const placeholder = /\$(\d+)|\?(\d*)|[:@$][\p{L}_][\p{L}\p{M}\p{N}_]*/uy;
  const sqliteSlots = new Map<string, number>();
  const slots: { spelling: string; sqlite?: number; postgres?: number; bound?: number }[] = [];
  let lastSlot = 0, ambiguousSlots = false;
  let clean = "";
  for (let i = 0; i < sql.length;) {
    if (sql.startsWith("--", i)) { const end = sql.indexOf("\n", i); i = end < 0 ? sql.length : end; clean += " "; continue; }
    if (sql.startsWith("/*", i)) {
      if (sql.startsWith("/*!", i) || sql.startsWith("/*M!", i)) hasCtes = false;
      let nested = 1; i += 2;
      while (i < sql.length && nested) {
        if (sql.startsWith("/*", i)) { nested++; i += 2; }
        else if (sql.startsWith("*/", i)) { nested--; i += 2; }
        else i++;
      }
      if (nested) return "unbounded";
      clean += " "; continue;
    }
    const quote = sql[i];
    if (quote === "'" || quote === '"' || quote === "`") {
      const start = i;
      let closed = false;
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) { i++; if (sql[i] === quote) { i++; continue; } closed = true; break; }
        if (sql[i] === "\\") { hasCtes = false; i++; }
        i++;
      }
      if (!closed) return "unbounded";
      if (hasCtes) {
        if (quote === '"') doubleQuoted = true;
        if (quote === "`") backtickQuoted = true;
        if (quote === "'") sqliteQuoting = true;
        clean += " " + marker(sql.slice(start, i), quote) + " ";
      } else clean += " \0!\0 ";
      continue;
    }
    if (sql[i] === "[" && (hasCtes && sawWith || getDriver() === "sqlite")) {
      const end = sql.indexOf("]", i + 1);
      if (end < 0) return "unbounded";
      const contents = sql.slice(i + 1, end);
      // Array literals, comments and nested expressions can put a closing
      // bracket inside SQL data. Only simple names share an unambiguous end.
      if (/^[\p{L}\p{M}\p{N}_$. ]+$/u.test(contents) && !/\$(?:[a-z_]\w*)?\$/i.test(contents) || getDriver() === "sqlite") {
        sqliteQuoting = true;
        clean += " " + marker(sql.slice(i, end + 1), "[") + " ";
        i = end + 1;
        continue;
      }
    }
    if (hasCtes || parameter) {
      bareName.lastIndex = i;
      const name = bareName.exec(sql)?.[0];
      if (name) {
        // Keep the complete identifier. Its ASCII suffix cannot become a
        // set operator, LIMIT or the start of a dollar-quoted string.
        if (name.toLowerCase() === "with") sawWith = true;
        clean += /[^a-z0-9_]/i.test(name) ? marker(name) : name;
        i = bareName.lastIndex;
        continue;
      }
    }
    if (sql[i] === "[" || sql[i] === "#") hasCtes = false;
    const dollar = sql[i] === "$" && (i === 0 || !/[\w$\u0080-\uffff]/.test(sql[i - 1]))
      && /^\$(?:[a-zA-Z_]\w*)?\$/.exec(sql.slice(i));
    if (dollar) {
      const end = sql.indexOf(dollar[0], i + dollar[0].length);
      if (end < 0) return "unbounded";
      i = end + dollar[0].length; clean += " \0!\0 "; continue;
    }
    if (parameter && (quote === "?" || quote === "$" || quote === "@" || quote === ":" && sql[i - 1] !== ":")) {
      placeholder.lastIndex = i;
      const binding = placeholder.exec(sql);
      if (binding) {
        let position: number;
        if (binding[2] !== undefined) {
          position = binding[2] ? Number(binding[2]) : lastSlot + 1;
          lastSlot = Math.max(lastSlot, position);
          if (sql[placeholder.lastIndex] === "?" || sql[placeholder.lastIndex] === "|" || sql[placeholder.lastIndex] === "&") ambiguousSlots = true;
        } else {
          const name = binding[0];
          position = sqliteSlots.get(name) ?? ++lastSlot;
          sqliteSlots.set(name, position);
        }
        const sqliteSlot = ambiguousSlots && !binding[2] || !Number.isSafeInteger(position) || position <= 0 ? undefined : position;
        // SQLite allocates named slots in encounter order. PostgreSQL $n
        // references slot n directly. Only a count expression needs its value.
        const pgSlot = binding[1] ? Number(binding[1]) : sqliteSlot;
        clean += " \0p" + slots.length + "\0 ";
        slots.push({ spelling: binding[0], sqlite: sqliteSlot, postgres: pgSlot && Number.isSafeInteger(pgSlot) ? pgSlot : undefined });
        i = placeholder.lastIndex;
        continue;
      }
    }
    clean += sql[i++];
  }
  hasCtes &&= sawWith;
  // Normalize only complete literal or parameter casts to built-in integers;
  // arithmetic, unknown types and casts of SQL expressions retain their shape.
  clean = clean.replace(integerCast, (_match, standard, postgres) => standard ?? postgres);
  clean = clean.replace(/\b(top|limit|offset|first|next)\s*\(\s*(\d+|\x00p\d+\x00)\s*\)/gi, "$1 $2");
  clean = clean.replace(parenthesizedOnly, "\0only\0 $1");
  const countParameters = new RegExp("\\b(?:limit\\s+(?:" + offsetValue + "\\s*,\\s*)?|fetch\\s+(?:first|next)\\s+)\\x00p(\\d+)\\x00", "gi");
  let unknownCount = false, dialectParameters = false;
  if (slots.length) for (const match of clean.matchAll(countParameters)) {
    budget.take();
    unknownCount = true;
    const slot = slots[Number(match[1])];
    if (slot.sqlite !== slot.postgres) dialectParameters = true;
  }
  // SQLite evaluates sorting functions as scalar expressions. PostgreSQL
  // also accepts functions that return a set of rows in this position.
  const dialectSyntax = /\bfrom\s+only\b|\bintersect\b|\border\s+by\b|\(\s*with\b/i.test(clean);
  const foldings = hasCtes && backtickQuoted ? [Folding.Exact, Folding.Insensitive]
    : hasCtes && doubleQuoted ? [Folding.Lower, Folding.Upper, Folding.Exact, Folding.Insensitive]
    : sqliteQuoting || dialectSyntax || dialectParameters ? [Folding.Lower, Folding.Insensitive] : [Folding.Lower];
  // Upper bits represent the same dialects assuming unresolved limit parameters
  // turn out to be finite. A difference identifies genuine runtime uncertainty.
  const order = /\border\s+by\b/i.exec(clean);
  const runtimeProof = unknownCount || !!order && clean.indexOf("(", order.index + order[0].length) >= 0;
  const modes = runtimeProof ? [...foldings, ...foldings.map(mode => mode << runtimeShift)] : foldings;
  const all = modes.reduce<number>((mask, mode) => mask | mode, 0);
  const sqlite = (Folding.Insensitive | Folding.Insensitive << runtimeShift) & all;
  const resultCap = (branch: string): number => {
    const cap = trailingLimit.exec(branch);
    if (!cap) return 0;
    const count = cap[1] ?? cap[2];
    if (!count?.startsWith("\0")) return all; // FETCH FIRST ROW ONLY defaults to one.
    const slot = slots[Number(count.slice(2, -1))];
    if (slot.bound === undefined) {
      const sqliteValue = slot.sqlite === undefined ? undefined : parameter!(slot.sqlite, slot.spelling);
      const pgValue = slot.postgres === slot.sqlite ? sqliteValue : slot.postgres === undefined ? undefined : parameter!(slot.postgres, slot.spelling);
      slot.bound = parameterBound(pgValue, allFoldings ^ Folding.Insensitive) | parameterBound(sqliteValue, Folding.Insensitive);
    }
    return slot.bound & all;
  };
  const keys = new Map<string, string[]>();
  const key: IdentifierKey = (token, folding) => {
    if (token === "\0!\0" || folding !== Folding.Insensitive && (token.startsWith("\0!") || token.startsWith("\0b"))) return undefined;
    let variants = keys.get(token);
    if (!variants) { variants = []; keys.set(token, variants); }
    if (variants[folding] !== undefined) return variants[folding];
    const spelling = spellings.get(token);
    const name = spelling?.name ?? token;
    budget.take(name.length);
    // SQLite folds ASCII letters only. Other dialects can preserve delimited
    // names and fold bare names up or down, or compare both case-sensitively.
    if (folding === Folding.Exact || spelling?.quoted && folding !== Folding.Insensitive) return variants[folding] = name;
    return variants[folding] = folding === Folding.Upper ? name.replace(/[a-z]/g, c => c.toUpperCase())
      : name.replace(/[A-Z]/g, c => c.toLowerCase());
  };
  const common = (parts: string[], check: (part: string) => number): number => {
    let mask = all;
    for (const part of parts) { mask &= check(part); if (!mask) break; }
    return mask;
  };
  const checkDepth = (level: number) => {
    if (level > 64) throw new AnalysisLimitError("SQL bounds recursion limit exceeded");
  };
  const analyze = (text: string, level = 0, inherited?: CteNames[]): SqlProof => {
    checkDepth(level);
    let depth = 0;
    const include = (proof: SqlProof, extra = 0): number => {
      depth = Math.max(depth, proof.depth + extra);
      checkDepth(level + depth);
      return proof.bound;
    };
    let top = "";
    const groups: string[] = [];
    const hasOrder = /\border\s+by\b/i.test(text);
    for (let i = 0; i < text.length; i++) {
      budget.take();
      if (text[i] !== "(") { top += text[i]; continue; }
      let end = i + 1, nesting = 1, multipleArguments = false;
      for (; end < text.length && nesting; end++) {
        budget.take();
        if (text[end] === "(") nesting++;
        else if (text[end] === ")") nesting--;
        else if (nesting === 1 && text[end] === ",") multipleArguments = true;
      }
      if (nesting) return noSqlProof;
      const body = text.slice(i + 1, end - 1);
      if (/^(?:\s*\()*\s*(?:select|with|values|table)\b/i.test(body)) {
        top += " (\0g" + groups.length + "\0) ";
        groups.push(body);
      } else {
        // Keep possible set-returning calls inside ordinary expression groups
        // visible to ORDER BY when the rest of the parser flattens arguments.
        const cardinality = hasOrder && body.includes("(") ? sortCalls(body, budget) : SortCardinality.Scalar;
        top += " (" + (multipleArguments ? "args" : "") + sortMarkers[cardinality] + ") ";
      }
      i = end - 1;
    }
    const bound = common(top.split(";"), statement => {
      if (!statement.trim()) return all;
      // Names such as "merge" and "sales$update" inside WITH declarations
      // are not statement verbs. Determine the verb after the entire list.
      const withClause = /^\s*with\b/i.test(statement);
      const scope = withClause ? cteScope(statement, groups, modes, inherited, key, budget) : undefined;
      if (withClause && !scope) return 0;
      const main = scope ? statement.slice(scope.main) : statement;
      const command = /^\s*\(\x00g/.test(main) ? "select" : /^\s*(\w+)\b/i.exec(main)?.[1].toLowerCase();
      const select = /\bselect\b/i.exec(main);
      let query = main;
      if (command === "create") return all;
      if (command !== "select" && command !== "table" && command !== "values") {
        const output = /\b(?:returning\b|output\s+(?:(?:inserted|deleted)\s*\.|\$action\b))/i.exec(main);
        if (!output) return all;
        // INSERT ... SELECT ... RETURNING cannot return more rows than its
        // source supplies. UPDATE/DELETE RETURNING have no such source bound.
        if (!select || command !== "insert" && command !== "replace") return 0;
        query = main.slice(select.index, output.index > select.index ? output.index : undefined);
      }
      const definitions = hasCtes ? scope?.definitions ?? inherited : undefined;
      const bounded = (branch: string): number => {
        const cap = resultCap(branch);
        if (cap === all || /^\s*select\s+(?:distinct\s+)?top\s+\d+\b(?!\s+(?:percent|with\s+ties)\b)/i.test(branch)) return all;
        // Even an unlimited or runtime LIMIT/OFFSET cannot add rows to a
        // source that already has an independent cap.
        branch = branch.replace(trailingRowClauses, "");
        const order = /\border\s+by\s+/i.exec(branch);
        const sorting = order ? sortCalls(branch.slice(order.index + order[0].length).replace(trailingRowLocks, ""), budget) : SortCardinality.Scalar;
        const sortMask = sorting === SortCardinality.Scalar ? all : sorting === SortCardinality.Set ? sqlite : sqlite | (all & ~allFoldings);
        // Sorting and row clauses preserve the underlying source cardinality
        // in each dialect retained by sortMask.
        if (order) branch = branch.slice(0, order.index);
        branch = branch.replace(/\x00[ur]\x00/g, "");
        // VALUES has a fixed number of row constructors. A set operation below
        // still combines those rows with any unbounded operands.
        if (/^\s*values\s*\((?:args)?\)(?:\s*,\s*\((?:args)?\))*\s*$/i.test(branch)) return all;
        branch = branch.replace(/^\s*table\s+/i, "SELECT * FROM ");
        // Unknown brackets can denote an array expression in another dialect.
        // Only the SQLite interpretation may treat them as a column or alias.
        const projection = branch.includes("\0b") ? sqlite : all;
        if (scalarProjection(branch)) return cap | (projection & sortMask);
        const nested = /^\s*\(\x00g(\d+)\x00\)\s*$/i.exec(branch);
        if (nested) return cap | (include(analyze(groups[Number(nested[1])], level + 1, definitions), 1) & sortMask);
        if (!definitions?.length) return cap;
        const source = directCteSource(branch, budget);
        if (!source) return cap;
        let mask = cap;
        for (const names of definitions) {
          budget.take();
          const token = sourceName(source, names.folding);
          if (token && projection & sortMask & names.mode) {
            mask |= include(boundedCte(token, names, key, (body, scope) => analyze(body, level + 1, scope), budget));
          }
        }
        return mask;
      };
      const operators = /\b(union|intersect|except)(?:\s+(?:all|distinct))?\b/i;
      const parts = query.split(operators);
      if (parts.length === 1) return bounded(query);
      // A final LIMIT/FETCH bounds the complete set expression. TOP is branch-local.
      const last = parts[parts.length - 1];
      const finalCap = resultCap(last);
      if (finalCap === all) return all;
      // SQLite combines sets left to right. PostgreSQL groups INTERSECT before
      // UNION and EXCEPT. Compute both using each operand's proof only once.
      let group = bounded(parts[0]), leftToRight = group, standard: number | undefined, previous = "";
      for (let i = 1; i < parts.length; i += 2) {
        budget.take();
        const op = parts[i].toLowerCase(), right = bounded(parts[i + 1]);
        if (op === "intersect") { leftToRight |= right; group |= right; }
        else {
          if (op === "union") leftToRight &= right;
          standard = standard === undefined ? group : previous === "union" ? standard & group : standard;
          group = right;
          previous = op;
        }
      }
      standard = standard === undefined ? group : previous === "union" ? standard & group : standard;
      return finalCap | (standard & ~sqlite) | (leftToRight & sqlite);
    });
    return { bound, depth };
  };
  const { bound } = analyze(clean);
  let applicable = all & allFoldings;
  const certain = bound & allFoldings, possible = runtimeProof ? bound >> runtimeShift : certain;
  if (certain === applicable) return "bounded";
  if (!possible) return "unbounded";
  if (!certain && possible === applicable) return "runtime";
  // Inspect project-wide driver evidence only if it changes the result.
  const db = getDriver();
  if (db === "sqlite") applicable = (applicable & Folding.Insensitive) || Folding.Lower;
  if (db === "postgres") applicable = (applicable & Folding.Lower) || Folding.Exact;
  if ((certain & applicable) === applicable) return "bounded";
  if (!(possible & applicable)) return "unbounded";
  return ((certain ^ possible) & applicable) ? "runtime" : "uncertain";
}

/** A sort expression can expand PostgreSQL results when a function returns a
 * set. Arithmetic and scalar built-ins preserve cardinality, and a scalar
 * subquery has its own row context. Unknown functions need their own proof. */
function sortCalls(expression: string, budget: AnalysisBudget): SortCardinality {
  budget.take(expression.length);
  let level = 0, subquery = 0, previous = "", qualifier = "", beforeQualifier = "";
  let cardinality = SortCardinality.Scalar;
  for (const match of expression.matchAll(/\x00[^\x00]*\x00|[a-z_][\w$]*|[^\s]/gi)) {
    budget.take();
    const token = match[0].toLowerCase();
    if (token === "(") {
      level++;
      if (!subquery && (/^[a-z_]/.test(previous) || /^\x00[qb!]/.test(previous))) {
        if (qualifier === "." && beforeQualifier !== "pg_catalog") cardinality = SortCardinality.Unknown;
        else if (setReturningFunctions.has(previous)) return SortCardinality.Set;
        else if (!scalarSortFunctions.has(previous) && !sortSyntax.has(previous)) cardinality = SortCardinality.Unknown;
      }
    } else if (token === ")") {
      if (subquery === level) subquery = 0;
      level--;
    } else if (!subquery) {
      if (token === sortMarkers[SortCardinality.Set]) return SortCardinality.Set;
      if (token === sortMarkers[SortCardinality.Unknown]) cardinality = SortCardinality.Unknown;
      if (previous === "(" && /^(?:select|with|values|table)$/.test(token)) subquery = level;
    }
    beforeQualifier = qualifier; qualifier = previous; previous = token;
  }
  return cardinality;
}

/** All outer projections must be scalar. Window functions and grouped
 * aggregates can yield one row per input or group. SQLite's multi-argument
 * min/max are ordinary scalar functions evaluated separately for each row. */
function scalarProjection(branch: string): boolean {
  if (/\bgroup\s+by\b/i.test(branch)) return false;
  const select = /^\s*select\s+(?:distinct\s+)?/i.exec(branch);
  if (!select) return false;
  const from = /\bfrom\b/i.exec(branch);
  const columns = branch.slice(select[0].length, from?.index).split(",");
  let aggregate = false;
  for (const column of columns) {
    const item = column.trim();
    if (aggregateColumn.test(item)) {
      aggregate = true;
    } else if (!/^(?:[+-]?\d+(?:\.\d+)?|null|true|false)(?:\s+(?:as\s+)?(?:\w+|\x00[qb]\d+\x00))?$/i.test(item)) {
      return false;
    }
  }
  return aggregate || !from;
}

type PaginationCheck = "bounded" | "unbounded" | "unknown";

function paginationCheck(node: ts.CallExpression, ctx: FileContext): PaginationCheck {
  const builder = sqlSelectBuilder(node);
  const chain = chainedPagination(node, builder);
  if (chain) return chain;
  if (builder) return "unbounded";
  const method = methodNameOf(node.expression);
  // find() filters are not option objects. Mongoose uses argument three;
  // MongoDB uses argument two. Prisma/Sequelize use argument one.
  const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression.getText() : "";
  const mongooseModel = isKnownModel(receiver, ctx) && !ctx.imports.has("typeorm");
  const optionIndex = method === "find" ? mongooseModel ? 2 : ctx.imports.has("typeorm") ? 0 : 1 : 0;
  const config = node.arguments[optionIndex];
  if (!config || config.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(config) && config.text === "undefined")) return "unbounded";
  const options = asObjectLiteral(config);
  if (!options) return "unknown";
  const effective = new Map<string, ts.Expression | undefined>();
  let unknown = false;
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property) || (property.name && ts.isComputedPropertyName(property.name))) {
      effective.clear(); unknown = true; continue;
    }
    const name = property.name?.getText().replace(/['"]/g, "");
    if (name && PAGINATION_KEYS.has(name)) effective.set(name, ts.isPropertyAssignment(property) ? property.initializer
      : ts.isShorthandPropertyAssignment(property) ? property.name : undefined);
  }
  for (const value of effective.values()) {
    if (!value) unknown = true; // An accessor/method replaced an earlier cap.
    else if (ts.isNumericLiteral(value)) { if (Number(value.text) > 0) return "bounded"; }
    else if (value.kind !== ts.SyntaxKind.NullKeyword && !(ts.isIdentifier(value) && value.text === "undefined")) unknown = true;
  }
  return unknown ? "unknown" : "unbounded";
}
