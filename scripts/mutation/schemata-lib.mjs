/**
 * Mutant Schemata compiler for scripts/mutation/run-mutation.mjs.
 *
 * Packs eligible in-function mutants into non-overlapping batches where every mutant is guarded
 * by a runtime switch on `globalThis.__PPENG_MUT__`. Mutants that cannot safely be expressed in
 * a warm schemata batch (top-level initializers, default-parameter / super() edges, mutants
 * touching module-level mutable bindings, or syntax-invalid mutants) are routed to
 * `fallbackMutants` so classic isolated child runs handle them with zero dropped mutants.
 */
import ts from 'typescript';
import { isSyntaxValid, parseJs } from './mutation-lib.mjs';

const EXPRESSION_OPERATORS = new Set([
  'boundary',
  'equality',
  'logical',
  'negate',
  'boolean',
  'return-value',
  'string-empty',
  'regex',
]);

const STATEMENT_OPERATORS = new Set(['remove-guard', 'remove-call']);

const BLOCK_LIKE_STATEMENT_PARENTS = new Set([
  ts.SyntaxKind.Block,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.DefaultClause,
]);

const SINGLE_STATEMENT_PARENTS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
]);

const MUTATING_METHODS = new Set([
  'set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift',
  'splice', 'sort', 'reverse', 'fill', 'copyWithin',
]);

function unwrapParens(node) {
  let cur = node;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

/** Empty top-level containers (`new Map()`, `new Set()`, `[]`, `{}`) exist to be mutated at runtime. */
function isEmptyMutableContainerInit(expr) {
  const init = unwrapParens(expr);
  if (!init) return false;
  if (ts.isArrayLiteralExpression(init)) return init.elements.length === 0;
  if (ts.isObjectLiteralExpression(init)) return init.properties.length === 0;
  if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
    const ctor = init.expression.text;
    if (ctor === 'WeakMap' || ctor === 'WeakSet') return true;
    if (ctor === 'Map' || ctor === 'Set') return !init.arguments || init.arguments.length === 0;
  }
  return false;
}

function rootIdentifierName(expr) {
  let cur = unwrapParens(expr);
  while (cur && (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur))) {
    cur = unwrapParens(cur.expression);
  }
  return cur && ts.isIdentifier(cur) ? cur.text : null;
}

function isAssignmentOperator(kind) {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function isDirectMutationNode(node, candidates) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const target = rootIdentifierName(node.expression.expression);
    if (target && candidates.has(target) && MUTATING_METHODS.has(node.expression.name.text)) return target;
    if (
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Object' &&
      (node.expression.name.text === 'assign' || node.expression.name.text === 'defineProperty') &&
      node.arguments.length > 0
    ) {
      const first = rootIdentifierName(node.arguments[0]);
      if (first && candidates.has(first)) return first;
    }
  }
  if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
    const lhs = unwrapParens(node.left);
    if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
      const target = rootIdentifierName(lhs);
      if (target && candidates.has(target)) return target;
    }
  }
  if (ts.isDeleteExpression(node)) {
    const target = rootIdentifierName(node.expression);
    if (target && candidates.has(target)) return target;
  }
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    const operand = unwrapParens(node.operand);
    if (ts.isPropertyAccessExpression(operand) || ts.isElementAccessExpression(operand)) {
      const target = rootIdentifierName(operand);
      if (target && candidates.has(target)) return target;
    }
  }
  return null;
}

/** Collects module-level mutable bindings (`let`/`var` and mutable `const` containers) that persist across warm runs. */
function collectTopLevelMutableNames(sf) {
  const names = new Set();
  const constCandidates = new Set();
  const addBindingName = (name, target) => {
    if (ts.isIdentifier(name)) {
      target.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) addBindingName(el.name, target);
      }
    }
  };
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const decl of stmt.declarationList.declarations) {
      if (!isConst || isEmptyMutableContainerInit(decl.initializer)) {
        addBindingName(decl.name, names);
      } else {
        addBindingName(decl.name, constCandidates);
      }
    }
  }
  if (constCandidates.size) {
    const visit = (node) => {
      const hit = isDirectMutationNode(node, constCandidates);
      if (hit) names.add(hit);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return names;
}

/** True when `root` references any identifier in `names` (ignoring property keys). */
function subtreeReferencesNames(root, names) {
  if (!names.size || !root) return false;
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const p = node.parent;
      const isPropName =
        (ts.isPropertyAccessExpression(p) && p.name === node) ||
        (ts.isPropertyAssignment(p) && p.name === node) ||
        (ts.isMethodDeclaration(p) && p.name === node) ||
        (ts.isGetAccessorDeclaration(p) && p.name === node) ||
        (ts.isSetAccessorDeclaration(p) && p.name === node);
      if (!isPropName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

/**
 * True when `node` sits strictly inside a function body (not top-level, not in a default
 * parameter initializer, not in a class field / static block, not inside `super(...)`, and not
 * inside a top-level immediately-invoked function expression).
 */
function isSafeInFunctionBody(node) {
  let enteredBody = false;
  let enclosingFn = null;
  for (let cur = node; cur && cur.parent; cur = cur.parent) {
    const p = cur.parent;
    if (ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.SuperKeyword) return false;
    if (!enteredBody) {
      if (ts.isClassStaticBlockDeclaration(p)) return false;
      if (ts.isPropertyDeclaration(p) && p.initializer === cur) return false;
      if (ts.isFunctionLike(p)) {
        if (p.body !== cur) return false; // default parameter or computed method name
        enteredBody = true;
        enclosingFn = p;
      }
    }
  }
  if (!enteredBody || !enclosingFn) return false;

  // Exclude top-level IIFEs: they execute once during module initialization, not per call.
  let outerFn = enclosingFn;
  for (let p = outerFn.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return true; // nested inside another function
  }
  let topExpr = outerFn;
  while (topExpr.parent && ts.isParenthesizedExpression(topExpr.parent)) topExpr = topExpr.parent;
  if (topExpr.parent && ts.isCallExpression(topExpr.parent) && topExpr.parent.expression === topExpr) {
    return false;
  }
  return true;
}

/** True if `node` or its enclosing function touches module-level mutable state. */
function touchesTopLevelMutableState(node, topLevelMutableNames) {
  if (!topLevelMutableNames.size) return false;
  if (subtreeReferencesNames(node, topLevelMutableNames)) return true;
  let enclosingFn = null;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) enclosingFn = cur;
  }
  return enclosingFn ? subtreeReferencesNames(enclosingFn, topLevelMutableNames) : false;
}

/** Finds the deepest AST node whose `[getStart(sf), getEnd()]` covers `[start, end]`. */
function findDeepestCoveringNode(sf, start, end) {
  let best = null;
  const visit = (node) => {
    const ns = node.getStart(sf);
    const ne = node.getEnd();
    if (ns <= start && ne >= end) {
      best = node;
      ts.forEachChild(node, visit);
    }
  };
  visit(sf);
  return best;
}

/**
 * Guards against ASI hazards when replacing an expression that begins an ExpressionStatement
 * immediately following a statement that has no explicit trailing semicolon or closing brace.
 */
function hasLeadingAsiHazard(exprNode, sf, text) {
  const start = exprNode.getStart(sf);
  let cur = exprNode;
  while (cur.parent && !ts.isStatement(cur)) {
    if (cur.parent.getStart(sf) !== start) return false;
    cur = cur.parent;
  }
  if (!ts.isExpressionStatement(cur)) return false;
  const parent = cur.parent;
  if (!parent || !ts.isBlock(parent)) return false;
  const idx = parent.statements.indexOf(cur);
  if (idx <= 0) return false;
  const prev = parent.statements[idx - 1];
  const prevEndText = text.slice(prev.getStart(sf), prev.getEnd()).trimEnd();
  return !prevEndText.endsWith(';') && !prevEndText.endsWith('}');
}

/** Resolves the exact expression AST node to wrap for an expression-level mutant. */
function resolveExpressionTarget(sf, deepest, m) {
  if (!deepest) return null;
  const { operator, start, end } = m;

  if (operator === 'boundary' || operator === 'equality' || operator === 'logical') {
    for (let cur = deepest; cur; cur = cur.parent) {
      if (
        ts.isBinaryExpression(cur) &&
        cur.operatorToken.getStart(sf) === start &&
        cur.operatorToken.getEnd() === end
      ) {
        // `&&` (prec 6) and `||` (prec 5) have different precedence! Wrapping an inner
        // `A && B` of `A && B && C` as `(A || B) && C` would change semantics relative to
        // classic `A || B && C` (= `A || (B && C)`). Climb to the maximal enclosing logical
        // BinaryExpression chain (stopping at explicit parens or lower-precedence ops).
        if (operator === 'logical') {
          while (
            cur.parent &&
            ts.isBinaryExpression(cur.parent) &&
            (cur.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
              cur.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
              cur.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
          ) {
            cur = cur.parent;
          }
        }
        return cur;
      }
    }
    return null;
  }

  if (operator === 'negate' && m.replacement === '') {
    for (let cur = deepest; cur; cur = cur.parent) {
      if (
        ts.isPrefixUnaryExpression(cur) &&
        cur.operator === ts.SyntaxKind.ExclamationToken &&
        cur.getStart(sf) === start &&
        cur.operand.getStart(sf) === end
      ) {
        return cur;
      }
    }
    return null;
  }

  // Exact-span expression operators: negate (condition), boolean, return-value, string-empty, regex.
  for (let cur = deepest; cur; cur = cur.parent) {
    if (cur.getStart(sf) === start && cur.getEnd() === end && ts.isExpression(cur)) {
      if (ts.isTaggedTemplateExpression(cur.parent) && cur.parent.template === cur) return null;
      return cur;
    }
    if (cur.getStart(sf) < start || cur.getEnd() > end) break;
  }
  return null;
}

/** Resolves the exact statement AST node to wrap for a statement-level mutant. */
function resolveStatementTarget(sf, deepest, m) {
  if (!deepest) return null;
  for (let cur = deepest; cur; cur = cur.parent) {
    if (cur.getStart(sf) === m.start && cur.getEnd() === m.end && ts.isStatement(cur)) {
      return cur;
    }
    if (cur.getStart(sf) < m.start || cur.getEnd() > m.end) break;
  }
  return null;
}

/** Builds a single schemata replacement descriptor or returns null when ineligible. */
function buildReplacement(sf, text, m, topLevelMutableNames) {
  const deepest = findDeepestCoveringNode(sf, m.start, m.end);
  if (!deepest) return null;

  if (EXPRESSION_OPERATORS.has(m.operator)) {
    const expr = resolveExpressionTarget(sf, deepest, m);
    if (!expr) return null;
    if (!isSafeInFunctionBody(expr)) return null;
    if (touchesTopLevelMutableState(expr, topLevelMutableNames)) return null;
    if (hasLeadingAsiHazard(expr, sf, text)) return null;

    const spanStart = expr.getStart(sf);
    const spanEnd = expr.getEnd();
    if (m.start < spanStart || m.end > spanEnd) return null;

    const origExpr = text.slice(spanStart, spanEnd);
    const relStart = m.start - spanStart;
    const relEnd = m.end - spanStart;
    const mutatedExpr = origExpr.slice(0, relStart) + m.replacement + origExpr.slice(relEnd);
    const prefix = `(globalThis.__PPENG_MUT__===${m.id}?(${mutatedExpr}):(`;
    const replacement = `${prefix}${origExpr}))`;
    return { mutant: m, spanStart, spanEnd, replacement, origOffsetInReplacement: prefix.length };
  }

  if (STATEMENT_OPERATORS.has(m.operator)) {
    const stmt = resolveStatementTarget(sf, deepest, m);
    if (!stmt || !stmt.parent) return null;
    if (!isSafeInFunctionBody(stmt)) return null;
    if (touchesTopLevelMutableState(stmt, topLevelMutableNames)) return null;

    const spanStart = stmt.getStart(sf);
    const spanEnd = stmt.getEnd();
    const origStmt = text.slice(spanStart, spanEnd);
    const parentKind = stmt.parent.kind;

    if (BLOCK_LIKE_STATEMENT_PARENTS.has(parentKind)) {
      const prefix = `if(globalThis.__PPENG_MUT__!==${m.id}){`;
      const replacement = `${prefix}${origStmt}}`;
      return { mutant: m, spanStart, spanEnd, replacement, origOffsetInReplacement: prefix.length };
    }
    if (SINGLE_STATEMENT_PARENTS.has(parentKind)) {
      // Wrap in a Block so braceless `if (c) return; else ...` never suffers dangling-else ambiguity.
      const prefix = `{if(globalThis.__PPENG_MUT__!==${m.id}){`;
      const replacement = `${prefix}${origStmt}}}`;
      return { mutant: m, spanStart, spanEnd, replacement, origOffsetInReplacement: prefix.length };
    }
    return null;
  }

  return null;
}

/** Compiles one batch of sorted, non-overlapping replacements into source text + mapped spans. */
function compileBatch(text, entries) {
  const parts = [];
  const spans = [];
  const origSpans = [];
  let cursor = 0;
  let outLen = 0;
  for (const entry of entries) {
    const gap = text.slice(cursor, entry.spanStart);
    parts.push(gap);
    outLen += gap.length;

    const insertedAt = outLen;
    parts.push(entry.replacement);
    outLen += entry.replacement.length;

    const mappedStart = insertedAt + entry.origOffsetInReplacement + (entry.mutant.start - entry.spanStart);
    const mappedEnd = insertedAt + entry.origOffsetInReplacement + (entry.mutant.end - entry.spanStart);
    spans.push({ id: entry.mutant.id, start: mappedStart, end: mappedEnd });
    origSpans.push({ id: entry.mutant.id, start: entry.spanStart, end: entry.spanEnd });
    cursor = entry.spanEnd;
  }
  parts.push(text.slice(cursor));
  return {
    source: parts.join(''),
    mutants: entries.map((e) => e.mutant),
    spans,
    origSpans,
  };
}

/**
 * Validates a packed batch with `isSyntaxValid`. If a batch ever fails parsing, recursively
 * bisects it to keep all valid mutants batched and demote only offending mutants to `fallback`.
 */
function validateAndSplitBatch(fileName, text, entries, validBatches, fallbackMutants) {
  if (!entries.length) return;
  const compiled = compileBatch(text, entries);
  if (isSyntaxValid(fileName, compiled.source)) {
    validBatches.push(compiled);
    return;
  }
  if (entries.length === 1) {
    fallbackMutants.push(entries[0].mutant);
    return;
  }
  const mid = Math.floor(entries.length / 2);
  validateAndSplitBatch(fileName, text, entries.slice(0, mid), validBatches, fallbackMutants);
  validateAndSplitBatch(fileName, text, entries.slice(mid), validBatches, fallbackMutants);
}

/**
 * Compiles covered/candidate mutants for one target file into minimal non-overlapping Mutant
 * Schemata batches plus any mutants that must run in classic isolated child processes.
 *
 * Every input mutant appears in EXACTLY ONE of `batches[*].mutants` or `fallbackMutants`.
 *
 * @returns {{ batches: Array<{ source: string, mutants: Array<object>, spans: Array<{ id: number, start: number, end: number }> }>, fallbackMutants: Array<object> }}
 */
export function buildSchemataBatches(fileName, text, mutants) {
  if (!mutants.length) return { batches: [], fallbackMutants: [] };
  const sf = parseJs(fileName, text);
  if (sf.parseDiagnostics.length > 0) {
    return { batches: [], fallbackMutants: [...mutants] };
  }

  const topLevelMutableNames = collectTopLevelMutableNames(sf);
  const eligible = [];
  const fallbackMutants = [];

  for (const m of mutants) {
    const repl = buildReplacement(sf, text, m, topLevelMutableNames);
    if (repl) eligible.push(repl);
    else fallbackMutants.push(m);
  }

  // Sort in AST pre-order (spanStart asc, spanEnd desc): for nested AST intervals, greedy
  // first-fit yields the mathematically minimal number of non-overlapping batches.
  eligible.sort((a, b) => a.spanStart - b.spanStart || b.spanEnd - a.spanEnd || a.mutant.id - b.mutant.id);

  const rawBatches = [];
  for (const entry of eligible) {
    let placed = false;
    for (const batch of rawBatches) {
      if (batch.lastEnd <= entry.spanStart) {
        batch.entries.push(entry);
        batch.lastEnd = entry.spanEnd;
        placed = true;
        break;
      }
    }
    if (!placed) {
      rawBatches.push({ entries: [entry], lastEnd: entry.spanEnd });
    }
  }

  const batches = [];
  for (const raw of rawBatches) {
    validateAndSplitBatch(fileName, text, raw.entries, batches, fallbackMutants);
  }
  return { batches, fallbackMutants };
}

/**
 * Collapses a 0/1 V8 character paint (`Uint8Array`) into compact disjoint half-open `[start, end]`
 * covered ranges for IPC transport.
 */
export function paintToCoveredRanges(paint) {
  const ranges = [];
  let start = -1;
  for (let i = 0; i < paint.length; i += 1) {
    if (paint[i]) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      ranges.push([start, i]);
      start = -1;
    }
  }
  if (start !== -1) ranges.push([start, paint.length]);
  return ranges;
}

/**
 * True when any disjoint sorted half-open range `[rs, re)` intersects `[start, max(end, start + 1))`.
 */
export function rangesCoverSpan(coveredRanges, start, end) {
  if (!coveredRanges || !coveredRanges.length) return false;
  const spanEnd = Math.max(end, start + 1);
  let lo = 0;
  let hi = coveredRanges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [rs, re] = coveredRanges[mid];
    if (re <= start) lo = mid + 1;
    else if (rs >= spanEnd) hi = mid - 1;
    else return true;
  }
  return false;
}

/**
 * Returns indices of tests covering `[start, end]`, sorted fastest-first (`ms` ascending).
 */
export function coveringTestIndices(tests, start, end) {
  const hits = [];
  for (const t of tests) {
    if (rangesCoverSpan(t.coveredRanges, start, end)) hits.push(t);
  }
  hits.sort((a, b) => a.ms - b.ms || a.idx - b.idx);
  return hits.map((t) => t.idx);
}
