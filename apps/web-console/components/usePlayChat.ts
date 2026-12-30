'use client';
import { messageRetryBusy, retryMessageBody, runMessageRetry, userMessageText } from '@/lib/user-message-actions';
import { goalMessage, shouldKeepOptimisticUserOnClear } from '@/lib/bot-goals';
import {
  goalControlUiEffect,
  newClientRequestId,
  nextStickyGoalId,
  selectionAfterSend,
  steerSuccessStatus,
  type GoalControlReceiptView,
  type SteerReceiptPayload
} from '@/lib/running-goal-control';
import {
  A2UI_ACTION_SUBMITTED_EVENT,
  BOT_GOALS_CHANGED_EVENT,
  a2uiActionTargetsSession,
  readEventSessionId,
  stripGoalDirectedPrefix
} from '@/lib/goal-message-display';
import { composerMessageToSend } from '@/lib/composer-next-hint';
import { useChatAttachments } from './useChatAttachments';
import { composerDraftSpot } from '@/lib/composer-draft';
import { useComposerDraftScope } from './useComposerDraftScope';
import { recapCommandShouldSend } from '@/lib/session-recap';
import { noteBotFirstTaskSent } from '@/lib/bot-first-task';
import {
  botSurfaceSendGuard,
  formatActionError,
  isTerminalSseEvent,
  resolveStreamFinishedStatus,
  workspacePatchRevertsOnFailure,
  type DefaultBotLoadState
} from '@/lib/ftue-wave2';
import { resolvePlayStatusForSession, type PlayStatusMessage } from '@/lib/play-status';

import { botComposerStatusText, planBotComposerSend } from '@/lib/bot-chat-commands';
import { parseBotModelOverride, resolveLoadedComposerModelRef } from '@/lib/bot-model';
import { botPinErrorText } from '@/lib/bot-pin-error';
import { resolveComposerAgentId } from '@/lib/default-agent';
import {
  canRequestOlderPage,
  nextTranscriptWindow,
  pageEpochCurrent,
  planFeedScroll,
  readFeedAnchor,
  sessionFeedSearch,
  showLatestWhenStuck,
  steerPrefixCount,
  type FeedScrollIntent
} from '@/lib/feed-window';
import { optimisticUserLanded, prependHistoryPage, unpersistedAssistantText } from '@/lib/history-window';
import { api, pollApi } from '@/lib/api';
import { startPollTimer } from '@/lib/poll-timer';
import { noteLocalSending, noteSessionStatus, sessionPollPace } from '@/lib/session-activity';
import { loadSessionPanelResource, transcriptModelView } from '@/lib/session-panel-resource';
import { readRetryProgress, type RetryProgress } from '@/lib/model-retry';
import { modelErrorText } from '@/lib/model-errors';
import { getSpeechRecognitionCtor, type SpeechRecognitionLike } from '@/lib/speech-dictation';
import { collapseRepeatedLines } from '@/lib/collapse-repeated-lines';
import { renderMarkdown } from '@/lib/markdown';
import { stripVisibleClockMarks } from '@/lib/visible-clock';
import { checkpointAfterModelDone, streamSupportsSavedIdentity, pendingStreamIdentity, applySavedStreamEvent, streamTailCanMerge, rollbackToCheckpoint, streamCheckpoint, type StreamSegment } from '@/lib/stream-segments';
import { liveSessionFollowRequest, type LiveStreamArm } from '@/lib/live-stream-attach';
import {
  fetchPlayStreamResume,
  playDrainResumeRequest,
  readPlayStreamWithDrain,
  sessionIdFromStreamUrl,
  sseSessionId,
} from '@/lib/play-stream-draining';
import { shouldRefreshOpenSession, shouldResumeRunningTurn } from '@/lib/run-leave';
import {
  applyWhen,
  assertSameSession,
  bindOptimisticToSession,
  detachLiveTurn,
  generationForArm,
  handleSteerFailure,
  liveTurnBelongsToSelection,
  liveTurnIsRunning,
  liveTurnOwnerId,
  mayClaimSelectedSession,
  canFollowSession,
  optimisticForSelection,
  optimisticStillPending,
  ownsLiveTurn,
  pendingSteerTextForSelection,
  releaseArmOwner,
  releaseIfCurrent,
  reportOwnedError,
  restoreComposerUnlessPersisted,
  resultSessionId,
  runIf,
  screenLiveTurn,
  shouldSkipForeignLiveArm,
  shouldSurfaceLiveArmError,
  shouldTickLiveArm,
  streamOverlayVisible,
  streamPaintApplies,
  botOpenApplies,
  visibleStream,
  liveTurnRunning,
  steerResponseApplies,
  UNBOUND_LIVE_TURN,
  streamSessionAllowed,
  visibleLiveOverlay,
  visibleOptimisticUser,
  type PendingOptimistic,
} from '@/lib/live-turn-session';
import { userPreviewText } from '@/lib/chat-utils';
import { releaseObjectUrl, type PendingMediaItem } from './MediaPartPlayer';
import {
  emptyReplyQuoteMemory,
  forgetPendingReply,
  rememberPendingReply,
  stampReplyQuotes,
  withReplyTo,
  type ReplyQuote
} from '@/lib/reply-quote';
import {
  contextLabelsOf,
  composerHasAttachments,
  contextSubmission,
  contextSourcesBody,
  contextSourcesForSend,
} from '@/lib/composer-context';
import { usePendingComposerContext } from './ComposerContext';
import { playSendAckToneIfEnabled } from '@/lib/send-ack-feedback';
import {
  parseSessionChrome,
  type AutonomyLevel,
  type SessionChromeMeta,
  autonomyToPermission,
  permissionToAutonomy
} from '@/lib/session-chrome';
import {
  catalogToPickerOptions,
  decodeModelValue,
  encodeModelValue,
  playNeedsModelSetup,
  resolvePickerModelRef,
  type ModelPickerOption,
  type ModelRef,
  type ModelProvidersResponse
} from '@/lib/model-providers';
import type { AgentInfo, BotInfo, ChatMessage } from '@/lib/types';
import {
  defaultWorkspaceBinding,
  emptyWorkspaceAvailability,
  parseWorkspaceBinding,
  parseWorkspaceBindingBound,
  workspaceBindingBody,
  type WorkspaceAvailability,
  type WorkspaceBinding
} from '@/lib/workspace-binding';
import {
  parseOpenBotResponse,
  type OpenBotResponse,
  type PlaySurface
} from '@/lib/bots';
import { useI18n } from '@/lib/i18n';
import {
  mapSteerInboxItems,
  steerBodyFromQueryMode,
  type QueryExecMode,
  type SteerInboxItem,
  type SteerInterruptPolicy
} from '@/lib/query-queue';
import { decideRunningTurnSend, isCanonicalBotChatMetadata, planRunningTurnDelivery } from '@/lib/running-turn-send';
import { composerRunSelection, savedSteerPolicy } from '@/lib/loop-composer-defaults';
import { useSettingsResource } from './sections/settings/categories/kit/settings-store';
import {
  applyGhostKey,
  emptyGhost,
  ghostFromSuggestion,
  ghostText,
  shouldRefreshSuggestion,
  suggestionStillCurrent,
  type GhostState,
  type InputSuggestion
} from '@/lib/input-suggestion';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

function userBubbleLanded(messages: readonly unknown[], optimistic: string | null): boolean {
  if (!optimistic) return true;
  return optimisticUserLanded(messages, optimistic);
}

function releaseOptimisticShell(pending: string | null, optimistic: string | null, messages: readonly unknown[]): boolean {
  return !shouldKeepOptimisticUserOnClear(Boolean(pending), userBubbleLanded(messages, optimistic));
}

function optimisticText(pending: PendingOptimistic | null): string | null {
  return pending?.text ?? null;
}

function contextBesideOptimisticUser(user: string | null, pending: PendingOptimistic | null) {
  return user ? pending?.context ?? [] : [];
}

function replyBesideOptimisticUser(user: string | null, pending: PendingOptimistic | null): ReplyQuote | null {
  return user ? pending?.reply ?? null : null;
}

function appendUnique(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids;
  return [...ids, id];
}

function attachmentContextLabels(
  ids: readonly string[],
  labels: Record<string, string>,
  hidden: ReadonlySet<string>
) {
  return ids.filter((id) => !hidden.has(id)).map((id) => ({ kind: 'file' as const, name: labels[id] ?? id }));
}

function steerMessageLanded(messages: readonly ChatMessage[], wanted: string, known: Set<string>): boolean {
  return messages.some((message) => {
    const id = messageId(message);
    return message.role === 'user' && Boolean(id) && !known.has(id) && messageUserText(message).includes(wanted);
  });
}

/** Stream already persisted the user turn; do not put the draft back in the composer. */
class PlayStreamError extends Error {
  readonly persisted: boolean;
  constructor(message: string, persisted = true) {
    super(message);
    this.name = 'PlayStreamError';
    this.persisted = persisted;
  }
}

export type CompactPolicy = 'keep_recent' | 'after_any_assistant' | 'after_text_assistant';
export type OrchestrationEngine = 'legacy' | 'ptc';
export type LabTaskMode =
  | 'computer'
  | 'browser'
  | 'auto'
  | 'deep_research'
  | 'planner'
  | 'teams'
  | 'fast'
  | 'dynamic_workflow';
export type LabSkillScope = 'full' | 'requested';

const TASK_MODES = new Set<LabTaskMode>([
  'computer',
  'browser',
  'auto',
  'deep_research',
  'planner',
  'teams',
  'fast',
  'dynamic_workflow'
]);

function parseLabTaskMode(raw: unknown): LabTaskMode | undefined {
  if (raw === 'standard') return 'auto';
  return typeof raw === 'string' && TASK_MODES.has(raw as LabTaskMode)
    ? (raw as LabTaskMode)
    : undefined;
}

export type SessionModelViewPayload = {
  stored: ChatMessage[];
  modelView: ChatMessage[];
  stats: { collapsed: number; trimmed: number; charsSaved: number };
  policy: CompactPolicy;
};

export type OptionalToolCatalogGroup = {
  id: string;
  title: string;
  description?: string;
  items: Array<{ id: string; title: string; description?: string; tool_names: string[] }>;
};

function optionalGroupsBody(feature: boolean, ids: string[]): { enabledOptionalToolGroups?: string[] } {
  if (!feature) return {};
  return { enabledOptionalToolGroups: ids };
}

function modelRefBody(ref: ModelRef | null): { modelRef?: ModelRef } {
  if (!ref) return {};
  return { modelRef: ref };
}

function messageId(message: ChatMessage): string {
  const id = (message as ChatMessage & { id?: unknown }).id;
  return typeof id === 'string' ? id : '';
}

function messageUserText(message: ChatMessage): string {
  const parts = message.parts ?? [];
  const lines: string[] = [];
  for (const part of parts) {
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) lines.push(part.text);
  }
  return lines.join('\n');
}

function orchestrationBody(
  taskMode: LabTaskMode,
  engine: OrchestrationEngine,
  skillScope: LabSkillScope
): {
  taskRunMode: LabTaskMode;
  orchestrationEngine: OrchestrationEngine;
  skillScope: LabSkillScope;
} {
  const dw = taskMode === 'dynamic_workflow';
  return {
    taskRunMode: taskMode,
    orchestrationEngine: dw ? (engine === 'legacy' ? 'legacy' : 'ptc') : 'legacy',
    skillScope
  };
}

const SCROLL_BOTTOM_EPS = 16;

function canScrollFeed(el: HTMLElement) {
  return el.scrollHeight > el.clientHeight + 1;
}

function isNearBottom(el: HTMLElement | null) {
  if (!el) return true;
  const { scrollTop, scrollHeight, clientHeight } = el;
  if (!canScrollFeed(el)) return true;
  return scrollHeight - scrollTop - clientHeight <= SCROLL_BOTTOM_EPS;
}

function scrollElToBottom(el: HTMLElement) {
  el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
}

export interface PlayChatDeps {
  selectedSessionId: string | null;
  setSelectedSessionId: (id: string | null) => void;
  selectedSessionRef: React.MutableRefObject<string | null>;
  sessionListStickTopRef: React.MutableRefObject<boolean>;
  agents: AgentInfo[];
  bots: BotInfo[];
  upsertBot?: (bot: BotInfo) => void;
  playSurface: PlaySurface;
  openingBotId: string;
  onPlaySurfaceChange?: (surface: PlaySurface) => void;
  tick: (opts?: { includePlayPanel?: boolean }) => Promise<void>;
  /** Status from the shared session list, so a page that did not send can still follow. */
  sharedSessionStatus?: string;
  defaultBotLoadState?: DefaultBotLoadState;
}

function nextTerminalSseFlag(current: boolean, event: string): boolean {
  return current || isTerminalSseEvent(event);
}

function acknowledgeBotFirstTask(surface: PlaySurface): void {
  if (surface === 'bot') noteBotFirstTaskSent();
}

function resolveBotBlockText(
  botGuard: 'loading' | 'error' | null,
  t: ReturnType<typeof useI18n>['t']
): string | null {
  if (botGuard === 'error') return t('play.status.botLoadFailedRetry');
  if (botGuard === 'loading') return t('play.status.botNotReady');
  return null;
}

function resolvePreSendBlock(input: {
  workspaceBlocked: boolean;
  workspaceReason?: string | null;
  workspaceSaving: boolean;
  botGuard: 'loading' | 'error' | null;
  t: ReturnType<typeof useI18n>['t'];
}): string | null {
  if (input.workspaceSaving) return input.t('play.status.workspaceSaving');
  if (input.workspaceBlocked) return input.workspaceReason || input.t('play.composer.workspaceBlocked');
  return resolveBotBlockText(input.botGuard, input.t);
}

function finishWorkspacePatchError(input: {
  error: unknown;
  previous: WorkspaceBinding;
  seq: number;
  seqRef: React.MutableRefObject<number>;
  setBinding: (binding: WorkspaceBinding) => void;
  setStatus: (status: PlayStatusMessage) => void;
}): void {
  if (workspacePatchRevertsOnFailure(input.seq, input.seqRef.current)) {
    input.setBinding(input.previous);
  }
  input.setStatus({ text: formatActionError(input.error), err: true });
}

async function persistWorkspaceBindingUpdate(input: {
  next: WorkspaceBinding;
  previous: WorkspaceBinding;
  sid: string | null;
  seqRef: React.MutableRefObject<number>;
  savingRef: React.MutableRefObject<boolean>;
  setBinding: (binding: WorkspaceBinding) => void;
  setSaving: (saving: boolean) => void;
  setStatus: (status: PlayStatusMessage) => void;
  refresh: () => Promise<void>;
}): Promise<void> {
  input.setBinding(input.next);
  if (!input.sid) return;
  const seq = input.seqRef.current + 1;
  input.seqRef.current = seq;
  input.savingRef.current = true;
  input.setSaving(true);
  try {
    await api(`/api/sessions/${encodeURIComponent(input.sid)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(workspaceBindingBody(input.next))
    });
    await input.refresh();
  } catch (error) {
    finishWorkspacePatchError({ error, previous: input.previous, seq, seqRef: input.seqRef, setBinding: input.setBinding, setStatus: input.setStatus });
    await input.refresh();
  } finally {
    if (workspacePatchRevertsOnFailure(seq, input.seqRef.current)) {
      input.savingRef.current = false;
      input.setSaving(false);
    }
  }
}

function activeFollowMatches(follow: { sessionId: string; controller: AbortController; ready: Promise<void> } | null,
  sessionId: string): boolean {
  return follow?.sessionId === sessionId && !follow.controller.signal.aborted;
}

function isSessionResult(event: string, payload: { session?: { id?: string } }): payload is { session: { id: string } } {
  return (event === 'result' || event === 'session') && Boolean(payload.session?.id);
}

type BotOpenOptions = {
  liveGen?: number;
  existing?: OpenBotResponse;
  onBound?: (sessionId: string) => void;
};

async function readOpenedBot(id: string, existing?: OpenBotResponse): Promise<OpenBotResponse> {
  if (existing) return existing;
  return await api(`/api/bots/${encodeURIComponent(id)}/open`, { method: 'POST' }) as OpenBotResponse;
}

export function usePlayChat(deps: PlayChatDeps) {
  const {
    selectedSessionId,
    setSelectedSessionId,
    selectedSessionRef,
    sessionListStickTopRef,
    agents,
    upsertBot,
    playSurface,
    openingBotId,
    onPlaySurfaceChange,
    tick,
    sharedSessionStatus
  } = deps;
  const { t } = useI18n();

  const [historyCursor,setHistoryCursor]=useState<number|null>(null);
  const historyCursorRef = useRef<number | null>(null);
  historyCursorRef.current = historyCursor;
  const [historyLoading,setHistoryLoading]=useState(false);
  const [historyError,setHistoryError]=useState(false);
  const historySessionRef=useRef('');
  const historyLoadingRef = useRef(false);
  const historyAutoBlockedRef = useRef(false);
  const feedEpochRef = useRef(0);
  const feedScrollIntentRef = useRef<FeedScrollIntent | null>(null);
  const [feedRevision, setFeedRevision] = useState(0);
  const [sessionMessages, setSessionMessages] = useState<ChatMessage[]>([]);
  const [heldAssistantText, setHeldAssistantText] = useState('');
  const heldSegmentsRef = useRef<Array<{ kind: string; raw?: string }> | null>(null);
  const historyMessagesRef=useRef<ChatMessage[]>([]);
  historyMessagesRef.current=sessionMessages;
  const [playTitle, setPlayTitle] = useState(t('play.empty.selectOrCreateSession'));
  const [playMeta, setPlayMeta] = useState('');
  const [sessionChrome, setSessionChrome] = useState<SessionChromeMeta | null>(null);
  const [goalDraft, setGoalDraft] = useState('');
  const [autonomyDraft, setAutonomyDraft] = useState<AutonomyLevel>('balanced');
  const [playInput, setPlayInput] = useState('');
  const [recapNonce, setRecapNonce] = useState(0);
  const [recapActive, setRecapActive] = useState<boolean | null>(null);
  const recapActiveRef = useRef<boolean | null>(null);
  recapActiveRef.current = recapActive;
  const [inputGhost, setInputGhost] = useState<GhostState>(emptyGhost);
  const [suggestionEnabled, setSuggestionEnabled] = useState(true);
  const suggestionReqRef = useRef(0);
  const suggestionSessionRef = useRef<string | null>(null);
  const suggestionTurnRef = useRef(0);
  const suggestionAbortRef = useRef<AbortController | null>(null);
  const requestInputSuggestionRef = useRef<(sessionId: string) => Promise<void>>(async () => undefined);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [imageUrlInput, setImageUrlInput] = useState('');
  const [pendingImageAssetIds, setPendingImageAssetIds] = useState<string[]>([]);
  const [pendingAttachmentIds, setPendingAttachmentIds] = useState<string[]>([]);
  const [sessionFileArtifacts, setSessionFileArtifacts] = useState<
    Array<{ id: string; title?: string; handle?: string }>
  >([]);
  const [playStatus, setPlayStatus] = useState<PlayStatusMessage>({ text: '' });
  const [pendingOptimistic, setPendingOptimistic] = useState<PendingOptimistic | null>(null);
  const [optimisticMedia, setOptimisticMedia] = useState<PendingMediaItem[]>([]);
  const optimisticMediaRef = useRef<PendingMediaItem[]>([]);
  const releaseOptimisticRef = useRef<() => void>(() => undefined);
  const releasePendingMediaRef = useRef<() => void>(() => undefined);
  const scopedOptimistic = optimisticForSelection(pendingOptimistic, selectedSessionId);
  const optimisticUser = optimisticText(scopedOptimistic);
  const [replyQuote, setReplyQuote] = useState<ReplyQuote | null>(null);
  const replyQuoteRef = useRef<ReplyQuote | null>(null);
  const replyMemoryRef = useRef(emptyReplyQuoteMemory());
  replyQuoteRef.current = replyQuote;
  const { pendingContext, setPendingContext, addPendingContext } = usePendingComposerContext(() => {
    setPlayStatus({ text: t('play.composer.contextTruncated') });
  });
  const [streamOverlay, setStreamOverlay] = useState<{ segments: StreamSegment[]; retry?: RetryProgress } | null>(null);
  const [waitTyping, setWaitTyping] = useState(false);
  const [playSending, setPlaySending] = useState(false);
  const [composerAckFlash, setComposerAckFlash] = useState(false);
  const [mode, setMode] = useState<'chat' | 'task'>('chat');
  const [orchestrationEngine, setOrchestrationEngine] = useState<OrchestrationEngine>('legacy');
  const [taskMode, setTaskMode] = useState<LabTaskMode>('auto');
  const [skillScope, setSkillScope] = useState<LabSkillScope>('full');
  const [taskModeBound, setTaskModeBound] = useState(false);
  const [workspaceBinding, setWorkspaceBinding] = useState<WorkspaceBinding>(defaultWorkspaceBinding);
  const workspaceBindingRef = useRef(workspaceBinding);
  workspaceBindingRef.current = workspaceBinding;
  const [workspaceSaving, setWorkspaceSaving] = useState(false);
  const workspaceSavingRef = useRef(false);
  const workspaceSaveSeqRef = useRef(0);
  const [workspaceBindingBound, setWorkspaceBindingBound] = useState(false);
  const [workspaceAvailability, setWorkspaceAvailability] = useState<WorkspaceAvailability>(
    emptyWorkspaceAvailability
  );
  const [agentId, setAgentId] = useState('general');
  const [botId, setBotId] = useState('');
  useEffect(() => { setSelectedGoalId(null); }, [botId, selectedSessionId]);
  const botIdRef = useRef('');
  const [botModelOverride, setBotModelOverride] = useState<ModelRef | null>(null);
  const loadedPinRef = useRef<{ sid: string; pinned: boolean }>({ sid: '', pinned: false });
  const [modelOptions, setModelOptions] = useState<ModelPickerOption[]>([]);
  const [modelRef, setModelRef] = useState<ModelRef | null>(null);
  const modelRefForSend = botModelOverride ? null : modelRef;
  const [modelCatalog, setModelCatalog] = useState<ModelProvidersResponse | null>(null);
  const modelCatalogRef = useRef(modelCatalog);
  modelCatalogRef.current = modelCatalog;
  const [useStream, setUseStream] = useState(true);
  const [optionalToolGroupsFeature, setOptionalToolGroupsFeature] = useState(false);
  const [optionalToolCatalog, setOptionalToolCatalog] = useState<OptionalToolCatalogGroup[]>([]);
  const [enabledOptionalGroupIds, setEnabledOptionalGroupIds] = useState<string[]>([]);
  const [speechDictationAvailable, setSpeechDictationAvailable] = useState(false);
  const [speechDictating, setSpeechDictating] = useState(false);
  const [showModelView, setShowModelView] = useState(false);
  const [modelViewPayload, setModelViewPayload] = useState<SessionModelViewPayload | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const loopSettings = useSettingsResource<{
    defaultTaskMode?: string;
    defaultSkillScope?: string;
    steerInterruptPolicy?: string;
  }>('/api/loop/settings');
  const steerInterruptPolicy = savedSteerPolicy(loopSettings.settings?.steerInterruptPolicy);
  const newChatTouched = useRef(false);
  const [immediateSteer, setImmediateSteer] = useState(false);
  const immediateSteerRef = useRef(false);
  const canonicalBotChatRef = useRef(false);
  const canonicalBotChatKnownRef = useRef(false);
  const canonicalForSessionRef = useRef<string | null>(null);
  const pendingSteerTextRef = useRef<string | null>(null);
  const pendingSteerSessionRef = useRef<string | null>(null);
  const pendingSteerKnownIdsRef = useRef<Set<string>>(new Set());
  const streamSegmentsRef = useRef<StreamSegment[]>([]);
  const modelShotOpenRef = useRef(false);
  const steerSplitRef = useRef<{ prefix: number; holdOpen: boolean } | null>(null);
  const [steerSplit, setSteerSplit] = useState<{ prefix: number; holdOpen: boolean } | null>(null);
  const [steerInbox, setSteerInbox] = useState<SteerInboxItem[]>([]);
  const [steerPolicyBusy, setSteerPolicyBusy] = useState(false);
  const [queryExecMode, setQueryExecMode] = useState<QueryExecMode>('steering');

  const playMessagesRef = useRef<HTMLDivElement>(null);
  const playSendingLiveRef = useRef(false);
  playSendingLiveRef.current = playSending;
  const [chromeSessionId, setChromeSessionId] = useState<string | null>(null);
  const liveFollowRef = useRef<{
    sessionId: string;
    controller: AbortController;
    ready: Promise<void>;
  } | null>(null);
  const liveOwnerRef = useRef<string | null>(null);
  const liveGenRef = useRef(0);
  const botOpenRequestRef = useRef(0);
  const playInputRef = useRef<HTMLTextAreaElement>(null);
  const playInputLiveRef = useRef('');
  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const speechPrefixRef = useRef('');
  const speechFinalAccumRef = useRef('');
  const playStickToBottomRef = useRef(true);
  const lastPlayScrollTopRef = useRef(0);
  const stickRafRef = useRef<number | null>(null);
  const composerAckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const acknowledgeLocalSendCommitted = useCallback(() => {
    playSendAckToneIfEnabled();
    if (composerAckTimerRef.current != null) {
      clearTimeout(composerAckTimerRef.current);
    }
    setComposerAckFlash(true);
    composerAckTimerRef.current = setTimeout(() => {
      setComposerAckFlash(false);
      composerAckTimerRef.current = null;
    }, 240);
  }, []);

  const clearInputSuggestion = () => {
    suggestionAbortRef.current?.abort();
    suggestionAbortRef.current = null;
    suggestionReqRef.current += 1;
    suggestionTurnRef.current += 1;
    setInputGhost(emptyGhost());
  };

  const clearComposerOnly = () => {
    setPlayInput('');
    setPendingImageAssetIds([]);
    setPendingAttachmentIds([]);
    setPendingContext([]);
    clearInputSuggestion();
    releasePendingMediaRef.current();
  };

  const inputGhostRef = useRef(inputGhost);
  inputGhostRef.current = inputGhost;

  const acceptInputSuggestion = () => {
    const next = applyGhostKey(inputGhostRef.current, 'Tab', playInputLiveRef.current);
    if (next.commit === undefined) return false;
    playInputLiveRef.current = next.commit;
    setPlayInput(next.commit);
    setInputGhost(next.state);
    return true;
  };

  const dismissInputSuggestion = () => {
    if (!ghostText(inputGhostRef.current)) return false;
    setInputGhost(emptyGhost());
    return true;
  };

  const removePendingContext = (id: string) => {
    setPendingContext((current) => current.filter((item) => item.id !== id));
  };

  const composerIsCanonicalBot = () => {
    const sid = selectedSessionRef.current;
    if (canonicalBotChatKnownRef.current && canonicalForSessionRef.current === sid) {
      return canonicalBotChatRef.current;
    }
    return playSurface === 'bot' && Boolean(botIdRef.current) && Boolean(sid);
  };

  const publishImmediateSteer = () => {
    const steer = decideRunningTurnSend({ canonicalBotChat: composerIsCanonicalBot() }) === 'steer';
    immediateSteerRef.current = steer;
    setImmediateSteer(steer);
  };

  const rememberCanonicalBotChat = (sid: string | null, session?: { mode?: string; metadata?: Record<string, unknown> | null }) => {
    if (!sid || !session) {
      canonicalBotChatKnownRef.current = false;
      canonicalBotChatRef.current = false;
      canonicalForSessionRef.current = null;
      publishImmediateSteer();
      return;
    }
    canonicalBotChatKnownRef.current = true;
    canonicalForSessionRef.current = sid;
    canonicalBotChatRef.current = isCanonicalBotChatMetadata(session);
    publishImmediateSteer();
  };

  const publishSteerSplit = (split: { prefix: number; holdOpen: boolean } | null) => {
    steerSplitRef.current = split;
    setSteerSplit(split);
  };
  const clearSteerSplit = () => {
    if (!steerSplitRef.current) return;
    publishSteerSplit(null);
  };
  const steerTextForSession = (sid: string | null) => pendingSteerTextForSelection(
    pendingSteerTextRef.current ?? '', pendingSteerSessionRef.current, sid
  );
  const finishSteerLanding = (snapshot: PendingOptimistic, current: boolean) => {
    if (!current) return;
    pendingSteerTextRef.current = null;
    pendingSteerSessionRef.current = null;
    clearSteerSplit();
    setPendingOptimistic((pending) => pending === snapshot ? null : pending);
  };
  const anchorSteerSplit = () => {
    publishSteerSplit({
      prefix: streamSegmentsRef.current.length,
      holdOpen: modelShotOpenRef.current
    });
  };
  const snapshotStreamText = () =>
    streamSegmentsRef.current.flatMap((segment) =>
      segment.kind === 'text' ? [{ kind: 'text', raw: segment.raw, messageId: segment.messageId }] : []
    );
  const clearHeldAssistant = () => {
    heldSegmentsRef.current = null;
    setHeldAssistantText('');
  };
  const settleHeld = (
    segments: Array<{ kind: string; raw?: string }>,
    messages: readonly ChatMessage[] = historyMessagesRef.current
  ) => {
    const pending = unpersistedAssistantText(messages, segments);
    heldSegmentsRef.current = pending ? segments : null;
    setHeldAssistantText(pending);
  };
  const dropOptimisticShell = () => {
    setPendingOptimistic(null);
    releaseOptimisticRef.current();
    clearSteerSplit();
  };
  const clearStreamingShell = () => {
    if (releaseOptimisticShell(steerTextForSession(selectedSessionRef.current), optimisticUser, historyMessagesRef.current)) {
      dropOptimisticShell();
    }
    streamSegmentsRef.current = [];
    modelShotOpenRef.current = false;
    setStreamOverlay(null);
    setWaitTyping(false);
  };

  const claimLiveTurn = (sessionId: string) => {
    const generation = liveGenRef.current + 1;
    liveGenRef.current = generation;
    liveOwnerRef.current = sessionId;
    return generation;
  };

  const liveTurnCurrent = (generation: number) => streamPaintApplies(liveGenRef.current, generation);

  const liveTurnOnScreen = (generation: number) =>
    liveTurnCurrent(generation) && liveTurnBelongsToSelection(liveOwnerRef.current, selectedSessionRef.current);

  const assertSessionClaim = (generation: number, sessionId: string) => {
    if (!mayClaimSelectedSession(liveGenRef.current, generation, selectedSessionRef.current, sessionId)) {
      throw new Error('Detached session selection');
    }
  };

  const assertLiveTurn = (generation: number) => {
    if (!liveTurnCurrent(generation)) throw new Error('Detached live turn');
  };

  const finishLiveTurn = (generation: number) => {
    if (!liveTurnCurrent(generation)) return;
    liveOwnerRef.current = null;
    clearStreamingShell();
    setPlaySending(false);
  };

  const cancelScheduledPlayScroll = useCallback(() => {
    if (stickRafRef.current == null) return;
    cancelAnimationFrame(stickRafRef.current);
    stickRafRef.current = null;
  }, []);

  const scrollPlayToBottom = useCallback(() => {
    const el = playMessagesRef.current;
    if (!el) return;
    scrollElToBottom(el);
    lastPlayScrollTopRef.current = el.scrollTop;
  }, []);

  const scheduleScrollPlayToBottom = useCallback(() => {
    cancelScheduledPlayScroll();
    stickRafRef.current = requestAnimationFrame(() => {
      stickRafRef.current = null;
      if (!playStickToBottomRef.current) return;
      scrollPlayToBottom();
    });
  }, [cancelScheduledPlayScroll, scrollPlayToBottom]);

  const requestScrollPlayToBottom = useCallback(() => {
    playStickToBottomRef.current = true;
    setShowJumpToLatest(false);
    scrollPlayToBottom();
    scheduleScrollPlayToBottom();
  }, [scheduleScrollPlayToBottom, scrollPlayToBottom]);

  const handlePlayMessagesScroll = useCallback(() => {
    const el = playMessagesRef.current;
    if (!el) return;

    const currentTop = el.scrollTop;
    const userMovedUp = currentTop < lastPlayScrollTopRef.current - 1;
    lastPlayScrollTopRef.current = currentTop;

    if (!canScrollFeed(el) || isNearBottom(el)) {
      playStickToBottomRef.current = true;
      setShowJumpToLatest(false);
      return;
    }

    if (userMovedUp || currentTop <= 1) {
      playStickToBottomRef.current = false;
      cancelScheduledPlayScroll();
      setShowJumpToLatest(true);
      return;
    }

    setShowJumpToLatest(!playStickToBottomRef.current);
  }, [cancelScheduledPlayScroll]);

  useEffect(
    () => () => {
      cancelScheduledPlayScroll();
    },
    [cancelScheduledPlayScroll]
  );

  useLayoutEffect(() => {
    playStickToBottomRef.current = true;
    setShowJumpToLatest(false);
    const follow = liveFollowRef.current;
    if (follow && follow.sessionId !== selectedSessionId) follow.controller.abort();
    const detached = detachLiveTurn(
      { generation: liveGenRef.current, liveSessionId: liveOwnerRef.current },
      selectedSessionId
    );
    if (!detached.detached) return;
    liveGenRef.current = detached.generation;
    liveOwnerRef.current = detached.liveSessionId;
    pendingSteerTextRef.current = null;
    pendingSteerSessionRef.current = null;
    clearHeldAssistant();
    dropOptimisticShell();
    clearStreamingShell();
    setPlaySending(false);
  }, [selectedSessionId]);

  useEffect(() => {
    const el = playMessagesRef.current;
    if (!el) return;
    const track = el.querySelector('.chat-feed__track') ?? el.firstElementChild;
    if (!track) return;
    const ro = new ResizeObserver(() => {
      if (!playStickToBottomRef.current) return;
      scrollPlayToBottom();
    });
    // Composer panels can shrink the viewport without resizing its content.
    ro.observe(el);
    ro.observe(track);
    return () => ro.disconnect();
  }, [scrollPlayToBottom, selectedSessionId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = (await api('/api/optional-tool-groups')) as {
          enabled?: boolean;
          catalog?: { groups?: OptionalToolCatalogGroup[] };
        };
        if (cancelled) return;
        setOptionalToolGroupsFeature(data.enabled === true);
        setOptionalToolCatalog(data.catalog?.groups ?? []);
      } catch {
        if (!cancelled) {
          setOptionalToolGroupsFeature(false);
          setOptionalToolCatalog([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (selectedSessionId) {
      newChatTouched.current = false;
      return;
    }
    if (newChatTouched.current || !loopSettings.settings) return;
    const next = composerRunSelection({
      hasSession: false,
      touched: false,
      currentTaskMode: 'auto',
      currentSkillScope: 'full',
      currentEngine: 'legacy',
      savedTaskMode: loopSettings.settings.defaultTaskMode,
      savedSkillScope: loopSettings.settings.defaultSkillScope
    });
    setTaskMode(next.taskMode);
    setSkillScope(next.skillScope);
    setOrchestrationEngine(next.orchestrationEngine);
  }, [selectedSessionId, loopSettings.settings]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = (await api('/api/input-suggestion/settings')) as {
          settings?: { enabled?: boolean };
        };
        if (!cancelled && typeof data.settings?.enabled === 'boolean') {
          setSuggestionEnabled(data.settings.enabled);
        }
      } catch {
        /* default on */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    const load = async () => {
      const ticket = ++generation;
      try {
        const data = (await pollApi('/api/session-recap/settings')) as { settings?: { active?: boolean } };
        if (cancelled || ticket !== generation) return;
        setRecapActive(data.settings?.active === false ? false : true);
      } catch {
        if (!cancelled && ticket === generation) setRecapActive(true);
      }
    };
    void load();
    const onHash = () => {
      void load();
    };
    window.addEventListener('hashchange', onHash);
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', onHash);
    };
  }, []);

  const suggestionRaceNow = () => ({
    requestId: suggestionReqRef.current,
    sessionId: suggestionSessionRef.current ?? '',
    turnGeneration: suggestionTurnRef.current
  });

  const requestInputSuggestion = useCallback(async (sessionId: string) => {
    if (playSurface !== 'bot' || !suggestionEnabled) {
      setInputGhost(emptyGhost());
      return;
    }
    if (playInputLiveRef.current.trim()) return;
    suggestionAbortRef.current?.abort();
    const controller = new AbortController();
    suggestionAbortRef.current = controller;
    const requestId = suggestionReqRef.current + 1;
    suggestionReqRef.current = requestId;
    suggestionSessionRef.current = sessionId;
    const issued = { requestId, sessionId, turnGeneration: suggestionTurnRef.current };
    try {
      const data = (await api(`/api/sessions/${sessionId}/input-suggestion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId }),
        signal: controller.signal
      })) as { suggestion?: InputSuggestion | null; enabled?: boolean };
      if (typeof data.enabled === 'boolean') setSuggestionEnabled(data.enabled);
      if (!suggestionStillCurrent(issued, suggestionRaceNow())) return;
      if (playInputLiveRef.current.trim()) return;
      setInputGhost(ghostFromSuggestion(data.suggestion));
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      if (suggestionStillCurrent(issued, suggestionRaceNow())) setInputGhost(emptyGhost());
    } finally {
      if (suggestionAbortRef.current === controller) suggestionAbortRef.current = null;
    }
  }, [playSurface, suggestionEnabled]);

  requestInputSuggestionRef.current = requestInputSuggestion;

  useEffect(() => {
    suggestionAbortRef.current?.abort();
    suggestionAbortRef.current = null;
    suggestionReqRef.current += 1;
    suggestionTurnRef.current += 1;
    suggestionSessionRef.current = selectedSessionId;
    setInputGhost(emptyGhost());
    if (selectedSessionId && playSurface === 'bot' && suggestionEnabled) {
      void requestInputSuggestionRef.current(selectedSessionId);
    }
  }, [selectedSessionId, playSurface, suggestionEnabled]);

  const queryExecModeRef = useRef(queryExecMode);
  queryExecModeRef.current = queryExecMode;

  const updateSteerItem = useCallback(
    async (itemId: string, text: string) => {
      const sid = selectedSessionRef.current;
      if (!sid) return;
      const next = text.trim();
      if (!next) return;
      const data = (await api(`/api/sessions/${sid}/steer/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: next })
      })) as { item?: SteerInboxItem; inbox?: SteerInboxItem[] };
      if (Array.isArray(data.inbox)) {
        setSteerInbox(mapSteerInboxItems(data.inbox));
      } else if (data.item?.id) {
        setSteerInbox((prev) =>
          prev.map((item) => (item.id === itemId ? { ...item, text: data.item!.text || next } : item))
        );
      }
      setPlayStatus({ text: t('play.status.queueUpdated'), ok: true });
    },
    [selectedSessionRef, t]
  );

  const dropSteerItem = useCallback(
    async (itemId: string) => {
      const sid = selectedSessionRef.current;
      if (!sid) return;
      const data = (await api(`/api/sessions/${sid}/steer/${itemId}`, {
        method: 'DELETE'
      })) as { inbox?: SteerInboxItem[] };
      setSteerInbox((prev) => prev.filter((item) => item.id !== itemId));
      if (Array.isArray(data.inbox)) {
        setSteerInbox(mapSteerInboxItems(data.inbox));
      }
      setPlayStatus({ text: t('play.status.queueDropped'), ok: true });
    },
    [selectedSessionRef, t]
  );

  const setSteerItemMode = useCallback(
    async (itemId: string, mode: QueryExecMode) => {
      const sid = selectedSessionRef.current;
      if (!sid) return;
      if (mode === 'steering') {
        setSteerInbox((prev) => prev.map((item) => (item.id === itemId ? { ...item, mode } : item)));
        return;
      }
      const data = (await api(`/api/sessions/${sid}/steer/${itemId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'subagent' })
      })) as { spawned?: boolean; inbox?: SteerInboxItem[] };
      setSteerInbox((prev) => prev.filter((item) => item.id !== itemId));
      if (Array.isArray(data.inbox)) {
        setSteerInbox(mapSteerInboxItems(data.inbox));
      }
      setPlayStatus({
        text: data.spawned ? t('play.status.queuedSubagent') : t('play.status.queueDropped'),
        ok: true
      });
    },
    [selectedSessionRef, t]
  );

  const saveSteerInterruptPolicy = useCallback(async (next: SteerInterruptPolicy) => {
    setSteerPolicyBusy(true);
    try {
      await api('/api/loop/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steerInterruptPolicy: next })
      });
      await loopSettings.reload();
    } catch (err) {
      setPlayStatus({ text: err instanceof Error ? err.message : String(err), err: true });
    } finally {
      setSteerPolicyBusy(false);
    }
  }, [loopSettings]);

  const applyModelCatalog = useCallback((data: ModelProvidersResponse) => {
    setModelCatalog(data);
    const pickerOptions = catalogToPickerOptions(data);
    setModelOptions(pickerOptions);
    setModelRef((cur) => cur ? resolvePickerModelRef(pickerOptions, cur) : null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = (await api('/api/model-providers')) as ModelProvidersResponse;
        if (cancelled) return;
        applyModelCatalog(data);
      } catch {
        if (!cancelled) setModelOptions([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyModelCatalog]);

  useEffect(() => {
    playInputLiveRef.current = playInput;
  }, [playInput]);

  useEffect(() => {
    botIdRef.current = botId;
  }, [botId]);

  useEffect(() => {
    setReplyQuote(null);
    replyMemoryRef.current = emptyReplyQuoteMemory();
  }, [playSurface, botId, selectedSessionId]);

  const quoteReply = (quote: ReplyQuote) => setReplyQuote(quote);
  const cancelReplyQuote = () => setReplyQuote(null);

  useEffect(() => {
    setSpeechDictationAvailable(getSpeechRecognitionCtor() !== null);
  }, []);

  useEffect(() => {
    return () => {
      if (composerAckTimerRef.current != null) {
        clearTimeout(composerAckTimerRef.current);
        composerAckTimerRef.current = null;
      }
      const r = speechRecRef.current;
      speechRecRef.current = null;
      if (!r) return;
      try {
        r.onresult = null;
        r.onerror = null;
        r.onend = null;
        r.abort();
      } catch {
        try {
          r.stop();
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  const stopSpeechDictation = useCallback(() => {
    const r = speechRecRef.current;
    speechRecRef.current = null;
    if (!r) {
      setSpeechDictating(false);
      return;
    }
    try {
      r.onresult = null;
      r.onerror = null;
      r.onend = null;
      r.abort();
    } catch {
      try {
        r.stop();
      } catch {
        /* ignore */
      }
    }
    setSpeechDictating(false);
  }, []);

  const toggleSpeechDictation = useCallback(() => {
    if (speechRecRef.current) {
      stopSpeechDictation();
      return;
    }
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setPlayStatus({ text: t('play.status.speechUnsupported'), err: true });
      return;
    }
    speechPrefixRef.current = playInputLiveRef.current;
    speechFinalAccumRef.current = '';
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang =
      typeof navigator !== 'undefined' && navigator.language && navigator.language.length > 0
        ? navigator.language
        : 'zh-CN';
    rec.onresult = (ev) => {
      let interim = '';
      let deltaFinal = '';
      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        if (!res?.[0]) continue;
        const t = res[0].transcript;
        if (res.isFinal) deltaFinal += t;
        else interim += t;
      }
      speechFinalAccumRef.current += deltaFinal;
      const spoken = speechPrefixRef.current + speechFinalAccumRef.current + interim;
      playInputLiveRef.current = spoken;
      if (spoken.trim()) setInputGhost(emptyGhost());
      setPlayInput(spoken);
    };
    rec.onerror = (ev) => {
      if (ev.error === 'aborted' || ev.error === 'no-speech') return;
      setPlayStatus({ text: t('play.status.speechError', { error: ev.error }), err: true });
      stopSpeechDictation();
    };
    rec.onend = () => {
      if (speechRecRef.current !== rec) return;
      speechRecRef.current = null;
      setSpeechDictating(false);
    };
    try {
      rec.start();
      speechRecRef.current = rec;
      setSpeechDictating(true);
      setPlayStatus({ text: t('play.status.speechListening'), ok: true });
    } catch (e) {
      setPlayStatus({ text: e instanceof Error ? e.message : t('play.status.speechStartFailed'), err: true });
    }
  }, [stopSpeechDictation, t]);

  const draftSpot = composerDraftSpot({ sessionId: selectedSessionId, surface: playSurface, botId, openingBotId });
  const draftKey = draftSpot.key;
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const draftOwner = useRef<string | null>(null);
  useComposerDraftScope(
    draftSpot,
    [liveOwnerRef.current, draftOwner.current].includes(selectedSessionId),
    {
      read: () => ({
        text: playInput,
        imageAssetIds: pendingImageAssetIds,
        attachmentIds: pendingAttachmentIds,
        context: pendingContext
      }),
      apply: (draft) => {
        playInputLiveRef.current = draft.text;
        setPlayInput(draft.text);
        setPendingImageAssetIds(draft.imageAssetIds);
        setPendingAttachmentIds(draft.attachmentIds);
        setPendingContext(draft.context);
      },
      leave: () => {
        stopSpeechDictation();
        clearInputSuggestion();
      }
    }
  );

  useLayoutEffect(() => {
    draftOwner.current = null;
  }, [draftKey]);

  const toggleOptionalGroup = useCallback(
    async (groupId: string, on: boolean) => {
      const next = on
        ? [...new Set([...enabledOptionalGroupIds, groupId])]
        : enabledOptionalGroupIds.filter((id) => id !== groupId);
      setEnabledOptionalGroupIds(next);
      const sid = selectedSessionRef.current;
      if (sid && optionalToolGroupsFeature) {
        try {
          await api(`/api/sessions/${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabledOptionalToolGroups: next }),
          });
          await tick();
        } catch {
          setEnabledOptionalGroupIds(enabledOptionalGroupIds);
        }
      }
    },
    [enabledOptionalGroupIds, optionalToolGroupsFeature, selectedSessionRef, tick]
  );

  const saveModelRef = useCallback(
    async (next: ModelRef | null) => {
      const sid = selectedSessionRef.current;
      try {
        if (sid) {
          await api(`/api/sessions/${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelRef: next })
          });
        }
        setModelRef(next);
      } catch (e) {
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
      }
    },
    [selectedSessionRef]
  );

  const appliedTranscriptRef = useRef<ChatMessage[] | null>(null);
  const refreshPlayPanel = useCallback(async () => {
    const sid = selectedSessionRef.current;
    if (!sid) {
      setChromeSessionId(null);
      historySessionRef.current='';
      historyAutoBlockedRef.current = false;
      setHistoryError(false);
      setHistoryCursor(null);
      rememberCanonicalBotChat(null);
      setPlayTitle(t('play.empty.selectOrCreateSession'));
      setPlayMeta('');
      setSessionChrome(null);
      setSessionMessages([]);
      setOrchestrationEngine('legacy');
      setEnabledOptionalGroupIds([]);
      setModelViewPayload(null);
      setSessionFileArtifacts([]);
      setSteerInbox([]);
      setWorkspaceBinding(defaultWorkspaceBinding());
      setWorkspaceBindingBound(false);
      setWorkspaceAvailability(emptyWorkspaceAvailability());
      setBotModelOverride(null);
      loadedPinRef.current = { sid: '', pinned: false };
      appliedTranscriptRef.current = null;
      return;
    }
    const epoch = ++feedEpochRef.current;
    try {
      const data = (await api(`/api/sessions/${sid}?${sessionFeedSearch()}`)) as {
        session: {
          title: string;
          mode: string;
          status: string;
          agentId: string;
          createdAt?: string;
          updatedAt?: string;
          metadata?: Record<string, unknown>;
        };
        messages: ChatMessage[];
        hasMore?:boolean;nextCursor?:number|null;
        inbox?: SteerInboxItem[];
      };
      if (!pageEpochCurrent(selectedSessionRef.current, sid, feedEpochRef.current, epoch)) return;
      feedEpochRef.current = epoch + 1;
      rememberCanonicalBotChat(sid, data.session);
      const chrome = parseSessionChrome(data.session.metadata, data.session.status, {
        createdAt: data.session.createdAt,
        updatedAt: data.session.updatedAt
      });
      setPlayTitle(data.session.title || sid.slice(0, 12));
      setPlayMeta(`${data.session.mode} · ${data.session.status} · agent=${data.session.agentId}`);
      if (playSurface !== 'bot' && data.session.agentId) {
        setAgentId(data.session.agentId);
      }
      if (data.session.mode === 'task' || data.session.mode === 'chat') {
        setMode(data.session.mode);
      }
      const savedEngine =
        data.session.metadata?.orchestrationEngine ?? data.session.metadata?.orchestration_engine;
      const savedRunMode = parseLabTaskMode(
        data.session.metadata?.taskRunMode ?? data.session.metadata?.task_run_mode
      );
      const nextMode = savedRunMode ?? 'auto';
      setTaskMode(nextMode);
      setTaskModeBound(data.session.metadata?.taskRunModeBound === true);
      setWorkspaceBinding(parseWorkspaceBinding(data.session.metadata));
      setWorkspaceBindingBound(parseWorkspaceBindingBound(data.session.metadata));
      const savedScope = data.session.metadata?.skillScope ?? data.session.metadata?.skill_scope;
      setSkillScope(savedScope === 'requested' ? 'requested' : 'full');
      setOrchestrationEngine(
        savedEngine === 'ptc' ||
          (savedEngine !== 'legacy' && nextMode === 'dynamic_workflow')
          ? 'ptc'
          : 'legacy'
      );
      setChromeSessionId(sid);
      setSessionChrome(chrome);
      setGoalDraft(chrome.goalCondition ?? '');
      setAutonomyDraft(permissionToAutonomy(chrome.permissionMode));
      setBotModelOverride(parseBotModelOverride(data.session.metadata));
      const switching = historySessionRef.current !== sid;
      if (switching) { historyAutoBlockedRef.current = false; setHistoryError(false); }
      const incoming = (data.messages ?? []) as Array<ChatMessage & { id: string; seq?: number }>;
      if (switching) clearHeldAssistant();
      const planned = nextTranscriptWindow({
        sameSession: !switching,
        previous: historyMessagesRef.current as Array<ChatMessage & { id: string; seq?: number }>,
        incoming,
        hasMore: data.hasMore === true,
        nextCursor: data.nextCursor ?? null,
        previousCursor: historyCursorRef.current,
        stick: playStickToBottomRef.current,
        anchor: readFeedAnchor(playMessagesRef.current)
      });
      historySessionRef.current = sid;
      playStickToBottomRef.current = planned.stick;
      showLatestWhenStuck(planned.stick, setShowJumpToLatest);
      feedScrollIntentRef.current = planned.intent;
      const stamped = stampReplyQuotes(planned.messages, replyMemoryRef.current);
      appliedTranscriptRef.current = stamped;
      historyMessagesRef.current = stamped;
      if (!switching && heldSegmentsRef.current) {
        const pending = unpersistedAssistantText(stamped, heldSegmentsRef.current);
        heldSegmentsRef.current = pending ? heldSegmentsRef.current : null;
        setHeldAssistantText(pending);
      }
      setSessionMessages(stamped);
      setHistoryCursor(planned.cursor);
      setFeedRevision((revision) => revision + 1);
      setSteerInbox(mapSteerInboxItems(data.inbox));
      const eg = data.session.metadata?.enabledOptionalToolGroups;
      setEnabledOptionalGroupIds(Array.isArray(eg) ? eg.map(String) : []);
      const nextPin = parseBotModelOverride(data.session.metadata);
      const catalog = modelCatalogRef.current;
      const prevLoad = loadedPinRef.current;
      setModelRef((cur) =>
        resolveLoadedComposerModelRef({
          metadata: data.session.metadata,
          options: catalogToPickerOptions(catalog),
          catalogDefault: catalog?.catalog.defaultRef ?? null,
          current: cur,
          sameSession: prevLoad.sid === sid,
          pinLifted: prevLoad.sid === sid && prevLoad.pinned && !nextPin
        })
      );
      loadedPinRef.current = { sid, pinned: nextPin !== null };
      const panelCurrent = () => pageEpochCurrent(selectedSessionRef.current, sid, feedEpochRef.current, epoch + 1);
      await loadSessionPanelResource<SessionModelViewPayload | null>(
        async () => showModelView ? await api(`/api/sessions/${sid}/model-view`) as SessionModelViewPayload : null,
        panelCurrent, setModelViewPayload, null
      );
      await loadSessionPanelResource(
        async () => {
          const arts = await api(`/api/sessions/${sid}/artifacts`) as { artifacts?: Array<{ id: string; title?: string; fileName?: string }> };
          return (arts.artifacts ?? []).map(a => ({ id: a.id, title: a.title || a.fileName, handle: a.id }));
        },
        panelCurrent, setSessionFileArtifacts, []
      );
    } catch {
      if (!pageEpochCurrent(selectedSessionRef.current, sid, feedEpochRef.current, epoch)) return;
      setChromeSessionId(null);
      historySessionRef.current = '';
      setHistoryCursor(null);
      rememberCanonicalBotChat(null);
      setPlayTitle(t('play.status.loadFailed'));
      setPlayMeta('');
      setSessionChrome(null);
      setSessionMessages([]);
      setOrchestrationEngine('legacy');
      setTaskMode('auto');
      setSkillScope('full');
      setTaskModeBound(false);
      setWorkspaceBinding(defaultWorkspaceBinding());
      setWorkspaceBindingBound(false);
      setWorkspaceAvailability(emptyWorkspaceAvailability());
      setEnabledOptionalGroupIds([]);
      setModelViewPayload(null);
      setSessionFileArtifacts([]);
      setSteerInbox([]);
      appliedTranscriptRef.current = null;
    }
  }, [playSurface, selectedSessionRef, showModelView, t]);

  useEffect(() => {
    const onA2uiAction = (event: Event) => {
      const sessionId = readEventSessionId(event as CustomEvent<{ sessionId?: string }>);
      if (!a2uiActionTargetsSession(sessionId, selectedSessionRef.current)) return;
      // Reloads the transcript only. Does not claim, abort, or clear the live stream.
      void refreshPlayPanel();
      requestScrollPlayToBottom();
    };
    window.addEventListener(A2UI_ACTION_SUBMITTED_EVENT, onA2uiAction);
    return () => window.removeEventListener(A2UI_ACTION_SUBMITTED_EVENT, onA2uiAction);
  }, [refreshPlayPanel, requestScrollPlayToBottom, selectedSessionRef]);

  useEffect(() => {
    const sid = selectedSessionRef.current;
    if (!sid) return;
    let cancelled = false;
    const pullChrome = async () => {
      try {
        const data = (await pollApi(`/api/sessions/${sid}?includeMessages=false`)) as {
          session: {
            title?: string;
            status: string;
            createdAt?: string;
            updatedAt?: string;
            metadata?: Record<string, unknown>;
          };
          inbox?: SteerInboxItem[];
        };
        noteSessionStatus(sid, data.session.status);
        if (cancelled || selectedSessionRef.current !== sid) return;
        if (data.session.title) {
          setPlayTitle((prev) => (prev === data.session.title ? prev : data.session.title!));
        }
        const nextChrome = parseSessionChrome(data.session.metadata, data.session.status, {
          createdAt: data.session.createdAt,
          updatedAt: data.session.updatedAt
        });
        setSessionChrome((prev) => (
          prev?.status === nextChrome.status && prev.updatedAt === nextChrome.updatedAt && prev.usageCostUsd === nextChrome.usageCostUsd
            ? prev
            : nextChrome
        ));
        setSteerInbox(mapSteerInboxItems(data.inbox));
      } catch {
        /* open-page chrome pull is best-effort */
      }
    };
    // Idle: the session list already reports a status change within one refresh, so this one can wait.
    const stop = startPollTimer({ run: pullChrome, ...sessionPollPace(sid, 2000, 6000) });
    return () => {
      cancelled = true;
      stop();
    };
  }, [selectedSessionId, selectedSessionRef]);

  useEffect(() => {
    noteLocalSending(selectedSessionRef.current, playSending);
  }, [playSending, selectedSessionRef]);

  useEffect(() => {
    publishImmediateSteer();
  }, [playSurface, botId, selectedSessionId]);

  useEffect(() => {
    const sid = selectedSessionId;
    const wanted = steerTextForSession(sid);
    if (!sid || !wanted || !scopedOptimistic) return;
    const known = pendingSteerKnownIdsRef.current;
    let cancelled = false;
    const current = () => !cancelled && selectedSessionRef.current === sid &&
      steerTextForSession(sid) === wanted && pendingSteerKnownIdsRef.current === known;
    const look = async () => {
      try {
        const data = (await api(`/api/sessions/${sid}?${sessionFeedSearch()}`)) as { messages?: ChatMessage[] };
        if (!current()) return;
        if (!steerMessageLanded(data.messages ?? [], wanted, known)) return;
        await refreshPlayPanel();
        finishSteerLanding(scopedOptimistic, current());
      } catch {
        /* steer landing is best-effort */
      }
    };
    void look();
    const timer = setInterval(() => void look(), 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [scopedOptimistic, selectedSessionId, refreshPlayPanel, selectedSessionRef]);

  const saveGoalCondition = useCallback(
    async (condition: string) => {
      const sid = selectedSessionRef.current;
      if (!sid) return;
      const cond = condition.trim();
      try {
        await api(`/api/sessions/${sid}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            cond
              ? { goalCondition: cond, goalEnabled: true }
              : { goalCondition: '', goalEnabled: false }
          )
        });
        await refreshPlayPanel();
      } catch (e) {
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
        await refreshPlayPanel();
      }
    },
    [refreshPlayPanel, selectedSessionRef]
  );

  const persistPendingStrategy = useCallback(
    async (sid: string) => {
      const goal = goalDraft.trim();
      await api(`/api/sessions/${sid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          permissionMode: autonomyToPermission(autonomyDraft),
          ...(autonomyDraft === 'autonomous' ? { confirmBypass: true } : {}),
          ...(goal ? { goalCondition: goal, goalEnabled: true } : {})
        })
      });
    },
    [autonomyDraft, goalDraft]
  );

  const saveAutonomy = useCallback(
    async (level: AutonomyLevel) => {
      const previous = autonomyDraft;
      setAutonomyDraft(level);
      const sid = selectedSessionRef.current;
      if (!sid) return;
      try {
        await api(`/api/sessions/${sid}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            permissionMode: autonomyToPermission(level),
            ...(level === 'autonomous' ? { confirmBypass: true } : {})
          })
        });
        await refreshPlayPanel();
      } catch (e) {
        setAutonomyDraft(previous);
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
        await refreshPlayPanel();
      }
    },
    [autonomyDraft, refreshPlayPanel, selectedSessionRef]
  );

  const saveTaskMode = useCallback(
    async (next: LabTaskMode) => {
      if (!selectedSessionRef.current) newChatTouched.current = true;
      const previousMode = taskMode;
      const previousEngine = orchestrationEngine;
      setTaskMode(next);
      const nextEngine = next === 'dynamic_workflow' ? 'ptc' : 'legacy';
      setOrchestrationEngine(nextEngine);
      const sid = selectedSessionRef.current;
      if (!sid) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(orchestrationBody(next, nextEngine, skillScope))
        });
        await refreshPlayPanel();
      } catch (e) {
        setTaskMode(previousMode);
        setOrchestrationEngine(previousEngine);
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
        await refreshPlayPanel();
      }
    },
    [orchestrationEngine, refreshPlayPanel, selectedSessionRef, skillScope, taskMode]
  );

  const saveWorkspaceBinding = useCallback(
    async (next: WorkspaceBinding) => {
      await persistWorkspaceBindingUpdate({
        next,
        previous: workspaceBindingRef.current,
        sid: selectedSessionRef.current,
        seqRef: workspaceSaveSeqRef,
        savingRef: workspaceSavingRef,
        setBinding: setWorkspaceBinding,
        setSaving: setWorkspaceSaving,
        setStatus: setPlayStatus,
        refresh: refreshPlayPanel
      });
    },
    [refreshPlayPanel, selectedSessionRef]
  );

  const saveSkillScope = useCallback(
    async (next: LabSkillScope) => {
      if (!selectedSessionRef.current) newChatTouched.current = true;
      const previous = skillScope;
      setSkillScope(next);
      const sid = selectedSessionRef.current;
      if (!sid) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ skillScope: next })
        });
      } catch (e) {
        setSkillScope(previous);
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
        await refreshPlayPanel();
      }
    },
    [refreshPlayPanel, selectedSessionRef, skillScope]
  );

  const saveOrchestrationEngine = useCallback(
    async (engine: OrchestrationEngine) => {
      if (!selectedSessionRef.current) newChatTouched.current = true;
      const previousEngine = orchestrationEngine;
      const previousMode = taskMode;
      setOrchestrationEngine(engine);
      const nextMode = engine === 'ptc' ? 'dynamic_workflow' : taskMode;
      if (engine === 'ptc') setTaskMode('dynamic_workflow');
      const sid = selectedSessionRef.current;
      if (!sid) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(orchestrationBody(nextMode, engine, skillScope))
        });
        await refreshPlayPanel();
      } catch (e) {
        setOrchestrationEngine(previousEngine);
        setTaskMode(previousMode);
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
        await refreshPlayPanel();
      }
    },
    [orchestrationEngine, refreshPlayPanel, selectedSessionRef, skillScope, taskMode]
  );

  const setExecutionMode = useCallback(
    async (nextAgentId: string, nextMode: 'chat' | 'task' = 'chat') => {
      const previousAgent = agentId;
      const previousMode = mode;
      const previousEngine = orchestrationEngine;
      setAgentId(nextAgentId);
      setMode(nextMode);
      const nextEngine = nextMode === 'task' ? orchestrationEngine : 'legacy';
      if (nextMode !== 'task') setOrchestrationEngine('legacy');
      const sid = selectedSessionRef.current;
      if (sid && !playSending && !waitTyping) {
        try {
          await api(`/api/sessions/${sid}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              agentId: nextAgentId,
              mode: nextMode,
              ...orchestrationBody(taskMode, nextEngine, skillScope)
            }),
          });
          setPlayMeta((prev) => `${nextMode} · ${prev.split(' · ')[1] || 'idle'} · agent=${nextAgentId}`);
        } catch (e) {
          setAgentId(previousAgent);
          setMode(previousMode);
          setOrchestrationEngine(previousEngine);
          setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
          await refreshPlayPanel();
        }
      }
    },
    [agentId, mode, orchestrationEngine, playSending, refreshPlayPanel, selectedSessionRef, skillScope, taskMode, waitTyping]
  );

  const toggleModelView=async(show:boolean)=>{setShowModelView(show);if(!show)return;const sid=selectedSessionRef.current;if(!sid)return;try{const data=await api(`/api/sessions/${sid}/model-view`) as SessionModelViewPayload;if(selectedSessionRef.current===sid)setModelViewPayload(data);}catch(error){setPlayStatus({text:String(error),err:true});}};

  const loadOlderHistory = async (reason: 'scroll' | 'auto' = 'scroll') => {
    const sid = selectedSessionRef.current;
    const cursor = historyCursorRef.current;
    if (!canRequestOlderPage({
      sessionId: sid,
      cursor,
      loading: historyLoadingRef.current,
      reason,
      blocked: historyAutoBlockedRef.current,
      loadedSessionId: historySessionRef.current
    })) return;
    const epoch = feedEpochRef.current;
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    setHistoryError(false);
    try {
      const data = (await api(`/api/sessions/${sid}?${sessionFeedSearch(cursor)}`)) as {
        messages: ChatMessage[];
        hasMore: boolean;
        nextCursor: number | null;
      };
      if (!pageEpochCurrent(selectedSessionRef.current, sid!, epoch, feedEpochRef.current, historySessionRef.current)) return;
        const older = (data.messages ?? []) as Array<ChatMessage & { id: string }>;
      const planned = planFeedScroll('prepend', playStickToBottomRef.current, readFeedAnchor(playMessagesRef.current));
      playStickToBottomRef.current = planned.stick;
      showLatestWhenStuck(planned.stick, setShowJumpToLatest);
      feedScrollIntentRef.current = planned.intent;
      setSessionMessages((prev) =>
        stampReplyQuotes(prependHistoryPage(prev as Array<ChatMessage & { id: string }>, older), replyMemoryRef.current)
      );
      setHistoryCursor(data.hasMore ? data.nextCursor : null);
      historyAutoBlockedRef.current = false;
      setFeedRevision((revision) => revision + 1);
    } catch {
      if (!pageEpochCurrent(selectedSessionRef.current, sid!, epoch, feedEpochRef.current, historySessionRef.current)) return;
      historyAutoBlockedRef.current = true;
      setHistoryError(true);
    } finally {
      historyLoadingRef.current = false;
      setHistoryLoading(false);
    }
  };

  const applyBotSelection = useCallback((bot: BotInfo | null) => {
    if (!bot) {
      botIdRef.current = '';
      setBotId('');
      return;
    }
    try { localStorage.setItem('lab.selectedBot', bot.id); } catch {}
    botIdRef.current = bot.id;
    setBotId(bot.id);
    setAgentId(bot.agentId);
    setMode('chat');
    setOrchestrationEngine('legacy');
  }, []);

  const openBotSession = useCallback(
    async (id: string, { liveGen, existing, onBound }: BotOpenOptions = {}): Promise<{ bot: BotInfo; sessionId: string }> => {
      const requestId = ++botOpenRequestRef.current;
      const selectedAtStart = selectedSessionRef.current;
      const generation = liveGen ?? liveGenRef.current;
      const data = await readOpenedBot(id, existing);
      const opened = parseOpenBotResponse(data);
      if (!botOpenApplies(requestId, botOpenRequestRef.current, selectedAtStart, selectedSessionRef.current, liveTurnCurrent(generation))) return opened;
      applyBotSelection(opened.bot);
      upsertBot?.(opened.bot);
      if (liveGen !== undefined) liveOwnerRef.current = opened.sessionId;
      onBound?.(opened.sessionId);
      selectedSessionRef.current = opened.sessionId;
      setSelectedSessionId(opened.sessionId);
      return opened;
    },
    [applyBotSelection, selectedSessionRef, setSelectedSessionId, upsertBot]
  );

  const selectBot = useCallback(
    async (id: string, options?: Omit<BotOpenOptions, 'liveGen'>) => {
      // Invalidate pending opens and stream callbacks as soon as selection is requested.
      botOpenRequestRef.current += 1;
      liveGenRef.current += 1;
      liveOwnerRef.current = null;
      pendingSteerTextRef.current = null;
      pendingSteerSessionRef.current = null;
      clearHeldAssistant();
      clearStreamingShell();
      setPlaySending(false);
      if (!id) {
        applyBotSelection(null);
        return;
      }
      try {
        onPlaySurfaceChange?.('bot');
        await openBotSession(id, options);
        requestScrollPlayToBottom();
        sessionListStickTopRef.current = true;
        await refreshPlayPanel();
      } catch (e) {
        setPlayStatus({ text: e instanceof Error ? e.message : String(e), err: true });
      }
    },
    [applyBotSelection, onPlaySurfaceChange, openBotSession, requestScrollPlayToBottom, sessionListStickTopRef, refreshPlayPanel]
  );

  /**
   * E11: read an SSE stream with bounded retry on transport failure.
   *
   * SSE itself is built for browser auto-reconnect via EventSource, but we use
   * `fetch` (POST body required) which closes on network drop without notice.
   * We retry the POST up to 3 times with 1s / 3s / 10s backoff so a daemon
   * restart or transient blip doesn't strand the chat panel mid-stream.
   *
   * Caveats:
   *   - Only the *initial* request is retried. Once the stream starts emitting,
   *     a mid-stream disconnect raises and shows the user — auto-replaying
   *     would risk double-billing the model.
   *   - Aborted-by-user (composer cleared etc.) is NOT retried.
   */
  const RECONNECT_DELAYS_MS = [1000, 3000, 10000];

  const readSseFetch = async (
    url: string,
    body: unknown,
    onSession: ((id: string) => void) | undefined,
    opts: { onReady?: () => void; signal?: AbortSignal; extraAttempts?: number; liveGen: number }
  ) => {
    const streamGeneration = opts.liveGen;
    const throwIfAborted = () => {
      if (opts?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    };
    const isAbort = (err: unknown) =>
      opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError');
    let res: Response | undefined;
    let lastErr: unknown;
    const extraAttempts = opts?.extraAttempts ?? RECONNECT_DELAYS_MS.length;
    for (let attempt = 0; attempt <= extraAttempts; attempt++) {
      throwIfAborted();
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: opts?.signal
        });
        if (res.ok) break;
        // 4xx client errors (except 408/425 which are transient) are terminal:
        // validation failures, rate-limits (429 with Retry-After), auth errors, etc.
        // Surfacing immediately avoids the 14-second blind retry loop.
        if (res.status < 500 && res.status !== 408 && res.status !== 425) {
          // Throw OUTSIDE the try-catch so the loop exits immediately.
          lastErr = new Error(`SSE handshake failed: HTTP ${res.status}`);
          break;
        }
        lastErr = new Error(`SSE handshake HTTP ${res.status}`);
      } catch (err) {
        if (isAbort(err)) throw err;
        lastErr = err;
      }
      if (attempt < extraAttempts) {
        await new Promise((r) => setTimeout(r, RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]));
      }
    }
    if (!res || !res.ok) {
      throw lastErr ?? new Error('SSE connection failed');
    }
    const segments: StreamSegment[] = [];
    let retry: RetryProgress | undefined;
    let lastRetry: RetryProgress | undefined;
    let streamIdentityEnabled = false;
    let turnCheckpoint = streamCheckpoint(segments);
    let shotSeal = streamCheckpoint(segments);
    let idCounter = 0;
    const nextId = () => `s-${++idCounter}`;

    streamSegmentsRef.current = segments;
    modelShotOpenRef.current = false;
    if (steerSplitRef.current) publishSteerSplit({ prefix: 0, holdOpen: false });
    const sync = () => {
      if (!liveTurnOnScreen(streamGeneration)) return;
      streamSegmentsRef.current = segments;
      if (steerSplitRef.current?.holdOpen) {
        steerSplitRef.current = { prefix: segments.length, holdOpen: true };
      }
      setStreamOverlay({ segments: [...segments], retry });
    };

    let sawTerminal = false;
    let streamSessionId: string | undefined;
    const resumeSessionId = sessionIdFromStreamUrl(url);
        type SseEventPayload = {
          type?: string;
          messageId?: string;
          durableAssistantIds?: boolean;
          text?: string;
          message?: string;
          toolCallId?: string;
          name?: string;
          argumentsFragment?: string;
          surfaceId?: string;
          envelope?: Record<string, unknown>;
          session?: { id: string; title?: string; status?: string; metadata?: Record<string, unknown>; createdAt?: string; updatedAt?: string };
        };

    const applySseControl = (event: string, p: SseEventPayload) => {
        if (event === 'ready') {
          opts?.onReady?.();
        }
        if (event === 'session' && p.session && typeof p.session === 'object') {
          const view = p.session as { id?: string; title?: string; status?: string; metadata?: Record<string, unknown>; createdAt?: string; updatedAt?: string };
          if (view.id && selectedSessionRef.current === view.id) {
            if (view.title) setPlayTitle(view.title);
            if (view.status) {
              setSessionChrome(parseSessionChrome(view.metadata, view.status, {
                createdAt: view.createdAt,
                updatedAt: view.updatedAt
              }));
            }
          }
        }
        if (event === 'error') {
          const raw = typeof p.message === 'string' && p.message.trim() ? p.message.trim() : 'stream error';
          const failure = lastRetry?.phase === 'failed' ? lastRetry : undefined;
          const message = failure?.reason === 'exhausted'
            ? t('play.retry.exhausted', { requests: failure.requests, reason: failure.message })
            : failure?.reason === 'wait_limit'
              ? t('play.retry.waitLimit', { requests: failure.requests, reason: failure.message })
              : lastRetry?.phase === 'cancelled' ? t('play.retry.stopped')
              : t('play.status.runFailed', { error: modelErrorText(raw, t) });
          throw new PlayStreamError(message);
        }
    };
    const applySseSaved = (event: string, p: SseEventPayload) => {
      streamIdentityEnabled = streamIdentityEnabled || streamSupportsSavedIdentity(event, p);
      if (!applySavedStreamEvent(event, p, segments, shotSeal)) return;
      streamIdentityEnabled = true;
      turnCheckpoint = streamCheckpoint(segments);
      sync();
    };
    const applySseModelText = (event: string, p: SseEventPayload) => {
        if (event === 'model' && p.type === 'model_retry') {
          const progress = readRetryProgress(p);
          if (progress) {
            lastRetry = progress;
            retry = ['waiting', 'requesting', 'switching'].includes(progress.phase) ? progress : undefined;
            sync();
          }
        }
        if (event === 'model' && p.type === 'done') {
          retry = undefined;
          lastRetry = undefined;
          sync();
          shotSeal = streamCheckpoint(segments);
          turnCheckpoint = checkpointAfterModelDone(segments, turnCheckpoint, streamIdentityEnabled);
          modelShotOpenRef.current = false;
          const split = steerSplitRef.current;
          if (split?.holdOpen) publishSteerSplit({ prefix: segments.length, holdOpen: false });
        }
        if (event === 'model' && (p.type === 'text_delta' || p.type === 'reasoning_delta' || p.type === 'tool_call_start')) {
          modelShotOpenRef.current = true;
        }
        if (event === 'model' && p.type === 'stream_reset') {
          rollbackToCheckpoint(segments, turnCheckpoint);
          shotSeal = streamCheckpoint(segments);
          sync();
        }
        if (event === 'model' && p.type === 'text_delta') {
          const delta = p.text ?? '';
          const last = segments[segments.length - 1];
          if (streamTailCanMerge(last, 'text')) {
            const text = last as Extract<StreamSegment, {kind: 'text'}>;
            text.raw = collapseRepeatedLines(text.raw + delta);
            text.html = renderMarkdown(stripVisibleClockMarks(text.raw) || '…');
          } else {
            const raw = collapseRepeatedLines(delta);
            segments.push({ ...pendingStreamIdentity(streamIdentityEnabled), kind: 'text', id: nextId(), raw, html: renderMarkdown(stripVisibleClockMarks(raw) || '…') });
          }
          sync();
        }
        if (event === 'model' && p.type === 'reasoning_delta') {
          const delta = p.text ?? '';
          const last = segments[segments.length - 1];
          if (streamTailCanMerge(last, 'reasoning')) {
            (last as Extract<StreamSegment, {kind: 'reasoning'}>).text += delta;
          } else {
            segments.push({ ...pendingStreamIdentity(streamIdentityEnabled), kind: 'reasoning', id: nextId(), text: delta });
          }
          sync();
        }
    };
    const applySseModelTools = (event: string, p: SseEventPayload) => {
        if (event === 'model' && p.type === 'tool_call_start') {
          const toolCallId = p.toolCallId ?? nextId();
          segments.push({ ...pendingStreamIdentity(streamIdentityEnabled), kind: 'tool', id: nextId(), toolCallId, name: p.name ?? 'unknown', args: '' });
          sync();
        }
        if (event === 'model' && p.type === 'tool_call_delta') {
          const tcid = p.toolCallId ?? '';
          const frag = p.argumentsFragment ?? '';
          for (let i = segments.length - 1; i >= 0; i--) {
            const s = segments[i];
            if (s.kind === 'tool' && s.toolCallId === tcid) {
              s.args += frag;
              break;
            }
          }
          sync();
        }
        if (event === 'model' && p.type === 'a2ui_message' && p.surfaceId && p.envelope) {
          // Coalesce by surfaceId so the streamed surface re-renders in place.
          const existing = segments.find((s) => s.kind === 'a2ui' && s.surfaceId === p.surfaceId);
          // Catalog id is on createSurface; later envelopes carry just surfaceId.
          const csCat = (p.envelope as { createSurface?: { catalogId?: string } }).createSurface?.catalogId;
          if (existing && existing.kind === 'a2ui') {
            if (csCat) existing.catalogId = csCat;
            existing.envelopes.push(p.envelope);
          } else {
            segments.push({
              kind: 'a2ui',
              id: nextId(),
              surfaceId: p.surfaceId,
              catalogId: csCat ?? '',
              envelopes: [p.envelope]
            });
          }
          sync();
        }
        if (isSessionResult(event, p)) {
          const sid = p.session.id;
          assertSessionClaim(streamGeneration, sid);
          setPendingOptimistic((pending) => bindOptimisticToSession(pending, sid));
          liveOwnerRef.current = sid;
          onSession?.(sid);
          selectedSessionRef.current = sid;
          setSelectedSessionId(sid);
        }
    };

    const handleSseEvent = (event: string, payload: unknown) => {
      const p = payload as SseEventPayload;
      if (!liveTurnOnScreen(streamGeneration)) return;
      sawTerminal = nextTerminalSseFlag(sawTerminal, event);
      streamSessionId = sseSessionId(event, p) ?? streamSessionId;
      applySseControl(event, p);
      applySseSaved(event, p);
      applySseModelText(event, p);
      applySseModelTools(event, p);
    };
    await readPlayStreamWithDrain(res, handleSseEvent, {
      signal: opts?.signal,
      canResume: () => Boolean(playDrainResumeRequest(streamSessionId ?? resumeSessionId)),
      resume: () => fetchPlayStreamResume(
        playDrainResumeRequest(streamSessionId ?? resumeSessionId),
        opts?.signal,
      ),
    });
    return { endedCleanly: sawTerminal };
  };

  /**
   * Listen for the run that an ask_user approve/reject is about to start.
   * `ready` resolves once the server is subscribed, before that run begins.
   */
  const reportFollowError = (error: unknown, controller: AbortController, generation: number) => {
    if (controller.signal.aborted || !liveTurnOnScreen(generation)) return;
    if (error instanceof Error && error.name === 'AbortError') return;
    setPlayStatus({ text: String(error), err: true });
  };

  const finishFollow = async (controller: AbortController, generation: number, claimedHere: boolean) => {
    if (liveFollowRef.current?.controller !== controller) return;
    liveFollowRef.current = null;
    if (!liveTurnCurrent(generation)) return;
    const segments = snapshotStreamText();
    if (shouldTickLiveArm(true, controller.signal.aborted)) {
      await refreshPlayPanel();
    }
    if (!liveTurnCurrent(generation)) return;
    settleHeld(segments, appliedTranscriptRef.current ?? historyMessagesRef.current);
    clearStreamingShell();
    if (claimedHere) liveOwnerRef.current = null;
    if (!controller.signal.aborted) {
      const sid = selectedSessionRef.current;
      if (
        sid &&
        shouldRefreshSuggestion({
          botChat: playSurface === 'bot',
          enabled: suggestionEnabled,
          draft: playInputLiveRef.current,
          busy: false,
          hasSuggestion: Boolean(ghostText(inputGhostRef.current))
        })
      ) {
        void requestInputSuggestionRef.current(sid);
      }
    }
  };

  const armLiveSessionStream = (sessionId: string): LiveStreamArm => {
    const current = liveFollowRef.current;
    if (!canFollowSession(selectedSessionRef.current, sessionId)) return { ready: Promise.resolve(), cancel: () => undefined };
    if (activeFollowMatches(current, sessionId)) {
      return {
        ready: current!.ready,
        cancel: () => current!.controller.abort()
      };
    }
    current?.controller.abort();
    const controller = new AbortController();
    let resolveReady: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      const finish = () => resolve();
      resolveReady = finish;
      setTimeout(finish, 4000);
    });
    const follow = { sessionId, controller, ready };
    liveFollowRef.current = follow;
    const alreadyOwner = liveOwnerRef.current === sessionId;
    const generation = generationForArm(alreadyOwner, liveGenRef.current, () => claimLiveTurn(sessionId));
    setStreamOverlay({ segments: [] });
    const { url, body } = liveSessionFollowRequest(sessionId);
    void (async () => {
      try {
        await readSseFetch(url, body, undefined, {
          signal: controller.signal,
          extraAttempts: 0,
          onReady: () => resolveReady(),
          liveGen: generation
        });
      } catch (error) {
        reportFollowError(error, controller, generation);
      } finally {
        resolveReady();
        await finishFollow(controller, generation, !alreadyOwner);
      }
    })();
    return { ready, cancel: () => controller.abort() };
  };

  const armLiveSessionStreamRef = useRef(armLiveSessionStream);
  armLiveSessionStreamRef.current = armLiveSessionStream;

  useEffect(() => {
    const sid = selectedSessionId;
    if (!sid || chromeSessionId !== sid) return;
    if (!shouldResumeRunningTurn({
      status: sessionChrome?.status,
      locallySending: playSendingLiveRef.current,
      sharedStatus: sharedSessionStatus
    })) {
      return;
    }
    const armed = armLiveSessionStreamRef.current(sid);
    return () => {
      // Stop watching only. Closing this follow socket does not cancel the server run.
      armed.cancel();
    };
  }, [selectedSessionId, chromeSessionId, sessionChrome?.status, sharedSessionStatus]);

  const bodyForSend = () => {
    const selection = composerRunSelection({
      hasSession: Boolean(selectedSessionRef.current),
      touched: newChatTouched.current,
      currentTaskMode: taskMode,
      currentSkillScope: skillScope,
      currentEngine: orchestrationEngine,
      savedTaskMode: loopSettings.settings?.defaultTaskMode,
      savedSkillScope: loopSettings.settings?.defaultSkillScope,
      settingsLoaded: loopSettings.settings != null
    });
    if (selection.deferred) return {};
    return orchestrationBody(selection.taskMode, selection.orchestrationEngine, selection.skillScope);
  };

  const ensurePlaySessionForImages = async (): Promise<string> => {
    if (selectedSessionRef.current) return selectedSessionRef.current;
    const activeBotId = playSurface === 'bot' ? botIdRef.current : '';
    if (activeBotId) {
      const opened = await openBotSession(activeBotId);
      requestScrollPlayToBottom();
      sessionListStickTopRef.current = true;
      await tick({ includePlayPanel: true });
      return opened.sessionId;
    }
    const data = (await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode,
        title: mode === 'task' ? t('play.status.newTask') : t('play.status.newSession'),
        agentId: resolveComposerAgentId(agentId, agents),
        autoRun: false,
        background: false,
        ...optionalGroupsBody(optionalToolGroupsFeature, enabledOptionalGroupIds),
        ...bodyForSend(),
        ...modelRefBody(modelRefForSend),
        ...workspaceBindingBody(workspaceBinding),
      }),
    })) as { session: { id: string } };
    const sid = data.session.id;
    adoptUploadSession(sid);
    await persistPendingStrategy(sid);
    return sid;
  };

  const adoptUploadSession = (sid: string) => {
    if (draftKeyRef.current !== draftKey) return;
    draftOwner.current = sid;
    selectedSessionRef.current = sid;
    setSelectedSessionId(sid);
    requestScrollPlayToBottom();
    sessionListStickTopRef.current = true;
    void tick({ includePlayPanel: true });
  };

  const messageRetryLock = useRef(false);
  const retryBusy = messageRetryBusy(playSending, sessionChrome?.status, sharedSessionStatus);
  const retryBusyRef = useRef(retryBusy);
  retryBusyRef.current = retryBusy;
  const retryUserMessage = (sessionId: string, message: ChatMessage) => runMessageRetry({
    lock: messageRetryLock,
    selected: () => selectedSessionRef.current,
    busy: () => retryBusyRef.current,
    run: async (sid, original) => {
      const generation = claimLiveTurn(sid);
      setPlaySending(true);
      clearHeldAssistant();
      setStreamOverlay({ segments: [] });
      setPlayStatus({ text: '' });
      setPendingOptimistic({ sessionId: sid, text: userMessageText(original) });
      requestScrollPlayToBottom();
      try {
        await readSseFetch(
          `/api/sessions/${encodeURIComponent(sid)}/stream`, retryMessageBody(original), undefined,
          { liveGen: generation, extraAttempts: 0 }
        );
      } catch (error) {
        await runIf(liveTurnOnScreen(generation), async () => {
          setPlayStatus({ text: modelErrorText(String(error), t), err: true });
        });
        throw error;
      } finally {
        const segments = snapshotStreamText();
        try { await runIf(liveTurnOnScreen(generation), refreshPlayPanel); }
        finally {
          await runIf(liveTurnOnScreen(generation), async () => {
            settleHeld(segments, historyMessagesRef.current);
          });
          finishLiveTurn(generation);
        }
      }
    }
  }, sessionId, message);

  const sendBotCommand = async (commandBotId: string, text: string) => {
      stopSpeechDictation();
      const generation = claimLiveTurn(liveTurnOwnerId(selectedSessionRef.current));
      setPlaySending(true);
      try {
        let sid = selectedSessionRef.current;
        if (!sid) {
          sid = (await openBotSession(commandBotId, { liveGen: generation })).sessionId;
          assertLiveTurn(generation);
        }
        const data = (await api(`/api/sessions/${sid}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text, autoRun: false })
        })) as {
          command?: {
            code?: string;
            ok?: boolean;
            arg?: string;
            modelOverride?: { modelId?: string } | null;
          };
        };
        assertLiveTurn(generation);
        acknowledgeBotFirstTask(playSurface);
        acknowledgeLocalSendCommitted();
        clearComposerOnly();
        clearStreamingShell();
        const status = botComposerStatusText(t, data.command);
        setPlayStatus({ text: status.text, ok: !status.err, err: status.err });
        sessionListStickTopRef.current = true;
        await tick({ includePlayPanel: true });
      } catch (err) {
        if (!liveTurnOnScreen(generation)) return;
        setPlayStatus({ text: botPinErrorText(t, err, String(err)), err: true });
      } finally {
        finishLiveTurn(generation);
      }
  };

  const uploads = useChatAttachments({
    ensureSession: ensurePlaySessionForImages, activeSession: () => selectedSessionRef.current,
    draftKey,
    add: id => setPendingAttachmentIds(current => appendUnique(current, id)),
    remove: id => setPendingAttachmentIds(current => current.filter(item => item !== id)),
    addImage: id => setPendingImageAssetIds(current => appendUnique(current, id)),
    removeImage: id => setPendingImageAssetIds(current => current.filter(item => item !== id)),
    report: setPlayStatus
  });

  function holdOptimisticMedia(items: PendingMediaItem[]) {
    optimisticMediaRef.current = items;
    setOptimisticMedia(items);
  }

  function releaseOptimisticMedia() {
    for (const item of optimisticMediaRef.current) releaseObjectUrl(item.previewUrl);
    holdOptimisticMedia([]);
  }

  function restoreOptimisticMedia() {
    uploads.restorePreviews(optimisticMediaRef.current);
    holdOptimisticMedia([]);
  }

  releaseOptimisticRef.current = releaseOptimisticMedia;
  releasePendingMediaRef.current = () => uploads.releasePreviews();

  useEffect(() => () => {
    for (const item of optimisticMediaRef.current) releaseObjectUrl(item.previewUrl);
  }, []);

  const sendPlayMessage = async () => {
    const text = goalMessage(composerMessageToSend(playInput), playSurface === 'bot' ? selectedGoalId : null);
    const quoteSnapshot = replyQuoteRef.current;
    const replyFields = withReplyTo({}, quoteSnapshot);
    const sentText = text || '(attachment)';
    const consumeQuote = () => {
      if (!quoteSnapshot) return;
      rememberPendingReply(
        replyMemoryRef.current,
        sentText,
        quoteSnapshot,
        historyMessagesRef.current.map((message) => messageId(message)).filter(Boolean)
      );
      setReplyQuote(null);
    };
    const imageAssetIds = [...pendingImageAssetIds];
    const attachmentIds = [...pendingAttachmentIds];
    const contextSnapshot = pendingContext;
    const contextSources = contextSourcesForSend(pendingContext);
    const contextFields = contextSourcesBody(contextSources);
    const contextLabels = [...contextLabelsOf(contextSources), ...attachmentContextLabels(attachmentIds, uploads.labels, uploads.mediaAttachmentIds())];
    const hasAttachments = composerHasAttachments(imageAssetIds, attachmentIds, contextSources);
    if (!recapCommandShouldSend(composerMessageToSend(playInput), hasAttachments, recapActiveRef.current !== false)) {
      clearComposerOnly();
      setRecapNonce((n) => n + 1);
      return;
    }
    const submission = contextSubmission(text, contextSources, hasAttachments);
    const commandBotId = playSurface === 'bot' ? botIdRef.current : '';
    if (
      planBotComposerSend({
        botSelected: Boolean(commandBotId),
        text,
        hasAttachments
      }) === 'command'
    ) {
      await sendBotCommand(commandBotId, text);
      return;
    }
    const preSendBlock = resolvePreSendBlock({
      workspaceBlocked: workspaceAvailability.blocked,
      workspaceReason: workspaceAvailability.reason,
      workspaceSaving: workspaceSavingRef.current,
      botGuard: botSurfaceSendGuard({
        playSurface,
        selectedSessionId: selectedSessionRef.current,
        botId: botIdRef.current,
        botLoadState: deps.defaultBotLoadState
      }),
      t
    });
    if (preSendBlock) {
      setPlayStatus({ text: preSendBlock, err: true });
      return;
    }
    const running = liveTurnRunning(liveOwnerRef.current, selectedSessionRef.current, playSending, Boolean(streamOverlay), waitTyping);
    async function steer(steerSessionId: string) {
      const steerGeneration = liveGenRef.current;
      const current = () =>
        steerResponseApplies(steerGeneration, liveGenRef.current, steerSessionId, selectedSessionRef.current);
      const delivery = planRunningTurnDelivery({
        canonicalBotChat: composerIsCanonicalBot(),
        interruptPolicy: steerInterruptPolicy
      });
      const { optimistic: immediate, target } = delivery;
      const execMode = queryExecModeRef.current;
      type Receipt = Omit<SteerReceiptPayload, 'item'> & {
        route?: string;
        goalControl?: GoalControlReceiptView;
        item?: SteerInboxItem;
      };

      function restoreSteerDraft() {
        forgetPendingReply(replyMemoryRef.current);
        setPendingAttachmentIds(attachmentIds);
        setPendingImageAssetIds(imageAssetIds);
        setPendingContext(contextSnapshot);
        setReplyQuote(quoteSnapshot);
        setPlayInput(text);
        restoreOptimisticMedia();
        if (!immediate) return;
        pendingSteerTextRef.current = null;
        pendingSteerSessionRef.current = null;
        dropOptimisticShell();
      }

      function beginSteer() {
        stopSpeechDictation();
        consumeQuote();
        if (!immediate) return;
        pendingSteerKnownIdsRef.current = new Set(
          historyMessagesRef.current.map((message) => messageId(message)).filter(Boolean)
        );
        pendingSteerTextRef.current = text;
        pendingSteerSessionRef.current = steerSessionId;
        anchorSteerSplit();
        holdOptimisticMedia(uploads.takeMediaPreviews());
        acknowledgeLocalSendCommitted();
        requestScrollPlayToBottom();
        setPendingOptimistic({
          sessionId: steerSessionId,
          text: userPreviewText(stripGoalDirectedPrefix(text), []),
          context: contextLabels,
          reply: quoteSnapshot
        });
        clearComposerOnly();
      }

      function showReceipt(data: Receipt) {
        if (delivery.revealSettings && execMode !== 'subagent' && data.item?.id) {
          const item = data.item;
          setSteerInbox((prev) => [
            ...prev,
            { id: item.id, text: item.text || text, target, mode: 'steering' }
          ]);
        }
      }

      function successStatus(data: Receipt) {
        return steerSuccessStatus(t, data, { immediate, execMode, interruptPolicy: steerInterruptPolicy });
      }

      function rejectionReason(reason?: string) {
        if (reason === 'session_ended') return t('play.status.sessionEnded');
        if (reason === 'no_session') return t('play.status.noSession');
        if (reason === 'steer_disabled') return t('play.status.steerDisabled');
        return reason || t('play.status.notAccepted');
      }

      function applyGoalControlUi(data: Receipt) {
        const effect = goalControlUiEffect(data);
        if (!effect.refreshGoals) return;
        window.dispatchEvent(new CustomEvent(BOT_GOALS_CHANGED_EVENT, { detail: { sessionId: steerSessionId } }));
        if (!effect.clearOptimistic) return;
        pendingSteerTextRef.current = null;
        pendingSteerSessionRef.current = null;
        dropOptimisticShell();
      }

      async function submit() {
        const modeFields = immediate ? {} : steerBodyFromQueryMode(execMode);
        const data = (await api(`/api/sessions/${steerSessionId}/steer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: submission.message,
            target,
            attachmentIds,
            imageAssetIds,
            clientRequestId: newClientRequestId(),
            ...modeFields,
            ...contextFields,
            ...replyFields
          })
        })) as Receipt;
        if (!current()) return;
        acknowledgeLocalSendCommitted();
        if (data.status === 'rejected' || data.status === 'not_submitted') {
          restoreSteerDraft();
          setPlayStatus({
            text: t('play.status.notAcceptedWhy', { why: rejectionReason(data.reason) }),
            err: true
          });
          return;
        }
        clearComposerOnly();
        setSelectedGoalId(selectionAfterSend(data, selectedGoalId));
        applyGoalControlUi(data);
        showReceipt(data);
        setPlayStatus({ text: successStatus(data), ok: true });
      }

      function failed(error: unknown) {
        if (!current()) return;
        if (immediate) restoreSteerDraft();
        else {
          forgetPendingReply(replyMemoryRef.current);
          setReplyQuote(quoteSnapshot);
        }
        setPlayStatus({ text: error instanceof Error ? error.message : String(error), err: true });
      }

      if (delivery.blocked) {
        setPlayStatus({ text: t('play.status.steerDisabled'), err: true });
        return;
      }
      beginSteer();
      try {
        await submit();
      } catch (error) {
        failed(error);
      }
    }

    if (running) {
      if (submission.hasContent && selectedSessionId) await steer(selectedSessionId);
      return;
    }
    stopSpeechDictation();
    if (!text && !hasAttachments) return;
    const draftSnapshot = playInput;
    const imageSnapshot = [...pendingImageAssetIds];
    const attachmentSnapshot = [...pendingAttachmentIds];
    setPlayStatus({ text: '' });
    const generation = claimLiveTurn(liveTurnOwnerId(selectedSessionId));
    setPlaySending(true);

    const goalSnapshot = selectedGoalId;
    const clearOneShotGoal = () => setSelectedGoalId(nextStickyGoalId({ surface: playSurface, selectedGoalId: goalSnapshot, accepted: true }));
    const preview = userPreviewText(stripGoalDirectedPrefix(text) || t('play.attachment'), []);
    const beginTurn = (sid: string) => {
      holdOptimisticMedia(uploads.takeMediaPreviews());
      acknowledgeLocalSendCommitted();
      requestScrollPlayToBottom();
      clearHeldAssistant();
      setPendingOptimistic({ sessionId: sid, text: preview, context: contextLabels, reply: quoteSnapshot });
      consumeQuote();
    };
    const beginStreamTurn = (sid: string) => {
      beginTurn(sid);
      setStreamOverlay({ segments: [] });
      clearComposerOnly();
      clearOneShotGoal();
    };
    const beginWaitTurn = (sid: string) => {
      beginTurn(sid);
      setWaitTyping(true);
      clearComposerOnly();
      clearOneShotGoal();
    };

    const commonBody = () => ({
      message: sentText,
      imageAssetIds,
      attachmentIds,
      ...contextFields,
      ...replyFields,
      ...optionalGroupsBody(optionalToolGroupsFeature, enabledOptionalGroupIds),
      ...bodyForSend(),
      ...modelRefBody(modelRefForSend),
      ...workspaceBindingBody(workspaceBinding)
    });

    let streamed = false;
    async function postMessage(path: string, body: object) {
      return (await api(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })) as { session: { id: string } };
    }

    async function sendToSession(sid: string) {
      let streamClean = true;
      if (useStream) {
        streamed = true;
        beginStreamTurn(sid);
        const streamOutcome = await readSseFetch(`/api/sessions/${sid}/stream`, commonBody(), undefined, { liveGen: generation });
        streamClean = streamOutcome.endedCleanly;
      } else {
        beginWaitTurn(sid);
        await postMessage(`/api/sessions/${sid}/messages`, commonBody());
      }
      setSelectedGoalId(nextStickyGoalId({ surface: playSurface, selectedGoalId, accepted: true }));
      assertLiveTurn(generation);
      acknowledgeBotFirstTask(playSurface);
      if (!useStream) finishLiveTurn(generation);
      const doneStatus = resolveStreamFinishedStatus(streamClean, {
        okText: t('play.status.sent'),
        interruptedText: t('play.status.streamInterruptedSynced')
      });
      setPlayStatus({ ...doneStatus, sessionId: sid });
      if (
        shouldRefreshSuggestion({
          botChat: playSurface === 'bot',
          enabled: suggestionEnabled,
          draft: playInputLiveRef.current,
          busy: false,
          hasSuggestion: Boolean(ghostText(inputGhostRef.current))
        })
      ) {
        void requestInputSuggestion(sid);
      }
    }

    function newSessionBody(chat: boolean) {
      const fields = chat
        ? { title: (text || t('play.attachment')).slice(0, 60) }
        : { title: text.slice(0, 80), mode: 'task', autoRun: true, background: true };
      return { ...commonBody(), agentId: resolveComposerAgentId(agentId, agents), ...fields };
    }

    async function createAndSend() {
      const chat = mode === 'chat';
      const body = newSessionBody(chat);
      if (chat && useStream) {
        streamed = true;
        beginStreamTurn(UNBOUND_LIVE_TURN);
        const streamOutcome = await readSseFetch('/api/chat/stream', body, undefined, { liveGen: generation });
        setSelectedGoalId(nextStickyGoalId({ surface: playSurface, selectedGoalId, accepted: true }));
        assertLiveTurn(generation);
        acknowledgeBotFirstTask(playSurface);
        const doneStatus = resolveStreamFinishedStatus(streamOutcome.endedCleanly, {
          okText: t('play.status.streamDone'),
          interruptedText: t('play.status.streamInterruptedSynced')
        });
        setPlayStatus({ ...doneStatus, sessionId: selectedSessionRef.current });
        return;
      }
      beginWaitTurn(UNBOUND_LIVE_TURN);
      const data = await postMessage(chat ? '/api/chat' : '/api/sessions', body);
      acknowledgeBotFirstTask(playSurface);
      setSelectedGoalId(nextStickyGoalId({ surface: playSurface, selectedGoalId, accepted: true }));
      const sid = data.session.id;
      assertSessionClaim(generation, sid);
      setPendingOptimistic((pending) => bindOptimisticToSession(pending, sid));
      liveOwnerRef.current = sid;
      selectedSessionRef.current = sid;
      setSelectedSessionId(sid);
      finishLiveTurn(generation);
      await refreshPlayPanel();
      setPlayStatus({
        text: chat ? t('play.status.sessionCreated') : t('play.status.taskCreated'),
        ok: true
      });
    }

    try {
      const activeBotId = playSurface === 'bot' ? botIdRef.current : '';
      const hadSession = Boolean(selectedSessionRef.current);
      let sid = selectedSessionId;
      if (!sid && activeBotId) {
        const opened = await openBotSession(activeBotId, { liveGen: generation });
        sid = opened.sessionId;
      }
      assertLiveTurn(generation);
      if (sid) await sendToSession(sid);
      else if (activeBotId) throw new Error(t('play.status.openBotFailed'));
      else await createAndSend();
      assertLiveTurn(generation);
      if (!hadSession && !activeBotId && selectedSessionRef.current) {
        await persistPendingStrategy(selectedSessionRef.current);
      }
      sessionListStickTopRef.current = true;
      const segments = snapshotStreamText();
      if (streamed && liveTurnCurrent(generation)) {
        await refreshPlayPanel();
        if (liveTurnCurrent(generation)) {
          settleHeld(segments, appliedTranscriptRef.current ?? historyMessagesRef.current);
          finishLiveTurn(generation);
        }
        await tick({ includePlayPanel: false });
      } else {
        await tick({ includePlayPanel: true });
      }
    } catch (e) {
      await runIf(ownsLiveTurn(e, liveTurnOnScreen(generation)), async () => {
        setPlayStatus({ text: modelErrorText(e instanceof Error ? e.message : String(e), t), err: true });
        const persisted = e instanceof PlayStreamError && e.persisted;
        restoreComposerUnlessPersisted(persisted, () => {
          setPlayInput(draftSnapshot);
          setSelectedGoalId(goalSnapshot);
          setPendingImageAssetIds(imageSnapshot);
          setPendingAttachmentIds(attachmentSnapshot);
          restoreOptimisticMedia();
          setPendingContext(contextSnapshot);
          forgetPendingReply(replyMemoryRef.current);
          setPendingOptimistic(null);
          setReplyQuote(quoteSnapshot);
        });
        const segments = snapshotStreamText();
        await refreshPlayPanel();
        if (liveTurnCurrent(generation)) {
          settleHeld(segments, appliedTranscriptRef.current ?? historyMessagesRef.current);
          finishLiveTurn(generation);
        }
      });
    } finally {
      releaseIfCurrent(liveTurnCurrent(generation), () => setPlaySending(false));
    }
  };

  const handleUrlFetch = async () => {
    const url = imageUrlInput.trim();
    if (url && await uploads.url(url)) setImageUrlInput('');
  };

  // Follow new output only while the reader remains anchored to the latest message.
  // Any upward wheel/scroll disables this until they explicitly return to the bottom.
  useLayoutEffect(() => {
    if (!playStickToBottomRef.current) return;
    scrollPlayToBottom();
    scheduleScrollPlayToBottom();
  }, [
    sessionMessages,
    streamOverlay,
    optimisticUser,
    waitTyping,
    scheduleScrollPlayToBottom,
    scrollPlayToBottom,
  ]);

  const pendingSteerText = steerTextForSession(selectedSessionId);
  const steerLanded = Boolean(
    pendingSteerText &&
      steerMessageLanded(sessionMessages, pendingSteerText, pendingSteerKnownIdsRef.current)
  );
  const screen = screenLiveTurn({
    selectedSessionId,
    loadedSessionId: historySessionRef.current,
    messages: sessionMessages,
    liveSessionId: liveOwnerRef.current,
    optimisticUser,
    pendingSteerSessionId: pendingSteerSessionRef.current,
    steerLanded,
    hasStream: streamOverlay != null,
    waitTyping,
    playSending,
  });
  const shownOptimisticUser = visibleOptimisticUser(
    screen.optimisticUser,
    optimisticUser,
    screen.bound,
    optimisticStillPending(steerLanded, sessionMessages, optimisticUser)
  );

  return {
    stopLiveTurn: () => {
      liveGenRef.current += 1;
      liveOwnerRef.current = null;
      clearHeldAssistant();
      dropOptimisticShell();
      clearStreamingShell();
      setPlaySending(false);
      setPlayStatus({ text: t('play.retry.stopped') });
    },
    historyCursor,historyLoading,historyError,loadOlderHistory,
    transcriptReady: screen.bound,
    loadedTranscriptSessionId: historySessionRef.current,
    // State
    sessionMessages: screen.messages,
    playTitle,
    playMeta,
    sessionChrome,
    goalDraft,
    setGoalDraft,
    saveGoalCondition,
    saveAutonomy,
    autonomyLevel: sessionChrome
      ? permissionToAutonomy(sessionChrome.permissionMode)
      : autonomyDraft,
    selectedGoalId,
    setSelectedGoalId,
    playInput,
    setPlayInput,
    inputGhost,
    ghostSuggestion: ghostText(inputGhost),
    acceptInputSuggestion,
    dismissInputSuggestion,
    noteComposerTyped: () => {
      if (ghostText(inputGhostRef.current)) setInputGhost(emptyGhost());
    },
    noteComposerBlur: () => {
      if (ghostText(inputGhostRef.current)) setInputGhost(emptyGhost());
    },
    noteComposerFocus: () => {
      const sid = selectedSessionRef.current;
      if (
        !sid ||
        !shouldRefreshSuggestion({
          botChat: playSurface === 'bot',
          enabled: suggestionEnabled,
          draft: playInputLiveRef.current,
          busy: playSendingLiveRef.current || Boolean(streamOverlay) || waitTyping,
          hasSuggestion: Boolean(ghostText(inputGhostRef.current))
        })
      ) {
        return;
      }
      void requestInputSuggestionRef.current(sid);
    },
    imageUrlInput,
    setImageUrlInput,
    pendingImageAssetIds,
    setPendingImageAssetIds,
    pendingAttachmentIds,
    setPendingAttachmentIds,
    pendingMedia: uploads.previews,
    removePendingMedia: uploads.removePreview,
    hiddenMediaIds: uploads.mediaAttachmentIds,
    optimisticMedia,
    pendingContext,
    addPendingContext,
    removePendingContext,
    optimisticContext: contextBesideOptimisticUser(shownOptimisticUser, scopedOptimistic),
    sessionFileArtifacts,
    playStatus: resolvePlayStatusForSession(playStatus, selectedSessionId),
    setPlayStatus,
    optimisticUser: shownOptimisticUser,
    steerStreamPrefix: steerPrefixCount({
      show: Boolean(screen.optimisticUser),
      split: visibleLiveOverlay(Boolean(pendingSteerText), steerSplit),
      segmentCount: streamOverlay?.segments.length ?? 0
    }),
    optimisticReply: replyBesideOptimisticUser(shownOptimisticUser, scopedOptimistic),
    replyQuote,
    quoteReply,
    cancelReplyQuote,
    heldAssistantText: screen.bound ? heldAssistantText : '',
    streamOverlay: visibleStream(screen.hasStream, streamOverlay),
    waitTyping: screen.waitTyping,
    playSending: screen.playSending,
    composerAckFlash,
    speechDictationAvailable,
    speechDictating,
    toggleSpeechDictation,
    mode,
    setMode,
    orchestrationEngine,
    saveOrchestrationEngine,
    taskMode,
    skillScope,
    taskModeBound,
    saveTaskMode,
    workspaceBinding,
    workspaceBindingBound,
    workspaceSaving,
    workspaceAvailability,
    setWorkspaceAvailability,
    saveWorkspaceBinding,
    saveSkillScope,
    agentId,
    setAgentId,
    setExecutionMode,
    botId,
    botModelOverride,
    applyBotSelection,
    selectBot,
    selectInitialBot: (id: string, existing?: OpenBotResponse) => selectBot(id, {
      existing,
      onBound: sessionId => { draftOwner.current = sessionId; }
    }),
    getBotSelectionVersion: () => botOpenRequestRef.current,
    modelOptions,
    modelRef,
    modelCatalog,
    needsModelSetup: playNeedsModelSetup(modelCatalog),
    applyModelCatalog,
    saveModelRef,
    encodeModelValue,
    decodeModelValue,
    useStream,
    setUseStream,
    showModelView,
    setShowModelView:toggleModelView,
    modelViewPayload,
    showJumpToLatest,
    displayMessages:
      transcriptModelView(screen.bound, showModelView, modelViewPayload?.modelView, screen.messages),
    optionalToolGroupsFeature,
    optionalToolCatalog,
    enabledOptionalGroupIds,
    toggleOptionalGroup,
    steerInterruptPolicy,
    immediateSteer,
    saveSteerInterruptPolicy,
    steerInbox,
    steerPolicyBusy,
    queryExecMode,
    setQueryExecMode,
    updateSteerItem,
    dropSteerItem,
    setSteerItemMode,
    // Refs
    playMessagesRef,
    playInputRef,
    playStickToBottomRef,
    feedScrollIntentRef,
    feedRevision,
    // Methods
    handlePlayMessagesScroll,
    refreshPlayPanel,
    requestScrollPlayToBottom,
    sendPlayMessage: () => uploads.isUploading() ? Promise.resolve() : sendPlayMessage(),
    retryUserMessage,
    messageRetryBusy: retryBusy,
    recapNonce,
    armLiveSessionStream,
    handleFileUpload: uploads.files,
    cancelFileUpload: uploads.cancelUpload,
    attachmentUploading: uploads.uploading,
    attachmentLabels: uploads.labels,
    composerUnavailable: [
      workspaceAvailability.blocked,
      workspaceSaving,
      uploads.uploading,
      Boolean(botSurfaceSendGuard({ playSurface, selectedSessionId, botId, botLoadState: deps.defaultBotLoadState }))
    ].includes(true),
    handleUrlFetch,
    setPlayTitle,
    setPlayMeta,
    setSessionMessages,
  };
}
