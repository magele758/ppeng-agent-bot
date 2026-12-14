import type { MessagePart } from '../types.js';
import { envBool, envInt, fingerprintHash } from '../helpers.js';
import { safeCanonicalJson } from './safe-json.js';

export function recoveryPolicyEnabled(env: Record<string, string | undefined>): boolean {
  return envBool(env, 'RAW_AGENT_RECOVERY_POLICY', true);
}

/** One tool call in a round; `input` is `tool_call.input` (canonical args). */
export type LoopGuardToolCall = {
  name: string;
  input?: unknown;
  toolCallId?: string;
  domain?: string;
  isMutating?: boolean;
  sideEffectLevel?: string;
};

const TOOL_DOMAINS = ['fs', 'browser', 'memory', 'artifacts', 'web', 'mcp', 'team', 'default'] as const;
type ToolDomain = (typeof TOOL_DOMAINS)[number];

const SHELL_TOOLS = new Set(['bash', 'exec', 'run_shell']);
const FILE_MUTATIONS = new Set([
  'write_file', 'edit_file', 'apply_patch', 'notebook_edit', 'create_directory', 'move_file', 'delete_file',
]);
const FILE_READS = new Set([
  'read_file', 'grep_files', 'glob_files', 'list_files', 'list_dir', 'list_directory', 'stat_file',
]);
const MUTATING_TOOLS = new Set([
  ...FILE_MUTATIONS, 'browser_click', 'browser_navigate', 'browser_type', 'memory_set', 'memory_delete',
]);
const DOMAIN_PATTERNS: ReadonlyArray<readonly [ToolDomain, RegExp]> = [
  ['browser', /^browser_/],
  ['memory', /^(?:memory_|recall$|remember$)/],
  ['artifacts', /^(?:artifact_|(?:read|search)_(?:tool_)?artifact_|search_tool_artifact$|read_tool_page$|retrieve_tool_result$)/],
  ['web', /^web_/],
  ['mcp', /^mcp_/],
  ['team', /^(?:team_|lab_team_|spawn_teammate$|list_team$|message_agent$)/],
];

function isToolDomain(value: string | undefined): value is ToolDomain {
  return TOOL_DOMAINS.some(domain => domain === value);
}

export function inferToolDomain(call: LoopGuardToolCall): ToolDomain {
  if (isToolDomain(call.domain)) return call.domain;
  if (FILE_MUTATIONS.has(call.name) || FILE_READS.has(call.name) || SHELL_TOOLS.has(call.name)) return 'fs';
  return DOMAIN_PATTERNS.find(([, pattern]) => pattern.test(call.name))?.[0] ?? 'default';
}

const READ_ONLY_SHELL = /^(?:ls|cat|rg|grep|head|tail|find|pwd|which|echo|git[ \t]+(?:status|diff|log))(?=\s|$)/;
const SHELL_LITERAL = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[^\n]/g;
const SHELL_SUBSTITUTION = /`|\$\(/;
const SHELL_SIDE_EFFECT_SYNTAX = />|`|\$\(|(?:^|\s)(?:-delete|-exec(?:dir)?|-ok(?:dir)?|--output|--pre)(?=[=\s]|$)/;
const MUTATING_SIDE_EFFECT_LEVELS = new Set(['workspace', 'system', 'external']);

function shellCommand(input: unknown): string {
  if (typeof input === 'string') return input.trim();
  if (!input || typeof input !== 'object') return '';
  const { command, cmd } = input as { command?: unknown; cmd?: unknown };
  if (typeof command === 'string') return command.trim();
  return typeof cmd === 'string' ? cmd.trim() : '';
}

function maskShellLiteral(segment: string): string {
  if (segment.startsWith('\\')) return '_';
  if (segment.startsWith('"') && SHELL_SUBSTITUTION.test(segment.replace(/\\[\s\S]/g, ''))) return '$(';
  const literal = segment.slice(1, -1);
  return /^[a-z0-9_-]+$/i.test(literal) ? literal : '_';
}

function shellMutates(input: unknown): boolean {
  const command = shellCommand(input).replace(SHELL_LITERAL, maskShellLiteral);
  if (SHELL_SIDE_EFFECT_SYNTAX.test(command)) return true;
  return command.split(/\s*[|;&\n]+\s*/).some(part => part.length > 0 && !READ_ONLY_SHELL.test(part));
}

export function inferToolMutates(call: LoopGuardToolCall): boolean {
  if (typeof call.isMutating === 'boolean') return call.isMutating;
  if (SHELL_TOOLS.has(call.name)) return shellMutates(call.input);
  if (MUTATING_TOOLS.has(call.name)) return true;
  if (call.name === 'web_search' || call.name === 'web_fetch') return false;
  return MUTATING_SIDE_EFFECT_LEVELS.has(call.sideEffectLevel ?? '');
}

function fingerprintAssistant(parts: MessagePart[]): string {
  const chunks: string[] = [];
  for (const p of parts) {
    if (p.type === 'text') chunks.push(`t:${p.text}`);
    else if (p.type === 'reasoning') chunks.push(`r:${p.text}`);
  }
  return fingerprintHash(chunks.join('\n'));
}

function stableJsonForFingerprint(input: unknown): string {
  return safeCanonicalJson(input, { preserveTruncatedIdentity: true });
}

type LoopGuardToolResult = { name: string; ok: boolean; content?: string; toolCallId?: string };
type PairedCall = {
  call: LoopGuardToolCall;
  result: LoopGuardToolResult | undefined;
  domain: ToolDomain;
  fingerprint: string;
};

function matchToolResults(calls: LoopGuardToolCall[], results: LoopGuardToolResult[]): PairedCall[] {
  const remaining = [...results];
  const callIds = new Set(calls.flatMap(call => call.toolCallId ? [call.toolCallId] : []));
  return calls.map(call => {
    const index = remaining.findIndex(result => {
      if (result.name !== call.name) return false;
      if (call.toolCallId) return result.toolCallId === call.toolCallId;
      return !callIds.has(result.toolCallId ?? '');
    });
    return {
      call,
      result: index < 0 ? undefined : remaining.splice(index, 1)[0],
      domain: inferToolDomain(call),
      fingerprint: fingerprintHash(stableJsonForFingerprint([call.name, call.input ?? {}])),
    };
  });
}

function successfulResults(wave: PairedCall[], resultCount: number): LoopGuardToolResult[] {
  if (wave.length !== resultCount) return [];
  const results: LoopGuardToolResult[] = [];
  for (const { result } of wave) {
    if (!result?.ok) return [];
    results.push(result);
  }
  return results;
}

// Only transport/observation fields are noise; domain status, counters and evidence remain.
const OBSERVATION_NOISE = /^(timestamp|observedAt|fetchedAt|checkedAt|requestId|traceId|durationMs|elapsedMs)$/i;
const ARCHIVE_HANDLE_LINE = /^([ \t]*(?:Artifact )?Handle:[ \t]*)`?(art[-_][a-zA-Z0-9_-]+)`?/gim;
const ARCHIVE_HEADER = /\[Tool (?:output|result) archived\b[^\]\r\n]*\]/gi;
const ARCHIVE_HANDLE_TOKEN = /`?\bart[-_][a-zA-Z0-9_-]+`?/g;
const ARCHIVE_HELPER_HANDLE = /((?:search_artifact_content|read_artifact_page|search_tool_artifact|read_tool_page)\([^\r\n)]*?\bhandle[ \t]*=[ \t]*["'])(art[-_][a-zA-Z0-9_-]+)(?=["'])/g;
const ARCHIVE_HEAD_CHARS = 400;
const ARCHIVE_PREVIEW_CUE = /共\s*(?:\d+|N)\s*页|read_artifact_page|read_tool_page|search_artifact_content|search_tool_artifact|Preview:|预览|archived/;
const ARCHIVE_HANDLE_LINE_ART = /^[ \t]*(?:Artifact )?Handle:[ \t]*`?art[-_]/m;
const ARTIFACT_HANDLE_THEN_ART = /Artifact Handle:[\s\S]*?art[-_]/;

function isArchivePreviewWrapper(content: string): boolean {
  const head = content.trimStart().slice(0, ARCHIVE_HEAD_CHARS);
  if (
    head.startsWith('[Tool output archived') ||
    head.startsWith('[Tool result archived') ||
    head.startsWith('【工具结果 · 已归档') ||
    head.startsWith('【文件分析结果 · 已归档】')
  ) {
    return true;
  }
  if (!ARCHIVE_PREVIEW_CUE.test(head)) return false;
  return ARTIFACT_HANDLE_THEN_ART.test(head) || head.includes('Output too large') || ARCHIVE_HANDLE_LINE_ART.test(head);
}

function normalizeArchiveHandles(content: string): string {
  if (!isArchivePreviewWrapper(content)) return content;
  const previewBoundary = /^[ \t]*(?:Preview(?:[ \t]*\([^\r\n]*\))?|预览(?:（[^\r\n]*）)?)[：:]/im.exec(content);
  const wrapper = previewBoundary ? content.slice(0, previewBoundary.index) : content;
  const handles = new Set<string>();
  const normalized = wrapper
    .replace(ARCHIVE_HANDLE_LINE, (_match, label: string, handle: string) => {
      handles.add(handle);
      return `${label}[archive handle]`;
    })
    .replace(ARCHIVE_HEADER, header => header.replace(ARCHIVE_HANDLE_TOKEN, handle => {
      handles.add(handle.replaceAll('`', ''));
      return '[archive handle]';
    }))
    .replace(ARCHIVE_HELPER_HANDLE, (match, prefix: string, handle: string) =>
      handles.has(handle) ? `${prefix}[archive handle]` : match);
  return normalized + content.slice(wrapper.length);
}

function parseEvidence(content: string): unknown {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'string' ? normalizeArchiveHandles(parsed) : parsed;
  } catch {
    return normalizeArchiveHandles(content);
  }
}

function evidenceFingerprint(results: LoopGuardToolResult[]): string | undefined {
  if (!results.some(({ content }) => typeof content === 'string' && content.trim())) return undefined;
  const observations = results.map(({ name, content }) => ({
    name,
    content: typeof content === 'string' ? parseEvidence(content) : content,
  }));
  return fingerprintHash(safeCanonicalJson(observations, {
    omitKeyPattern: OBSERVATION_NOISE,
    preserveTruncatedIdentity: true,
  }));
}

function summarizeToolRound(toolCalls: LoopGuardToolCall[]): string {
  const names = [...new Set(toolCalls.map((tc) => tc.name).filter(Boolean))];
  return names.length > 0 ? names.join(', ') : 'empty';
}

function repeatRatioFromEnv(env: Record<string, string | undefined>): number {
  const raw = Number(env.RAW_AGENT_RECOVERY_REPEAT_RATIO);
  if (!Number.isFinite(raw)) return 0.75;
  return Math.min(1, Math.max(0.5, raw));
}

const MAX_FAILURES = 256;
const MAX_ROUNDS = 128;
const MAX_EVIDENCE = 256;
const MAX_LOOKUPS = 16;
const LOOKUP_TAIL_LENGTH = 3;

type RoundState = { domains: readonly ToolDomain[]; seen: Set<string>; streak: number };
type LookupState = { evidence: string; streak: number };
type LoopGuardDecision = { abort: true; reason: string } | { abort: false };

export interface SessionLoopGuardSnapshot {
  sameCallStreak: number;
  epochs: [domain: string, epoch: number][];
  rounds: [fingerprint: string, streak: number, seen: string[]][];
  toolFailStreak: [key: string, streak: number][];
  contentHashes: string[];
  lookups: [fingerprint: string, evidence: string, streak: number][];
  lookupTail?: string[];
}

function setRecent<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

function recentEntries<T>(entries: T[], limit: number): T[] {
  return entries.slice(Math.max(0, entries.length - limit));
}

function snapshotCounter(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function roundDomainsFromKey(key: string): ToolDomain[] {
  const [domainEpochs = ''] = key.split('|', 1);
  return domainEpochs.split(',').map(entry => entry.split(':', 1)[0]).filter(isToolDomain);
}

function failureKey({ domain, fingerprint }: PairedCall): string {
  return `${domain}:${fingerprint}`;
}

/**
 * Per-session loop detection: same-call failure streaks, stagnant tool
 * observations within state domains, and repeated assistant fingerprints.
 */
export class SessionLoopGuard {
  private readonly toolFailStreak = new Map<string, number>();
  private sameCallStreak = 0;
  private readonly epochs = new Map<ToolDomain, number>();
  private readonly rounds = new Map<string, RoundState>();
  private readonly contentHashes: string[] = [];
  private readonly lookups = new Map<string, LookupState>();
  private readonly lookupTail: string[] = [];

  private readonly failStreakMax: number;
  private readonly sameToolStreakMax: number;
  private readonly repeatWindow: number;
  private readonly repeatRatio: number;

  constructor(env: Record<string, string | undefined>, private readonly unchangedLookupTools: readonly string[] = []) {
    this.failStreakMax = envInt(env, 'RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK', 3);
    this.sameToolStreakMax = envInt(env, 'RAW_AGENT_RECOVERY_SAME_TOOL_STREAK', 5);
    this.repeatWindow = envInt(env, 'RAW_AGENT_RECOVERY_REPEAT_WINDOW', 8);
    this.repeatRatio = repeatRatioFromEnv(env);
  }

  /** After model returns; updates repetition window. */
  checkAssistantRepetition(assistantParts: MessagePart[]): LoopGuardDecision {
    // Tool requests cannot be judged until their observations arrive.
    if (assistantParts.some(p => p.type === 'tool_call')) return { abort: false };
    const fp = fingerprintAssistant(assistantParts);
    this.contentHashes.push(fp);
    if (this.contentHashes.length > this.repeatWindow) {
      this.contentHashes.shift();
    }
    const counts = new Map<string, number>();
    for (const h of this.contentHashes) {
      counts.set(h, (counts.get(h) ?? 0) + 1);
    }
    let maxC = 0;
    for (const c of counts.values()) {
      maxC = Math.max(maxC, c);
    }
    const n = this.contentHashes.length;
    const ratio = n > 0 ? maxC / n : 0;
    if (n >= 4 && ratio >= this.repeatRatio) {
      return {
        abort: true,
        reason: `repeated model output (${(ratio * 100).toFixed(0)}% identical fingerprint in last ${n} turns)`
      };
    }
    return { abort: false };
  }

  private waveKey(wave: PairedCall[], domains: readonly ToolDomain[]): string {
    const domainEpochs = domains.map(domain => `${domain}:${this.epochs.get(domain) ?? 0}`);
    const fingerprint = fingerprintHash(wave.map(({ fingerprint }) => fingerprint).join(','));
    return `${domainEpochs.join(',')}|${fingerprint}`;
  }

  private updateFailureStreaks(wave: PairedCall[]): string | undefined {
    const failedKeysThisRound = new Set<string>();
    const changedDomains = new Set<ToolDomain>();
    for (const pair of wave) {
      const { call, result, domain } = pair;
      const key = failureKey(pair);
      if (result?.ok) {
        this.toolFailStreak.delete(key);
        if (inferToolMutates(call)) {
          this.epochs.set(domain, (this.epochs.get(domain) ?? 0) + 1);
          changedDomains.add(domain);
        }
      } else {
        failedKeysThisRound.add(key);
        const streak = (this.toolFailStreak.get(key) ?? 0) + 1;
        setRecent(this.toolFailStreak, key, streak, MAX_FAILURES);
      }
    }
    for (const domain of changedDomains) this.clearDomainFailures(domain);
    return this.failureReason(wave, failedKeysThisRound);
  }

  private clearDomainFailures(domain: ToolDomain): void {
    for (const key of this.toolFailStreak.keys()) {
      if (key.startsWith(`${domain}:`)) this.toolFailStreak.delete(key);
    }
  }

  private failureReason(wave: PairedCall[], failedKeysThisRound: Set<string>): string | undefined {
    for (const pair of wave) {
      const key = failureKey(pair);
      if (!failedKeysThisRound.has(key)) continue;
      const streak = this.toolFailStreak.get(key);
      if (streak !== undefined && streak >= this.failStreakMax) {
        return `tool "${pair.call.name}" failed ${streak} times in a row`;
      }
    }
  }

  private repeatedLookup(name: string, key: string, evidence: string): string | undefined {
    const previous = this.lookups.get(key);
    const streak = previous?.evidence === evidence ? previous.streak + 1 : 1;
    const consecutive = this.lookupTail.at(-1) === key && this.lookupTail.at(-2) === key && streak >= 3;
    const repeats = consecutive || this.isAlternatingLookup(key, streak);
    setRecent(this.lookups, key, { evidence, streak }, MAX_LOOKUPS);
    this.lookupTail.push(key);
    if (this.lookupTail.length > LOOKUP_TAIL_LENGTH) this.lookupTail.shift();
    if (repeats) {
      return `unchanged lookup: ${name} returned the same result ${streak} times; use the previous result and proceed to the next action`;
    }
  }

  private isAlternatingLookup(key: string, streak: number): boolean {
    const [first, second, third] = this.lookupTail;
    if (!first || first !== third || second !== key || first === key) return false;
    return streak >= 2 && (this.lookups.get(first)?.streak ?? 0) >= 2;
  }

  private lookupAbort(wave: PairedCall[], key: string, evidence: string | undefined): string | undefined {
    const first = wave[0]!;
    const name = first.call.name;
    if (evidence && this.unchangedLookupTools.includes(name) &&
        wave.every(({ call, domain }) => call.name === name && domain === first.domain)) {
      return this.repeatedLookup(name, key, evidence);
    }
    this.clearLookups();
  }

  private clearLookups(): void {
    this.lookups.clear();
    this.lookupTail.length = 0;
  }

  private trackRound(key: string, domains: ToolDomain[], evidence: string | undefined): void {
    const state = this.rounds.get(key) ?? { domains, seen: new Set<string>(), streak: 0 };
    state.streak++;
    setRecent(this.rounds, key, state, MAX_ROUNDS);

    if (evidence && !state.seen.has(evidence)) {
      for (const round of this.rounds.values()) {
        if (round.domains.some(domain => domains.includes(domain))) round.streak = 0;
      }
      state.streak = 1;
      this.contentHashes.length = 0;
      state.seen.add(evidence);
      if (state.seen.size > MAX_EVIDENCE) state.seen.delete(state.seen.values().next().value!);
    }
    this.sameCallStreak = state.streak;
  }

  /** After tool results are known; updates failure and same-call-content streaks. */
  afterToolRound(toolCalls: LoopGuardToolCall[], results: LoopGuardToolResult[]): LoopGuardDecision {
    if (toolCalls.length === 0) {
      this.clearLookups();
      return { abort: false };
    }

    const wave = matchToolResults(toolCalls, results);
    const failure = this.updateFailureStreaks(wave);
    const domains = [...new Set(wave.map(call => call.domain))].sort();
    const key = this.waveKey(wave, domains);
    const evidence = evidenceFingerprint(successfulResults(wave, results.length));
    this.trackRound(key, domains, evidence);
    const repeated = this.lookupAbort(wave, key, evidence);

    if (failure) return { abort: true, reason: failure };
    if (repeated) return { abort: true, reason: repeated };
    if (this.sameCallStreak >= this.sameToolStreakMax) {
      const label = summarizeToolRound(toolCalls);
      // Prefix is the user-visible marker consumed by the repeat-guard policy.
      return {
        abort: true,
        reason: `repeat detection: same tool-call content in ${this.sameToolStreakMax} repeated tool rounds without new successful evidence (${label})`,
      };
    }
    return { abort: false };
  }

  get sameToolStreak(): number {
    return this.sameCallStreak;
  }

  get totalFailureCount(): number {
    let total = 0;
    for (const streak of this.toolFailStreak.values()) total += streak;
    return total;
  }

  restoreCounters(input: { sameToolStreak?: number }): void {
    if (typeof input.sameToolStreak === 'number' && Number.isFinite(input.sameToolStreak)) {
      this.sameCallStreak = snapshotCounter(input.sameToolStreak);
    }
  }

  exportSnapshot(): SessionLoopGuardSnapshot {
    return {
      sameCallStreak: this.sameCallStreak,
      epochs: [...this.epochs],
      rounds: [...this.rounds].map(([key, { streak, seen }]) => [key, streak, [...seen]]),
      toolFailStreak: [...this.toolFailStreak],
      contentHashes: [...this.contentHashes],
      lookups: [...this.lookups].map(([key, { evidence, streak }]) => [key, evidence, streak]),
      lookupTail: [...this.lookupTail],
    };
  }

  restoreSnapshot(snapshot: SessionLoopGuardSnapshot | undefined): void {
    if (!snapshot) return;

    this.restoreCounters({ sameToolStreak: snapshot.sameCallStreak });
    this.epochs.clear();
    for (const [domain, epoch] of snapshot.epochs) {
      if (isToolDomain(domain)) this.epochs.set(domain, snapshotCounter(epoch));
    }
    this.restoreRounds(snapshot.rounds);
    this.restoreFailures(snapshot.toolFailStreak);
    this.contentHashes.length = 0;
    for (const hash of recentEntries(snapshot.contentHashes, this.repeatWindow)) this.contentHashes.push(hash);
    this.restoreLookups(snapshot);
  }

  private restoreRounds(rounds: SessionLoopGuardSnapshot['rounds']): void {
    this.rounds.clear();
    for (const [key, streak, seen] of recentEntries(rounds, MAX_ROUNDS)) {
      this.rounds.set(key, {
        domains: roundDomainsFromKey(key),
        streak: snapshotCounter(streak),
        seen: new Set(recentEntries(seen, MAX_EVIDENCE)),
      });
    }
  }

  private restoreFailures(failures: SessionLoopGuardSnapshot['toolFailStreak']): void {
    this.toolFailStreak.clear();
    for (const [key, value] of recentEntries(failures, MAX_FAILURES)) {
      const streak = snapshotCounter(value);
      if (streak > 0) this.toolFailStreak.set(key, streak);
    }
  }

  private restoreLookups(snapshot: SessionLoopGuardSnapshot): void {
    this.lookups.clear();
    for (const [key, evidence, streak] of recentEntries(snapshot.lookups, MAX_LOOKUPS)) {
      this.lookups.set(key, { evidence, streak: snapshotCounter(streak) });
    }
    this.lookupTail.length = 0;
    this.lookupTail.push(...recentEntries(snapshot.lookupTail ?? [], LOOKUP_TAIL_LENGTH));
  }

  get sameToolThreshold(): number {
    return this.sameToolStreakMax;
  }
}
