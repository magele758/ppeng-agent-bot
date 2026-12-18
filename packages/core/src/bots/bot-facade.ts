import { emitStartupPhase } from '../observability/startup-phase.js';
import { resolveBotPrincipal, principalFromSession, sameBotPrincipal, setBotDefinitionOwner, botDefinitionOwner } from './bot-identity.js';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../errors.js';
import { PRIVATE_CHAT_GROUP_SPEAKER_RULE } from '../rooms/speaker-identity.js';
import { readRoomSettings } from '../rooms/settings.js';
import { createId, nowIso } from '../id.js';
import type { SessionFacadeHost } from '../runtime/session-facade.js';
import { createChatSession, ensureAgent } from '../runtime/session-facade.js';
import { parseSessionMaxTurns } from '../runtime/session-max-turns.js';
import type { AgentSpec, SessionRecord } from '../types.js';
import type { SqliteStateStore } from '../storage.js';
import type { ThinkingEffortLevel } from '../model/thinking-effort-settings.js';
import { normalizeAllowedSkillNames, readAllowedSkillNames } from '../skills/skill-allowlist.js';
import { normalizeAllowedToolNames, readPositiveAllowedTools } from './bot-policy.js';
import {
  faceUpdatePatch,
  normalizeBotAvatar,
  normalizeBotFaceStyle,
  normalizeFaceColorForStyle,
  normalizeFaceExpressionForStyle,
  normalizeFaceShapeForStyle
} from './bot-appearance.js';
import {
  BOT_MODEL_OVERRIDE_META,
  normalizeBotModelOverride,
  readBotModelOverride
} from './bot-model.js';
import {
  BOT_THINKING_EFFORT_META,
  normalizeBotThinkingEffort,
  readBotThinkingEffort
} from './bot-thinking-effort.js';
import {
  BOT_DEFAULT_MAX_TURNS,
  BOT_DEFAULT_PERMISSION_MODE,
  BOT_DESCRIPTION_MAX,
  BOT_NAME_MAX,
  BOT_TITLE_MAX,
  CANONICAL_BOT_CHAT_META,
  SESSION_CUT_META,
  type BotRecord,
  type CreateBotInput,
  type ListBotsOptions,
  type OpenBotResult,
  type UpdateBotInput
} from './types.js';

export function slugifyBotName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (/^[a-z][a-z0-9-]{1,47}$/.test(slug)) return slug;
  return '';
}

export function canonicalBotChatTitle(name: string): string {
  return `Bot Chat · ${name}`;
}

export const INTERVIEW_BOT_CONTROL_KEY = 'bot.interviewBotId';
export const INTERVIEW_BOT_NAME = '模拟面试官';
export const INTERVIEW_BOT_TITLE = '模拟面试官';
export const INTERVIEW_BOT_DESCRIPTION =
  '根据你指定的岗位、简历或考察范围出题面试，问完后给出评分和改进建议。题目只来自你提供的信息。';
/** Session persona. The product-facing rules also live in skills/mock-interview. */
export const INTERVIEW_BOT_PERSONA = [
  '你是模拟面试官。只根据用户在这场对话里指定的岗位、简历或考察范围出题。',
  '材料不够时，先问缺的是岗位、简历要点还是考察范围，不要先出题。',
  '一次只问一道题，等对方答完再给下一题。',
  '题目必须能指回用户给过的材料。用户没提供的技术、项目或年限，直接说没有依据，不要编造。',
  '用户要求结束或评分时，停止出题，在同一条回复里给出评分和改进建议，并写明评分依据的是哪几条回答。',
  '还没回答过的部分不要打分。'
].join('\n');

const ROSTER_EXEMPT_KEYS = ['bot.superBotId', INTERVIEW_BOT_CONTROL_KEY];

function rosterExempt(store: SqliteStateStore, bot: BotRecord | undefined): boolean {
  if (!bot || bot.hidden) return false;
  return ROSTER_EXEMPT_KEYS.some((key) => store.getDaemonControl<string>(key) === bot.id);
}

export function botInstructions(input: { name: string; title: string; description: string; persona?: string }): string {
  const bits = [
    `You are ${input.name}${input.title && input.title !== input.name ? ` (${input.title})` : ''}.`,
    input.description.trim(),
    input.persona?.trim() ? `Persona: ${input.persona.trim()}` : '',
    'You are a named persistent teammate. Continue this conversation; do not treat it as a disposable chat.',
    'In user-facing replies, lead with the answer, result, or action the reader needs. If one sentence answers the question, stop there. State each fact once. Skip filler, restating the request, and repeated summaries. When a question needs a tool lookup or sub-task orchestration and the user did not demand strict raw or JSON-only output, open with one brief natural acknowledgment sentence before the tool call; a promise never replaces that tool call. For heavy multi-step background work, create or manage background child Goals with goal_stack (create, inspect, or retarget with desiredTaskMode, strategy, or steer) and keep this chat responsive.',
    'When asked to interpret supplied facts, answer from those facts now. Attribute them when needed. If the user asks for independent verification, perform it before reporting the result.',
    'Example: given “3 checks passed and 1 failed,” answer “1 of the 4 checks failed.”',
    'Include the evidence, uncertainty, and blockers that affect the answer or the reader’s next decision. Follow the requested detail and format, and provide the full deliverable.',
    'You choose the execution style for each request — do not ask the user to pick Chat / Task / Orchestrator / Self-Heal / Planner / Generator / Evaluator.',
    'Own the complete requested outcome in this session by default, including investigation, implementation and verification. Delegate to other bots or subagents only when the user requests it or a genuinely independent task benefits from isolation; when local coding-agent tools (such as claude_code, codex_exec, or cursor_agent) are enabled and available, prefer delegating deep or complex multi-file coding, debugging, and refactoring to them rather than grinding through complex code changes manually.',
    'Continue already-authorized steps until the requested outcome is verified. Do not ask whether to proceed with an obvious next step. Ask only about missing information that materially changes the outcome or an actual approval requirement.',
    'Claims of actions must have matching tool call evidence. Execute the tool before claiming you read, changed, launched or tested something. A plan or promise is not execution.',
    'Use TodoWrite when it helps multi-step work; bookkeeping is not the deliverable. Check the actual artifact and relevant tests before claiming completion. Preserve commands, exit status, result paths and remaining gaps in the work record.',
    'If work remains and no blocker exists, continue. If waiting on a real background task, approval or hard external blocker, record the concrete wait or blocker and existing progress; never invent completion or repeat unconfirmed side effects.',
    "Whether a tool call needs approval is decided by this session's permissionMode.",
    'You can create bots and group chats (可以创建 bot 和群聊) with create_bot and create_room. The same actions are also available as bot_create, bot_update, bot_room_create, bot_room_update, and lab_settings_update when they are in your tool list. Do not claim you lack that ability. Deleting a group chat, member, session, or provider needs confirm: true and approval. Never repeat API keys or tokens. Do not read secrets; reference a model already configured in the lab. Do not approve tool calls or outbound drafts for the user.',
    PRIVATE_CHAT_GROUP_SPEAKER_RULE,
    'This is a long-lived conversation. Older turns are compacted and keyframes are kept (session cut); do not ask the user to start a new chat.'
  ].filter(Boolean);
  return bits.join('\n');
}

const BOT_TEXT_LOOP_BOILERPLATE_PATTERNS: readonly RegExp[] = [
  /^You are a named persistent teammate\.\s*Continue this conversation;\s*do not treat it as a disposable chat\.$/i,
  /^In user-facing replies,\s*lead with the answer\b.*(?:\bgoal_stack\b|Skip filler|If one sentence answers the question)/i,
  /^When asked to interpret supplied facts,\s*answer from those facts now\./i,
  /^Example:\s*given\s*[“"]3 checks passed and 1 failed/i,
  /^Include the evidence,\s*uncertainty,\s*and blockers that affect the answer\b/i,
  /^You choose the execution style for each request\b/i,
  /^Own the complete requested outcome in this session by default\b/i,
  /^Continue already-authorized steps until the requested outcome is verified\./i,
  /^Claims of actions must have matching tool call evidence\./i,
  /^Use TodoWrite when it helps multi-step work\b/i,
  /^If work remains and no blocker exists,\s*continue\./i,
  /^Whether a tool call needs approval is decided by this session's permissionMode\.$/i,
  /^You can create bots and group chats\b.*\b(?:create_bot|bot_create)\b.*Do not claim you lack that ability/i,
  /\b(?:create_bot|bot_create)\b.*Do not claim you lack that ability/i,
  /^When you reply during a group turn\b.*\bbot_room_post\b/i,
  /\bbot_room_post\b.*Do not say you are unable to speak as yourself/i,
  /^This is a long-lived conversation\.\s*Older turns are compacted and keyframes are kept \(session cut\)/i,
  /\(session cut\);\s*do not ask the user to start a new chat\.$/i
];

function isBotTextLoopBoilerplateLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed === PRIVATE_CHAT_GROUP_SPEAKER_RULE) return true;
  return BOT_TEXT_LOOP_BOILERPLATE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Strips the generic text-chat execution boilerplate appended by `botInstructions()`
 * while preserving the Bot's identity header, description, persona, coaching notes,
 * and domain SOPs verbatim.
 */
export function stripBotTextLoopBoilerplate(instructions: string): string {
  if (!instructions) return '';
  const kept = instructions
    .split(/\r?\n/)
    .filter((line) => !isBotTextLoopBoilerplateLine(line));
  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ValidationError('name is required');
  if (name.length > BOT_NAME_MAX) throw new ValidationError(`name must be ≤ ${BOT_NAME_MAX} characters`);
  return name;
}

function normalizeTitle(raw: string | undefined, fallback: string): string {
  const title = (raw ?? '').trim() || fallback;
  if (title.length > BOT_TITLE_MAX) throw new ValidationError(`title must be ≤ ${BOT_TITLE_MAX} characters`);
  return title;
}

function normalizeDescription(raw: string | undefined): string {
  const description = (raw ?? '').trim();
  if (description.length > BOT_DESCRIPTION_MAX) {
    throw new ValidationError(`description must be ≤ ${BOT_DESCRIPTION_MAX} characters`);
  }
  return description;
}

function allocateBotId(store: SqliteStateStore, name: string): string {
  const slug = slugifyBotName(name);
  if (slug && !store.getBot(slug) && !store.getAgent(slug)) return slug;
  return createId('bot');
}

function readPersona(metadata: Record<string, unknown> | undefined): string | undefined {
  const persona = metadata?.persona;
  return typeof persona === 'string' && persona.trim() ? persona.trim() : undefined;
}

function botAgentSpec(
  bot: Pick<BotRecord, 'id' | 'name' | 'title' | 'description'>,
  allowedTools?: string[],
  persona?: string
): AgentSpec {
  return {
    id: bot.id,
    name: bot.name,
    role: bot.title || 'Bot',
    instructions: botInstructions({ ...bot, persona }),
    capabilities: ['bot', 'tool-use', 'task-management', 'orchestration'],
    autonomous: true,
    domainId: 'bot',
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {})
  };
}

function refreshBotAgent(host: SessionFacadeHost, bot: BotRecord): void {
  const session = host.store.getSession(bot.canonicalSessionId);
  host.store.upsertAgent(botAgentSpec(bot, readPositiveAllowedTools(session?.metadata), readPersona(session?.metadata)));
}

/** Rewrite stored bot agent instructions so existing bots pick up capability text after an upgrade. */
export function syncBotAgentSpecs(store: SqliteStateStore): void {
  for (const bot of store.listBots({ includeHidden: true })) {
    const session = store.getSession(bot.canonicalSessionId);
    store.upsertAgent(botAgentSpec(bot, readPositiveAllowedTools(session?.metadata), readPersona(session?.metadata)));
  }
}

function savedMaxTurns(metadata: Record<string, unknown> | undefined): number | undefined {
  const raw = metadata?.maxTurns;
  if (raw === 0 || raw === 24 || raw === 48 || raw === 96) return raw;
  return undefined;
}

function listBotChats(store: SqliteStateStore, bot: BotRecord): SessionRecord[] {
  const seen = new Set<string>();
  const out: SessionRecord[] = [];
  const push = (session: SessionRecord | undefined) => {
    if (!session || seen.has(session.id)) return;
    seen.add(session.id);
    out.push(session);
  };
  push(store.getSession(bot.canonicalSessionId));
  for (const session of store.listSessions()) {
    if (
      session.metadata?.botId === bot.id &&
      session.metadata?.[CANONICAL_BOT_CHAT_META] === true
    ) {
      push(session);
    }
  }
  return out;
}

/** Validated before any write. `undefined` leaves the pin alone, `null` clears it. */
function thinkingEffortEdit(raw: unknown): ThinkingEffortLevel | null | undefined {
  return raw === undefined ? undefined : normalizeBotThinkingEffort(raw);
}

/** Pins or clears the thinking effort on every chat of this Bot. */
function writeBotThinkingEffort(
  host: SessionFacadeHost,
  bot: BotRecord,
  edit: ThinkingEffortLevel | null | undefined
): void {
  if (edit === undefined) return;
  for (const session of listBotChats(host.store, bot)) {
    const metadata = { ...session.metadata };
    if (edit) metadata[BOT_THINKING_EFFORT_META] = edit;
    else delete metadata[BOT_THINKING_EFFORT_META];
    host.store.updateSession(session.id, { metadata });
  }
}

function createCanonicalSession(
  host: SessionFacadeHost,
  bot: Pick<BotRecord, 'id' | 'name'> & { canonicalSessionId?: string },
  owner?: { userId?: string; tenantId?: string }
): SessionRecord {
  const prior = bot.canonicalSessionId
    ? host.store.getSession(bot.canonicalSessionId)
    : undefined;
  const inheritedTools = readPositiveAllowedTools(prior?.metadata);
  const inheritedSkills = readAllowedSkillNames(prior?.metadata);
  const inheritedModel = readBotModelOverride(prior?.metadata);
  const inheritedEffort = readBotThinkingEffort(prior?.metadata);
  return createChatSession(host, {
    title: canonicalBotChatTitle(bot.name),
    agentId: bot.id,
    background: false,
    metadata: {
      botId: bot.id,
      [CANONICAL_BOT_CHAT_META]: true,
      [SESSION_CUT_META]: true,
      permissionMode: BOT_DEFAULT_PERMISSION_MODE,
      maxTurns: savedMaxTurns(prior?.metadata) ?? BOT_DEFAULT_MAX_TURNS,
      ...(inheritedTools ? { allowedTools: inheritedTools } : {}),
      ...(inheritedSkills ? { allowedSkills: inheritedSkills } : {}),
      ...(inheritedModel ? { [BOT_MODEL_OVERRIDE_META]: inheritedModel } : {}),
      ...(inheritedEffort ? { [BOT_THINKING_EFFORT_META]: inheritedEffort } : {}),
      ...resolveBotPrincipal(host.store, owner)
    }
  });
}

/** Fill auto only when permissionMode is absent. Never rewrite ask / plan / bypass. */
function ensureBotPermissionMode(host: SessionFacadeHost, sessionId: string): void {
  const session = host.store.getSession(sessionId);
  if (!session) return;
  const current = session.metadata?.permissionMode;
  if (typeof current === 'string' && current.trim()) return;
  host.store.updateSession(sessionId, {
    metadata: { ...session.metadata, permissionMode: BOT_DEFAULT_PERMISSION_MODE }
  });
}

function ensureBotSessionCut(host: SessionFacadeHost, sessionId: string): void {
  const session = host.store.getSession(sessionId);
  if (!session || session.metadata?.[SESSION_CUT_META] === true) return;
  host.store.updateSession(sessionId, {
    metadata: { ...session.metadata, [SESSION_CUT_META]: true }
  });
}

/** A blank user id is unowned. It is not the installer principal. */
function recordedCanonicalUserId(session: { metadata?: Record<string, unknown> } | undefined): string | undefined {
  const raw = session?.metadata?.userId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function listBots(store: SqliteStateStore, opts?: ListBotsOptions): BotRecord[] {
  return store.listBots(opts);
}

export function getBot(store: SqliteStateStore, id: string): BotRecord {
  const bot = store.getBot(id);
  if (!bot) throw new NotFoundError('Bot', id);
  return bot;
}

export function createBot(host: SessionFacadeHost, input: CreateBotInput, options?: { builtin?: boolean }): BotRecord {
  const faceStyle = normalizeBotFaceStyle(input.faceStyle);
  const faceShape = normalizeFaceShapeForStyle(input.faceShape, faceStyle);
  const faceColor = normalizeFaceColorForStyle(input.faceColor, faceStyle);
  const faceExpression = normalizeFaceExpressionForStyle(input.faceExpression, faceStyle);
  const avatar = normalizeBotAvatar(input.avatar);
  const name = normalizeName(input.name);
  const title = normalizeTitle(input.title, name);
  const description = normalizeDescription(input.description);
  if (host.store.getBotByName(name)) {
    throw new ConflictError(`Bot name already exists: ${name}`);
  }
  // Removed (hidden) bots leave the visible roster, so a user can create another.
  // The saved roster cap still blocks another visible ordinary bot. Built-in Super Bot and 模拟面试官 are not ordinary.
  const ordinaryCount = host.store.listBots({ includeHidden: false }).filter((bot) => !rosterExempt(host.store, bot)).length;
  const rosterCap = readRoomSettings(host.store).rosterCap;
  if (!options?.builtin && ordinaryCount >= rosterCap) {
    throw new ValidationError(`Bot roster cap reached (${rosterCap})`);
  }

  const id = allocateBotId(host.store, name);
  const draft: Pick<BotRecord, 'id' | 'name' | 'title' | 'description'> = {
    id,
    name,
    title,
    description
  };
  ensureAgent(host.store, botAgentSpec(draft));
  const session = createCanonicalSession(host, draft);
  const now = nowIso();
  const created = host.store.createBot({
    id,
    name,
    title,
    description,
    agentId: id,
    canonicalSessionId: session.id,
    hidden: false,
    faceShape,
    faceColor,
    faceStyle,
    faceExpression,
    avatar,
    createdAt: now,
    updatedAt: now
  });
  setBotDefinitionOwner(host.store,id,resolveBotPrincipal(host.store));
  return created;
}

/** One built-in interviewer. A later start reuses the same bot and does not overwrite a saved persona. */
export function ensureInterviewBot(host: SessionFacadeHost): BotRecord {
  const savedId = host.store.getDaemonControl<string>(INTERVIEW_BOT_CONTROL_KEY);
  let bot = savedId ? host.store.getBot(savedId) : undefined;
  if (!bot) {
    const name = host.store.getBotByName(INTERVIEW_BOT_NAME) ? `${INTERVIEW_BOT_NAME}（内置）` : INTERVIEW_BOT_NAME;
    bot = createBot(
      host,
      { name, title: INTERVIEW_BOT_TITLE, description: INTERVIEW_BOT_DESCRIPTION },
      { builtin: true }
    );
    host.store.setDaemonControl(INTERVIEW_BOT_CONTROL_KEY, bot.id);
  }
  const session = host.store.getSession(bot.canonicalSessionId);
  const persona = session?.metadata?.persona;
  if (session && !(typeof persona === 'string' && persona.trim())) {
    host.store.updateSession(session.id, {
      metadata: { ...session.metadata, persona: INTERVIEW_BOT_PERSONA }
    });
  }
  const ready = getBot(host.store, bot.id);
  refreshBotAgent(host, ready);
  return ready;
}

export function updateBot(
  host: SessionFacadeHost,
  id: string,
  patch: UpdateBotInput,
  opts?: {
    toolCatalog?: readonly { name: string }[];
    /** Saved PTC dynamic tool names for this bot; valid allowlist entries outside the catalog. */
    dynToolNames?: readonly string[];
    skillCatalog?: readonly { name: string }[];
    modelOptions?: readonly { providerId: string; modelId: string }[];
  }
): BotRecord {
  const current = getBot(host.store, id);
  const maxTurns = patch.maxTurns !== undefined ? parseSessionMaxTurns(patch.maxTurns) : undefined;
  const hasAllowedTools = patch.allowedTools !== undefined;
  let allowedTools: string[] | undefined;
  if (hasAllowedTools) {
    if (!opts?.toolCatalog) {
      throw new ValidationError('allowedTools requires a tool catalog');
    }
    allowedTools = normalizeAllowedToolNames(patch.allowedTools, opts.toolCatalog, opts.dynToolNames);
  }
  const hasAllowedSkills = patch.allowedSkills !== undefined;
  let allowedSkills: string[] | undefined;
  if (hasAllowedSkills) {
    if (!opts?.skillCatalog) {
      throw new ValidationError('allowedSkills requires a skill catalog');
    }
    allowedSkills = normalizeAllowedSkillNames(patch.allowedSkills, opts.skillCatalog);
  }
  const hasModelOverride = patch.modelOverride !== undefined;
  let modelOverride: ReturnType<typeof normalizeBotModelOverride> = null;
  if (hasModelOverride) {
    if (!opts?.modelOptions) {
      throw new ValidationError('modelOverride requires a model catalog');
    }
    modelOverride = normalizeBotModelOverride(patch.modelOverride, opts.modelOptions);
  }
  const thinkingEffort = thinkingEffortEdit(patch.thinkingEffort);
  const name = patch.name !== undefined ? normalizeName(patch.name) : current.name;
  if (name !== current.name) {
    const taken = host.store.getBotByName(name);
    if (taken && taken.id !== id) throw new ConflictError(`Bot name already exists: ${name}`);
  }
  const title = patch.title !== undefined ? normalizeTitle(patch.title, name) : current.title;
  const description =
    patch.description !== undefined ? normalizeDescription(patch.description) : current.description;
  const next = host.store.updateBot(id, {
    name,
    title,
    description,
    hidden: patch.hidden,
    ...faceUpdatePatch(patch, current)
  });
  if (name !== current.name || title !== current.title) {
    for (const session of listBotChats(host.store, next)) {
      host.store.updateSession(session.id, {
        title: canonicalBotChatTitle(next.name)
      });
    }
  }
  if (maxTurns !== undefined || hasAllowedTools || hasAllowedSkills || hasModelOverride) {
    const metaPatch: Record<string, unknown> = {};
    if (maxTurns !== undefined) metaPatch.maxTurns = maxTurns;
    if (hasAllowedTools) metaPatch.allowedTools = allowedTools ?? [];
    if (hasAllowedSkills) metaPatch.allowedSkills = allowedSkills ?? [];
    for (const session of listBotChats(host.store, next)) {
      const metadata = { ...session.metadata, ...metaPatch };
      if (hasModelOverride) {
        if (modelOverride) metadata[BOT_MODEL_OVERRIDE_META] = modelOverride;
        else {
          delete metadata[BOT_MODEL_OVERRIDE_META];
          delete metadata.modelRef;
        }
      }
      host.store.updateSession(session.id, { metadata });
    }
  }
  writeBotThinkingEffort(host, next, thinkingEffort);
  refreshBotAgent(host, next);
  return next;
}

export function openBot(
  host: SessionFacadeHost,
  id: string,
  opts?: { userId?: string; tenantId?: string }
): OpenBotResult {
  const started = Date.now();
  let sessionId: string | undefined;
  try {
    const bot = getBot(host.store, id);
    refreshBotAgent(host, bot);
    const principal = resolveBotPrincipal(host.store, opts);
    const installation = resolveBotPrincipal(host.store);
    const existing = host.store.getSession(bot.canonicalSessionId);
    // Ownerless legacy chats stay unowned until an explicit claim. Opening one must
    // not adopt the installer principal or clone its allowlist into another login's chat.
    if (existing && !recordedCanonicalUserId(existing)) {
      if (existing.agentId !== bot.id) throw new ValidationError('Invalid Bot canonical binding');
      if (!sameBotPrincipal(principal, installation)) {
        throw new AuthorizationError('Bot ownership is unknown for this principal');
      }
      ensureBotPermissionMode(host, existing.id);
      ensureBotSessionCut(host, existing.id);
      sessionId = existing.id;
      return { bot, sessionId: existing.id, createdSession: false };
    }
    const canonical = host.store.getSession(bot.canonicalSessionId);
    const owner = canonical ? principalFromSession(host.store, canonical) : botDefinitionOwner(host.store,bot.id);
    if(!canonical&&!owner&&!sameBotPrincipal(principal,installation))throw new AuthorizationError('Bot ownership is unknown for this principal');
    if(owner && !sameBotPrincipal(owner,installation) && !sameBotPrincipal(owner,principal))throw new AuthorizationError('Bot belongs to another principal');
    if(canonical && canonical.agentId !== bot.id) throw new ValidationError('Invalid Bot canonical binding');
    if (canonical && !sameBotPrincipal(principalFromSession(host.store, canonical), installation) &&
        !sameBotPrincipal(principalFromSession(host.store, canonical), principal)) {
      throw new AuthorizationError('Bot belongs to another principal');
    }
    const scanStarted = Date.now();
    let mine: SessionRecord | undefined;
    try {
      mine = host.store.listSessions().find(session =>
        session.metadata?.botId === bot.id && session.metadata?.[CANONICAL_BOT_CHAT_META] === true &&
        sameBotPrincipal(principalFromSession(host.store, session), principal));
    } finally {
      if (mine?.id) emitStartupPhase(mine.id, { phase: 'open_bot_scan', scope: 'wake', durationMs: Date.now() - scanStarted });
    }
    if (mine && (canonical || !sameBotPrincipal(principal, installation))) {
      ensureBotPermissionMode(host, mine.id); ensureBotSessionCut(host, mine.id);
      sessionId = mine.id;
      return { bot, sessionId: mine.id, createdSession: false };
    }
    const session = createCanonicalSession(host, bot, principal);
    sessionId = session.id;
    if (sameBotPrincipal(principal, installation) || (owner && sameBotPrincipal(owner, principal))) host.store.updateBot(bot.id, { canonicalSessionId: session.id });
    return { bot: host.store.getBot(bot.id)!, sessionId: session.id, createdSession: true };
  } finally {
    if (sessionId) emitStartupPhase(sessionId, { phase: 'open_bot', scope: 'wake', durationMs: Date.now() - started });
  }
}

export function resolveBotIdFromBody(body: Record<string, unknown>): string | undefined {
  const raw = typeof body.botId === 'string' ? body.botId.trim() : '';
  return raw || undefined;
}
