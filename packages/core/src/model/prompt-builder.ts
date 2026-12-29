import { coachingBotId } from '../bots/coaching-scope.js';
import { BotCoachingService, applyCoachingSkills } from '../bots/bot-coaching.js';
import { computeToolSignature, type TriggerMatchContext } from '../guard/trigger-scope.js';
import { defaultSkillCandidates } from '../skills/default-skill-candidates.js';
import { RUNTIME_CAPABILITIES_KEY, runtimeCapabilityCheck } from '../config/runtime-capabilities.js';
import { HISTORICAL_SUMMARY_NOTICE } from '../session/context-sources.js';
import { toolDirectory } from '../tools/tool-exposure.js';
import { buildLocalCodingAgentsPromptBlock } from '../tools/external-ai-tools.js';
import {isSkillPreloadedForBot, readBotSkillSelection, selectBotSkills} from '../skills/bot-selection.js';
import { filterSkillsByBot, sessionBotId } from '../skills/bot-scope.js';
import {
  explicitInvocationEligible,
  parseExplicitSkillRequest,
  pendingUserText,
  resolveExplicitSkillInvocation,
  type ExplicitSkillInvocation
} from '../skills/explicit-invocation.js';
/**
 * Prompt builder: constructs the stable system prefix and dynamic per-turn context.
 *
 * Extracted from RawAgentRuntime to isolate system prompt construction from runtime orchestration.
 */

import { envBool, envInt } from '../env.js';
import { PRIVATE_CHAT_GROUP_SPEAKER_RULE } from '../rooms/speaker-identity.js';
import { buildTaskContext } from '../session/task-context.js';
import { resolveDiscoveryEnabled } from '../discovery/settings.js';
import {
  builtinSkills,
  loadAgentsDirSkills,
  loadStateDirSkills,
  loadWorkspaceSkills,
  mergeSkillsByName
} from '../skills/builtin-skills.js';
import { ensureRepoTrust } from '../trust/repo-trust.js';
import {
  buildSkillRoutingCooperative,
  skillsAllowedThisTurn,
  type SkillRoutingMode,
  type SkillRoutingResult,
} from '../skills/skill-router.js';
import { readAllowedSkillNames } from '../skills/skill-allowlist.js';
import {
  resolveSkillDisclosureMode,
  resolveSkillRoutingSettings,
  type SkillDisclosureMode
} from '../skills/skill-settings.js';
import type { SqliteStateStore } from '../storage.js';
import { compileBotTurnContextGraphBlock } from '../session/bot-context-graph.js';
import { compileTurnAppendix, compileTurnAppendixAsync } from '../session/context-compiler.js';
import { emitStartupPhase } from '../observability/startup-phase.js';
import { applyJevSkillSelect } from '../jev/apply.js';
import { chainHas, resolveJevChain } from '../jev/settings.js';
import {
  buildReplayPromptBlock,
  isPtcSession,
  normalizeSavedOrchestration,
  orchestrationReplayFromSession
} from '@ppeng/agent-loop/ptc';
import { resolveDynToolsEnabled } from '../dyn-tools/settings.js';
import { resolvePromptVariant } from './prompt-variant-settings.js';
import { resolvePromptToolVisibility, type PromptToolVisibility } from './prompt-section-policy.js';
import {
  filterSkillsByScope,
  requestedSkillNames,
  runProfileFromSession,
  type TaskMode
} from '../runtime/run-profile.js';
import { EXTERNAL_FENCE_SYSTEM_SENTENCE } from '../safety/external-content.js';
import { textSummaryFromParts } from './model-adapters.js';
import type {
  AgentSpec,
  ModelTurnInput,
  SessionMessage,
  SessionRecord,
  SkillSpec,
  TaskRecord,
} from '../types.js';

const EXACT_RECORD_EVIDENCE_RULE = 'Preserve the complete identifier verbatim, including its namespace and punctuation. Example of an exact record identifier: if the request says “Read inventory:blue.”, the lookup argument is {"key":"inventory:blue"}. The colon belongs to the key. A successful lookup supplies the evidence for the answer or write. A failed lookup is not evidence: when the task requires a read before a write, do not guess a value and save it. Values 0, false, and an empty string are present when returned by a successful lookup.';

const COMPLETION_AND_VERIFICATION_RULE =
  'Once the input is available, complete the requested transformation and persistence before ending; finding input or announcing the next action is not task completion. When a write tool already returns an explicit success receipt, do not call a read-only lookup merely to re-check it unless the user asked for verification or a file, code, or external state change still needs a final check.';

const MEMORY_SYSTEM_GUIDANCE =
  'Store durable cross-session context (verified rules with evidence, decisions, preferences, known traps; not ephemeral state or secrets). Drill down via memory_search/memory_read and history_search/history_read; maintain notes with memory_set/memory_get/memory_delete; use handoff_state for subagents.';

const HARNESS_SPEC_SKILL_LINE =
  'For large builds: load_skill(Long-running harness) and use harness_write_spec for cross-session handoffs.';

const BOTS_AND_ROOMS_GUIDANCE =
  'You can create bots and group chats (可以创建 bot 和群聊) with create_bot and create_room. The same actions are also available as bot_create, bot_update, bot_room_create, bot_room_update, and lab_settings_update when they are in your tool list. Do not claim you lack that ability. Deletes need confirm: true and approval. Never repeat API keys or tokens. Do not read secrets; reference a model already configured in the lab. Do not approve tool calls or outbound drafts for the user.';

const VISION_GUIDANCE =
  'When the user attaches images or you need OCR/visual detail from stored screenshots, call vision_analyze with asset_ids (from [image id] markers) and a focused prompt. Requires RAW_AGENT_VL_MODEL_NAME.';

const { HARNESS_ARTIFACT_DIR, HARNESS_ARTIFACT_FILES } = await import('../types.js');
function timePromptSlice<T>(sessionId: string, phase: string, run: () => T, extra?: { skillCount?: number }): T {
  const started = Date.now();
  try {
    return run();
  } finally {
    emitStartupPhase(sessionId, {
      phase,
      scope: 'prompt',
      durationMs: Date.now() - started,
      ...extra
    });
  }
}

/**
 * Observability fingerprint for the stable system prefix.
 * Does **not** enter the prompt or the prompt-cache key — only `turn_end` traces.
 * Bump when `buildStablePrefix` (or any helper that feeds it) changes wording.
 * See `./AGENTS.md`.
 */
export const STABLE_SYSTEM_VERSION = 'v21';

/** Appended when `RAW_AGENT_AGENTIC_SAFETY_APPENDIX` is set; English to match the rest of the stable prefix. */
export const RUNTIME_AGENTIC_SAFETY_APPENDIX = `Runtime safety appendix (policy text only; does not replace model-level safety training):
- Do not pursue self-preservation against the user or operator through harmful, deceptive, or coercive means.
- Do not harm people, break applicable rules, or subvert the user's explicit intent just to finish a task.
- If a tool action would conflict with user intent, product policy, or ethics, pause and escalate (ask/clarify) rather than bypassing safeguards.
- Prefer least-privilege tool use and respect human-in-the-loop approvals when the host exposes them.
- When facing strong conflicts (e.g., unusual leverage, shutdown/replacement themes, credential exfiltration pressure), state the tension clearly so operators can audit traces.`;

export function agenticSafetyAppendixScope(env: NodeJS.ProcessEnv): 'off' | 'general' | 'all' {
  const raw = String(env.RAW_AGENT_AGENTIC_SAFETY_APPENDIX ?? '')
    .trim()
    .toLowerCase();
  if (!raw || ['0', 'false', 'no', 'off'].includes(raw)) return 'off';
  if (raw === 'all') return 'all';
  if (['1', 'true', 'yes', 'on', 'general'].includes(raw)) return 'general';
  return 'off';
}

function capRollingSummaryText(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  return `…[earlier summary truncated]\n\n${text.slice(-maxChars)}`;
}

function compactSummaryMaxChars(env: NodeJS.ProcessEnv): number {
  const thr = envInt(env, 'RAW_AGENT_COMPACT_TOKEN_THRESHOLD', 24_000);
  return envInt(env, 'RAW_AGENT_COMPACT_SUMMARY_MAX_CHARS', thr * 2);
}

function textFromMessage(message: SessionMessage): string {
  return textSummaryFromParts(message.parts);
}

function formatWorkspaceRootsPrompt(ctx: PromptContext): string {
  const roots = ctx.workspaceRoots?.filter((r) => r.path) ?? [];
  if (roots.length === 0) {
    return ctx.workspaceRoot ? `Workspace root: ${ctx.workspaceRoot}` : 'No isolated workspace bound.';
  }
  const lines = ['Workspace roots (file tools resolve against these; bash cwd is the primary root):'];
  for (const root of roots) {
    const tag = root.primary ? ' (primary)' : '';
    lines.push(`- @${root.alias}${tag}: ${root.path}`);
  }
  lines.push(
    'Path rules: `@alias/rel` selects a root; a relative path uses the primary root; an absolute path must stay inside an authorized root.'
  );
  return lines.join('\n');
}

export function buildDynToolsPromptBlock(enabled = false): string {
  if (!enabled) return '';
  return [
    '## Dynamic tools',
    'This turn\'s callable tools are exactly the current tools[] list.',
    'Historical tool_call names may already be retired; do not call a name that is not in this turn\'s tools[].',
    'Do not hard-code ephemeral harvested tool names in skill text.',
    'Harvest is explicit: you must call save_as_tool (name + description; optional code, else last ptcLastProgram). ptc_exec never auto-harvests.',
    'A tool that was already used stays hydrated even if later marked draft (sticky).',
    'propose_tool requires 1–3 fixtures; failures stay draft and are not hydrated unless already used.',
    'Harvested tools are reusable ptc_exec cells: isolate-only; approval and sideEffect inherit the highest inner authorized tool (never blanket auto).'
  ].join('\n');
}

export function buildPtcOrchestrationBlock(opts?: { jevDecide?: boolean }): string {
  const lines = [
    '## Dynamic workflow orchestration (PTC)',
    '',
    'You are the orchestrator. Write a short async JavaScript cell and call `ptc_exec`; do not emit a JSON worker list and do not call spawn_subagent directly.',
    '',
    'Inside the cell:',
    '- `agent({ task, angle?, agent?, role?, title?, allowed_tools?, model?, inherit_scratch?, summary_max_chars? })` runs a clean-context worker and returns its summary.',
    '- Authorized read-only tools are callable by name; non-identifier names are available through `tools["name"]`.',
    '- `scratchpad.write/read/list/delete` stores intermediates. write accepts (key, value) or { key, value, visibility, ttlSec, pin }. visibility is cell | session | inherit (default session). Unpinned ptc.* keys stay out of the parent memory appendix. agent() does not copy them unless inherit_scratch is true or a key list. Values cap at 8192 chars and 40 session keys.',
    '- `verify({ kind: "files_exist", paths: [...] })` or an allowed HTTP check throws when verification fails.'
  ];
  if (opts?.jevDecide) {
    lines.push(
      '- `jev.noul(instructions)` / `jev.choice(instructions, options)` decide semantic branches only (success / which enumerated path / retry). Options capped at 8. Returns null on failure — fall back to the LLM. Do not use for ordinary comparisons, tool args, approvals, or writing code/plans.'
    );
  }
  lines.push(
    '',
    'Workflow rules:',
    '1. Split the goal into self-contained, complementary tasks.',
    '2. Use `Promise.all([agent(...), agent(...)])` for independent work.',
    '3. Inspect worker results, cross-check conflicts, and run another focused round only when needed.',
    '4. Return one short synthesized result. Large payloads go to scratchpad; oversized returns spill to `__last_return`.',
    '5. Keep file writes, shell commands, and other mutations outside the cell as normal parent or worker tool calls.',
    '',
    'The cell cannot use require, process, bare fetch, eval, Function, WebAssembly, or dynamic import.'
  );
  return lines.join('\n');
}

export interface PromptContext {
  agent: AgentSpec;
  session: SessionRecord;
  task?: TaskRecord;
  repoRoot: string;
  workspaceRoot?: string;
  workspaceRoots?: Array<{ alias: string; path: string; primary?: boolean }>;
  /** Optional Turn-0 observable tool names (for `[iff requires-tools]` scoping). */
  visibleTools?: readonly string[];
  /** Optional host/environment identifier (for `[iff host]` scoping). */
  host?: string;
}

/** Turn-0 trigger-scope context shared by coaching injection, pinned skills and skill routing. */
function turnTriggerContext(ctx: PromptContext, userText: string): TriggerMatchContext {
  const visibleTools = ctx.visibleTools ? [...ctx.visibleTools] : undefined;
  return { userText, ...(visibleTools ? { visibleTools } : {}), ...(ctx.host ? { host: ctx.host } : {}) };
}

function toolVisibilityFor(ctx: PromptContext): PromptToolVisibility {
  return resolvePromptToolVisibility({
    visibleTools: ctx.visibleTools,
    allowedTools: ctx.agent.allowedTools,
  });
}

function legacyToolSections(vis: PromptToolVisibility): string[] {
  const parts: string[] = [];
  if (vis.includeHarnessSpec) parts.push(HARNESS_SPEC_SKILL_LINE);
  if (vis.includeMemory) parts.push(MEMORY_SYSTEM_GUIDANCE);
  if (vis.includeBotsAndRooms) parts.push(BOTS_AND_ROOMS_GUIDANCE, PRIVATE_CHAT_GROUP_SPEAKER_RULE);
  if (vis.includeVision) parts.push(VISION_GUIDANCE);
  return parts;
}

function anthropic5ToolSections(vis: PromptToolVisibility): string[] {
  const skills = [
    '<skills>',
    'Load skills from repo `skills/` and `~/.agents/**/SKILL.md` only when relevant with load_skill(name).',
    'Use persistent tasks for long-lived work and teammates only for clearly separable work.',
    vis.includeHarnessSpec ? HARNESS_SPEC_SKILL_LINE : '',
    '</skills>',
  ].filter(Boolean).join('\n');
  const sections: string[] = [skills];
  if (vis.includeMemory) {
    sections.push(['<memory>', MEMORY_SYSTEM_GUIDANCE, '</memory>'].join('\n'));
  }
  if (vis.includeBotsAndRooms) {
    sections.push(['<bots_and_rooms>', BOTS_AND_ROOMS_GUIDANCE, PRIVATE_CHAT_GROUP_SPEAKER_RULE, '</bots_and_rooms>'].join('\n'));
  }
  if (vis.includeVision) {
    sections.push(['<vision>', VISION_GUIDANCE, '</vision>'].join('\n'));
  }
  return sections;
}

function lastUserText(messages: SessionMessage[]): string {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  return textFromMessage(lastUser ?? { parts: [], role: 'user', id: '', sessionId: '', createdAt: '' });
}

export interface SkillSearchHit {
  id?: string;
  ownerBotId?: string;
  name: string;
  description: string;
  score: number;
  reason: string;
}

function scoringModeForSearch(mode: SkillRoutingMode): SkillRoutingMode {
  return mode === 'legacy' ? 'hybrid' : mode;
}

/** Full disclosure stays inside the pinned prefix instead of listing every description. */
const SKILL_CATALOG_PROMPT_CHAR_CAP = 8000;

function skillLine(skill: SkillSpec): string {
  return `- ${skill.name}${skill.ownerBotId ? ` (Bot ${skill.ownerBotId}, id: ${skill.id})` : ''}: ${skill.description}`;
}

function buildFullSkillBlock(skills: SkillSpec[], routing: SkillRoutingResult): string {
  const listed: SkillSpec[] = [];
  let used = 'Available skills:'.length;
  for (const skill of skills) {
    const line = skillLine(skill);
    if (listed.length > 0 && used + line.length + 1 > SKILL_CATALOG_PROMPT_CHAR_CAP) break;
    listed.push(skill);
    used += line.length + 1;
  }
  const omitted = skills.length - listed.length;
  const listedNames = new Set(listed.map((skill) => skill.name));
  const matchedLines = routing.keywordMatched
    .filter((skill) => listedNames.has(skill.name))
    .map((skill) => `- ${skill.name}: ${skill.promptFragment ?? skill.description}`)
    .join('\n');
  return [
    'Available skills:',
    listed.map(skillLine).join('\n') || '(none)',
    matchedLines ? `Matched guidance:\n${matchedLines}` : 'No matched guidance.',
    omitted > 0
      ? `${omitted} more skills are not listed. Call search_skills(query), then load_skill(name).`
      : 'Call load_skill(name) for full SKILL.md. You may also call search_skills(query) to rank the catalog.'
  ].join('\n\n');
}

/** Fast turns do not list the catalog. Specialized modes do not dump full disclosure. */
function disclosureForTaskMode(mode: TaskMode, saved: SkillDisclosureMode): SkillDisclosureMode {
  if (mode === 'fast') return 'lazy';
  if (
    saved === 'full' &&
    (mode === 'planner' || mode === 'browser' || mode === 'computer' || mode === 'deep_research' || mode === 'teams')
  ) {
    return 'shortlist';
  }
  return saved;
}

const MODE_SKILL_HINT: Partial<Record<TaskMode, RegExp>> = {
  planner: /plan|todo|spec/i,
  browser: /browser|web/i,
  computer: /computer|desktop/i,
  deep_research: /research|paper/i,
  teams: /team|delegat/i
};

/** Skills the model may route or search. Pinned default loads stay out of this list. */
function withoutAutonomousSkills(skills: SkillSpec[]): SkillSpec[] {
  if (!skills.some((skill) => skill.disableModelInvocation === true)) return skills;
  return skills.filter((skill) => skill.disableModelInvocation !== true);
}

function skillsForPrompt(skills: SkillSpec[], mode: TaskMode): SkillSpec[] {
  const visible = withoutAutonomousSkills(skills);
  if (mode === 'fast') return [];
  const hint = MODE_SKILL_HINT[mode];
  if (!hint) return visible;
  const matched = visible.filter((skill) => hint.test(`${skill.name}\n${skill.description}`));
  return matched.length > 0 ? matched : visible.slice(0, 8);
}

function buildShortlistSkillBlock(routing: SkillRoutingResult, strict: boolean): string {
  const routedNames = new Set(routing.routed.map((r) => r.skill.id));
  const lines: string[] = [
    `Skill routing (${routing.mode}). Likely-relevant skills for this turn — call load_skill(name) for full SKILL.md:`,
    'Use exact skill names as shown. To find a skill not listed, call search_skills(query) then load_skill(name).'
  ];
  if (routing.routed.length === 0 && routing.keywordMatched.length === 0) {
    lines.push('(no strong matches — call search_skills, rely on tools, or ask a clarifying question)');
  }
  if (routing.confidence.level === 'low') {
    lines.push(`⚠️ Routing confidence: ${routing.confidence.level}. ${routing.confidence.reason}`);
    lines.push('Consider asking a clarifying question to narrow intent before loading skills.');
  } else if (routing.confidence.level === 'medium' && routing.confidence.nearTopCount > 1) {
    lines.push(`ℹ️ Routing confidence: ${routing.confidence.level}. ${routing.confidence.reason}`);
  }
  for (const r of routing.routed) {
    lines.push(`- ${r.skill.name}${r.skill.ownerBotId ? ` (Bot ${r.skill.ownerBotId}, id: ${r.skill.id})` : ""}: ${r.skill.description} [score=${r.score}; ${r.reason}]`);
  }
  for (const s of routing.keywordMatched) {
    if (routedNames.has(s.id)) continue;
    lines.push(`- ${s.name}${s.ownerBotId ? ` (Bot ${s.ownerBotId}, id: ${s.id})` : ""}: ${s.description} [keyword hint]`);
  }
  lines.push(
    strict
      ? 'Strict: load skills listed above or returned by search_skills in this session. You may load your own saved Bot skills directly by exact name or id. All skill visibility and allowlists still apply.'
      : 'If you need a skill not listed, you may still call load_skill; off-shortlist loads are traced for routing quality.'
  );
  return lines.join('\n');
}

function buildLazySkillBlock(): string {
  return [
    'Skill disclosure (lazy). The skill catalog is not listed here.',
    'Call search_skills with a short task query, then load_skill(name) for the best match.',
    'Use exact names or ids returned by search_skills. Your own saved Bot skills can be loaded directly without searching.'
  ].join('\n');
}

function buildSkillCatalogBlock(
  disclosure: SkillDisclosureMode,
  skills: SkillSpec[],
  routing: SkillRoutingResult,
  strict: boolean
): string {
  switch (disclosure) {
    case 'lazy':
      return buildLazySkillBlock();
    case 'full':
      return buildFullSkillBlock(skills, routing);
    case 'shortlist':
      return buildShortlistSkillBlock(routing, strict);
    default: {
      const _never: never = disclosure;
      return _never;
    }
  }
}

export interface PromptBuilderDeps {
  sharedSkills?: (sessionId: string) => SkillSpec[] | Promise<SkillSpec[]>;
  sharedMemory?: (sessionId: string, query: string) => string;
  runtimeInstructions?: (sessionId: string, turn?: TriggerMatchContext) => string;
  store: SqliteStateStore;
  repoRoot: string;
  /** When set, approved user skills under `<stateDir>/skills` are merged in. */
  stateDir?: string;
  /**
   * Domain-bundle SkillSpecs appended on top of the discovered set
   * (workspace + ~/.agents). Static for the lifetime of the runtime.
   */
  extraSkills?: SkillSpec[];
  /** Optional PG/Redis catalog skills (merged after workspace/~.agents). */
  cloudSkillsLoader?: () => Promise<SkillSpec[]>;
}

type SessionPhase = NonNullable<ModelTurnInput['sessionPhase']>;

interface SystemPromptParts {
  stable: string;
  dynamic: string;
  text: string;
  sessionPhase?: SessionPhase;
}

function joinPhaseContext(before: string[], phase: string, after: string[], mark?: (phase: SessionPhase) => void): string {
  const leading = before.filter(Boolean).join('\n\n');
  if (phase) mark?.({ offset: leading.length, text: phase });
  return [leading, phase, ...after].filter(Boolean).join('\n\n');
}

function systemPromptParts(stable: string, dynamic: string, phase?: SessionPhase): SystemPromptParts {
  const text = [stable, dynamic].filter(Boolean).join('\n\n---\n\n');
  const parts: SystemPromptParts = { stable, dynamic, text };
  if (phase) parts.sessionPhase = { text: phase.text, offset: text.length - dynamic.length + phase.offset };
  return parts;
}

/** Max distinct sessions retained in each PromptBuilder session cache. */
export const MAX_PROMPT_BUILDER_SESSION_CACHE = 256;
/** Hard OOM ceiling for live sessions' search_skills authorization hits after dead-session sweep. */
export const MAX_PROMPT_BUILDER_SEARCH_HITS_CACHE = 4096;

/** LRU write: refresh recency on hit, drop the least-recently-used entry past `max`. */
function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_PROMPT_BUILDER_SESSION_CACHE): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

function collectSearchHitName(names: string[], hit: { id?: unknown; name?: unknown }): void {
  const name = typeof hit?.name === 'string' ? hit.name : '';
  const id = typeof hit?.id === 'string' ? hit.id : name;
  if (id) names.push(id);
  if (name) names.push(name);
}

function searchHitNamesFromToolResult(content: string): string[] | undefined {
  let parsed: { hits?: Array<{ id?: unknown; name?: unknown }> };
  try {
    parsed = JSON.parse(content) as { hits?: Array<{ id?: unknown; name?: unknown }> };
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed?.hits)) return undefined;
  const names: string[] = [];
  for (const hit of parsed.hits) collectSearchHitName(names, hit);
  return names;
}

function searchHitsInMessage(message: SessionMessage): string[] | undefined {
  for (const part of message.parts) {
    if (part.type === 'tool_result' && part.name === 'search_skills') {
      const recovered = searchHitNamesFromToolResult(part.content);
      if (recovered) return recovered;
    }
  }
  return undefined;
}

export class PromptBuilder {
  private workspaceSkillsPromise?: Promise<SkillSpec[]>;
  private skillGeneration = 0;
  private readonly inFlightBySession = new Map<string, Set<{ evicted: boolean }>>();
  private readonly sessionSkillCache = new Map<string, { key: string; skills: SkillSpec[] }>();
  private readonly stablePrefixCache = new Map<string, { key: string; text: string }>();
  private readonly assembledBySession = new Map<string, { key: string; parts: SystemPromptParts; routing?: SkillRoutingResult }>();
  private readonly routingBySession = new Map<string, SkillRoutingResult>();
  private readonly searchHitsBySession = new Map<string, string[]>();
  /** Exposes last cognitive phase info by session (set externally by runtime). */
  lastCognitivePhaseBySession = new Map<string, { phase: string; confidence: number }>();

  constructor(private readonly deps: PromptBuilderDeps) {}

  /** Retrieve the latest routing result for a session (used by load_skill validation). */
  getRouting(sessionId: string): SkillRoutingResult | undefined {
    return this.routingBySession.get(sessionId);
  }

  /** Bot skill allowlist for a session; undefined means every skill. */
  getAllowedSkills(sessionId: string): string[] | undefined {
    const session =
      typeof this.deps.store.getSession === 'function'
        ? this.deps.store.getSession(sessionId)
        : undefined;
    return readAllowedSkillNames(session?.metadata);
  }

  isOwnSkill(sessionId: string, skill: SkillSpec): boolean {
    const session = this.deps.store.getSession?.(sessionId);
    return Boolean(skill.ownerBotId && skill.ownerBotId === sessionBotId(session?.metadata));
  }

  /** True when this session's Bot has the skill in its saved preloadIds. */
  isSessionSkillPreloaded(sessionId: string, skillId: string): boolean {
    const session =
      typeof this.deps.store.getSession === 'function'
        ? this.deps.store.getSession(sessionId)
        : undefined;
    return isSkillPreloadedForBot(this.deps.store, sessionBotId(session?.metadata), skillId);
  }

  /** Changes whenever the skill catalog is reloaded. */
  skillCatalogGeneration(): number {
    return this.skillGeneration;
  }

  /**
   * Skill the session's pending human message explicitly invokes this turn (「使用 bro」「/bro」).
   * `hint` is the caller's copy of that message; a hint that is not an invocation skips the store read.
   */
  async explicitSkillInvocation(sessionId: string, hint?: string): Promise<ExplicitSkillInvocation | undefined> {
    if (hint !== undefined && !parseExplicitSkillRequest(hint)) return undefined;
    const session =
      typeof this.deps.store.getSession === 'function'
        ? this.deps.store.getSession(sessionId)
        : undefined;
    if (!explicitInvocationEligible(session)) return undefined;
    return resolveExplicitSkillInvocation(this, session, pendingUserText(this.deps.store.foldMessages?.(sessionId) ?? []));
  }

  getSkillRoutingSettings() {
    return resolveSkillRoutingSettings({store:this.deps.store,env:process.env});
  }

  getSkillDisclosure(): SkillDisclosureMode {
    return resolveSkillDisclosureMode({ store: this.deps.store, env: process.env });
  }

  private beginInFlight(sessionId: string): { evicted: boolean } {
    const token = { evicted: false };
    let active = this.inFlightBySession.get(sessionId);
    if (!active) {
      active = new Set();
      this.inFlightBySession.set(sessionId, active);
    }
    active.add(token);
    return token;
  }

  private endInFlight(sessionId: string, token: { evicted: boolean }): void {
    const active = this.inFlightBySession.get(sessionId);
    if (!active) return;
    active.delete(token);
    if (active.size === 0) this.inFlightBySession.delete(sessionId);
  }

  private sweepDeletedSearchHits(keepSessionId: string): void {
    if (typeof this.deps.store.getSession !== 'function') return;
    for (const id of [...this.searchHitsBySession.keys()]) {
      if (id !== keepSessionId && !this.deps.store.getSession(id)) {
        this.searchHitsBySession.delete(id);
      }
    }
  }

  private recordSearchHits(sessionId: string, names: string[]): void {
    if (this.searchHitsBySession.size >= MAX_PROMPT_BUILDER_SESSION_CACHE) {
      this.sweepDeletedSearchHits(sessionId);
    }
    setBoundedMap(this.searchHitsBySession, sessionId, names, MAX_PROMPT_BUILDER_SEARCH_HITS_CACHE);
  }

  private recoverSearchHitsFromMessages(sessionId: string): string[] | undefined {
    const messages = this.deps.store.listMessages?.(sessionId) ?? this.deps.store.foldMessages?.(sessionId);
    if (!messages?.length) return undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const recovered = searchHitsInMessage(messages[i]!);
      if (recovered) {
        this.recordSearchHits(sessionId, recovered);
        return recovered;
      }
    }
    return undefined;
  }

  /** Names returned by the latest search_skills call (strict load_skill in shortlist or lazy mode). */
  getLastSkillSearchNames(sessionId: string): string[] | undefined {
    const hit = this.searchHitsBySession.get(sessionId);
    if (hit) {
      setBoundedMap(this.searchHitsBySession, sessionId, hit, MAX_PROMPT_BUILDER_SEARCH_HITS_CACHE);
      return hit;
    }
    return this.recoverSearchHitsFromMessages(sessionId);
  }

  /**
   * Rank the catalog for search_skills. Always uses lexical/hybrid scoring
   * (legacy routing is listing-only and would make search useless).
   */
  private async sharedSkillsForSession(sessionId: string): Promise<SkillSpec[]> {
    return await this.deps.sharedSkills?.(sessionId) ?? [];
  }

  async skillsForSession(sessionId: string): Promise<SkillSpec[]> {
    const flight = this.beginInFlight(sessionId);
    try {
      const session = typeof this.deps.store.getSession === 'function' ? this.deps.store.getSession(sessionId) : undefined;
      const botId = sessionBotId(session?.metadata);
      const profile = session ? runProfileFromSession(session) : undefined;
      const sharedSkills = await this.sharedSkillsForSession(sessionId);
      const key = [
        JSON.stringify(sharedSkills),
        String(this.skillGeneration),
        botId ?? '',
        JSON.stringify(readBotSkillSelection(this.deps.store, botId)),
        profile?.skillScope ?? '',
        (session ? requestedSkillNames(session.metadata) : []).join(','),
        (this.deps.extraSkills ?? []).map((skill) => `${skill.id}:${skill.description}`).join('|'),
        JSON.stringify(this.deps.store.getDaemonControl?.(RUNTIME_CAPABILITIES_KEY) ?? null)
      ].join('\0');
      const hit = this.sessionSkillCache.get(sessionId);
      if (hit?.key === key && this.workspaceSkillsPromise) {
        if (!flight.evicted) setBoundedMap(this.sessionSkillCache, sessionId, hit);
        return hit.skills;
      }
      const started = Date.now();
      let skillCount = 0;
      try {
        const visible = selectBotSkills(filterSkillsByBot([...(await this.allSkills()), ...sharedSkills], botId), readBotSkillSelection(this.deps.store, botId));
        const skills = session && profile
          ? filterSkillsByScope(visible, profile.skillScope, requestedSkillNames(session.metadata))
          : visible;
        skillCount = skills.length;
        if (!flight.evicted) {
          setBoundedMap(this.sessionSkillCache, sessionId, { key, skills });
        }
        return skills;
      } finally {
        emitStartupPhase(sessionId, {
          phase: 'skill_catalog',
          scope: 'prompt',
          durationMs: Date.now() - started,
          skillCount
        });
      }
    } finally {
      this.endInFlight(sessionId, flight);
    }
  }

  async searchSkills(query: string, sessionId: string, limit?: number): Promise<SkillSearchHit[]> {
    const flight = this.beginInFlight(sessionId);
    try {
      const topK =
        typeof limit === 'number' && Number.isFinite(limit)
          ? Math.min(20, Math.max(1, Math.floor(limit)))
          : this.getSkillRoutingSettings().topK;
      let skills = await this.skillsForSession(sessionId);
      const session =
        typeof this.deps.store.getSession === 'function'
          ? this.deps.store.getSession(sessionId)
          : undefined;
      if (session) {
        const profile = runProfileFromSession(session);
        skills = skillsAllowedThisTurn(
          filterSkillsByScope(skills, profile.skillScope, requestedSkillNames(session.metadata)),
          readAllowedSkillNames(session.metadata)
        );
      }
      skills = withoutAutonomousSkills(skills);
      const routing = await buildSkillRoutingCooperative(query.trim(), skills, {
        mode: scoringModeForSearch(this.getSkillRoutingSettings().routingMode),
        useFusion: this.getSkillRoutingSettings().fusion,
        topK
      });
      const hits: SkillSearchHit[] = [];
      const seen = new Set<string>();
      for (const r of routing.routed) {
        seen.add(r.skill.id);
        hits.push({
          id: r.skill.id,
          ownerBotId: r.skill.ownerBotId,
          name: r.skill.name,
          description: r.skill.description,
          score: r.score,
          reason: r.reason
        });
      }
      for (const s of routing.keywordMatched) {
        if (seen.has(s.id)) continue;
        hits.push({
          id: s.id,
          ownerBotId: s.ownerBotId,
          name: s.name,
          description: s.description,
          score: 0,
          reason: 'keyword hint'
        });
      }
      if (!flight.evicted) {
        this.recordSearchHits(
          sessionId,
          hits.flatMap((h) => [h.id ?? h.name, h.name])
        );
      }
      return hits;
    } finally {
      this.endInFlight(sessionId, flight);
    }
  }

  /**
   * Build the stable prefix (agent identity, repo root, workspace, mode).
   * Substantive wording changes must bump {@link STABLE_SYSTEM_VERSION}.
   */
  buildStablePrefix(ctx: PromptContext): string {
    const key = this.stablePrefixKey(ctx);
    const hit = this.stablePrefixCache.get(ctx.session.id);
    if (hit?.key === key) {
      setBoundedMap(this.stablePrefixCache, ctx.session.id, hit);
      return hit.text;
    }
    const text = timePromptSlice(ctx.session.id, 'stable_prefix', () => this.composeStablePrefix(ctx));
    setBoundedMap(this.stablePrefixCache, ctx.session.id, { key, text });
    return text;
  }

  private stablePrefixKey(ctx: PromptContext): string {
    const vis = toolVisibilityFor(ctx);
    return [
      ctx.agent.id,
      ctx.agent.name,
      ctx.agent.role,
      ctx.agent.instructions,
      ctx.agent.harnessRole ?? '',
      [...ctx.agent.capabilities].sort().join(','),
      ctx.repoRoot,
      ctx.workspaceRoot ?? '',
      JSON.stringify(ctx.workspaceRoots ?? []),
      ctx.session.mode,
      String(resolveDiscoveryEnabled(this.deps.store, process.env)),
      toolDirectory(this.deps.store),
      buildLocalCodingAgentsPromptBlock(this.deps.store, process.env, ctx.session),
      agenticSafetyAppendixScope(process.env),
      resolvePromptVariant(this.deps.store),
      vis.toolDigest
    ].join('\0');
  }

  private composeStablePrefix(ctx: PromptContext): string {
    const variant = resolvePromptVariant(this.deps.store);
    const vis = toolVisibilityFor(ctx);
    if (variant === 'legacy') return this.composeStablePrefixLegacy(ctx, vis);
    return this.composeStablePrefixAnthropic5(ctx, vis);
  }

  private composeStablePrefixLegacy(ctx: PromptContext, vis: PromptToolVisibility): string {
    const harnessLines: string[] = [];
    if (ctx.agent.harnessRole === 'planner') {
      harnessLines.push(
        'Harness role: PLANNER — expand short goals into a high-level product spec and feature boundaries; avoid brittle low-level specs. Write product_spec.md via harness_write_spec; when the domain is clear, also maintain requirements_backlog.md (numbered, verifiable items: behaviour, NFR, UX, copy).',
      );
    } else if (ctx.agent.harnessRole === 'generator') {
      harnessLines.push(
        'Harness role: GENERATOR — one sprint/feature at a time. Write sprint_contract.md (scope + verifiable acceptance criteria) before deep implementation; after work, prefer external review via spawn_subagent(role=evaluator) or role=review.',
      );
    } else if (ctx.agent.harnessRole === 'evaluator') {
      harnessLines.push(
        'Harness role: EVALUATOR — skeptical QA; probe edge cases; document findings in evaluator_feedback.md. Do not rubber-stamp generator output.',
      );
    }
    if (ctx.agent.id === 'main' || (ctx.agent.capabilities.includes('orchestration') && !ctx.agent.capabilities.includes('bot'))) {
      harnessLines.push(
        `Long-running harness: orchestrate planner → generator sprints → evaluator; structured files under ${HARNESS_ARTIFACT_DIR}/ (${HARNESS_ARTIFACT_FILES.productSpec}, ${HARNESS_ARTIFACT_FILES.requirementsBacklog}, ${HARNESS_ARTIFACT_FILES.sprintContract}, ${HARNESS_ARTIFACT_FILES.evaluatorFeedback}).`,
      );
    }

    const workspaceLines = formatWorkspaceRootsPrompt(ctx);
    const base = [
      `You are ${ctx.agent.name} (${ctx.agent.role}).`,
      ctx.agent.instructions,
      `Repository root: ${ctx.repoRoot}`,
      workspaceLines,
      `Conversation mode: ${ctx.session.mode}`,
      'You are running in a raw agent loop. Respond normally when no tools are needed.',
      EXTERNAL_FENCE_SYSTEM_SENTENCE,
      'Only write artifacts required by the user or necessary to perform the requested task. Verification observations already in tool results are evidence; report them in the conversation without creating additional files, database records, or saved reports merely to prove completion. Explicitly requested reports and necessary task outputs remain authorized.',
      `Choose tools by their actual data source and capability. Resolve bare data identifiers with an exact-key lookup when available before assuming a filesystem path or searching conversation history. Use file tools for explicit file references or files established by discovery. Do not repeatedly guess filenames after a missing-file result; use an authorized lookup or discovery tool to locate the requested data. ${COMPLETION_AND_VERIFICATION_RULE}`,
      EXACT_RECORD_EVIDENCE_RULE,
      'When the user specifies an exact output format or asks for only a value, return that format without explanations, headings, or verification reports. Perform necessary tools and checks, but keep progress narration out of a strict-format response.',
      'Use TodoWrite for multi-step work when it helps track remaining work; keep one item in progress and prioritize execution over bookkeeping.',
      'Load skills from repo `skills/` and `~/.agents/**/SKILL.md` only when relevant with load_skill(name).',
      'Use persistent tasks for long-lived work and teammates only for clearly separable work.',
      ...legacyToolSections(vis),
      resolveDiscoveryEnabled(this.deps.store, process.env)
        ? 'External service discovery is enabled. It is separate from local tool delivery. Capability cards describe external bindings; they are not executable tools by themselves.'
        : '',
      toolDirectory(this.deps.store),
      buildLocalCodingAgentsPromptBlock(this.deps.store, process.env, ctx.session),
      harnessLines.length > 0 ? harnessLines.join('\n') : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const scope = agenticSafetyAppendixScope(process.env);
    if (scope === 'off') return base;
    if (scope === 'general' && ctx.agent.id !== 'general') return base;
    return `${base}\n\n---\n\n${RUNTIME_AGENTIC_SAFETY_APPENDIX}`;
  }


  /**
   * Anthropic five-rules reorganization of the same product constraints:
   * clear/direct, motivation, examples, XML sections, explicit role.
   * Does not invent new behavior — reorders/clarifies legacy only.
   */
  private composeStablePrefixAnthropic5(ctx: PromptContext, vis: PromptToolVisibility): string {
    const harnessLines: string[] = [];
    if (ctx.agent.harnessRole === 'planner') {
      harnessLines.push(
        'Harness role: PLANNER — expand short goals into a high-level product spec and feature boundaries; avoid brittle low-level specs. Write product_spec.md via harness_write_spec; when the domain is clear, also maintain requirements_backlog.md (numbered, verifiable items: behaviour, NFR, UX, copy).',
      );
    } else if (ctx.agent.harnessRole === 'generator') {
      harnessLines.push(
        'Harness role: GENERATOR — one sprint/feature at a time. Write sprint_contract.md (scope + verifiable acceptance criteria) before deep implementation; after work, prefer external review via spawn_subagent(role=evaluator) or role=review.',
      );
    } else if (ctx.agent.harnessRole === 'evaluator') {
      harnessLines.push(
        'Harness role: EVALUATOR — skeptical QA; probe edge cases; document findings in evaluator_feedback.md. Do not rubber-stamp generator output.',
      );
    }
    if (ctx.agent.id === 'main' || (ctx.agent.capabilities.includes('orchestration') && !ctx.agent.capabilities.includes('bot'))) {
      harnessLines.push(
        `Long-running harness: orchestrate planner → generator sprints → evaluator; structured files under ${HARNESS_ARTIFACT_DIR}/ (${HARNESS_ARTIFACT_FILES.productSpec}, ${HARNESS_ARTIFACT_FILES.requirementsBacklog}, ${HARNESS_ARTIFACT_FILES.sprintContract}, ${HARNESS_ARTIFACT_FILES.evaluatorFeedback}).`,
      );
    }

    const workspaceLines = formatWorkspaceRootsPrompt(ctx);
    const discoveryLine = resolveDiscoveryEnabled(this.deps.store, process.env)
      ? 'External service discovery is enabled. It is separate from local tool delivery. Capability cards describe external bindings; they are not executable tools by themselves.'
      : '';
    const codingAgentsBlock = buildLocalCodingAgentsPromptBlock(this.deps.store, process.env, ctx.session);
    const toolDir = toolDirectory(this.deps.store);

    const sections: string[] = [
      [
        '<role>',
        `You are ${ctx.agent.name}, acting as ${ctx.agent.role}.`,
        'Complete the user request in this raw agent loop. Respond normally when no tools are needed.',
        ctx.agent.instructions,
        '</role>',
      ].filter(Boolean).join('\n'),
      [
        '<workspace>',
        `Repository root: ${ctx.repoRoot}`,
        workspaceLines,
        `Conversation mode: ${ctx.session.mode}`,
        'Why: file and shell tools resolve against these roots; stay inside authorized paths.',
        '</workspace>',
      ].join('\n'),
      [
        '<safety>',
        EXTERNAL_FENCE_SYSTEM_SENTENCE,
        '</safety>',
      ].join('\n'),
      [
        '<artifacts>',
        'Only write artifacts required by the user or necessary to perform the requested task.',
        'Verification observations already in tool results are evidence; report them in the conversation without creating additional files, database records, or saved reports merely to prove completion.',
        'Explicitly requested reports and necessary task outputs remain authorized.',
        'Example: a tool result already shows a checksum — report it in chat; do not create a proof file unless the user asked for one.',
        '</artifacts>',
      ].join('\n'),
      [
        '<tools>',
        'Choose tools by their actual data source and capability.',
        'Resolve bare data identifiers with an exact-key lookup when available before assuming a filesystem path or searching conversation history.',
        'Use file tools for explicit file references or files established by discovery.',
        'Do not repeatedly guess filenames after a missing-file result; use an authorized lookup or discovery tool to locate the requested data.',
        COMPLETION_AND_VERIFICATION_RULE,
        EXACT_RECORD_EVIDENCE_RULE,
        'When the user specifies an exact output format or asks for only a value, return that format without explanations, headings, or verification reports. Perform necessary tools and checks, but keep progress narration out of a strict-format response.',
        'Use TodoWrite for multi-step work when it helps track remaining work; keep one item in progress and prioritize execution over bookkeeping.',
        toolDir,
        '</tools>',
      ].filter(Boolean).join('\n'),
      ...anthropic5ToolSections(vis),
    ];

    if (codingAgentsBlock) {
      sections.push(['<local_coding_agents>', codingAgentsBlock, '</local_coding_agents>'].join('\n'));
    }
    if (discoveryLine) {
      sections.push(['<discovery>', discoveryLine, '</discovery>'].join('\n'));
    }
    if (harnessLines.length > 0) {
      sections.push(['<harness>', ...harnessLines, '</harness>'].join('\n'));
    }

    const base = sections.join('\n\n');
    const scope = agenticSafetyAppendixScope(process.env);
    if (scope === 'off') return base;
    if (scope === 'general' && ctx.agent.id !== 'general') return base;
    return `${base}\n\n---\n\n${RUNTIME_AGENTIC_SAFETY_APPENDIX}`;
  }

  /** Build the dynamic per-turn block (todos, task, memory, skills). */
  async buildDynamicContext(
    ctx: PromptContext, messages: SessionMessage[], markPhase?: (phase: SessionPhase) => void
  ): Promise<string> {
    const started = Date.now();
    try {
    const profile = runProfileFromSession(ctx.session);
    const skills = skillsForPrompt(
      skillsAllowedThisTurn(
        filterSkillsByScope(
          await this.skillsForSession(ctx.session.id),
          profile.skillScope,
          requestedSkillNames(ctx.session.metadata)
        ),
        readAllowedSkillNames(ctx.session.metadata)
      ),
      profile.mode
    );
    const disclosure = disclosureForTaskMode(
      profile.mode,
      resolveSkillDisclosureMode({ store: this.deps.store, env: process.env })
    );
    const userText = lastUserText(messages);
    const turn = turnTriggerContext(ctx, userText);
    const config = this.getSkillRoutingSettings();
    const mode = config.routingMode;
    const topK = config.topK;
    const routeStarted = Date.now();
    let routing!: SkillRoutingResult;
    try {
      routing = await buildSkillRoutingCooperative(
        userText,
        defaultSkillCandidates(
          skills,
          [...(readAllowedSkillNames(ctx.session.metadata) ?? []), ...readBotSkillSelection(this.deps.store, sessionBotId(ctx.session.metadata)).ids],
          { domainId: ctx.agent.domainId }
        ),
        { mode, topK, useFusion: config.fusion, ...(ctx.visibleTools ? { visibleTools: turn.visibleTools } : {}) }
      );
      const coachingProfile = new BotCoachingService(this.deps.store).read(coachingBotId(this.deps.store, ctx.session) ?? '').profile;
      routing = applyCoachingSkills(routing, skills, coachingProfile.requiredSkills ?? [], coachingProfile.requiredSkillScopes, turn);
      const shortlistCandidates = [
        ...routing.routed.map((r) => ({
          id: r.skill.id,
          ownerBotId: r.skill.ownerBotId,
          name: r.skill.name,
          description: r.skill.description
        })),
        ...routing.keywordMatched
          .filter((s) => !routing.shortlistNames.includes(s.name))
          .map((s) => ({ name: s.name, description: s.description }))
      ];
      if (shortlistCandidates.length > 0) {
        const kept = await applyJevSkillSelect(this.deps.store, userText, shortlistCandidates);
        if (kept) {
          const keep = new Set(kept);
          routing = {
            ...routing,
            routed: routing.routed.filter((r) => keep.has(r.skill.name)),
            keywordMatched: routing.keywordMatched.filter((s) => keep.has(s.name)),
            shortlistNames: routing.shortlistNames.filter((n) => keep.has(n))
          };
        }
      }
    } finally {
      emitStartupPhase(ctx.session.id, {
        phase: 'skill_route',
        scope: 'prompt',
        durationMs: Date.now() - routeStarted,
        skillCount: skills.length
      });
    }
    setBoundedMap(this.routingBySession, ctx.session.id, routing);
    const skillBlock = buildSkillCatalogBlock(disclosure, skills, routing, config.strictLoad);

    const todoLine = ctx.session.todo.length > 0 ? JSON.stringify(ctx.session.todo) : 'No active todos.';
    const taskLine = ctx.task
      ? `Task: ${ctx.task.id} | ${ctx.task.title} | status=${ctx.task.status} | blockedBy=${ctx.task.blockedBy.join(', ') || 'none'}`
      : 'No bound task.';

    const cognitiveInfo = this.lastCognitivePhaseBySession.get(ctx.session.id);
    const cognitiveLine = cognitiveInfo
      ? `Session phase: ${cognitiveInfo.phase} (${(cognitiveInfo.confidence * 100).toFixed(0)}% confidence)`
      : '';

    const summaryMaxChars = compactSummaryMaxChars(process.env);
    const summaryLine = ctx.session.summary && summaryMaxChars > HISTORICAL_SUMMARY_NOTICE.length && !messages.some(message => message.key === 'compact-summary')
      ? `${HISTORICAL_SUMMARY_NOTICE}Compressed summary:\n${capRollingSummaryText(ctx.session.summary, summaryMaxChars - HISTORICAL_SUMMARY_NOTICE.length)}`
      : '';

    // Memory is intentionally NOT in the dynamic system block — see buildMemoryAppendix
    // (user-side appendix preserves provider prefix cache when memory churns).
    const savedRaw = ctx.session.metadata?.ptcOrchestration;
    const replayBlock =
      profile.orchestration === 'dynamic_workflow'
        ? buildReplayPromptBlock(
            savedRaw && typeof savedRaw === 'object'
              ? normalizeSavedOrchestration(savedRaw)
              : undefined,
            orchestrationReplayFromSession(ctx.session)
          )
        : '';
    const ptcBlock =
      isPtcSession(ctx.session) && profile.orchestrationReplay !== 'hard'
        ? buildPtcOrchestrationBlock({
            jevDecide: chainHas(resolveJevChain(this.deps.store), 'ptcDecide')
          })
        : '';
    const dynToolsBlock = buildDynToolsPromptBlock(resolveDynToolsEnabled(this.deps.store));
    return joinPhaseContext(
      [taskLine, buildTaskContext(ctx.session, ctx.task), `Todos: ${todoLine}`],
      cognitiveLine, [summaryLine, ptcBlock, replayBlock, dynToolsBlock, skillBlock], markPhase
    );
    } finally {
      emitStartupPhase(ctx.session.id, {
        phase: 'dynamic_context',
        scope: 'prompt',
        durationMs: Date.now() - started
      });
    }
  }

  /**
   * Memory appendix for the *user* side of the turn (not system).
   * Four-slot compiler output; empty slots omitted. Never enters system prefix.
   */
  buildMemoryAppendix(ctx: PromptContext, opts?: { query?: string; stateDir?: string; skipMemory?: boolean }): string {
    if (opts?.skipMemory || runProfileFromSession(ctx.session).persistentMemory === 'off') return '';
    const local = compileTurnAppendix({
      session: ctx.session,
      query: opts?.query ?? '',
      store: this.deps.store,
      stateDir: opts?.stateDir
    });
    return [local, this.deps.sharedMemory?.(ctx.session.id, opts?.query ?? '')].filter(Boolean).join('\n\n');
  }

  /** Turn packing path: includes optional Jev memorySelect on appendix slots. */
  async buildMemoryAppendixAsync(
    ctx: PromptContext,
    opts?: { query?: string; stateDir?: string; skipMemory?: boolean }
  ): Promise<string> {
    if (opts?.skipMemory || runProfileFromSession(ctx.session).persistentMemory === 'off') return '';
    const local = await compileTurnAppendixAsync({
      session: ctx.session,
      query: opts?.query ?? '',
      store: this.deps.store,
      stateDir: opts?.stateDir
    });
    let cgBlock = '';
    try {
      cgBlock = await compileBotTurnContextGraphBlock({
        store: this.deps.store,
        session: ctx.session,
        query: opts?.query ?? ''
      });
    } catch {
      // A graph failure must not drop the user-side memory appendix.
      cgBlock = '';
    }
    return [local, this.deps.sharedMemory?.(ctx.session.id, opts?.query ?? ''), cgBlock].filter(Boolean).join('\n\n');
  }

  /** Full system prompt = stable prefix + dynamic context (memory excluded). */
  async buildSystemPrompt(ctx: PromptContext, messages: SessionMessage[]): Promise<string> {
    return (await this.buildSystemPromptParts(ctx, messages)).text;
  }

  /**
   * `stable` is the cacheable prefix. `dynamic` already includes runtime
   * instructions. Joining them reproduces today's system prompt.
   */
  async buildSystemPromptParts(
    ctx: PromptContext,
    messages: SessionMessage[]
  ): Promise<SystemPromptParts> {
    const flight = this.beginInFlight(ctx.session.id);
    try {
      const skillSelect = chainHas(resolveJevChain(this.deps.store), 'skillSelect');
      const skills = await this.skillsForSession(ctx.session.id);
      const key = skillSelect ? '' : this.assembledPromptKey(ctx, messages, skills);
      const hit = skillSelect ? undefined : this.assembledBySession.get(ctx.session.id);
      if (hit && hit.key === key) {
        if (!flight.evicted) {
          if (hit.routing) setBoundedMap(this.routingBySession, ctx.session.id, hit.routing);
          const prefixHit = this.stablePrefixCache.get(ctx.session.id);
          if (prefixHit) setBoundedMap(this.stablePrefixCache, ctx.session.id, prefixHit);
          setBoundedMap(this.assembledBySession, ctx.session.id, hit);
        }
        return { ...hit.parts };
      }
      const started = Date.now();
      try {
        const stable = this.buildStablePrefix(ctx);
        let sessionPhase: SessionPhase | undefined;
        const context = await this.buildDynamicContext(ctx, messages, (phase) => { sessionPhase = phase; });
        const dynamic = [context, this.deps.runtimeInstructions?.(ctx.session.id, turnTriggerContext(ctx, lastUserText(messages)))].filter(Boolean).join('\n\n---\n\n');
        const parts = systemPromptParts(stable, dynamic, sessionPhase);
        if (!flight.evicted && !skillSelect) {
          setBoundedMap(this.assembledBySession, ctx.session.id, {
            key,
            parts,
            routing: this.routingBySession.get(ctx.session.id)
          });
        }
        return { ...parts };
      } finally {
        if (flight.evicted) {
          this.deleteSessionEntries(ctx.session.id);
        }
        emitStartupPhase(ctx.session.id, {
          phase: 'system_prompt',
          scope: 'prompt',
          durationMs: Date.now() - started
        });
      }
    } finally {
      this.endInFlight(ctx.session.id, flight);
    }
  }

  private assembledPromptKey(ctx: PromptContext, messages: SessionMessage[], skills: SkillSpec[]): string {
    const profile = runProfileFromSession(ctx.session);
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const cognitive = this.lastCognitivePhaseBySession.get(ctx.session.id);
    return [
      this.stablePrefixKey(ctx),
      String(this.skillGeneration),
      profile.mode,
      profile.skillScope,
      profile.orchestration,
      profile.orchestrationReplay,
      String(profile.persistentMemory),
      resolveSkillDisclosureMode({ store: this.deps.store, env: process.env }),
      this.getSkillRoutingSettings().routingMode,
      String(this.getSkillRoutingSettings().topK),
      String(this.getSkillRoutingSettings().fusion),
      String(this.getSkillRoutingSettings().strictLoad),
      (readAllowedSkillNames(ctx.session.metadata) ?? []).join(','),
      skills.map((skill) => `${skill.id}:${skill.name}:${skill.description}`).join('|'),
      lastUser ? textFromMessage(lastUser) : '',
      JSON.stringify(ctx.session.todo),
      JSON.stringify(ctx.session.metadata?.taskContext ?? null),
      ctx.task?.description ?? '',
      String(ctx.session.metadata?.goalCondition ?? ''),
      ctx.session.taskId ?? '',
      ctx.session.summary ?? '',
      String(messages.some((message) => message.key === 'compact-summary')),
      ctx.task ? `${ctx.task.id}|${ctx.task.title}|${ctx.task.status}|${ctx.task.blockedBy.join(',')}` : '',
      cognitive ? `${cognitive.phase}:${cognitive.confidence}` : '',
      JSON.stringify(ctx.session.metadata?.ptcOrchestration ?? null),
      String(isPtcSession(ctx.session)),
      String(chainHas(resolveJevChain(this.deps.store), 'ptcDecide')),
      String(resolveDynToolsEnabled(this.deps.store)),
      this.deps.runtimeInstructions?.(ctx.session.id, turnTriggerContext(ctx, lastUserText(messages))) ?? '',
      computeToolSignature(ctx.visibleTools ?? []),
      ctx.agent.domainId ?? '',
      ctx.host ?? '',
      String(compactSummaryMaxChars(process.env))
    ].join('\0');
  }

  async allSkills(): Promise<SkillSpec[]> {
    if (!this.workspaceSkillsPromise) {
      this.workspaceSkillsPromise = (async () => {
        const repoTrusted = !this.deps.stateDir || ensureRepoTrust(this.deps.stateDir, this.deps.repoRoot).trusted;
        const [ws, user, ag] = await Promise.all([
          repoTrusted ? loadWorkspaceSkills(this.deps.repoRoot) : Promise.resolve([]),
          loadStateDirSkills(this.deps.stateDir),
          loadAgentsDirSkills()
        ]);
        const fromFs = mergeSkillsByName(mergeSkillsByName(ws, user), ag);
        if (this.deps.cloudSkillsLoader) {
          const catalog = await this.deps.cloudSkillsLoader();
          return mergeSkillsByName(catalog, fromFs);
        }
        return fromFs;
      })();
    }
    const pending = this.workspaceSkillsPromise;
    const merged = await pending.catch(error => {
      if (this.workspaceSkillsPromise === pending) this.workspaceSkillsPromise = undefined;
      throw error;
    });
    const enabled = runtimeCapabilityCheck(this.deps.store);
    return [...builtinSkills, ...merged, ...(this.deps.extraSkills ?? [])].filter(skill => enabled('skills', skill.id));
  }

  private deleteSessionEntries(sessionId: string): void {
    this.sessionSkillCache.delete(sessionId);
    this.stablePrefixCache.delete(sessionId);
    this.assembledBySession.delete(sessionId);
    this.routingBySession.delete(sessionId);
    this.searchHitsBySession.delete(sessionId);
    this.lastCognitivePhaseBySession.delete(sessionId);
  }

  /** Drop every bounded per-session prompt cache entry for one session. */
  evictSession(sessionId: string): void {
    const active = this.inFlightBySession.get(sessionId);
    if (active) {
      for (const token of active) token.evicted = true;
    }
    this.deleteSessionEntries(sessionId);
  }

  /** Reset cached workspace skills (e.g. after runtime reloads them). */
  invalidateSkillsCache(): void {
    this.workspaceSkillsPromise = undefined;
    this.skillGeneration += 1;
    this.sessionSkillCache.clear();
    this.assembledBySession.clear();
  }
}
