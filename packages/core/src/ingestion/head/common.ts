import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowResult,
  AttachmentSearchMatch,
  AttachmentWhereFilter,
  HeadExtractorKind
} from '../head-types.js';

export interface SearchPosition {
  offset?: number;
  row?: number;
  sheet?: number;
  para?: number;
  page?: number;
  line?: number;
}

export interface SearchScan {
  deadline: number;
  signal: AbortSignal;
  matches: AttachmentSearchMatch[];
  bytes: number;
  rows: number;
  lines: number;
  pages: number;
  limit: number;
  query: (text: string) => boolean;
  where: (columns: string[], values: string[]) => boolean;
}

export function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value!))) : fallback;
}

export function maxWindowChars(args: AttachmentReadWindowArgs): number {
  return boundedInt(args.maxChars, 12_000, 1, 16_000);
}

export function makeWindow(format: HeadExtractorKind, bytes: number): AttachmentReadWindowResult {
  return { format, total: { bytes }, range: {}, content: '', truncated: false, next: null, source: 'original', integrity: 'ok' };
}

export function previewSlice(text: string, maxChars: number): string {
  const cut = text.charCodeAt(maxChars - 1);
  return text.slice(0, cut >= 0xd800 && cut <= 0xdbff ? maxChars - 1 : maxChars);
}

export function scanExhausted(scan: SearchScan): boolean {
  return scan.matches.length >= scan.limit || scan.signal.aborted || Date.now() >= scan.deadline;
}

const regexTokens = /\(\?:|\\(?:u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|c[a-zA-Z]|[pP]\{[^}]+\}|[^])|\[(?:\\[^]|[^\\\]])*\]|\{\d+(?:,\d*)?\}|[^]/g;

interface UnboundedRepeat {
  start: number;
  end: number;
  min: number;
}

function testAt(pattern: RegExp, input: string, index: number): boolean {
  pattern.lastIndex = index;
  return pattern.test(input);
}

/** Match the repeated atom once per character, rather than backtracking through every possible start. */
function repeatedBranch(
  tokens: string[], repeat: UnboundedRepeat, flags: string
): (text: string) => boolean {
  const prefix = tokens.slice(0, repeat.start).join('');
  const before = new RegExp(`(?<=${prefix})`, flags + 'y');
  const atom = new RegExp(tokens[repeat.start]!, flags + 'y');
  const after = new RegExp(tokens.slice(repeat.end).join(''), flags + 'y');
  return (text) => {
    let first = -1;
    let offset = 0;
    let characters = 0;
    for (const character of text) {
      if (first < 0 && testAt(before, text, offset)) first = characters;
      if (first >= 0 && characters - first >= repeat.min && testAt(after, text, offset)) return true;
      if (!testAt(atom, text, offset)) first = -1;
      offset += character.length;
      characters++;
    }
    if (first < 0 && repeat.min === 0 && testAt(before, text, offset)) first = characters;
    return first >= 0 && characters - first >= repeat.min && testAt(after, text, offset);
  };
}

/** Reject backreferences and quantified groups. Bounded choices use the native regex engine. */
function safeRegex(pattern: string, caseSensitive: boolean): (text: string) => boolean {
  const flags = caseSensitive ? 'u' : 'iu';
  if (pattern.length > 128) throw new Error('正则表达式过长（最多 128 个字符）。');
  new RegExp(pattern, flags); // Validate the original grammar before flattening groups.
  const branches: ((text: string) => boolean)[] = [];
  let tokens: string[] = [];
  let repeat: UnboundedRepeat | undefined;
  let canRepeat = false;
  let repeatChoices = 1;
  let depth = 0;
  function finishBranch(): void {
    if (repeat) {
      branches.push(repeatedBranch(tokens, repeat, flags));
    } else {
      const expression = new RegExp(tokens.join(''), flags);
      branches.push((text) => expression.test(text));
    }
    tokens = [];
    repeat = undefined;
    repeatChoices = 1;
    canRepeat = false;
  }
  for (const match of pattern.matchAll(regexTokens)) {
    const token = match[0];
    if (token === '(' || token === '(?:') {
      depth++;
      canRepeat = false;
    } else if (token === ')') {
      depth--;
      canRepeat = false;
    } else if (token === '|') {
      if (depth !== 0) throw unsafeRegex();
      finishBranch();
    } else if (/^[?*+{]/.test(token)) {
      if (!canRepeat) throw unsafeRegex();
      const counts = token.slice(1, -1).split(',');
      const low = Number(counts[0]);
      const high = counts.length === 1 ? low : counts[1] ? Number(counts[1]) : Infinity;
      if (token === '*' || token === '+' || high === Infinity) {
        if (repeat) throw unsafeRegex();
        repeat = { start: tokens.length - 1, end: tokens.length + 1, min: token === '+' ? 1 : low };
      }
      if (token === '?') repeatChoices *= 2;
      if (token.startsWith('{') && Number.isFinite(high)) repeatChoices *= high - low + 1;
      if (repeatChoices > (repeat ? 4 : 64) || low > 256 || (high > 256 && high !== Infinity)) {
        throw unsafeRegex();
      }
      tokens.push(token);
      canRepeat = false;
    } else {
      if (/^\\(?:[1-9]|k)$/.test(token)) throw unsafeRegex();
      tokens.push(token);
      canRepeat = !/^(?:\^|\$|\\b|\\B)$/.test(token);
    }
  }
  finishBranch();
  return (text) => branches.some((branch) => branch(text));
}

function unsafeRegex(): Error {
  return new Error('正则表达式含不受支持的回溯结构，请简化重复、分组或反向引用。');
}

export function queryMatcher(query: string, mode: 'substring' | 'regex', caseSensitive: boolean): (text: string) => boolean {
  if (!query) return () => true;
  if (mode === 'regex') return safeRegex(query, caseSensitive);
  if (caseSensitive) return (text) => text.includes(query);
  const folded = query.toLowerCase();
  return (text) => text.toLowerCase().includes(folded);
}

function numeric(value: string | number): number {
  if (typeof value === 'string' && !value.trim()) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function filterValue(filter: AttachmentWhereFilter, caseSensitive: boolean): (cell: string) => boolean {
  const { op, value } = filter;
  if (op === 'regex' || op === 'contains') return queryMatcher(String(value), op === 'regex' ? 'regex' : 'substring', caseSensitive);
  if (op === 'between') {
    if (!Array.isArray(value)) return () => false;
    return (cell) => numeric(cell) >= value[0] && numeric(cell) <= value[1];
  }
  if (Array.isArray(value)) return () => false;
  const target = numeric(value);
  switch (op) {
    case 'gt': return (cell) => numeric(cell) > target;
    case 'gte': return (cell) => numeric(cell) >= target;
    case 'lt': return (cell) => numeric(cell) < target;
    case 'lte': return (cell) => numeric(cell) <= target;
    case 'eq':
    case 'ne': {
      const expected = caseSensitive ? String(value) : String(value).toLowerCase();
      return (cell) => {
        const equal = typeof value === 'number' ? numeric(cell) === target
          : (caseSensitive ? cell : cell.toLowerCase()) === expected;
        return op === 'eq' ? equal : !equal;
      };
    }
  }
}

export function whereMatcher(filters: AttachmentWhereFilter[], caseSensitive: boolean): SearchScan['where'] {
  const conditions = filters.map((filter) => {
    const column = filter.column.trim().toLowerCase();
    return { column, matches: filterValue(filter, caseSensitive) };
  });
  let previous: string[] | undefined;
  let indexes: number[] = [];
  return (columns, values) => {
    if (columns !== previous) {
      const names = columns.map((column) => column.trim().toLowerCase());
      indexes = conditions.map(({ column }) => names.indexOf(column));
      previous = columns;
    }
    return conditions.every(({ matches }, i) => indexes[i]! >= 0 && matches(values[indexes[i]!] ?? ''));
  };
}
