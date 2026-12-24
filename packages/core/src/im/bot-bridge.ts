import { stampSessionWake } from '../approval/unattended-approval.js';
import { botDefinitionOwner, principalFromSession, resolveBotPrincipal, sameBotPrincipal } from '../bots/bot-identity.js';
import { botWorkControl } from '../bots/bot-work.js';
import { isSilenceToken } from '../bots/silence.js';
import { AuthorizationError, ConflictError, NotFoundError } from '../errors.js';
import { nowIso } from '../id.js';
import type { RawAgentRuntime } from '../runtime.js';
import { sealTaskRunModePatch } from '../runtime/run-profile.js';
import { fenceExternalContent } from '../safety/external-content.js';
import { addContextGraphNode, channelContextGraphId, compileGraphContext } from '../session/context-graph-client.js';
import { readContextGraphSettings } from '../session/context-graph-settings.js';
import { endedWithAnswer, parseRunOutcome } from '../session/run-outcome.js';
import type { SqliteStateStore } from '../storage.js';
import type { SessionRecord } from '../types.js';
import { getImEventBus, type ImBotStatusKind } from './event-bus.js';
import { CausalGuard, createImChannelService, type ImChannelService } from './service.js';
import type { ImCausalEnvelope, ImChannelRecord, ImEventRecord, ImParticipantRecord } from './types.js';

const HISTORY_LIMIT = 20;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_REPLY_CHARS = 12_000;
const MAX_GRAPH_CHARS = 2_000;
const DEFAULT_MAX_BOTS = 3;

export interface ImBotDescriptor {
  id: string;
  name: string;
  agentId?: string;
}

interface ImBotChannelSessionInput {
  principalId: string;
  bot: ImBotDescriptor;
  channelId: string;
  title: string;
  triggerEventId?: string;
  membershipEpoch?: number;
  causal?: ImCausalEnvelope;
}

export interface ImBotDispatchHost {
  store: SqliteStateStore;
  listBots(principalId: string): ImBotDescriptor[];
  createBotChannelSession(input: ImBotChannelSessionInput): SessionRecord;
  addUserMessage(sessionId: string, text: string): unknown;
  runSession(sessionId: string): Promise<SessionRecord>;
  readLastAssistantReply(sessionId: string): string;
  isBotBlocked?(principalId: string, botId: string): boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ImBotDispatchOutcome {
  botId: string;
  status: Exclude<ImBotStatusKind, 'thinking'>;
  reason?: string;
  replyEventId?: string;
  reply?: ImEventRecord;
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionAliases(bots: readonly ImBotDescriptor[]): Map<string, ImBotDescriptor> {
  const aliases = new Map<string, ImBotDescriptor>();
  const ambiguous = new Set<string>();
  for (const bot of bots) {
    const name = bot.name.trim().toLowerCase();
    if (!name) continue;
    const previous = aliases.get(name);
    if (previous && previous.id !== bot.id) ambiguous.add(name);
    aliases.set(name, bot);
  }
  for (const name of ambiguous) aliases.delete(name);
  for (const bot of bots) aliases.set(bot.id.toLowerCase(), bot);
  return aliases;
}

/** Match complete, case-insensitive aliases and preserve their first occurrence order. */
export function parseImBotMentions(body: string, availableBots: readonly ImBotDescriptor[]): ImBotDescriptor[] {
  const aliases = mentionAliases(availableBots);
  if (aliases.size === 0) return [];
  const alternatives = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapePattern).join('|');
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_.@-])@(${alternatives})(?![\\p{L}\\p{M}\\p{N}_-]|\\.[\\p{L}\\p{M}\\p{N}_-])`, 'giu');
  const bots = new Map<string, ImBotDescriptor>();
  for (const match of body.matchAll(pattern)) {
    const bot = aliases.get(match[1]!.toLowerCase());
    if (bot) bots.set(bot.id, bot);
  }
  return [...bots.values()];
}

function explicitMentions(event: ImEventRecord, bots: readonly ImBotDescriptor[]): ImBotDescriptor[] {
  const text = parseImBotMentions(event.body, bots);
  const raw = event.structuredData.mentions;
  if (!Array.isArray(raw) || raw.length === 0) return text;
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const ids = new Set([...text.map((bot) => bot.id), ...raw.filter((id): id is string => typeof id === 'string')]);
  return [...ids].flatMap((id) => byId.get(id) ?? []);
}

function hasMention(body: string): boolean {
  return /(?<![\p{L}\p{M}\p{N}_.@-])@[\p{L}\p{M}\p{N}_-]/u.test(body);
}

function isTrigger(event: ImEventRecord): boolean {
  return event.kind === 'text'
    && event.senderKind === 'human'
    && event.visibility === 'public'
    && event.provenance.authority === 'human_direct'
    && !event.provenance.mustFenceAsData
    && Boolean(event.body.trim());
}

function isDirect(channel: ImChannelRecord): boolean {
  return channel.kind === 'dm' || channel.kind === 'bot_link';
}

function canReply(participant: ImParticipantRecord, explicit: boolean): boolean {
  return participant.active
    && participant.participantKind === 'bot'
    && participant.role !== 'observer'
    && (participant.mutePolicy === 'all' || (explicit && participant.mutePolicy === 'mentions_only'));
}

function replyCausal(trigger: ImEventRecord): ImCausalEnvelope {
  const parent = trigger.causal;
  return {
    ...parent,
    hopCount: parent.hopCount + 1,
    // The current actor must not be in the stack. IM validates that it has not already acted.
    activeCallStack: [...parent.activeCallStack, trigger.senderId]
  };
}

function causalTargetAllowed(event: ImEventRecord, botId: string): boolean {
  if (event.causal.hopCount < 0) return false;
  const guard = new CausalGuard(event.channelId);
  return guard.check({ causal: replyCausal(event), senderId: botId }).accepted;
}

interface ResolveTargetsInput {
  channel: ImChannelRecord;
  event: ImEventRecord;
  participants: readonly ImParticipantRecord[];
  availableBots: readonly ImBotDescriptor[];
}

function targetsFromMentions({ channel, event, participants, availableBots }: ResolveTargetsInput): ImBotDescriptor[] {
  const explicit = explicitMentions(event, availableBots);
  const byId = new Map(participants.map((member) => [member.participantId, member]));
  const sender = byId.get(event.senderId);
  if (explicit.length > 0) return explicit.filter(({ id }) => {
    const member = byId.get(id);
    if (member) return canReply(member, true);
    // A channel manager may introduce an authorized catalog Bot on an explicit mention.
    // A revoked member still has a roster record and cannot be re-enrolled by this path.
    return sender !== undefined && canEnrollBot(sender);
  });
  if (!isDirect(channel) || hasMention(event.body) || hasStructuredMentions(event)) return [];
  const subscribed = new Set(participants.filter((member) => canReply(member, false)).map((member) => member.participantId));
  return availableBots.filter(({ id }) => subscribed.has(id));
}

function hasStructuredMentions(event: ImEventRecord): boolean {
  const mentions = event.structuredData.mentions;
  return Array.isArray(mentions) && mentions.length > 0;
}

export function resolveTargetBotsForImEvent(input: ResolveTargetsInput): ImBotDescriptor[] {
  const { channel, event } = input;
  if (event.channelId !== channel.id || channel.topicStatus === 'archived' || !isTrigger(event)) return [];
  return targetsFromMentions(input).filter((bot) => causalTargetAllowed(event, bot.id));
}

function readPublicEvent(service: ImChannelService, channelId: string, eventId: string, viewerId: string): ImEventRecord | undefined {
  const row = service.db.prepare(
    "SELECT seq FROM im_events WHERE id=? AND channel_id=? AND visibility='public'"
  ).get(eventId, channelId) as { seq: number } | undefined;
  if (!row) return undefined;
  return service.listEvents(viewerId, channelId, { afterSeq: row.seq - 1, limit: 1 })[0];
}

function publicHistory(service: ImChannelService, trigger: ImEventRecord, botId: string): string {
  service.getChannel(botId, trigger.channelId);
  const rows = service.db.prepare(
    `SELECT seq, sender_id, sender_kind, substr(body, 1, 700) AS body
       FROM im_events WHERE channel_id=? AND seq<? AND visibility='public' ORDER BY seq DESC LIMIT ?`
  ).all(trigger.channelId, trigger.seq, HISTORY_LIMIT) as Array<{ seq: number; sender_id: string; sender_kind: string; body: string }>;
  return rows.reverse()
    .map((event) => `[${event.seq}] ${event.sender_id} (${event.sender_kind}): ${event.body}`)
    .join('\n').slice(-8_000);
}

function transcriptLine(event: ImEventRecord): string {
  return `[${event.seq}] ${event.senderId} (${event.provenance.authority}): ${event.body.slice(0, 700)}`;
}

function channelMemoryText(service: ImChannelService, channel: ImChannelRecord, botId: string): string {
  return service.listVisibleMemories(botId, botId, channel.id)
    .filter((memory) => memory.scopeKind === 'channel' || memory.scopeKind === 'thread')
    .filter((memory) => memory.principalId === '*' && memory.scopeId === channel.id)
    .filter((memory) => !memory.sourceChannelId || memory.sourceChannelId === channel.id)
    .map((memory) => `- ${memory.key.slice(0, 120)}: ${memory.value.slice(0, 300)}`)
    .join('\n').slice(0, 2_000);
}

function publicPrompt(service: ImChannelService, channel: ImChannelRecord, trigger: ImEventRecord, botId: string, hotContext?: string): string {
  const accepted = channel.acceptedEventId
    ? readPublicEvent(service, channel.id, channel.acceptedEventId, botId)
    : undefined;
  const memory = channelMemoryText(service, channel, botId);
  const history = publicHistory(service, trigger, botId);
  const context = [
    `Channel title: ${channel.title.slice(0, 300)}`,
    accepted ? `Accepted answer: ${transcriptLine(accepted)}` : '',
    memory ? `Shared memory:\n${memory}` : '',
    history ? `Recent public events:\n${history}` : '',
    hotContext ? `Context Graph:\n${hotContext.slice(0, MAX_GRAPH_CHARS)}` : ''
  ].filter(Boolean).join('\n\n');
  return [
    'Answer the current IM message. Write a reply suitable for everyone in this channel.',
    fenceExternalContent({ source: 'im', label: 'channel context', body: context }),
    fenceExternalContent({ source: 'im', label: 'current message', body: trigger.body.slice(0, MAX_MESSAGE_CHARS) })
  ].join('\n\n');
}

async function readChannelGraph(host: ImBotDispatchHost, trigger: ImEventRecord): Promise<string | undefined> {
  const settings = readContextGraphSettings(host.store);
  if (!settings.enabled || !settings.botTurnRecall) return undefined;
  const outcome = await compileGraphContext({
    graphId: channelContextGraphId(trigger.channelId),
    focusQuery: trigger.body.slice(0, MAX_MESSAGE_CHARS),
    activeScope: 'channel',
    viewerScopes: [`channel:${trigger.channelId}`],
    maxOutputChars: settings.turnRecallMaxChars,
    timeoutMs: settings.timeoutMs,
    env: host.env
  }).catch(() => null);
  return outcome?.applied ? outcome.promptText : undefined;
}

interface SyncImEventInput {
  store: SqliteStateStore;
  channelId: string;
  event: ImEventRecord;
  viewerScopes: readonly string[];
  env?: NodeJS.ProcessEnv;
}

function graphEventKind(event: ImEventRecord): 'artifact' | 'fact' | undefined {
  if (event.kind === 'artifact_ref') return 'artifact';
  if (event.kind === 'fact_proposal') return 'fact';
  if (event.kind === 'text' && event.senderKind === 'bot' && event.replyToEventId) return 'fact';
  return undefined;
}

async function writeGraphEvent(
  { channelId, env, viewerScopes }: SyncImEventInput,
  event: ImEventRecord,
  kind: 'artifact' | 'fact',
  timeoutMs: number
): Promise<{ applied: boolean; reason?: string }> {
  const content = event.body.trim().slice(0, MAX_GRAPH_CHARS);
  if (!content) return { applied: false, reason: 'empty_event' };
  const result = await addContextGraphNode({
    graphId: channelContextGraphId(channelId),
    id: event.id,
    autoCreate: true,
    kind,
    scope: 'channel',
    tier: 'working_subgraph',
    content,
    summary: content,
    authorId: event.senderId,
    authority: 'agent_proposal',
    aclScopes: [`channel:${channelId}`],
    viewerScopes,
    evidenceRefs: [{ kind: 'im_event', ref: event.id }],
    env,
    timeoutMs
  });
  if (result?.applied) return { applied: true };
  return { applied: false, reason: result?.fallbackReason ?? 'not_configured' };
}

/** Mirror a committed public event to the channel-scoped graph without affecting IM delivery. */
export async function syncImEventToContextGraph(input: SyncImEventInput): Promise<{ applied: boolean; reason?: string }> {
  const { store, channelId } = input;
  const settings = readContextGraphSettings(store);
  if (!settings.enabled) return { applied: false, reason: 'disabled' };
  try {
    if (input.event.channelId !== channelId) return { applied: false, reason: 'event_not_in_channel' };
    const service = createImChannelService(store);
    const ownerId = service.getChannel(channelId).ownerId;
    const event = readPublicEvent(service, channelId, input.event.id, ownerId);
    if (!event) return { applied: false, reason: 'event_not_public' };
    const kind = graphEventKind(event);
    if (!kind) return { applied: false, reason: 'unsupported_event' };
    return await writeGraphEvent(input, event, kind, settings.timeoutMs);
  } catch {
    return { applied: false, reason: 'sync_failed' };
  }
}

export interface DispatchImChannelBotsInput {
  host: ImBotDispatchHost;
  principalId: string;
  channelId: string;
  triggerEvent: ImEventRecord;
  maxBotsPerEvent?: number;
}

interface DispatchContext {
  host: ImBotDispatchHost;
  service: ImChannelService;
  channel: ImChannelRecord;
  trigger: ImEventRecord;
  sender: ImParticipantRecord;
  participants: ImParticipantRecord[];
}

interface DispatchTarget extends DispatchContext {
  bot: ImBotDescriptor;
  idempotencyKey: string;
  causal: ImCausalEnvelope;
  participant: ImParticipantRecord;
}

function prepareDispatch(input: DispatchImChannelBotsInput): DispatchContext | undefined {
  const { host, principalId, channelId, triggerEvent } = input;
  if (triggerEvent.channelId !== channelId) return undefined;
  const service = createImChannelService(host.store);
  const channel = service.getChannel(principalId, channelId);
  const trigger = readPublicEvent(service, channelId, triggerEvent.id, principalId);
  if (!trigger || trigger.senderId !== principalId || !isTrigger(trigger)) return undefined;
  const participants = service.listParticipants(principalId, channelId);
  const sender = participants.find((member) => member.participantId === principalId);
  if (!sender || !canDispatchAsSender(sender)) return undefined;
  return { host, service, channel, trigger, sender, participants };
}

function canDispatchAsSender(sender: ImParticipantRecord): boolean {
  return sender.active && sender.participantKind === 'human' && sender.role !== 'observer';
}

function canEnrollBot(sender: ImParticipantRecord): boolean {
  return canDispatchAsSender(sender) && (sender.role === 'owner' || sender.role === 'host');
}

function publishStatus(
  { host, channel, trigger }: DispatchContext,
  bot: ImBotDescriptor,
  status: ImBotStatusKind,
  detail: { reason?: string; replyEventId?: string } = {}
): void {
  getImEventBus(host.store).emit({ type: 'im_bot_status', channelId: channel.id, bot: {
    channelId: channel.id, botId: bot.id, botName: bot.name,
    triggerEventId: trigger.id, status, ts: nowIso(), ...detail
  } });
}

function skipped(context: DispatchContext, bot: ImBotDescriptor, reason: string): ImBotDispatchOutcome {
  publishStatus(context, bot, 'skipped', { reason });
  return { botId: bot.id, status: 'skipped', reason };
}

function targetIsCurrent(target: DispatchTarget): boolean {
  const { host, service, channel, sender, bot, participant } = target;
  const current = service.assertActiveMember(channel.id, bot.id, participant.membershipEpoch);
  const currentSender = service.assertActiveMember(channel.id, sender.participantId, sender.membershipEpoch);
  if (!canDispatchAsSender(currentSender)) return false;
  if (service.getChannel(channel.id).topicStatus === 'archived') return false;
  if (!canReply(current, true) || current.mutePolicy !== participant.mutePolicy) return false;
  if (JSON.stringify(current.aclScopes) !== JSON.stringify(participant.aclScopes)) return false;
  return !host.isBotBlocked?.(sender.participantId, bot.id);
}

async function runBotTurn(target: DispatchTarget): Promise<string> {
  const { host, channel, sender, trigger, bot, participant, causal, service } = target;
  if (!targetIsCurrent(target)) throw new ConflictError('IM participant policy changed');
  const hotContext = await readChannelGraph(host, trigger);
  if (!targetIsCurrent(target)) throw new ConflictError('IM participant policy changed');
  const session = host.createBotChannelSession({
    principalId: sender.participantId,
    bot,
    channelId: channel.id,
    title: 'IM Bot turn',
    triggerEventId: trigger.id,
    membershipEpoch: participant.membershipEpoch,
    causal
  });
  host.addUserMessage(session.id, publicPrompt(service, channel, trigger, bot.id, hotContext));
  await host.runSession(session.id);
  return host.readLastAssistantReply(session.id).trim().slice(0, MAX_REPLY_CHARS);
}

async function sendReply(target: DispatchTarget, body: string): Promise<ImBotDispatchOutcome> {
  const { host, service, channel, trigger, bot, causal, participant, idempotencyKey } = target;
  const { event: reply, deduped } = service.postEvent(bot.id, channel.id, {
    senderId: bot.id, senderKind: 'bot', kind: 'text', body, idempotencyKey, causal,
    provenance: { authority: 'bot_relayed', taintFlags: ['bot_reply'], mustFenceAsData: true },
    expectedEpoch: participant.membershipEpoch,
    replyToEventId: trigger.id,
    evidenceRefs: [{ kind: 'im_event', ref: trigger.id }]
  });
  if (deduped) return skipped(target, bot, 'already_replied');
  getImEventBus(host.store).emit({ type: 'im_event', channelId: channel.id, event: reply });
  publishStatus(target, bot, 'replied', { replyEventId: reply.id });
  await syncImEventToContextGraph({ store: host.store, channelId: channel.id, event: reply,
    viewerScopes: [`channel:${channel.id}`], env: host.env });
  return { botId: bot.id, status: 'replied', replyEventId: reply.id, reply };
}

function acquireDispatch(
  service: ImChannelService,
  channelId: string,
  key: string,
  botId: string,
  triggerEventId: string
): (() => void) | undefined {
  const active = activeDispatches.get(service.db) ?? new Set<string>();
  if (active.has(key)) return undefined;
  const existing = service.db.prepare(
    "SELECT 1 FROM im_events WHERE channel_id=? AND idempotency_key=? AND sender_id=? AND sender_kind='bot' AND reply_to_event_id=?"
  ).get(channelId, key, botId, triggerEventId);
  if (existing) return undefined;
  activeDispatches.set(service.db, active);
  active.add(key);
  return () => { active.delete(key); };
}

const activeDispatches = new WeakMap<object, Set<string>>();

function activeBotMember(context: DispatchContext, bot: ImBotDescriptor): ImParticipantRecord {
  const { service, channel, sender } = context;
  const selected = context.participants.find((member) => member.participantId === bot.id);
  if (selected) return selected;
  const member = service.listParticipants(channel.id).find((candidate) => candidate.participantId === bot.id);
  if (member) return service.assertActiveMember(channel.id, bot.id, member.membershipEpoch);
  const currentSender = service.assertActiveMember(channel.id, sender.participantId, sender.membershipEpoch);
  if (!canEnrollBot(currentSender)) throw new AuthorizationError('IM channel management required to enroll a Bot');
  return service.addParticipant(sender.participantId, channel.id, bot.id, { kind: 'bot', role: 'member' });
}

async function runTarget(context: DispatchContext, bot: ImBotDescriptor, idempotencyKey: string): Promise<ImBotDispatchOutcome | undefined> {
  const { sender, trigger, host } = context;
  if (host.isBotBlocked?.(sender.participantId, bot.id)) return skipped(context, bot, 'bot_blocked');
  const participant = activeBotMember(context, bot);
  const target = { ...context, bot, participant, idempotencyKey, causal: replyCausal(trigger) };
  if (!targetIsCurrent(target)) return skipped(context, bot, 'membership_or_policy_changed');
  publishStatus(context, bot, 'thinking');
  const body = await runBotTurn(target);
  if (!targetIsCurrent(target)) return skipped(context, bot, 'membership_or_policy_changed');
  if (!body || isSilenceToken(body)) return skipped(context, bot, 'no_reply');
  return sendReply(target, body);
}

async function dispatchTarget(context: DispatchContext, bot: ImBotDescriptor): Promise<ImBotDispatchOutcome | undefined> {
  const idempotencyKey = `imbot:${context.trigger.id}:${bot.id}`;
  let release: (() => void) | undefined;
  try {
    release = acquireDispatch(context.service, context.channel.id, idempotencyKey, bot.id, context.trigger.id);
    if (!release) return undefined;
    return await runTarget(context, bot, idempotencyKey);
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof ConflictError || error instanceof NotFoundError) {
      return skipped(context, bot, 'membership_or_policy_changed');
    }
    publishStatus(context, bot, 'error', { reason: 'turn_failed' });
    return { botId: bot.id, status: 'error', reason: 'turn_failed' };
  } finally {
    release?.();
  }
}

/** Dispatch only the stored event and emit each reply after its IM transaction commits. */
export async function dispatchImChannelBots(input: DispatchImChannelBotsInput): Promise<ImBotDispatchOutcome[]> {
  try {
    const context = prepareDispatch(input);
    if (!context) return [];
    const availableBots = input.host.listBots(context.sender.participantId);
    const targets = resolveTargetBotsForImEvent({ ...context, event: context.trigger, availableBots });
    const max = Number.isFinite(input.maxBotsPerEvent) ? Math.max(0, input.maxBotsPerEvent!) : DEFAULT_MAX_BOTS;
    const outcomes = await Promise.all(targets.slice(0, max).map((bot) => dispatchTarget(context, bot)));
    return outcomes.filter((outcome): outcome is ImBotDispatchOutcome => outcome !== undefined);
  } catch {
    // A background dispatch is isolated from the already committed IM post.
    return [];
  }
}

function runtimeBotRecord(store: SqliteStateStore, botId: string) {
  const bot = store.getBot(botId);
  if (!bot || bot.hidden) return undefined;
  const canonical = store.getSession(bot.canonicalSessionId);
  if (!canonical) return undefined;
  const owner = botDefinitionOwner(store, bot.id) ?? principalFromSession(store, canonical);
  return { bot, canonical, owner };
}

function channelBotPrincipal(store: SqliteStateStore, userId: string) {
  const memberships = userId === 'local' ? [] : store.agentMemory().getMemberships(userId);
  // IM has only the owner's user ID. Reject a user whose tenant cannot be identified from it.
  if (memberships.length > 1) return undefined;
  return { userId, tenantId: memberships[0]?.tenantId };
}

function runtimeBot(store: SqliteStateStore, botId: string, userId: string) {
  const target = runtimeBotRecord(store, botId);
  const principal = channelBotPrincipal(store, userId);
  if (!target || !principal) return undefined;
  const shared = sameBotPrincipal(target.owner, resolveBotPrincipal(store));
  if (!shared && !sameBotPrincipal(target.owner, principal)) return undefined;
  return { ...target, principal };
}

function runtimeBotBlocked(store: SqliteStateStore, userId: string, botId: string): boolean {
  const target = runtimeBot(store, botId, userId);
  if (!target) return true;
  return [target.principal, target.owner].some((principal) => {
    const control = botWorkControl(store, principal, botId);
    return control.paused || control.disabled;
  });
}

function createRuntimeBotSession(runtime: RawAgentRuntime, input: ImBotChannelSessionInput): SessionRecord {
  const target = runtimeBot(runtime.store, input.bot.id, input.principalId);
  if (!target) throw new AuthorizationError('IM Bot is unavailable');
  const { bot, canonical } = target;
  const { modelOverride, thinkingEffort } = canonical.metadata;
  const channelPrincipal = `im-channel:${channelContextGraphId(input.channelId)}`;
  return runtime.createChatSession({
    title: input.title, agentId: bot.agentId, background: true,
    metadata: {
      userId: channelPrincipal, tenantId: channelPrincipal, evolvingNamespace: channelPrincipal,
      botId: bot.id, imChannelId: input.channelId, imTriggerEventId: input.triggerEventId,
      imMembershipEpoch: input.membershipEpoch, imCausal: input.causal, modelOverride, thinkingEffort,
      // Public turns disable private recall. The fast tool profile and this
      // nonempty session allowlist have no tools in common.
      ...sealTaskRunModePatch(undefined, 'fast'),
      skillScope: 'requested',
      allowedTools: ['im_list_events']
    }
  });
}

function readRuntimeReply(runtime: RawAgentRuntime, sessionId: string): string {
  const session = runtime.store.getSession(sessionId);
  if (!session || !endedWithAnswer(parseRunOutcome(session.metadata.outcome))) return '';
  if (runtime.hasUnconfirmedEffects(session.id, session.createdAt)) return '';
  const answer = runtime.store.listMessages(session.id).findLast((message) => message.role === 'assistant' && !message.hidden);
  return answer?.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n') ?? '';
}

/** Real runtime adapter for post-commit IM dispatchers. Each public turn gets a fresh background session. */
export function createRuntimeImBotHost(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv = process.env): ImBotDispatchHost {
  const { store } = runtime;
  return {
    store,
    env,
    listBots: (principalId) => runtime.listBots({ includeHidden: false })
      .filter((bot) => runtimeBot(store, bot.id, principalId) !== undefined),
    createBotChannelSession: (input) => createRuntimeBotSession(runtime, input),
    addUserMessage: (sessionId, text) => store.appendMessage(sessionId, 'user', [{ type: 'text', text }]),
    runSession: (sessionId) => {
      stampSessionWake(store, sessionId, { kind: 'unattended', source: 'im' });
      return runtime.runSession(sessionId);
    },
    readLastAssistantReply: (sessionId) => readRuntimeReply(runtime, sessionId),
    isBotBlocked: (principalId, botId) => runtimeBotBlocked(store, principalId, botId)
  };
}
