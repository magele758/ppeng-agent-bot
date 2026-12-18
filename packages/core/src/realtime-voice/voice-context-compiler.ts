import { createHash } from 'node:crypto';
import { BotCoachingService, coachingInstructions } from '../bots/bot-coaching.js';
import { stripBotTextLoopBoilerplate } from '../bots/bot-facade.js';
import { coachingBotId } from '../bots/coaching-scope.js';
import { BotGoalService, isActiveStackGoal } from '../bots/goals/service.js';
import { buildBotGoalStackAppendix } from '../bots/goals/stack-tool.js';
import { hasRevokedSharedContext, sharedMessageVisible } from '../bots/shared-context-isolation.js';
import { NotFoundError } from '../errors.js';
import { matchesTriggerScope } from '../guard/trigger-scope.js';
import { isMemoryContextAppendixText } from '../memory/memory-gate.js';
import type { PromptBuilder } from '../model/prompt-builder.js';
import { redactToolContent } from '../sandbox/result-redaction.js';
import { compileTurnAppendixAsync } from '../session/context-compiler.js';
import { filterSkillsByAllowlist, isSkillAllowed, readAllowedSkillNames } from '../skills/skill-allowlist.js';
import type { SqliteStateStore } from '../storage.js';
import type { AgentSpec, MessagePart, SessionMessage, SessionRecord, SkillSpec, ToolResultPart } from '../types.js';
import { resolveEffectiveWorkspace } from '../workspace/effective.js';
import type { EffectiveWorkspace } from '../workspace/types.js';
import type { RealtimeVoiceSettings, VoiceBrainContext, VoiceSeedMessage } from './types.js';

export const VOICE_MODALITY_ANCHOR =
  'You are speaking live with the user over audio, not text chat. Reply in the user’s language.';

export const DEFAULT_VOICE_MAX_INSTRUCTIONS_CHARS = 9500;
export const DEFAULT_VOICE_MAX_SEED_MESSAGES = 10;

const MAX_MEMORY_CHARS = 1800;
const MAX_SKILL_SUMMARY_CHARS = 800;
const MAX_SEED_TEXT_CHARS = 500;
const MAX_TOOL_SNIPPET_CHARS = 120;
const MAX_MEDIA_SUMMARY_CHARS = 1200;
const MAX_GOAL_SUMMARY_CHARS = 1400;
const MAX_COACHING_CHARS = 1800;
const MAX_CUSTOM_INSTRUCTIONS_CHARS = 1400;
const MAX_IDENTITY_CHARS = 2400;
const MAX_WORKSPACE_CHARS = 400;
const MIN_SECTION_BODY_CHARS = 60;
const IDENTITY_CJK_HEAD_BUDGET = 240;

export interface CompileVoiceBrainContextOptions {
  settings: RealtimeVoiceSettings;
  overrideInstructions?: string;
  effectiveToolNames?: string[];
  mediaSummary?: string;
  maxInstructionsChars?: number;
  maxSeedMessages?: number;
  now?: Date;
}

export interface VoiceBrainRuntimeHost {
  readonly store: SqliteStateStore;
  readonly repoRoot: string;
  readonly stateDir: string;
  readonly promptBuilder?: Pick<
    PromptBuilder,
    'buildMemoryAppendixAsync' | 'skillsForSession' | 'allSkills' | 'getAllowedSkills'
  >;
  getSession(sessionId: string): SessionRecord | undefined;
  listSkills?(): Promise<SkillSpec[]>;
}

interface BudgetedSection {
  key: string;
  tag?: string;
  body: string;
  /** Lower number = trimmed FIRST when over budget. Undefined = protected core. */
  trimOrder?: number;
  /** Minimum body length to retain before dropping (0 = droppable). */
  minChars?: number;
}

interface ProjectedSeedEntry {
  role: 'user' | 'assistant';
  text: string;
  pureTool: boolean;
  toolLines?: string[];
}

interface ExtractedMessageParts {
  textLines: string[];
  mediaTags: string[];
  toolLines: string[];
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function redact(text: string): string {
  return text ? redactToolContent(text, process.env) : '';
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 3) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function finiteFloorOrDefault(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function normalizeToolNames(names: readonly string[] | undefined): string[] {
  if (!Array.isArray(names)) return [];
  const trimmed = names.filter((raw): raw is string => typeof raw === 'string').map((raw) => raw.trim()).filter(Boolean);
  return [...new Set(trimmed)];
}

function isCanonicalCommander(session: SessionRecord): boolean {
  return (
    session.mode === 'chat' &&
    session.metadata?.canonicalBotChat === true &&
    !session.metadata?.botGoalWorker &&
    !session.metadata?.botWorkTaskId
  );
}

function fallbackAgentSpec(session: SessionRecord): AgentSpec {
  return {
    id: session.agentId,
    name: session.agentId || 'Assistant',
    role: 'Assistant',
    instructions: '',
    capabilities: [],
  };
}

function readMetadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const raw = metadata?.[key];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function extractPersonaLines(text: string): { personaBlock: string; rest: string } {
  const lines = text.split(/\r?\n/);
  const personaIdx = lines.findIndex((line) => /^Persona:\s*/i.test(line.trim()));
  if (personaIdx < 0) return { personaBlock: '', rest: text };
  return {
    personaBlock: lines.slice(personaIdx).join('\n').trim(),
    rest: lines.slice(0, personaIdx).join('\n').trim(),
  };
}

function startsWithIdentityHeader(firstLine: string, name: string): boolean {
  if (!firstLine || !name) return false;
  return new RegExp(`^you are ${escapeRegExp(name)}(?:[\\s.,:(（—-]|$)`, 'i').test(firstLine);
}

function resolveBotForSession(runtime: VoiceBrainRuntimeHost, session: SessionRecord) {
  const metaBotId = readMetadataString(session.metadata, 'botId');
  if (metaBotId && metaBotId === session.agentId) {
    return runtime.store.getBot(metaBotId);
  }
  return runtime.store.getBotByCanonicalSessionId(session.id);
}

function resolveIdentityNames(
  bot: { name?: string; title?: string } | undefined,
  agent: AgentSpec | undefined
): { name: string; title: string; header: string } {
  const name = redact(bot?.name?.trim() || agent?.name?.trim() || 'Assistant');
  const agentRole = agent?.role && agent.role !== name ? agent.role.trim() : '';
  const title = redact(bot?.title?.trim() || agentRole);
  const suffix = title && title !== name ? ` (${title})` : '';
  return { name, title, header: `You are ${name}${suffix}.` };
}

function stripLeadingIdentityLine(stripped: string, name: string): string {
  if (!stripped) return '';
  const lines = stripped.split(/\r?\n/);
  const firstLine = lines[0]?.trim() ?? '';
  return startsWithIdentityHeader(firstLine, name) ? lines.slice(1).join('\n').trim() : stripped;
}

function resolveEffectivePersona(personaBlock: string, remainderRaw: string, session: SessionRecord): string {
  if (personaBlock) return personaBlock;
  const metaPersonaRaw = readMetadataString(session.metadata, 'persona');
  const metaPersona = metaPersonaRaw ? redact(metaPersonaRaw) : '';
  if (!metaPersona || remainderRaw.includes(metaPersona)) return '';
  return `Persona: ${metaPersona}`;
}

function orderIdentityParts(header: string, botDescription: string, rest: string, effectivePersona: string): string {
  const includeBotDesc =
    Boolean(botDescription) && !rest.includes(botDescription) && !effectivePersona.includes(botDescription);
  const preambleLen = header.length + (includeBotDesc ? botDescription.length + 1 : 0) + rest.length;
  const parts: string[] = [header];
  if (effectivePersona && preambleLen > IDENTITY_CJK_HEAD_BUDGET) {
    parts.push(effectivePersona, ...(includeBotDesc ? [botDescription] : []), ...(rest ? [rest] : []));
  } else {
    parts.push(...(includeBotDesc ? [botDescription] : []), ...(rest ? [rest] : []), ...(effectivePersona ? [effectivePersona] : []));
  }
  return truncateText(parts.filter(Boolean).join('\n'), MAX_IDENTITY_CHARS);
}

function buildIdentityBody(runtime: VoiceBrainRuntimeHost, session: SessionRecord, agent: AgentSpec | undefined): string {
  const bot = resolveBotForSession(runtime, session);
  const { name, header } = resolveIdentityNames(bot, agent);
  const stripped = agent?.instructions ? redact(stripBotTextLoopBoilerplate(agent.instructions)) : '';
  const remainderRaw = stripLeadingIdentityLine(stripped, name);
  const { personaBlock, rest } = extractPersonaLines(remainderRaw);
  const effectivePersona = resolveEffectivePersona(personaBlock, remainderRaw, session);
  const botDescription = redact(bot?.description?.trim() ?? '');
  return orderIdentityParts(header, botDescription, rest, effectivePersona);
}

function formatClockBlock(now: Date): { clockText: string; dateKey: string } {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(now).map((p) => [p.type, p.value]));
  const dateKey = `${parts.year ?? now.getUTCFullYear()}-${parts.month ?? '01'}-${parts.day ?? '01'}`;
  const timeText = `${parts.hour ?? '00'}:${parts.minute ?? '00'}:${parts.second ?? '00'}`;
  const weekdayLabel = parts.weekday ? ` (${parts.weekday})` : '';
  return {
    dateKey,
    clockText: `Local time: ${dateKey} ${timeText}${weekdayLabel} | Timezone: ${timeZone} | ISO: ${now.toISOString()}`,
  };
}

function formatWorkspaceKindLabel(workspace: EffectiveWorkspace): string {
  if (workspace.kind === 'project' && workspace.projectId) return `project:${workspace.projectId}`;
  if (workspace.kind === 'cloud_folder' && workspace.cloudFolderId) return `cloud_folder:${workspace.cloudFolderId}`;
  return 'default';
}

async function resolveWorkspaceSummary(
  runtime: VoiceBrainRuntimeHost,
  session: SessionRecord
): Promise<{ workspace: EffectiveWorkspace; summary: string }> {
  const isolatedWorkspaceRoot =
    session.workspaceId && typeof runtime.store.getWorkspace === 'function'
      ? runtime.store.getWorkspace(session.workspaceId)?.rootPath
      : undefined;
  const fallbackRoot = isolatedWorkspaceRoot ?? runtime.repoRoot;
  let workspace: EffectiveWorkspace = {
    kind: 'default',
    workspaceRoot: fallbackRoot,
    workspaceRoots: [{ alias: 'default', path: fallbackRoot, primary: true }],
  };
  let unavailableNote = '';
  if (typeof runtime.store.projects === 'function' && typeof runtime.store.cloudFolders === 'function') {
    try {
      workspace = await resolveEffectiveWorkspace({
        store: runtime.store,
        session,
        repoRoot: runtime.repoRoot,
        stateDir: runtime.stateDir,
        isolatedWorkspaceRoot,
        env: {},
      });
    } catch (error) {
      const msg = redact(error instanceof Error ? error.message : String(error));
      unavailableNote = ` (binding unavailable, fell back to default: ${collapseWhitespace(msg).slice(0, 120)})`;
    }
  }
  const extraRoots = workspace.workspaceRoots
    .filter((root) => !root.primary && root.path !== workspace.workspaceRoot)
    .map((root) => `${root.alias}=${root.path}`);
  const extraPart = extraRoots.length > 0 ? ` | additional roots: ${extraRoots.join(', ')}` : '';
  const summary = truncateText(
    redact(`Workspace (${formatWorkspaceKindLabel(workspace)}): ${workspace.workspaceRoot}${extraPart}${unavailableNote}`),
    MAX_WORKSPACE_CHARS
  );
  return { workspace, summary };
}

function visibleSessionMessages(runtime: VoiceBrainRuntimeHost, sessionId: string, revoked: boolean): SessionMessage[] {
  const folded = runtime.store.foldMessages(sessionId);
  if (!revoked) return folded.filter((message) => !message.hidden);
  if (typeof runtime.store.listSurfaceNodes === 'function') {
    const allowed = new Set(
      runtime.store
        .listSurfaceNodes(sessionId)
        .filter((node) => node.surfaceOp === 'append' && sharedMessageVisible(runtime.store, sessionId, node))
        .map((node) => node.id)
    );
    return folded.filter(
      (message) => !message.hidden && allowed.has(message.id) && sharedMessageVisible(runtime.store, sessionId, message)
    );
  }
  return folded.filter((message) => !message.hidden && sharedMessageVisible(runtime.store, sessionId, message));
}

function extractReadableTextParts(parts: readonly MessagePart[]): string {
  return parts
    .filter((part): part is Extract<MessagePart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text.trim())
    .filter((text) => Boolean(text) && !isMemoryContextAppendixText(text))
    .join('\n')
    .trim();
}

function latestVisibleUserQuery(messages: readonly SessionMessage[], fallbackTitle: string): string {
  const userTexts = messages
    .filter((message) => message.role === 'user' && message.key !== 'compact-summary')
    .map((message) => extractReadableTextParts(message.parts))
    .filter(Boolean)
    .slice(-2);
  if (userTexts.length === 0) return fallbackTitle.trim().slice(0, 200);
  return truncateText(userTexts.join(' '), 300);
}

function summarizeToolInput(input: Record<string, unknown> | undefined): string {
  if (!input || typeof input !== 'object') return '';
  const entries = Object.entries(input)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, 3)
    .map(([key, value]) => {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value);
      return `${key}=${collapseWhitespace(redact(String(rendered ?? ''))).slice(0, 48)}`;
    });
  return truncateText(entries.join(', '), 90);
}

function formatToolCallLine(name: string, result?: ToolResultPart, input?: Record<string, unknown>): string {
  const safeName = collapseWhitespace(name) || 'tool';
  if (result) {
    const status = result.ok ? 'ok' : 'error';
    const snippet = truncateText(collapseWhitespace(redact(result.content ?? '')), MAX_TOOL_SNIPPET_CHARS);
    return snippet ? `[tool ${safeName} -> ${status}: ${snippet}]` : `[tool ${safeName} -> ${status}]`;
  }
  const args = summarizeToolInput(input);
  return args ? `[tool ${safeName} -> called: ${args}]` : `[tool ${safeName} -> called]`;
}

function mediaTagForPart(part: MessagePart): string | undefined {
  if (part.type === 'image') return '[media: image]';
  if (part.type === 'audio') return '[media: audio]';
  if (part.type === 'video') return '[media: video]';
  return undefined;
}

function combineSeedTextWithSuffix(
  textLines: readonly string[],
  mediaTags: readonly string[],
  toolLines: readonly string[]
): string {
  const suffix = [mediaTags.join(' '), toolLines.slice(-3).join('\n')].filter(Boolean).join('\n');
  const body = textLines.join('\n').trim();
  if (!body) return truncateText(suffix, MAX_SEED_TEXT_CHARS);
  if (!suffix) return truncateText(body, MAX_SEED_TEXT_CHARS);
  const reservedSuffix = truncateText(suffix, Math.min(suffix.length, Math.floor(MAX_SEED_TEXT_CHARS / 2)));
  const maxBodyChars = Math.max(0, MAX_SEED_TEXT_CHARS - reservedSuffix.length - 1);
  return maxBodyChars <= 0 ? reservedSuffix : `${truncateText(body, maxBodyChars)}\n${reservedSuffix}`;
}

function buildSummarySeed(
  session: SessionRecord,
  visibleMessages: readonly SessionMessage[],
  revoked: boolean
): VoiceSeedMessage | undefined {
  if (revoked) return undefined;
  const compactMsg = visibleMessages.findLast((m) => m.key === 'compact-summary');
  const summaryText = (compactMsg ? extractReadableTextParts(compactMsg.parts) : '') || session.summary?.trim() || '';
  if (!summaryText) return undefined;
  return {
    role: 'assistant',
    text: `[summary] ${truncateText(redact(summaryText), MAX_SEED_TEXT_CHARS - 10)}`,
  };
}

function indexToolResults(visibleMessages: readonly SessionMessage[]): Map<string, ToolResultPart> {
  const map = new Map<string, ToolResultPart>();
  for (const message of visibleMessages) {
    for (const part of message.parts) {
      if (part.type === 'tool_result' && part.toolCallId) {
        map.set(part.toolCallId, part);
      }
    }
  }
  return map;
}

function extractSinglePart(
  part: MessagePart,
  toolResultsById: ReadonlyMap<string, ToolResultPart>,
  consumedToolResultIds: Set<string>,
  out: ExtractedMessageParts
): void {
  if (part.type === 'text') {
    const trimmed = part.text.trim();
    if (trimmed && !isMemoryContextAppendixText(trimmed)) out.textLines.push(redact(trimmed));
    return;
  }
  const mediaTag = mediaTagForPart(part);
  if (mediaTag) {
    out.mediaTags.push(mediaTag);
    return;
  }
  if (part.type === 'tool_call') {
    const matched = part.toolCallId ? toolResultsById.get(part.toolCallId) : undefined;
    if (matched && part.toolCallId) consumedToolResultIds.add(part.toolCallId);
    out.toolLines.push(formatToolCallLine(part.name, matched, part.input));
    return;
  }
  if (part.type === 'tool_result' && !(part.toolCallId && consumedToolResultIds.has(part.toolCallId))) {
    out.toolLines.push(formatToolCallLine(part.name, part));
  }
}

function appendPureToolEntry(projected: ProjectedSeedEntry[], toolLines: readonly string[]): void {
  const prev = projected.at(-1);
  if (prev && prev.pureTool) {
    const mergedLines = [...(prev.toolLines ?? []), ...toolLines].slice(-4);
    prev.toolLines = mergedLines;
    prev.text = truncateText(mergedLines.join('\n'), MAX_SEED_TEXT_CHARS);
    return;
  }
  const recentLines = toolLines.slice(-4);
  projected.push({
    role: 'assistant',
    text: truncateText(recentLines.join('\n'), MAX_SEED_TEXT_CHARS),
    pureTool: true,
    toolLines: recentLines,
  });
}

function projectSingleSeedMessage(
  message: SessionMessage,
  toolResultsById: ReadonlyMap<string, ToolResultPart>,
  consumedToolResultIds: Set<string>,
  projected: ProjectedSeedEntry[]
): void {
  if (message.key === 'compact-summary' || message.role === 'system') return;
  const extracted: ExtractedMessageParts = { textLines: [], mediaTags: [], toolLines: [] };
  for (const part of message.parts) {
    extractSinglePart(part, toolResultsById, consumedToolResultIds, extracted);
  }
  const hasDialogueOrMedia = extracted.textLines.length > 0 || extracted.mediaTags.length > 0;
  if (!hasDialogueOrMedia && extracted.toolLines.length === 0) return;
  if (!hasDialogueOrMedia) {
    appendPureToolEntry(projected, extracted.toolLines);
    return;
  }
  projected.push({
    role: message.role === 'user' ? 'user' : 'assistant',
    text: combineSeedTextWithSuffix(extracted.textLines, extracted.mediaTags, extracted.toolLines),
    pureTool: false,
  });
}

function buildSeedMessages(
  session: SessionRecord,
  visibleMessages: readonly SessionMessage[],
  revoked: boolean,
  maxSeedMessages: number
): VoiceSeedMessage[] {
  const limit = Math.max(0, Math.floor(maxSeedMessages));
  if (limit === 0) return [];

  const summarySeed = buildSummarySeed(session, visibleMessages, revoked);
  const toolResultsById = indexToolResults(visibleMessages);
  const consumedToolResultIds = new Set<string>();
  const projected: ProjectedSeedEntry[] = [];

  for (const message of visibleMessages) {
    projectSingleSeedMessage(message, toolResultsById, consumedToolResultIds, projected);
  }

  const slotsForHistory = summarySeed ? Math.max(0, limit - 1) : limit;
  const tail: VoiceSeedMessage[] =
    slotsForHistory > 0 ? projected.slice(-slotsForHistory).map(({ role, text }) => ({ role, text })) : [];
  return summarySeed ? [summarySeed, ...tail] : tail;
}

function isExposedMemoryLine(line: string, hasMemorySearch: boolean, hasHistorySearch: boolean): boolean {
  if (/\bmemory_search\b/.test(line) && !hasMemorySearch) return false;
  if (/\bhistory_search\b/.test(line) && !hasHistorySearch) return false;
  return true;
}

function stripUnexposedMemoryNudge(text: string, hasMemorySearch: boolean, hasHistorySearch: boolean): string {
  if (hasMemorySearch && hasHistorySearch) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => isExposedMemoryLine(line, hasMemorySearch, hasHistorySearch))
    .join('\n')
    .trim();
}

async function recallRawMemoryAppendix(
  runtime: VoiceBrainRuntimeHost,
  safeSession: SessionRecord,
  agent: AgentSpec | undefined,
  workspace: EffectiveWorkspace,
  query: string,
  effectiveToolNames: readonly string[]
): Promise<string> {
  try {
    if (runtime.promptBuilder && typeof runtime.promptBuilder.buildMemoryAppendixAsync === 'function') {
      return await runtime.promptBuilder.buildMemoryAppendixAsync(
        {
          agent: agent ?? fallbackAgentSpec(safeSession),
          session: safeSession,
          repoRoot: runtime.repoRoot,
          workspaceRoot: workspace.workspaceRoot,
          workspaceRoots: workspace.workspaceRoots,
          visibleTools: effectiveToolNames,
        },
        { query, stateDir: runtime.stateDir }
      );
    }
    return await compileTurnAppendixAsync({
      session: safeSession,
      query,
      store: runtime.store,
      stateDir: runtime.stateDir,
    });
  } catch {
    return '';
  }
}

async function resolveMemoryBody(
  runtime: VoiceBrainRuntimeHost,
  session: SessionRecord,
  agent: AgentSpec | undefined,
  workspace: EffectiveWorkspace,
  query: string,
  revoked: boolean,
  effectiveToolNames: readonly string[]
): Promise<string> {
  const safeSession = revoked ? { ...session, summary: undefined, todo: [] } : session;
  const recalled = await recallRawMemoryAppendix(runtime, safeSession, agent, workspace, query, effectiveToolNames);
  const toolSet = new Set(effectiveToolNames);
  const hasMemorySearch = toolSet.has('memory_search');
  const hasHistorySearch = toolSet.has('history_search');

  const cleaned = stripUnexposedMemoryNudge(redact(recalled.trim()).trim(), hasMemorySearch, hasHistorySearch);
  if (!cleaned) return '';

  const searchTools = ['memory_search', 'history_search'].filter((name) => toolSet.has(name));
  const hint =
    searchTools.length > 0 ? `\nIf background context is missing, call ${searchTools.join(' / ')} on demand.` : '';

  const maxBodyChars = Math.max(120, MAX_MEMORY_CHARS - hint.length);
  return `${truncateText(cleaned, maxBodyChars)}${hint}`;
}

async function loadSessionSkillCatalog(runtime: VoiceBrainRuntimeHost, sessionId: string): Promise<SkillSpec[]> {
  try {
    if (runtime.promptBuilder?.skillsForSession) return await runtime.promptBuilder.skillsForSession(sessionId);
    if (runtime.promptBuilder?.allSkills) return await runtime.promptBuilder.allSkills();
    if (runtime.listSkills) return await runtime.listSkills();
  } catch {
    return [];
  }
  return [];
}

function collectScopedRequiredSkills(
  store: SqliteStateStore,
  validCoachingBotId: string | undefined,
  latestUserQuery: string,
  effectiveToolNames: readonly string[]
): string[] {
  if (!validCoachingBotId) return [];
  const profile = new BotCoachingService(store).read(validCoachingBotId).profile;
  const scopes = profile.requiredSkillScopes;
  const ctx = { userText: latestUserQuery, visibleTools: effectiveToolNames };
  return (profile.requiredSkills ?? []).filter((req) => !scopes?.[req] || matchesTriggerScope(scopes[req]!, ctx));
}

function findCatalogSkill(catalog: readonly SkillSpec[], ref: string): SkillSpec | undefined {
  const needle = ref.trim().toLowerCase();
  return catalog.find(
    (skill) =>
      skill.name.toLowerCase() === needle ||
      skill.id.toLowerCase() === needle ||
      (skill.aliases ?? []).some((alias) => alias.toLowerCase() === needle)
  );
}

function formatSkillEntry(
  ref: string,
  required: boolean,
  visibleCatalog: readonly SkillSpec[],
  allowedNames: readonly string[] | undefined,
  added: Set<string>
): string | undefined {
  const matched = findCatalogSkill(visibleCatalog, ref);
  if (allowedNames?.length) {
    const allowedMatch = matched ? isSkillAllowed(matched, allowedNames) : isSkillAllowed({ name: ref, id: ref }, allowedNames);
    if (!allowedMatch) return undefined;
  }
  const label = redact(matched?.name ?? ref.trim());
  const key = label.toLowerCase();
  if (!label || added.has(key)) return undefined;
  added.add(key);
  const desc = matched?.description ? truncateText(collapseWhitespace(redact(matched.description)), 110) : '';
  const tag = required ? ' [required]' : '';
  return desc ? `- ${label}${tag}: ${desc}` : `- ${label}${tag}`;
}

function packLinesWithinBudget(lines: readonly string[], maxChars: number): string {
  let body = '';
  for (const line of lines) {
    const candidate = body ? `${body}\n${line}` : line;
    if (candidate.length > maxChars) {
      if (!body) body = truncateText(line, maxChars);
      break;
    }
    body = candidate;
  }
  return body;
}

async function resolveSkillSummary(
  runtime: VoiceBrainRuntimeHost,
  session: SessionRecord,
  validCoachingBotId: string | undefined,
  effectiveToolNames: readonly string[],
  latestUserQuery: string
): Promise<string> {
  const allowedNames = readAllowedSkillNames(session.metadata);
  const coachingRequired = collectScopedRequiredSkills(runtime.store, validCoachingBotId, latestUserQuery, effectiveToolNames);
  if (!allowedNames?.length && coachingRequired.length === 0) return '';

  const visibleCatalog = filterSkillsByAllowlist(await loadSessionSkillCatalog(runtime, session.id), allowedNames);
  const added = new Set<string>();
  const lines: string[] = [];
  for (const req of coachingRequired) {
    const entry = formatSkillEntry(req, true, visibleCatalog, allowedNames, added);
    if (entry) lines.push(entry);
  }
  for (const name of allowedNames ?? []) {
    const entry = formatSkillEntry(name, false, visibleCatalog, allowedNames, added);
    if (entry) lines.push(entry);
  }
  if (lines.length === 0) return '';

  const toolSet = new Set(effectiveToolNames);
  const skillTools = ['search_skills', 'load_skill'].filter((name) => toolSet.has(name));
  const hint = skillTools.length > 0 ? `\nUse ${skillTools.join(' / ')} to load full skill instructions on demand.` : '';
  const body = packLinesWithinBudget(lines, Math.max(80, MAX_SKILL_SUMMARY_CHARS - hint.length));
  return truncateText(`${body}${hint}`, MAX_SKILL_SUMMARY_CHARS);
}

function unwrapCoachingContractTag(raw: string): string {
  return raw
    .replace(/^<bot_coaching_contract>\s*/i, '')
    .replace(/\s*<\/bot_coaching_contract>$/i, '')
    .trim();
}

function resolveCoachingBody(
  runtime: VoiceBrainRuntimeHost,
  validCoachingBotId: string | undefined,
  latestUserQuery: string,
  effectiveToolNames: readonly string[]
): string {
  if (!validCoachingBotId) return '';
  const raw = coachingInstructions(runtime.store, validCoachingBotId, {
    userText: latestUserQuery,
    visibleTools: effectiveToolNames,
  });
  return raw ? truncateText(redact(unwrapCoachingContractTag(raw)), MAX_COACHING_CHARS) : '';
}

function voiceGoalToolReplacement(toolSet: ReadonlySet<string>): string {
  const hasInspect = toolSet.has('inspect_goals');
  const hasSteer = toolSet.has('steer_or_cancel_goal');
  if (hasInspect && hasSteer) {
    return 'Use inspect_goals or steer_or_cancel_goal with explicit goal aliases to inspect or manage these goals.';
  }
  if (hasInspect) return 'Use inspect_goals with explicit goal aliases to inspect these goals.';
  if (hasSteer) return 'Use steer_or_cancel_goal with explicit goal aliases to manage these goals.';
  return 'Treat this as read-only active goal state.';
}

function buildGoalsSection(
  runtime: VoiceBrainRuntimeHost,
  session: SessionRecord,
  effectiveToolNames: readonly string[],
  now: Date
): { activeGoalCount: number; goalsBody: string } {
  const botId = isCanonicalCommander(session) ? readMetadataString(session.metadata, 'botId') : undefined;
  if (!botId) return { activeGoalCount: 0, goalsBody: '' };

  const activeGoals = new BotGoalService(runtime.store, () => now.getTime(), session.id)
    .list(botId)
    .filter(isActiveStackGoal);
  if (activeGoals.length === 0) return { activeGoalCount: 0, goalsBody: '' };

  let appendix = buildBotGoalStackAppendix(runtime.store, session);
  const toolSet = new Set(effectiveToolNames);
  if (appendix && !toolSet.has('goal_stack')) {
    appendix = appendix.replace('Use goal_stack with explicit targets to manage the stack.', voiceGoalToolReplacement(toolSet));
  }
  return {
    activeGoalCount: activeGoals.length,
    goalsBody: truncateText(redact(appendix), MAX_GOAL_SUMMARY_CHARS),
  };
}

function buildCapabilitiesBody(effectiveToolNames: readonly string[], toolsEnabled: boolean): string {
  if (effectiveToolNames.length === 0) {
    return toolsEnabled
      ? 'No tools are currently exposed in this voice call. Answer directly from available context and never claim to have executed tools or modified files.'
      : 'Tools are disabled for this voice call. Answer directly from conversation context and never claim to have run commands, searched memory, or modified files.';
  }

  const toolSet = new Set(effectiveToolNames);
  const lines: string[] = [
    `Currently available voice tools (${effectiveToolNames.length}): ${effectiveToolNames.join(', ')}.`,
    'Only claim capabilities backed by the tools listed above; never claim to have run a tool you did not call.',
  ];

  const retrieval = ['memory_search', 'history_search', 'memory_get', 'read_file', 'grep_files', 'glob_files', 'list_files']
    .filter((name) => toolSet.has(name));
  if (retrieval.length > 0) lines.push(`Fast lookup & search tools available on demand: ${retrieval.join(', ')}.`);

  const discovery = ['tool_search', 'search_skills', 'load_skill'].filter((name) => toolSet.has(name));
  if (discovery.length > 0) lines.push(`Dynamic discovery tools available on demand: ${discovery.join(', ')}.`);

  if (toolSet.has('dispatch_agent_task')) {
    lines.push('遇到写文件、跑命令、Herdr/hflow 或耗时多步任务，立刻调用 dispatch_agent_task 交后台主大脑执行并简短口头确认，绝不口头假装已完成。');
  }

  const coordination = ['inspect_goals', 'steer_or_cancel_goal', 'get_task_result', 'respond_approval']
    .filter((name) => toolSet.has(name));
  if (coordination.length > 0) lines.push(`Background goal coordination tools: ${coordination.join(', ')}.`);

  return lines.join('\n');
}

function renderSection(section: BudgetedSection): string {
  const body = section.body.trim();
  if (!body) return '';
  return section.tag ? `<${section.tag}>\n${body}\n</${section.tag}>` : body;
}

function joinRenderedSections(active: readonly BudgetedSection[]): string {
  return active.map(renderSection).filter(Boolean).join('\n\n');
}

function trimSectionWithinTags(section: BudgetedSection, overflow: number, minKeep: number, allowDrop: boolean): void {
  const targetBodyLen = section.body.length - overflow;
  const floor = Math.max(minKeep, allowDrop ? MIN_SECTION_BODY_CHARS : 1);
  if (targetBodyLen >= floor) {
    section.body = truncateText(section.body, targetBodyLen);
    return;
  }
  section.body = allowDrop ? '' : truncateText(section.body, Math.max(1, Math.min(minKeep, Math.max(1, targetBodyLen))));
}

function trimOptionalSections(active: BudgetedSection[], maxChars: number): string {
  let assembled = joinRenderedSections(active);
  const trimmable = active
    .filter((section) => section.trimOrder !== undefined)
    .sort((a, b) => (a.trimOrder ?? 0) - (b.trimOrder ?? 0));

  for (const section of trimmable) {
    const overflow = assembled.length - maxChars;
    if (overflow <= 0) break;
    const minKeep = section.minChars ?? MIN_SECTION_BODY_CHARS;
    trimSectionWithinTags(section, overflow, minKeep, minKeep === 0);
    assembled = joinRenderedSections(active);
  }
  return assembled;
}

function trimCoreSectionTight(section: BudgetedSection, overflow: number): void {
  const targetBodyLen = section.body.length - overflow;
  if (section.key !== 'identity' && targetBodyLen < 24) {
    section.body = '';
    return;
  }
  section.body = truncateText(section.body, Math.max(1, targetBodyLen));
}

function trimCoreSections(active: BudgetedSection[], maxChars: number): string {
  let assembled = joinRenderedSections(active);
  for (const key of ['workspace', 'clock', 'capabilities', 'identity']) {
    const overflow = assembled.length - maxChars;
    if (overflow <= 0) break;
    const section = active.find((s) => s.key === key && s.body.trim().length > 0);
    if (!section) continue;
    trimCoreSectionTight(section, overflow);
    assembled = joinRenderedSections(active);
  }
  return assembled;
}

function assembleWithBudget(sections: BudgetedSection[], maxChars: number): string {
  const active = sections.map((section) => ({ ...section })).filter((section) => section.body.trim().length > 0);
  let assembled = trimOptionalSections(active, maxChars);
  if (assembled.length <= maxChars) return assembled;

  assembled = trimCoreSections(active, maxChars);
  if (assembled.length <= maxChars) return assembled;

  const modality = active.find((s) => s.key === 'modality');
  return truncateText(modality ? modality.body : assembled, maxChars);
}

function buildBudgetedSections(input: {
  identityBody: string;
  customVoiceInstructions: string;
  coachingBody: string;
  workspaceSummary: string;
  clockText: string;
  goalsBody: string;
  memoryBody: string;
  skillSummary: string;
  mediaSummary: string;
  capabilitiesBody: string;
}): BudgetedSection[] {
  const sections: BudgetedSection[] = [
    { key: 'identity', tag: 'identity', body: input.identityBody, trimOrder: 8, minChars: 500 },
    { key: 'modality', body: VOICE_MODALITY_ANCHOR },
    { key: 'voice_instructions', tag: 'voice_instructions', body: input.customVoiceInstructions, trimOrder: 6, minChars: 0 },
    { key: 'coaching', tag: 'coaching', body: input.coachingBody, trimOrder: 5, minChars: 0 },
    { key: 'workspace', tag: 'workspace', body: input.workspaceSummary, trimOrder: 7, minChars: 80 },
    { key: 'clock', tag: 'clock', body: input.clockText },
    { key: 'active_goals', tag: 'active_goals', body: input.goalsBody, trimOrder: 4, minChars: 0 },
    { key: 'memory', tag: 'memory', body: input.memoryBody, trimOrder: 1, minChars: 0 },
    { key: 'skills', tag: 'skills', body: input.skillSummary, trimOrder: 2, minChars: 0 },
    { key: 'media', tag: 'media', body: input.mediaSummary, trimOrder: 3, minChars: 0 },
    { key: 'capabilities', tag: 'capabilities', body: input.capabilitiesBody },
  ];
  return sections.filter((section) => section.body.trim().length > 0);
}

export async function compileVoiceBrainContext(
  runtime: VoiceBrainRuntimeHost,
  sessionId: string,
  options: CompileVoiceBrainContextOptions
): Promise<VoiceBrainContext> {
  const session = runtime.getSession(sessionId) ?? runtime.store.getSession(sessionId);
  if (!session) throw new NotFoundError('Session', sessionId);

  const now = options.now ?? new Date();
  const maxInstructionsChars = finiteFloorOrDefault(options.maxInstructionsChars, DEFAULT_VOICE_MAX_INSTRUCTIONS_CHARS, 256);
  const maxSeedMessages = finiteFloorOrDefault(options.maxSeedMessages, DEFAULT_VOICE_MAX_SEED_MESSAGES, 0);

  const toolsEnabled = options.settings.enableTools !== false;
  const effectiveToolNames = toolsEnabled ? normalizeToolNames(options.effectiveToolNames) : [];
  const agent = runtime.store.getAgent(session.agentId);
  const revoked = hasRevokedSharedContext(runtime.store, sessionId);
  const visibleMessages = visibleSessionMessages(runtime, sessionId, revoked);
  const latestUserQuery = latestVisibleUserQuery(visibleMessages, session.title);

  const identityBody = buildIdentityBody(runtime, session, agent);
  const customVoiceInstructions = truncateText(
    redact((options.overrideInstructions ?? options.settings.instructions ?? '').trim()),
    MAX_CUSTOM_INSTRUCTIONS_CHARS
  );
  const validCoachingBotId = coachingBotId(runtime.store, session);
  const coachingBody = resolveCoachingBody(runtime, validCoachingBotId, latestUserQuery, effectiveToolNames);
  const { workspace, summary: workspaceSummary } = await resolveWorkspaceSummary(runtime, session);
  const { clockText, dateKey } = formatClockBlock(now);
  const { activeGoalCount, goalsBody } = buildGoalsSection(runtime, session, effectiveToolNames, now);
  const memoryBody = await resolveMemoryBody(runtime, session, agent, workspace, latestUserQuery, revoked, effectiveToolNames);
  const skillSummary = await resolveSkillSummary(runtime, session, validCoachingBotId, effectiveToolNames, latestUserQuery);
  const mediaSummary = truncateText(redact((options.mediaSummary ?? '').trim()), MAX_MEDIA_SUMMARY_CHARS);
  const capabilitiesBody = buildCapabilitiesBody(effectiveToolNames, toolsEnabled);
  const seedMessages = buildSeedMessages(session, visibleMessages, revoked, maxSeedMessages);

  const sections = buildBudgetedSections({
    identityBody,
    customVoiceInstructions,
    coachingBody,
    workspaceSummary,
    clockText,
    goalsBody,
    memoryBody,
    skillSummary,
    mediaSummary,
    capabilitiesBody,
  });
  const instructions = assembleWithBudget(sections, maxInstructionsChars);

  const contextDigest = createHash('sha256')
    .update(
      JSON.stringify({
        dateKey,
        identityBody,
        customVoiceInstructions,
        coachingBody,
        workspaceSummary,
        goalsBody,
        memoryBody,
        skillSummary,
        mediaSummary,
        capabilitiesBody,
        effectiveToolNames,
        seedMessages,
      })
    )
    .digest('hex');

  return {
    instructions,
    seedMessages,
    contextDigest,
    activeGoalCount,
    hasCoachingContract: Boolean(coachingBody),
    workspaceSummary,
    mediaSummary,
    skillSummary,
    effectiveToolNames,
  };
}
