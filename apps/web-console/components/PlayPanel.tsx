'use client';
import { DebugOnly } from './DebugDisplay';

import { feedNearBottom, planFeedScroll, railToggleIntent, readFeedAnchor, viewportAnchorDelta } from '@/lib/feed-window';
import { WorkspaceIcon } from './WorkspaceIcon';

import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import type { AgentInfo, ApprovalItem, BotInfo, SessionSummary } from '@/lib/types';
import { streamChildTaskEntries } from '@/lib/bot-child-task-stream';
import { botForCanonicalSession, childTasksForBot, visibleBotForSession, visibleBotRoster, type PlaySurface } from '@/lib/bots';
import { collectActivityTools, collectArtifacts } from '@/lib/activity-tools';
import {
  formatCostUsd,
  latestGoalMet,
  type AutonomyLevel,
  type SessionRunOutcome
} from '@/lib/session-chrome';
import {
  buildTurnFeedStats,
  formatTurnFeedStatsLine,
  type TurnFeedTraceEvent
} from '@/lib/turn-feed-stats';
import { api } from '@/lib/api';
import { nextMenuIndex } from '@/lib/entry-navigation';
import { formatHash } from '@/lib/nav';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { PlayTranscript } from './PlayTranscript';
import { SessionBriefToggle } from './SessionBriefToggle';
import { readSessionBrief, SESSION_BRIEF_CHANGED_EVENT } from '@/lib/session-brief';
import { readPlaySidebarCollapsed, writePlaySidebarCollapsed } from '@/lib/play-sidebar-collapsed';
import { isPlayRailHidden, readPlayRailOpen, writePlayRailOpen } from '@/lib/play-rail-open';
import type { usePlayChat } from './usePlayChat';
import { ActivityPanel } from './ActivityPanel';
import { RealtimeVoiceBar, RealtimeVoiceDock, RealtimeVoiceTrigger, useRealtimeVoiceContext } from './RealtimeVoiceBar';
import { RealtimeVoiceFloatingPill } from './RealtimeVoiceFloatingPill';
import { ChatVoiceTurnOverlay } from './ChatTurns';
import { readDebugDisplay, subscribeDebugDisplay } from '@/lib/debug-display';
import type { RealtimeVoiceController } from '@/lib/use-realtime-voice';
import {
  formatVoiceSyncSummary,
  redactVoiceSyncText,
  summarizeLitePayloadForVoice,
  VOICE_SYNC_PREFIX,
} from '@/lib/lite-media-draft';
import type { PlayStatusMessage } from '@/lib/play-status';
import { PendingMediaPreviewStrip } from './MediaPartPlayer';
import { VoiceNoteButton } from './VoiceNoteButton';
import { visibleFileChipIds } from './ComposerContext';
import { SidechatWorkspace, SidechatDock } from './sidechat/SidechatWorkspace';
import { SidechatEntry, SidechatReturn } from './sidechat/SourceContext';

function AttachmentUploadCancelButton(props: {
  uploading: boolean;
  onCancel: () => void;
  label: string;
}) {
  if (!props.uploading) return null;
  return (
    <button
      type="button"
      data-testid="cancel-attachment-upload"
      className="btn btn-ghost btn-sm"
      onClick={props.onCancel}
    >
      {props.label}
    </button>
  );
}
import { ArtifactRail } from './ArtifactRail';
import { BotCronPanel } from './BotCronPanel';
import { composerModelLocked } from '@/lib/bot-model';
import { COMPOSITION_ENTER_GUARD_MS, IME_COMPOSITION_KEY_CODE, decideComposerEnter } from '@/lib/composer-enter';
import { forwardPastedFiles } from '@/lib/composer-paste';
import {
  composerDraftFromTyping,
  composerHintAfterRecap,
  composerHintKey,
  composerHintPresentation,
  isBotMainComposerSession,
  lastCompletedTurn,
  shouldRequestComposerHint,
} from '@/lib/composer-next-hint';
import { ApprovalBanner } from './ApprovalBanner';
import { GoalHistory } from './GoalHistory';
import { GoalStatusCard } from './GoalStatusCard';
import { TrajectoryPanel } from './TrajectoryPanel';
import { ContextStackPanel } from './ContextStackPanel';
import { groupAgentsByDomain, sortAgentsById } from '@/lib/sort-utils';
import { groupSessionsWithFavorites, sessionListEmptyText } from '@/lib/session-favorite';
import { SessionFavoriteButton, SessionFavoriteFilter, SessionFavoriteMark } from './SessionFavorite';
import { WorkspacePicker } from './WorkspacePicker';
import { catalogToPickerOptions } from '@/lib/model-providers';
import { useBotWorkMood } from './bot-work/BotWorkState';
import { botChatHeaderTitle, botNameFromCanonicalTitle } from '@/lib/bot-chat-header';
import { BotFace } from './BotFace';
import { resolveLivingFaceMood } from '@/lib/bot-face';
import { shouldOpenSessionSettingsOnInboxGrowth } from '@/lib/running-turn-send';
import { ComposerContextChips, allowComposerFiles, droppedComposerFiles } from './ComposerContext';
import { ComposerReplyQuote } from './ReplyQuote';
import { composerClassName, composerSendDisabled } from '@/lib/composer-context';
import { ComposerModelPicker } from './ComposerModelPicker';
import { SessionSettingsPanel, type ExecPreset } from './sections/chat/SessionSettingsPanel';
import { ChatPlainHeaderStatus } from './sections/chat/ChatPlainHeader';
import { plainAgentName } from '@/lib/chat-page-redesign';
import { PlayBotGroupChat } from './play-group/PlayBotGroupChat';
import { PlayBotGroupList, type SidebarRoom } from './play-group/PlayBotGroupList';
import { GrokHistorySource } from './GrokHistorySource';
import { ModelOnboardingBanner } from './ModelOnboardingBanner';
import { SessionListRow } from './SessionListRow';
import { MessageSearch } from './MessageSearch';
import { BotGoals, BotGoalsCompactBar } from './bot-work/BotGoals';
import { shouldShowParentThinkingMood } from '@/lib/bot-goals';
import { BotWorkSummary } from './bot-work/BotWorkSummary';
import { BotFirstTask } from './bot-work/BotFirstTask';
import { useBotFirstTask } from './bot-work/useBotFirstTask';
import { usePlayComposerHint } from './usePlayComposerHint';
import { useSessionRecap } from './useSessionRecap';
import { SessionRecapBar } from './SessionRecapBar';
import type { BotFirstTaskConversation } from '@/lib/bot-first-task';
import { BotRowMenu } from './BotRowMenu';
import { BotFunctionalGroups } from './BotFunctionalGroups';
import { BotPinArea } from './BotPinArea';
import { BotPermissionsLink, BotDetailPane, BotDetailToggle, botDetailIsVisible, botDetailMainClass } from './BotDetailMenu';
import { useSelectedQuestion } from './useBotSessionQuestions';
import { BotEntryDialog } from './BotEntryDialog';
import { BotCreateForm } from './sections/agents/BotCreateForm';
import { BotGroupCreateForm } from './sections/agents/BotGroupCreateForm';
import { useLab } from './shell/LabProvider';
import { approvalsForChat } from '@/lib/goal-chat-approvals';
import { botSurfaceSendGuard, mergeFirstTaskExample, type DefaultBotLoadState } from '@/lib/ftue-wave2';

function DefaultBotErrorBanner({
  botSurface,
  selectedSessionId,
  botId,
  state,
  error,
  onRetry
}: {
  botSurface: boolean;
  selectedSessionId: string | null;
  botId: string;
  state?: DefaultBotLoadState;
  error?: string;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const guard = botSurfaceSendGuard({
    playSurface: botSurface ? 'bot' : 'chat',
    selectedSessionId,
    botId,
    botLoadState: state
  });
  if (guard !== 'error') return null;
  return (
    <div className="model-setup-banner" role="alert" data-testid="default-bot-load-error">
      <span>{error || t('play.status.botLoadFailedRetry')}</span>
      {onRetry ? (
        <button type="button" className="btn btn-primary btn-sm" onClick={onRetry}>
          {t('play.botHome.retry')}
        </button>
      ) : null}
    </div>
  );
}

function handleCreatedGroupOpen(
  closeDialog: () => void,
  openGroup: (roomId: string) => void,
  roomId?: string
): void {
  closeDialog();
  if (roomId) openGroup(roomId);
}

function chooseFirstTaskExample(
  currentDraft: string,
  examplePrompt: string,
  setDraft: (value: string) => void,
  inputEl: HTMLTextAreaElement | null
): void {
  setDraft(mergeFirstTaskExample(currentDraft, examplePrompt));
  inputEl?.focus({ preventScroll: true });
}

function isCoreExecAgent(id: string): boolean {
  return id === 'general' || id === 'main';
}

function execPresetOf(agentId: string, mode: 'chat' | 'task'): ExecPreset {
  if (agentId === 'main') return 'orchestrator';
  return mode === 'task' ? 'task' : 'chat';
}

function supportAgentsOf(aList: AgentInfo[]): AgentInfo[] {
  return aList.filter((a) => !isCoreExecAgent(a.id));
}

export interface PlayPanelProps {
  active: boolean;
  sessions: SessionSummary[];
  agents: AgentInfo[];
  bots: BotInfo[];
  playSurface: PlaySurface;
  onPlaySurfaceChange: (surface: PlaySurface) => void;
  approvals: ApprovalItem[];
  selectedSessionId: string | null;
  onSelectSession: (id: string) => void;
  onSidechatNavigate: (id: string) => Promise<void>;
  onDeleteSessions?: (ids: string[]) => Promise<void>;
  onNewSession: () => void;
  onRunSession: () => void;
  onCancelSession: () => void;
  onOpenTrace: () => void;
  onApprovalsChanged: () => void;
  onAttachStream?: (sessionId: string) => { ready: Promise<void>; cancel: () => void };
  chat: ReturnType<typeof usePlayChat>;
  sessionFilter?: string;
  onSessionFilterChange?: (value: string) => void;
  favoritesOnly?: boolean;
  onFavoritesOnlyChange?: (next: boolean) => void;
  onSessionFavorite?: (session: { id: string; metadata?: Record<string, unknown> }) => void;
  onOpenModelSetup: () => void;
  accountMenu?: ReactNode;
  /** Full session catalog. The sidebar `sessions` list omits bot child tasks. */
  catalogSessions?: SessionSummary[];
  defaultBotLoadState?: DefaultBotLoadState;
  defaultBotError?: string;
  onRetryDefaultBot?: () => void;
}

function statusDotClass(status: string): string {
  if (status === 'running') return 'status-dot status-dot--run';
  if (status === 'waiting_approval') return 'status-dot status-dot--warn';
  if (status === 'completed') return 'status-dot status-dot--ok';
  if (status === 'failed') return 'status-dot status-dot--err';
  return 'status-dot';
}

const STOP_REASON_DETAIL: Record<string, MessageKey> = {
  end: 'play.stopReason.end',
  abort: 'play.stopReason.abort',
  user_abort: 'play.stopReason.user_abort',
  closed: 'play.stopReason.closed',
  waiting_approval: 'play.stopReason.waiting_approval',
  empty_assistant: 'play.stopReason.empty_assistant',
  empty_tool_calls: 'play.stopReason.empty_tool_calls',
  leaked_tool_call: 'play.stopReason.leaked_tool_call',
  truncated_tool_call: 'play.stopReason.truncated_tool_call',
  content_filter: 'play.stopReason.content_filter',
  repetition: 'play.stopReason.repetition',
  reasoning_spin: 'play.stopReason.reasoning_spin',
  loop_guard_critical: 'play.stopReason.loop_guard_critical',
  tool_loop: 'play.stopReason.tool_loop',
  repeat_detection: 'play.stopReason.repeat_detection',
  missing_assistant: 'play.stopReason.missing_assistant',
  before_turn_blocked: 'play.stopReason.before_turn_blocked',
  rewound: 'play.stopReason.rewound',
  max_turns: 'play.stopReason.max_turns'
};

function stopReasonKindKey(kind: SessionRunOutcome['kind']): MessageKey {
  switch (kind) {
    case 'idle':
      return 'play.stopReason.kindIdle';
    case 'completed':
      return 'play.stopReason.kindCompleted';
    case 'failed':
      return 'play.stopReason.kindFailed';
    case 'aborted':
      return 'play.stopReason.kindAborted';
    case 'waiting_approval':
      return 'play.stopReason.kindWaiting';
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function sessionStatusKey(status: string): MessageKey | null {
  switch (status) {
    case 'running':
      return 'play.sessionStatus.running';
    case 'waiting_approval':
      return 'play.sessionStatus.waitingApproval';
    case 'failed':
      return 'play.sessionStatus.failed';
    case 'unknown':
      return 'play.sessionStatus.unknown';
    default:
      return null;
  }
}

function sessionStatusLabelKey(status: string): MessageKey | null {
  switch (status) {
    case 'idle':
      return 'play.sessionStatus.idle';
    case 'completed':
      return 'play.sessionStatus.completed';
    default:
      return sessionStatusKey(status);
  }
}

function ChatStopReasonFooter({ outcome }: { outcome?: SessionRunOutcome }) {
  const { t } = useI18n();
  if (!outcome) return null;
  const detailKey = STOP_REASON_DETAIL[outcome.reason];
  const detail = detailKey
    ? t(detailKey)
    : t('play.stopReason.other', { reason: outcome.reason });
  const kind =
    outcome.kind === 'idle' || outcome.kind === 'completed' ? '' : `${t(stopReasonKindKey(outcome.kind))} · `;
  return (
    <footer
      className={`chat-stop-reason chat-stop-reason--${outcome.kind}`}
      aria-label={t('play.stopReason.aria')}
    >
      {t('play.stopReason.label')}：{kind}
      {detail}
    </footer>
  );
}

function ChatFeedStatsFooter({ line, turnIndex }: { line: string | null; turnIndex?: number }) {
  const { t } = useI18n();
  if (!line) return null;
  return (
    <footer
      className="chat-feed-stats chat-feed-stats--turn"
      aria-label={t('play.chrome.feedStatsAria')}
      data-turn-index={turnIndex != null ? String(turnIndex) : undefined}
    >
      {line}
    </footer>
  );
}

function autonomyKey(level: AutonomyLevel): MessageKey {
  switch (level) {
    case 'supervised':
      return 'play.autonomy.supervised';
    case 'autonomous':
      return 'play.autonomy.autonomous';
    case 'balanced':
      return 'play.autonomy.balanced';
    default: {
      const _exhaustive: never = level;
      return _exhaustive;
    }
  }
}

function sessionGroupDisplay(
  bucket: string,
  fallback: string,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string
): string {
  switch (bucket) {
    case 'today':
      return t('play.sessionGroup.today');
    case 'yesterday':
      return t('play.sessionGroup.yesterday');
    case 'week':
      return t('play.sessionGroup.week');
    case 'month':
      return t('play.sessionGroup.month');
    case 'older':
      return t('play.sessionGroup.older');
    default:
      if (bucket.startsWith('m:')) {
        const [year, month] = bucket.slice(2).split('-');
        return t('play.sessionGroup.yearMonth', { year: year ?? '', month: String(Number(month)) });
      }
      return fallback;
  }
}

function sessionGroupHeading(
  bucket: string,
  fallback: string,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string
): string {
  if (bucket === 'favorites') return t('play.sessionGroup.favorites');
  return sessionGroupDisplay(bucket, fallback, t);
}

function favoriteSessionForHeader(
  selected: SessionSummary | null,
  catalog: SessionSummary[] | undefined,
  selectedSessionId: string | null
): SessionSummary | null {
  if (selected) return selected;
  if (!catalog || !selectedSessionId) return null;
  return catalog.find((session) => session.id === selectedSessionId) ?? null;
}

function PlaySidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {collapsed ? <path d="m9 6 6 6-6 6" /> : <path d="m15 6-6 6 6 6" />}
    </svg>
  );
}

function PlaySidebarToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const label = t(collapsed ? 'play.sidebar.expand' : 'play.sidebar.collapse');
  return (
    <button
      type="button"
      className="play-sidebar-toggle"
      data-testid="play-sidebar-toggle"
      aria-expanded={!collapsed}
      aria-controls="mobile-session-list"
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <PlaySidebarToggleIcon collapsed={collapsed} />
    </button>
  );
}

function mainChatIsLive(overlay: unknown, sending: boolean, waiting: boolean): boolean {
  return overlay != null || sending || waiting;
}

const LAB_VOICE_FLOATING_HOST_ID = 'lab-voice-floating-host';

const serverDebugSnapshot = () => false;

function usePlayDebugDisplay(): boolean {
  return useSyncExternalStore(subscribeDebugDisplay, readDebugDisplay, serverDebugSnapshot);
}

function PlayBotGoalsCompact({ botId, sessionId }: { botId: string; sessionId: string | null }) {
  const debug = usePlayDebugDisplay();
  if (debug || !botId || !sessionId) return null;
  return <BotGoalsCompactBar key={`compact:${botId}:${sessionId}`} botId={botId} sessionId={sessionId} />;
}

function playVoiceDefaultAgentId(botSurface: boolean, botAgentId?: string): string {
  if (botSurface && botAgentId?.trim()) return botAgentId.trim();
  return 'general';
}

function isAwayFromVoiceView(active: boolean, botSurface: boolean, openGroupId: string | null): boolean {
  if (!active) return true;
  return botSurface && openGroupId !== null;
}

function voiceCatalogSessions(
  catalogSessions: SessionSummary[] | undefined,
  sessions: SessionSummary[]
): SessionSummary[] {
  return catalogSessions ?? sessions;
}

function callSurfaceForSession(
  bots: readonly BotInfo[],
  sessionId: string,
  sessions: readonly SessionSummary[]
): PlaySurface {
  return visibleBotForSession(bots, sessionId, sessions) ? 'bot' : 'chat';
}

function targetSurfaceForCall(
  targetId: string,
  currentSurface: PlaySurface,
  bots: readonly BotInfo[],
  sessions: readonly SessionSummary[]
): PlaySurface {
  if (!targetId) return currentSurface;
  return callSurfaceForSession(bots, targetId, sessions);
}

function navigateBackToVoiceCall(args: {
  callSessionId: string;
  currentSurface: PlaySurface;
  bots: readonly BotInfo[];
  sessions: readonly SessionSummary[];
  clearGroup: () => void;
  navigate: (section: PlaySurface) => void;
  selectSession: (id: string) => void;
}): void {
  args.clearGroup();
  const targetId = args.callSessionId.trim();
  if (targetId) args.selectSession(targetId);
  args.navigate(targetSurfaceForCall(targetId, args.currentSurface, args.bots, args.sessions));
}

function trimmedLabel(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveVoiceSessionLabel(
  activeSessionId: string | null,
  sessions: readonly SessionSummary[],
  bots: readonly BotInfo[]
): string | undefined {
  if (!activeSessionId) return undefined;
  const bot = botForCanonicalSession(bots, activeSessionId, sessions);
  const botName = trimmedLabel(bot?.name);
  if (botName) return botName;
  const session = sessions.find((s) => s.id === activeSessionId);
  return trimmedLabel(session?.title);
}

function findVoiceFloatingHost(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  return document.getElementById(LAB_VOICE_FLOATING_HOST_ID);
}

function PlayVoiceFloatingPill({
  currentSessionId,
  awayFromCallView,
  sessions,
  bots,
  onReturnToCall,
}: {
  currentSessionId: string | null;
  awayFromCallView: boolean;
  sessions: readonly SessionSummary[];
  bots: readonly BotInfo[];
  onReturnToCall: (sessionId: string) => void;
}) {
  const voice = useRealtimeVoiceContext();
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(findVoiceFloatingHost());
  }, []);
  const pill = (
    <RealtimeVoiceFloatingPill
      voice={voice}
      currentSessionId={currentSessionId}
      awayFromCallView={awayFromCallView}
      sessionLabel={resolveVoiceSessionLabel(voice.activeSessionId, sessions, bots)}
      onReturnToCall={onReturnToCall}
    />
  );
  if (host) return createPortal(pill, host);
  return pill;
}

function trimSessionId(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isDifferentCallSession(activeSessionId: string | null, sessionId: string | null): boolean {
  const activeId = trimSessionId(activeSessionId);
  if (!activeId) return false;
  return activeId !== trimSessionId(sessionId);
}

function shouldRenderInlineVoiceBar(voice: RealtimeVoiceController, sessionId: string | null): boolean {
  if (!voice.active) return true;
  return !isDifferentCallSession(voice.activeSessionId, sessionId);
}

function PlayVoiceComposerBar({ sessionId }: { sessionId: string | null }) {
  const voice = useRealtimeVoiceContext();
  if (!shouldRenderInlineVoiceBar(voice, sessionId)) return null;
  return <RealtimeVoiceBar voice={voice} />;
}

function VoiceControllerBridge({
  targetRef,
  speechDictating,
  stopSpeechDictation,
}: {
  targetRef: MutableRefObject<RealtimeVoiceController | null>;
  speechDictating: boolean;
  stopSpeechDictation: () => void;
}) {
  const voice = useRealtimeVoiceContext();
  const stopFiredRef = useRef(false);
  useEffect(() => {
    targetRef.current = voice;
    return () => {
      targetRef.current = null;
    };
  }, [targetRef, voice]);
  useEffect(() => {
    if (!voice.active || !speechDictating) {
      stopFiredRef.current = false;
      return;
    }
    if (stopFiredRef.current) return;
    stopFiredRef.current = true;
    stopSpeechDictation();
  }, [voice.active, speechDictating, stopSpeechDictation]);
  return null;
}

function dictationButtonClass(active: boolean): string {
  return active ? 'chat-mic-btn chat-mic-btn--active' : 'chat-mic-btn';
}

function dictationAriaKey(active: boolean): MessageKey {
  return active ? 'play.composer.dictationStop' : 'play.composer.dictation';
}

function PlayDictationButton({ chat }: { chat: ReturnType<typeof usePlayChat> }) {
  const { t } = useI18n();
  const voice = useRealtimeVoiceContext();
  if (!chat.speechDictationAvailable) return null;
  return (
    <button
      type="button"
      className={dictationButtonClass(chat.speechDictating)}
      id="btnSpeechDictation"
      aria-label={t(dictationAriaKey(chat.speechDictating))}
      aria-pressed={chat.speechDictating}
      disabled={chat.playSending || voice.active}
      title={t('play.composer.dictationTitle')}
      onClick={() => chat.toggleSpeechDictation()}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 1 1-10 0H5a7 7 0 0 0 6 6.92V20H9v2h6v-2h-2v-2.08A7 7 0 0 0 19 11h-2z" />
      </svg>
    </button>
  );
}

function PlayVoiceNoteButton({ chat }: { chat: ReturnType<typeof usePlayChat> }) {
  const voice = useRealtimeVoiceContext();
  return (
    <VoiceNoteButton
      disabled={chat.playSending || voice.active}
      onRecorded={(file) => { void chat.handleFileUpload([file]); }}
    />
  );
}

type PlayVoiceSyncController = Pick<RealtimeVoiceController, 'active' | 'activeSessionId' | 'syncContext'>;

function isCallForSession(activeSessionId: string | null, sessionId: string | null): boolean {
  if (!activeSessionId || !sessionId) return false;
  return activeSessionId === sessionId;
}

function activeVoiceForSession(
  voice: PlayVoiceSyncController | null,
  sessionId: string | null
): PlayVoiceSyncController | null {
  if (!voice || !voice.active) return null;
  return isCallForSession(voice.activeSessionId, sessionId) ? voice : null;
}

function syncVoiceContextIfActive(
  voice: PlayVoiceSyncController | null,
  sessionId: string | null,
  summary: string
): void {
  const live = activeVoiceForSession(voice, sessionId);
  if (!live || !summary.trim()) return;
  void live.syncContext(summary);
}

function truncateVoiceSnippet(text: string, maxLen = 360): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function summarizePlayTextBody(text: string): string {
  const summarized = summarizeLitePayloadForVoice({ text, images: [] });
  if (!summarized) return '';
  return truncateVoiceSnippet(summarized.slice(VOICE_SYNC_PREFIX.length).trim());
}

function formatAttachmentNames(
  ids: readonly string[],
  labels: Readonly<Record<string, string>>
): string {
  return ids.slice(0, 5).map((id) => redactVoiceSyncText(labels[id] ?? id)).join(', ');
}

function formatImageCountTag(imageCount: number): string {
  if (imageCount <= 0) return '';
  return `User attached ${imageCount} image(s)`;
}

function taggedPlaySegment(prefix: string, value: string): string {
  return value ? `${prefix}${value}` : '';
}

function canSyncPlaySend(unavailable: boolean, running: boolean, steerDisabled: boolean): boolean {
  if (unavailable) return false;
  return !(running && steerDisabled);
}

export function summarizePlayTextSend(
  text: string,
  pendingAttachmentIds: readonly string[],
  attachmentLabels: Readonly<Record<string, string>>,
  pendingImageCount = 0
): string {
  const parts = [
    taggedPlaySegment('User sent text in chat: ', summarizePlayTextBody(text)),
    taggedPlaySegment('User attached files: ', formatAttachmentNames(pendingAttachmentIds, attachmentLabels)),
    formatImageCountTag(pendingImageCount),
  ].filter(Boolean);
  return formatVoiceSyncSummary(parts.join(' · '));
}

function fileLabel(file: File): string {
  return file.name || file.type || 'file';
}

export function summarizePlayFiles(files: FileList | readonly File[]): string {
  const list = Array.from(files);
  if (list.length === 0) return '';
  const names = list.slice(0, 5).map((file) => redactVoiceSyncText(fileLabel(file))).join(', ');
  return formatVoiceSyncSummary(`User uploaded file(s) in chat: ${names}`);
}

export function summarizePlayUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  return formatVoiceSyncSummary(`User attached URL in chat: ${trimmed}`);
}

export interface PlayFileUploadSyncArgs {
  files: FileList | readonly File[];
  sessionId: string | null;
  voice?: PlayVoiceSyncController | null;
  getVoice?: () => PlayVoiceSyncController | null;
  getSessionId?: () => string | null;
  upload: (files: File[]) => Promise<boolean | undefined>;
}

async function awaitPlayUploadSuccess(
  upload: (files: File[]) => Promise<boolean | undefined>,
  files: File[]
): Promise<boolean> {
  try {
    return (await upload(files)) === true;
  } catch {
    return false;
  }
}

function resolvedUploadSessionId(args: PlayFileUploadSyncArgs): string | null {
  const current = args.getSessionId ? args.getSessionId() : args.sessionId;
  if (args.sessionId !== null && current !== args.sessionId) return null;
  return current;
}

function resolvedUploadVoice(args: PlayFileUploadSyncArgs): PlayVoiceSyncController | null {
  if (args.getVoice) return args.getVoice();
  return args.voice ?? null;
}

export async function runPlayFileUploadWithVoiceSync(args: PlayFileUploadSyncArgs): Promise<boolean> {
  const fileList = Array.from(args.files);
  const summary = summarizePlayFiles(fileList);
  if (!(await awaitPlayUploadSuccess(args.upload, fileList))) return false;
  const targetSessionId = resolvedUploadSessionId(args);
  syncVoiceContextIfActive(resolvedUploadVoice(args), targetSessionId, summary);
  return targetSessionId !== null;
}

export interface PlaySendSyncObservation {
  sessionId: string | null;
  expectedSessionId: string | null;
  playStatus: PlayStatusMessage;
  prevStatus: PlayStatusMessage;
  messageCount: number;
  prevMessageCount: number;
}

export interface PlayUrlFetchSyncObservation {
  sessionId: string | null;
  expectedSessionId: string | null;
  playStatus: PlayStatusMessage;
  prevStatus: PlayStatusMessage;
  attachmentCount: number;
  prevAttachmentCount: number;
  imageCount: number;
  prevImageCount: number;
}

function hasFreshOkStatus(current: PlayStatusMessage, prev: PlayStatusMessage): boolean {
  return current !== prev && current.ok === true;
}

function playAttachmentsGrew(obs: PlayUrlFetchSyncObservation): boolean {
  return obs.attachmentCount > obs.prevAttachmentCount || obs.imageCount > obs.prevImageCount;
}

export function isPlaySendConfirmed(obs: PlaySendSyncObservation): boolean {
  if (obs.sessionId !== obs.expectedSessionId || obs.playStatus.err === true) return false;
  return hasFreshOkStatus(obs.playStatus, obs.prevStatus) || obs.messageCount > obs.prevMessageCount;
}

export function isPlayUrlFetchConfirmed(obs: PlayUrlFetchSyncObservation): boolean {
  if (obs.sessionId !== obs.expectedSessionId || obs.playStatus.err === true) return false;
  return hasFreshOkStatus(obs.playStatus, obs.prevStatus) || playAttachmentsGrew(obs);
}

export interface PlayVoiceSyncChat {
  composerUnavailable: boolean;
  playInput: string;
  imageUrlInput: string;
  playStatus: PlayStatusMessage;
  sessionMessages: readonly unknown[];
  pendingAttachmentIds: readonly string[];
  attachmentLabels: Readonly<Record<string, string>>;
  pendingImageAssetIds: readonly string[];
  sendPlayMessage: () => Promise<void>;
  handleFileUpload: (files: FileList | File[]) => Promise<boolean | undefined>;
  handleUrlFetch: () => Promise<void>;
}

export interface PlayVoiceSyncInput {
  chat: PlayVoiceSyncChat;
  voiceRef: { readonly current: PlayVoiceSyncController | null };
  selectedSessionId: string | null;
  chatRunning: boolean;
  steerDisabled: boolean;
}

interface PendingPlaySendSync {
  summary: string;
  expectedSessionId: string | null;
  prevStatus: PlayStatusMessage;
  prevMessageCount: number;
  settled: boolean;
}

interface PendingPlayUrlSync {
  summary: string;
  expectedSessionId: string | null;
  prevStatus: PlayStatusMessage;
  prevAttachmentCount: number;
  prevImageCount: number;
  settled: boolean;
}

function armPendingEntry<T>(ref: MutableRefObject<T[]>, entry: T | null): T | null {
  if (entry) ref.current.push(entry);
  return entry;
}

function removePendingEntry<T>(ref: MutableRefObject<T[]>, entry: T): void {
  ref.current = ref.current.filter((item) => item !== entry);
}

function drainSettledEntries<T extends { settled: boolean }>(ref: MutableRefObject<T[]>): T[] {
  const settled = ref.current.filter((entry) => entry.settled);
  if (settled.length > 0) ref.current = ref.current.filter((entry) => !entry.settled);
  return settled;
}

async function settlePendingPlayAction<T extends { settled: boolean }>(
  ref: MutableRefObject<T[]>,
  entry: T | null,
  action: () => Promise<void>,
  bump: () => void
): Promise<void> {
  try {
    await action();
  } catch {
    if (entry) removePendingEntry(ref, entry);
    return;
  }
  if (!entry) return;
  entry.settled = true;
  bump();
}

function createPendingPlaySend(input: PlayVoiceSyncInput): PendingPlaySendSync | null {
  const { chat, selectedSessionId, chatRunning, steerDisabled } = input;
  if (!activeVoiceForSession(input.voiceRef.current, selectedSessionId)) return null;
  if (!canSyncPlaySend(chat.composerUnavailable, chatRunning, steerDisabled)) return null;
  const summary = summarizePlayTextSend(
    chat.playInput,
    chat.pendingAttachmentIds,
    chat.attachmentLabels,
    chat.pendingImageAssetIds.length
  );
  if (!summary) return null;
  return {
    summary,
    expectedSessionId: selectedSessionId,
    prevStatus: chat.playStatus,
    prevMessageCount: chat.sessionMessages.length,
    settled: false,
  };
}

function createPendingPlayUrl(input: PlayVoiceSyncInput): PendingPlayUrlSync | null {
  const { chat, selectedSessionId } = input;
  if (!activeVoiceForSession(input.voiceRef.current, selectedSessionId)) return null;
  const summary = summarizePlayUrl(chat.imageUrlInput);
  if (!summary) return null;
  return {
    summary,
    expectedSessionId: selectedSessionId,
    prevStatus: chat.playStatus,
    prevAttachmentCount: chat.pendingAttachmentIds.length,
    prevImageCount: chat.pendingImageAssetIds.length,
    settled: false,
  };
}

function flushPlaySendSyncs(
  entries: readonly PendingPlaySendSync[],
  input: PlayVoiceSyncInput
): void {
  for (const entry of entries) {
    const confirmed = isPlaySendConfirmed({
      sessionId: input.selectedSessionId,
      expectedSessionId: entry.expectedSessionId,
      playStatus: input.chat.playStatus,
      prevStatus: entry.prevStatus,
      messageCount: input.chat.sessionMessages.length,
      prevMessageCount: entry.prevMessageCount,
    });
    if (confirmed) syncVoiceContextIfActive(input.voiceRef.current, input.selectedSessionId, entry.summary);
  }
}

function flushPlayUrlSyncs(
  entries: readonly PendingPlayUrlSync[],
  input: PlayVoiceSyncInput
): void {
  for (const entry of entries) {
    const confirmed = isPlayUrlFetchConfirmed({
      sessionId: input.selectedSessionId,
      expectedSessionId: entry.expectedSessionId,
      playStatus: input.chat.playStatus,
      prevStatus: entry.prevStatus,
      attachmentCount: input.chat.pendingAttachmentIds.length,
      prevAttachmentCount: entry.prevAttachmentCount,
      imageCount: input.chat.pendingImageAssetIds.length,
      prevImageCount: entry.prevImageCount,
    });
    if (confirmed) syncVoiceContextIfActive(input.voiceRef.current, input.selectedSessionId, entry.summary);
  }
}

export function usePlayVoiceSync(input: PlayVoiceSyncInput) {
  const latestRef = useRef(input);
  latestRef.current = input;
  const pendingSendsRef = useRef<PendingPlaySendSync[]>([]);
  const pendingUrlsRef = useRef<PendingPlayUrlSync[]>([]);
  const [syncTick, setSyncTick] = useState(0);
  const bump = () => setSyncTick((n) => n + 1);

  useEffect(() => {
    const current = latestRef.current;
    flushPlaySendSyncs(drainSettledEntries(pendingSendsRef), current);
    flushPlayUrlSyncs(drainSettledEntries(pendingUrlsRef), current);
  }, [
    syncTick,
    input.selectedSessionId,
    input.chat.playStatus,
    input.chat.sessionMessages.length,
    input.chat.pendingAttachmentIds.length,
    input.chat.pendingImageAssetIds.length,
  ]);

  const sendPlayMessageWithVoice = () => {
    const current = latestRef.current;
    const entry = armPendingEntry(pendingSendsRef, createPendingPlaySend(current));
    void settlePendingPlayAction(pendingSendsRef, entry, () => current.chat.sendPlayMessage(), bump);
  };

  const uploadFilesWithVoice = (files: FileList | File[]) => {
    const current = latestRef.current;
    void runPlayFileUploadWithVoiceSync({
      files,
      sessionId: current.selectedSessionId,
      getSessionId: () => latestRef.current.selectedSessionId,
      getVoice: () => latestRef.current.voiceRef.current,
      upload: (list) => current.chat.handleFileUpload(list),
    });
  };

  const fetchUrlWithVoice = () => {
    const current = latestRef.current;
    const entry = armPendingEntry(pendingUrlsRef, createPendingPlayUrl(current));
    void settlePendingPlayAction(pendingUrlsRef, entry, () => current.chat.handleUrlFetch(), bump);
  };

  return { sendPlayMessageWithVoice, uploadFilesWithVoice, fetchUrlWithVoice };
}

function parentChatFaceMood(workMood: string, live: boolean, segments: readonly { kind: string }[] | undefined) {
  return resolveLivingFaceMood({
    live: shouldShowParentThinkingMood(live, workMood),
    segments,
  });
}

export function PlayPanel({
  active,
  sessions,
  agents,
  bots,
  playSurface,
  onPlaySurfaceChange,
  approvals,
  selectedSessionId,
  onSelectSession,
  onSidechatNavigate,
  onDeleteSessions,
  onNewSession,
  onCancelSession,
  onOpenTrace,
  onApprovalsChanged,
  onAttachStream,
  chat,
  sessionFilter = '',
  onSessionFilterChange,
  favoritesOnly = false,
  onFavoritesOnlyChange,
  onSessionFavorite,
  onOpenModelSetup,
  accountMenu,
  catalogSessions,
  defaultBotLoadState,
  defaultBotError,
  onRetryDefaultBot
}: PlayPanelProps) {
  const { t, locale } = useI18n();
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [mobileBotBarOpen, setMobileBotBarOpen] = useState(false);
  useEffect(() => { setMobileBotBarOpen(false); }, [selectedSessionId]);
  useEffect(() => { setMobileSessionsOpen(false); }, [selectedSessionId, playSurface, active]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [sessionBrief, setSessionBrief] = useState(true);
  useEffect(() => {
    const sync = () => setSessionBrief(readSessionBrief());
    sync();
    window.addEventListener(SESSION_BRIEF_CHANGED_EVENT, sync);
    return () => window.removeEventListener(SESSION_BRIEF_CHANGED_EVENT, sync);
  }, []);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [createKind, setCreateKind] = useState<'bot' | 'room' | null>(null);
  const [functionalCreate, setFunctionalCreate] = useState(0);
  const [botRemoveError, setBotRemoveError] = useState('');
  const { upsertBot, setBots, tick, navigate } = useLab();
  const voiceRef = useRef<RealtimeVoiceController | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [composerFocused, setComposerFocused] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [openGroupId, setOpenGroupId] = useState<string | null>(null);
  const [groupCount, setGroupCount] = useState(0);
  const [sidebarRooms, setSidebarRooms] = useState<SidebarRoom[]>([]);
  const selectedQuestion = useSelectedQuestion(selectedSessionId, chat.sessionMessages, chat.optimisticUser);
  const createMenuRef = useRef<HTMLDivElement>(null);
  const createMenuCloseTimer = useRef<number | null>(null);
  const clearCreateMenuClose = () => {
    if (createMenuCloseTimer.current === null) return;
    window.clearTimeout(createMenuCloseTimer.current);
    createMenuCloseTimer.current = null;
  };
  const openCreateMenu = () => {
    clearCreateMenuClose();
    setCreateMenuOpen(true);
  };
  const scheduleCreateMenuClose = () => {
    clearCreateMenuClose();
    createMenuCloseTimer.current = window.setTimeout(() => setCreateMenuOpen(false), 400);
  };
  useEffect(() => clearCreateMenuClose, []);
  const configBtnRef = useRef<HTMLButtonElement>(null);
  const configPanelRef = useRef<HTMLDivElement>(null);
  const prevSteerCountRef = useRef(0);
  const [railCollapsed, setRailCollapsed] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  useEffect(() => {
    setSidebarCollapsed(readPlaySidebarCollapsed());
    setRailCollapsed(!readPlayRailOpen());
  }, []);
  const togglePlayRail = () => {
    setRailCollapsed((current) => {
      const next = !current;
      writePlayRailOpen(!next);
      return next;
    });
  };
  const togglePlaySidebar = () => {
    setSidebarCollapsed((current) => {
      const next = !current;
      writePlaySidebarCollapsed(next);
      return next;
    });
    setMobileSessionsOpen(false);
  };
  useLayoutEffect(() => {
    const feed = chat.playMessagesRef.current;
    const intent = chat.feedScrollIntentRef.current;
    if (!feed || intent?.kind !== 'viewport') return;
    let stopped = false;
    let frame = 0;
    const selector = intent.key ? `[data-feed-key="${CSS.escape(intent.key)}"]` : null;
    const apply = () => {
      if (!selector || chat.feedScrollIntentRef.current !== intent) return;
      const row = feed.querySelector<HTMLElement>(selector);
      if (!row) return;
      feed.scrollTop += viewportAnchorDelta(row.getBoundingClientRect().top, intent.top);
    };
    const tick = () => {
      if (stopped) return;
      apply();
      frame = requestAnimationFrame(tick);
    };
    const observer = new ResizeObserver(apply);
    observer.observe(feed);
    const track = feed.querySelector('.chat-feed__track');
    if (track) observer.observe(track);
    let cap = 0;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.clearTimeout(cap);
      // A second toggle captures its own anchor before this effect cleans up.
      if (chat.feedScrollIntentRef.current === intent) chat.feedScrollIntentRef.current = null;
    };
    cap = window.setTimeout(stop, 12000);
    feed.addEventListener('wheel', stop, { passive: true });
    feed.addEventListener('touchstart', stop, { passive: true });
    frame = requestAnimationFrame(tick);
    return () => {
      stop();
      feed.removeEventListener('wheel', stop);
      feed.removeEventListener('touchstart', stop);
    };
  }, [railCollapsed, chat.playMessagesRef, chat.feedScrollIntentRef]);
  const [filterOpen, setFilterOpen] = useState(false);
  const [railTab, setRailTab] = useState<'activity' | 'context' | 'artifacts' | 'cron' | 'trajectory'>('activity');
  const [botDetailOpen, setBotDetailOpen] = useState(false);
  const flatAgents = sortAgentsById(agents);
  const supportAgents = useMemo(() => supportAgentsOf(flatAgents), [flatAgents]);
  const supportByDomain = useMemo(() => groupAgentsByDomain(supportAgents), [supportAgents]);
  const execPreset = execPresetOf(chat.agentId, chat.mode);
  const readComposerRunCopy = () => {
  const agentSelectValue = isCoreExecAgent(chat.agentId) || !chat.agentId ? '' : chat.agentId;
  const chatRunning = chat.playSending || Boolean(chat.streamOverlay) || chat.waitTyping;
  const immediateSteer = chat.immediateSteer;
  const steerDisabled = chatRunning && !immediateSteer && chat.steerInterruptPolicy === 'disabled';
  const composerStatusText =
    chat.playStatus.text ||
    (chat.workspaceAvailability.blocked
      ? chat.workspaceAvailability.reason || t('play.composer.workspaceBlocked')
      : chatRunning
        ? steerDisabled
          ? t('play.composer.statusDisabled')
          : immediateSteer || chat.steerInterruptPolicy !== 'queue'
            ? t('play.composer.statusSteer')
            : t('play.composer.statusQueue')
        : '');
  const runningPlaceholder = immediateSteer
    ? t('play.composer.runningSteer')
    : chat.steerInterruptPolicy === 'disabled'
      ? t('play.composer.runningDisabled')
      : chat.steerInterruptPolicy === 'queue'
        ? t('play.composer.runningQueue')
        : t('play.composer.runningSteer');
    return { agentSelectValue, chatRunning, immediateSteer, steerDisabled, composerStatusText, runningPlaceholder };
  };
  const { agentSelectValue, chatRunning, immediateSteer, steerDisabled, composerStatusText, runningPlaceholder } = readComposerRunCopy();

  const compositionActiveRef = useRef(false);
  const compositionJustEndedRef = useRef(false);
  const compositionGuardTimerRef = useRef<number | null>(null);
  const nextHintRef = useRef('');

  useEffect(() => {
    return () => {
      if (compositionGuardTimerRef.current != null) {
        window.clearTimeout(compositionGuardTimerRef.current);
      }
    };
  }, []);

  const clearCompositionGuard = () => {
    if (compositionGuardTimerRef.current != null) {
      window.clearTimeout(compositionGuardTimerRef.current);
      compositionGuardTimerRef.current = null;
    }
  };

  const onComposerCompositionStart = () => {
    compositionActiveRef.current = true;
    compositionJustEndedRef.current = false;
    clearCompositionGuard();
  };

  const onComposerCompositionEnd = () => {
    compositionActiveRef.current = false;
    compositionJustEndedRef.current = true;
    clearCompositionGuard();
    compositionGuardTimerRef.current = window.setTimeout(() => {
      compositionJustEndedRef.current = false;
      compositionGuardTimerRef.current = null;
    }, COMPOSITION_ENTER_GUARD_MS);
  };

  const { sendPlayMessageWithVoice, uploadFilesWithVoice, fetchUrlWithVoice } = usePlayVoiceSync({
    chat,
    voiceRef,
    selectedSessionId,
    chatRunning,
    steerDisabled,
  });

  const returnToVoiceCall = (callSessionId: string) => {
    navigateBackToVoiceCall({
      callSessionId,
      currentSurface: playSurface,
      bots,
      sessions: voiceCatalogSessions(catalogSessions, sessions),
      clearGroup: () => setOpenGroupId(null),
      navigate,
      selectSession: onSelectSession,
    });
  };

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const tab = composerHintKey({
      key: event.key,
      draft: chat.playInput,
      hint: nextHintRef.current,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      isComposing: event.nativeEvent.isComposing,
    });
    if (tab.accept) {
      event.preventDefault();
      chat.setPlayInput(tab.draft);
      return;
    }
    if (event.key === 'Tab' && !event.shiftKey && botSurface) {
      if (chat.acceptInputSuggestion()) {
        event.preventDefault();
        return;
      }
    }
    if (event.key === 'Escape' && botSurface && chat.dismissInputSuggestion()) {
      event.preventDefault();
      return;
    }
    const native = event.nativeEvent;
    const decision = decideComposerEnter({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: native.isComposing,
      keyCode:
        event.keyCode === IME_COMPOSITION_KEY_CODE || native.keyCode === IME_COMPOSITION_KEY_CODE
          ? IME_COMPOSITION_KEY_CODE
          : native.keyCode,
      compositionActive: compositionActiveRef.current,
      compositionJustEnded: compositionJustEndedRef.current,
    });
    if (decision.preventDefault) event.preventDefault();
    if (decision.send) sendPlayMessageWithVoice();
  };

  const applyExecPreset = (preset: ExecPreset) => {
    const support = agentSelectValue;
    if (preset === 'orchestrator') {
      void chat.setExecutionMode('main', 'chat');
      return;
    }
    void chat.setExecutionMode(support || 'general', preset);
  };

  const applySupportAgent = (next: string) => {
    if (!next) {
      void chat.setExecutionMode(execPreset === 'orchestrator' ? 'main' : 'general', execPreset === 'task' ? 'task' : 'chat');
      return;
    }
    void chat.setExecutionMode(next, execPreset === 'task' ? 'task' : 'chat');
  };

  const renderAgentOptions = (includeCurrent: boolean) => (
    <>
      <option value="">{t('play.assembly.followExec')}</option>
      {includeCurrent && chat.agentId && !isCoreExecAgent(chat.agentId) && !supportAgents.some((a) => a.id === chat.agentId) ? (
        <option value={chat.agentId}>{chat.agentId}</option>
      ) : null}
      {supportByDomain.length <= 1
        ? supportAgents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name && a.name !== a.id ? a.name : a.id}
              {a.role ? ` · ${a.role}` : ''}
            </option>
          ))
        : supportByDomain.map(({ domainId, agents: bucket }) => (
            <optgroup key={domainId} label={domainId.toUpperCase()}>
              {bucket.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name && a.name !== a.id ? a.name : a.id}
                  {a.role ? ` · ${a.role}` : ''}
                </option>
              ))}
            </optgroup>
          ))}
    </>
  );
  const botRoster = useMemo(() => visibleBotRoster(bots), [bots]);
  const selectedBot = useMemo(
    () => botRoster.find((b) => b.id === chat.botId) ?? bots.find((b) => b.id === chat.botId) ?? null,
    [botRoster, bots, chat.botId]
  );
  const readHeaderBot = () => {
  const botLocked = playSurface === 'bot' && Boolean(chat.botId);
  const botSurface = playSurface === 'bot';
  const headerBotChat = botSurface && Boolean(selectedSessionId);
  const headerBotName = headerBotChat
    ? selectedBot?.name?.trim() || botNameFromCanonicalTitle(chat.playTitle)
    : '';
  const headerTitle = botChatHeaderTitle({
    botChat: headerBotChat,
    botName: headerBotName,
    sessionTitle: chat.playTitle
  });
  const headerBotId = headerBotChat ? chat.botId || selectedBot?.id || '' : '';
    return { botLocked, botSurface, headerBotChat, headerBotName, headerTitle, headerBotId };
  };
  const { botLocked, botSurface, headerBotChat, headerBotName, headerTitle, headerBotId } = readHeaderBot();
  const detailChildTasks = useMemo(() => {
    if (!headerBotId) return [];
    return childTasksForBot(catalogSessions ?? sessions, {
      id: headerBotId,
      canonicalSessionId: selectedBot?.canonicalSessionId
    }).map((session) => ({ id: session.id, title: session.title }));
  }, [catalogSessions, sessions, headerBotId, selectedBot?.canonicalSessionId]);
  const streamChildTasks = useMemo(() => {
    if (playSurface !== 'bot' || !headerBotId) return [];
    const catalog = catalogSessions ?? sessions;
    const current = catalog.find((session) => session.id === selectedSessionId) ?? null;
    return streamChildTaskEntries({
      surface: playSurface,
      sessions: catalog,
      bot: { id: headerBotId, canonicalSessionId: selectedBot?.canonicalSessionId },
      current
    });
  }, [playSurface, headerBotId, catalogSessions, sessions, selectedSessionId, selectedBot?.canonicalSessionId]);
  const readFirstTaskConversation = () => {
  const transcriptSettled = Boolean(selectedSessionId) && chat.loadedTranscriptSessionId === selectedSessionId;
  const firstTaskConversation: BotFirstTaskConversation = !headerBotId
    ? 'absent'
    : !transcriptSettled
      ? 'loading'
      : chat.historyCursor == null && !chat.sessionMessages.some((message) => message.role !== 'system')
        ? 'empty'
        : 'started';
    return { transcriptSettled, firstTaskConversation };
  };
  const { transcriptSettled, firstTaskConversation } = readFirstTaskConversation();
  const firstTask = useBotFirstTask({
    botId: headerBotId,
    conversation: firstTaskConversation,
    sessions,
    bots,
    currentSessionId: selectedSessionId,
    playInput: chat.playInput,
    setPlayInput: chat.setPlayInput
  });
  const botDetailVisible = botDetailIsVisible(botDetailOpen, headerBotId, openGroupId);
  const railHidden = isPlayRailHidden(railCollapsed, botSurface, openGroupId);
  const headerWorkMood = useBotWorkMood(headerBotId);
  const pickerWorkMood = useBotWorkMood(chat.botId);
  const headerFaceMood = parentChatFaceMood(headerWorkMood, mainChatIsLive(chat.streamOverlay, chat.playSending, chat.waitTyping), chat.streamOverlay?.segments);
  const pickerFaceMood = parentChatFaceMood(pickerWorkMood, mainChatIsLive(chat.streamOverlay, chat.playSending, chat.waitTyping), chat.streamOverlay?.segments);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? null,
    [sessions, selectedSessionId]
  );
  const readSessionBusy = () => {
  const sessionBusy =
    selectedSession?.status === 'running' ||
    selectedSession?.status === 'waiting_approval' ||
    chat.playSending ||
    Boolean(chat.streamOverlay) ||
    chat.waitTyping;
    return sessionBusy;
  };
  const sessionBusy = readSessionBusy();
  const recapIsGenerating = () => chatRunning || selectedSession?.status === 'running';
  const sessionRecap = useSessionRecap({
    sessionId: selectedSessionId,
    messages: chat.sessionMessages,
    sessionUpdatedAt: selectedSession?.updatedAt,
    generating: recapIsGenerating(),
    draft: chat.playInput,
    locale,
    commandNonce: chat.recapNonce,
    pendingText: t('play.sessionRecap.pending'),
    failedText: t('play.sessionRecap.failed')
  });
  const recapHint = composerHintAfterRecap({
    shown: sessionRecap.shown,
    status: sessionRecap.status,
    hint: sessionRecap.hint,
  });
  const readComposerHintRequest = () => ({
    providedHint: recapHint.useBundle ? recapHint.hint : undefined,
    enabled: shouldRequestComposerHint({
      surface: playSurface,
      botMain: isBotMainComposerSession(selectedSession),
      groupOpen: openGroupId != null,
      draft: chat.playInput,
      generating: sessionBusy || recapHint.wait,
      hasAssistantReply: lastCompletedTurn(chat.sessionMessages) != null,
    }) && !recapHint.useBundle,
  });
  const hintRequest = readComposerHintRequest();
  const nextHint = usePlayComposerHint({
    sessionId: selectedSessionId,
    messages: chat.sessionMessages,
    draft: chat.playInput,
    providedHint: hintRequest.providedHint,
    enabled: hintRequest.enabled,
  });
  nextHintRef.current = nextHint;
  const readComposerHintView = () => {
  const hintView = composerHintPresentation({
    draft: chat.playInput,
    hint: nextHint,
    idlePlaceholder:
      botSurface && selectedBot
        ? t('play.messageToBot', { name: selectedBot.name })
        : t('play.messageToAgent'),
    running: chatRunning,
    runningPlaceholder,
  });
  const showGhost =
    botSurface &&
    composerFocused &&
    !chatRunning &&
    Boolean(chat.ghostSuggestion) &&
    !chat.playInput.trim() &&
    !hintView.hintVisible;
  const suggestionHint = showGhost
    ? chat.inputGhost.items.length > 1
      ? t('play.composer.suggestionCycle', { count: chat.inputGhost.items.length - 1 })
      : t('play.composer.suggestion')
    : '';
    return { hintView, showGhost, suggestionHint };
  };
  const { hintView, showGhost, suggestionHint } = readComposerHintView();

  const sessionApprovals = useMemo(
    () => approvalsForChat(selectedSessionId, approvals, catalogSessions ?? sessions),
    [approvals, catalogSessions, selectedSessionId, sessions]
  );

  const activityItems = useMemo(
    () => collectActivityTools(chat.sessionMessages, chat.streamOverlay?.segments),
    [chat.sessionMessages, chat.streamOverlay]
  );
  const sessionGroups = useMemo(() => groupSessionsWithFavorites(sessions), [sessions]);
  const visibleIds = useMemo(() => sessions.map((s) => s.id), [sessions]);
  const checkedVisible = useMemo(
    () => checkedIds.filter((id) => visibleIds.includes(id)),
    [checkedIds, visibleIds]
  );

  useEffect(() => {
    setCheckedIds((prev) => {
      const next = prev.filter((id) => visibleIds.includes(id));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleIds]);

  useEffect(() => {
    if (botSurface) return;
    setOpenGroupId(null);
    setGroupCount(0);
  }, [botSurface]);

  const toggleChecked = (id: string, on: boolean) => {
    setCheckedIds((prev) => {
      if (on) return prev.includes(id) ? prev : [...prev, id];
      return prev.filter((x) => x !== id);
    });
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setCheckedIds([]);
  };

  const confirmDelete = async (ids: string[], message: string) => {
    if (!onDeleteSessions || !ids.length || deleting) return;
    if (!window.confirm(message)) return;
    setDeleting(true);
    try {
      await onDeleteSessions(ids);
      setCheckedIds((prev) => prev.filter((id) => !ids.includes(id)));
      if (selectMode && ids.length >= checkedVisible.length) exitSelectMode();
    } finally {
      setDeleting(false);
    }
  };
  const enabledModelOptions = useMemo(
    () => catalogToPickerOptions(chat.modelCatalog),
    [chat.modelCatalog]
  );

  const artifacts = useMemo(
    () =>
      collectArtifacts(
        chat.sessionMessages,
        chat.streamOverlay?.segments,
        chat.pendingImageAssetIds,
        chat.sessionFileArtifacts
      ),
    [chat.sessionMessages, chat.streamOverlay, chat.pendingImageAssetIds, chat.sessionFileArtifacts]
  );

  const chrome = chat.sessionChrome;
  const readHeaderStats = () => {
  const headerStatus = chrome?.status ?? selectedSession?.status ?? '';
  const headerStatusKey = sessionStatusLabelKey(headerStatus);
  const headerStatusText = headerStatusKey ? t(headerStatusKey) : headerStatus;
  const goalMet = chrome ? latestGoalMet(chrome) : null;
  const tokens =
    chrome?.usageTotals?.totalTokens ??
    (chrome?.usageTotals
      ? (chrome.usageTotals.inputTokens ?? 0) + (chrome.usageTotals.outputTokens ?? 0)
      : undefined);
    return { headerStatus, headerStatusKey, headerStatusText, goalMet, tokens };
  };
  const { headerStatus, headerStatusKey, headerStatusText, goalMet, tokens } = readHeaderStats();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [feedTraces, setFeedTraces] = useState<TurnFeedTraceEvent[]>([]);
  const readStatsLive = () => {
  const statsLive = chatRunning || chrome?.status === 'running' || selectedSession?.status === 'running';
    return statsLive;
  };
  const statsLive = readStatsLive();
  useEffect(() => {
    if (!statsLive) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [statsLive]);
  useEffect(() => {
    if (!selectedSessionId) {
      setFeedTraces([]);
      return;
    }
    let cancelled = false;
    const load = async () => {
      try {
        const { events } = (await api(
          `/api/traces?sessionId=${encodeURIComponent(selectedSessionId)}&limit=500`
        )) as { events?: TurnFeedTraceEvent[] };
        if (!cancelled) setFeedTraces(events ?? []);
      } catch {
        if (!cancelled) setFeedTraces([]);
      }
    };
    void load();
    if (!statsLive) return () => {
      cancelled = true;
    };
    const timer = setInterval(() => void load(), 2800);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selectedSessionId, statsLive, chat.sessionMessages.length]);
  useEffect(() => {
    const n = chat.steerInbox.length;
    if (
      shouldOpenSessionSettingsOnInboxGrowth({
        previousCount: prevSteerCountRef.current,
        nextCount: n,
        immediateSteer
      })
    ) {
      setConfigOpen(true);
    }
    prevSteerCountRef.current = n;
  }, [chat.steerInbox.length, immediateSteer]);
  const readFeedHasTurns = () => {
  const feedHasTurns =
    chat.sessionMessages.length > 0 ||
    Boolean(chat.optimisticUser) ||
    Boolean(chat.streamOverlay) ||
    chat.waitTyping;
    return feedHasTurns;
  };
  const feedHasTurns = readFeedHasTurns();
  const turnStatsLabels = useMemo(
    () => ({
      elapsed: t('play.stats.elapsed'),
      input: t('play.stats.input'),
      output: t('play.stats.output'),
      ended: t('play.stats.ended'),
      sessionEnded: t('play.stats.sessionEnded'),
      startup: t('play.stats.startup'),
      slowest: t('play.stats.slowest')
    }),
    [t]
  );
  const turnFeedStats = useMemo(() => {
    if (!selectedSessionId || !feedHasTurns) return [];
    return buildTurnFeedStats({
      messages: chat.sessionMessages as Array<{ role?: string; createdAt?: unknown }>,
      traces: feedTraces,
      running: statsLive,
      sessionOpen: headerStatus === 'waiting_approval',
      now: nowMs
    });
  }, [selectedSessionId, feedHasTurns, chat.sessionMessages, feedTraces, statsLive, headerStatus, nowMs]);
  const turnFeedStatLines = useMemo(
    () => turnFeedStats.map((stat) => formatTurnFeedStatsLine(stat, turnStatsLabels, locale)),
    [turnFeedStats, turnStatsLabels, locale]
  );

  useEffect(() => {
    if (!botSurface) {
      setRailTab((tab) => (tab === 'cron' ? 'activity' : tab));
    }
  }, [botSurface]);

  useEffect(() => {
    if (!createMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (createMenuRef.current?.contains(e.target as Node)) return;
      setCreateMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCreateMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [createMenuOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreMenuRef.current?.contains(e.target as Node)) return;
      setMoreMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!configOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (configBtnRef.current?.contains(target) || configPanelRef.current?.contains(target)) return;
      setConfigOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConfigOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [configOpen]);

  const openCreateChat = () => {
    setCreateMenuOpen(false);
    setMobileSessionsOpen(false);
    if (playSurface !== 'chat') onPlaySurfaceChange('chat');
    onNewSession();
  };

  useLayoutEffect(() => {
    const el = chat.playInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [chat.playInput, chat.playInputRef]);

  const removeBot = async (rowBot: BotInfo) => {
    if (deleting || !window.confirm(t('play.entry.removeBotConfirm', { name: rowBot.name }))) return;
    setDeleting(true);
    setBotRemoveError('');
    try {
      await api(`/api/bots/${encodeURIComponent(rowBot.id)}`, { method: 'PATCH', body: JSON.stringify({ hidden: true }) });
      setBots(previous => previous.map(bot => bot.id === rowBot.id ? { ...bot, hidden: true } : bot));
    } catch (cause) {
      setBotRemoveError(t('play.entry.removeFailed', { error: cause instanceof Error ? cause.message : String(cause) }));
    } finally { setDeleting(false); }
  };
  const removalProps = (s: SessionSummary, rowBot: BotInfo | undefined) => {
    if (rowBot) return { rowActions: <BotRowMenu bot={rowBot} roster={botRoster} onDeleted={() => setBots(previous => previous.filter(bot => bot.id !== rowBot.id))} details={() => {
      setOpenGroupId(null); setMobileSessionsOpen(false); onSelectSession(s.id); setBotDetailOpen(true);
    }} remove={() => void removeBot(rowBot)} /> };
    if (!onDeleteSessions) return {};
    return { onDelete: (title: string) => { void confirmDelete([s.id], t('play.sidebar.deleteConfirmOne', { title })); } };
  };
  const rowBotFor = (s: SessionSummary) => botSurface ? botForCanonicalSession(bots, s.id, sessions) : undefined;

  const renderSession = (s: SessionSummary) => {
    const rowBot = rowBotFor(s);
    if (rowBot?.hidden) return null;
    const checked = checkedVisible.includes(s.id);
    const statusKey = sessionStatusKey(s.status);
    return (
      <SessionListRow
        key={s.id}
        session={s}
        bots={bots}
        question={selectedQuestion(s.id)}
        selected={!openGroupId && selectedSessionId === s.id}
        checked={checked}
        selectMode={selectMode}
        deleting={deleting}
        showWhen={!botSurface}
        status={
          <>
            <SessionFavoriteMark session={s} />
            {rowBot ? <BotWorkSummary botId={rowBot.id} /> : statusKey ? (
              <span className={`session-item__status session-item__status--${s.status}`}>
                <span className={statusDotClass(s.status)} aria-hidden="true" />
                {t(statusKey)}
              </span>
            ) : null}
          </>
        }
        onOpen={() => {
          setOpenGroupId(null);
          setMobileSessionsOpen(false);
          onSelectSession(s.id);
        }}
        onToggleChecked={(next) => toggleChecked(s.id, next)}
        {...removalProps(s, rowBot)}
      />
    );
  };

  const renderCreateDialog = () => (
    createKind ? <BotEntryDialog label={createKind === 'bot' ? t('play.newBot') : t('play.group.create')}>
        {createKind === 'bot' ? <BotCreateForm existingNames={bots.map(bot => bot.name)} onCreated={bot => { upsertBot(bot); setCreateKind(null); void chat.selectBot(bot.id); void tick({ includePlayPanel: false }); }} onCancel={() => setCreateKind(null)} /> : <BotGroupCreateForm bots={botRoster} onCreated={(_title, roomId) => handleCreatedGroupOpen(() => setCreateKind(null), (id) => setOpenGroupId(id), roomId)} onCancel={() => setCreateKind(null)} />}
      </BotEntryDialog> : null
  );

  const renderMobileBar = () => (
      <div className="mobile-chat-bar">
        <button type="button" className="btn btn-ghost" data-testid="mobile-sessions-toggle" aria-expanded={mobileSessionsOpen} aria-controls="mobile-session-list" onClick={() => setMobileSessionsOpen(v => !v)}>
          <span aria-hidden="true">{mobileSessionsOpen ? "←" : "☰"}</span>
          {t(mobileSessionsOpen ? 'mobile.back' : 'mobile.sessions')}
        </button>
      </div>
  );

  const openSearchedSession = (sessionId: string) => {
    setOpenGroupId(null);
    setMobileSessionsOpen(false);
    onSelectSession(sessionId);
  };

  const renderPlaySidebar = () => (
        <aside className="play-sidebar" id="mobile-session-list" hidden={sidebarCollapsed && !mobileSessionsOpen}>
          <div className="play-sidebar__head" data-testid="session-toolbar" role="toolbar" aria-label={t('polish.toolbar')}>
            <div className="create-menu" ref={createMenuRef} onMouseEnter={openCreateMenu} onMouseLeave={scheduleCreateMenuClose} onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault(); openCreateMenu();
              requestAnimationFrame(() => {
                const items = Array.from(createMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
                const next = nextMenuIndex(event.key, items.indexOf(document.activeElement as HTMLElement), items.length);
                items[next]?.focus();
              });
            }}>
              <button
                type="button"
                id="btnPlayCreate"
                aria-label={botSurface ? t('play.entry.new') : t('play.add')}
                title={botSurface ? t('play.entry.new') : t('play.add')}
                className={`btn btn-primary btn-sm${createMenuOpen ? ' is-open' : ''}`}
                aria-haspopup="menu"
                aria-expanded={createMenuOpen}
                aria-controls="playCreateMenu"
                onClick={openCreateMenu}
              >
                <WorkspaceIcon kind="plus" />
              </button>
              {createMenuOpen ? (
                <div className="create-menu__pop" id="playCreateMenu" role="menu">
                  {!botSurface ? <button type="button" role="menuitem" className="create-menu__item" onClick={openCreateChat}>{t('play.newSession')}</button> : null}
                  <button type="button" role="menuitem" className="create-menu__item" onClick={() => { setCreateMenuOpen(false); setCreateKind('bot'); }}>{t('play.newBot')}</button>
                  <button type="button" role="menuitem" className="create-menu__item" data-testid="play-create-group" onClick={() => { setCreateMenuOpen(false); setCreateKind('room'); }}>{t('play.group.create')}</button>
                  {botSurface ? <button type="button" role="menuitem" className="create-menu__item" onClick={() => { setCreateMenuOpen(false); setFunctionalCreate(n => n + 1); }}>{t('play.functionalGroups.create')}</button> : null}
                </div>
              ) : null}
            </div>
            <button type="button" className="btn btn-ghost" aria-label={t('play.sidebar.filterSessions')} title={t('play.sidebar.filterSessions')} aria-expanded={filterOpen} onClick={() => setFilterOpen(value => !value)}><WorkspaceIcon kind="search" /></button>
            <SessionFavoriteFilter pressed={favoritesOnly} onChange={onFavoritesOnlyChange} />
            <div className="play-sidebar__end">
          {onDeleteSessions && sessions.length ? (
            <div
              className={`play-sidebar__batch${selectMode ? ' is-selecting' : ''}`}
              role="toolbar"
              aria-label={t('play.sidebar.selectAria')}
            >
              {selectMode ? (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={deleting || !visibleIds.length}
                    aria-label={t('play.sidebar.selectAllAria')}
                    onClick={() => setCheckedIds(visibleIds)}
                  >
                    {t('play.sidebar.selectAll')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={deleting || !checkedVisible.length}
                    onClick={() =>
                      void confirmDelete(
                        checkedVisible,
                        t('play.sidebar.deleteConfirmMany', { count: checkedVisible.length })
                      )
                    }
                  >
                    {t('play.sidebar.deleteSelected', { count: checkedVisible.length })}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={deleting}
                    onClick={exitSelectMode}
                  >
                    {t('common.cancel')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={t('play.sidebar.selectAria')}
                  onClick={() => setSelectMode(true)}
                >
                  <WorkspaceIcon kind="select" />
                </button>
              )}
            </div>
          ) : null}
              {sidebarCollapsed ? null : <PlaySidebarToggle collapsed={false} onToggle={togglePlaySidebar} />}
            </div>
          </div>
          <MessageSearch onOpenSession={openSearchedSession} />
          {botRemoveError ? <p role="alert" className="play-group-error">{botRemoveError}</p> : null}
          <div className="play-sidebar__tools" hidden={!filterOpen && !sessionFilter}>
          {onSessionFilterChange && (filterOpen || sessionFilter) ? (
            <label className="play-sidebar__search">
              <span className="sr-only">{t('play.sidebar.filterSessions')}</span>
              <input
                type="search"
                className="input-compact"
                placeholder={t('play.sidebar.filterPlaceholder')}
                autoComplete="off"
                value={sessionFilter}
                onChange={(e) => onSessionFilterChange(e.target.value)}
                aria-label={t('play.sidebar.filterAria')}
              />
              <button type="button" className="btn btn-ghost" aria-label={t('polish.clearFilter')} onClick={() => onSessionFilterChange('')}><WorkspaceIcon kind="close" /></button>
            </label>
          ) : null}

          </div>
          <div className="list-scroll play-sidebar__list" id="sessionListMini">
              <BotPinArea
                active={botSurface}
                bots={botRoster}
                sessions={sessions}
                rooms={sidebarRooms}
                selectedRoomId={openGroupId}
                renderFallbackActions={bot => <BotRowMenu bot={bot} roster={botRoster} onDeleted={() => setBots(previous => previous.filter(entry => entry.id !== bot.id))} remove={() => void removeBot(bot)} details={() => {
                  setOpenGroupId(null); setMobileSessionsOpen(false); void chat.selectBot(bot.id); setBotDetailOpen(true);
                }} />}
                renderSession={renderSession}
                onOpenSession={(sessionId) => {
                  setOpenGroupId(null);
                  setMobileSessionsOpen(false);
                  onSelectSession(sessionId);
                }}
                onOpenRoom={(id) => { setOpenGroupId(id); setMobileSessionsOpen(false); }}
                onRoomDeleted={(id) => setOpenGroupId((current) => current === id ? null : current)}
              />
            {botSurface ? (
              <PlayBotGroupList
                bots={botRoster}
                selectedId={openGroupId}
                filter={sessionFilter}
                onOpen={(id) => { setOpenGroupId(id); setMobileSessionsOpen(false); }}
                onCount={setGroupCount}
                onRooms={setSidebarRooms}
                onDeleted={(id) => setOpenGroupId((current) => current === id ? null : current)}
              />
            ) : null}
            {botSurface ? (
              <BotFunctionalGroups
                onBotsDeleted={ids => setBots(previous => previous.filter(bot => !ids.includes(bot.id)))}
                bots={botRoster}
                sessions={sessions}
                rooms={sidebarRooms}
                selectedRoomId={openGroupId}
                renderSession={renderSession}
                createRequest={functionalCreate}
                onOpenRoom={(id) => { setOpenGroupId(id); setMobileSessionsOpen(false); }}
                onRoomDeleted={(id) => setOpenGroupId((current) => current === id ? null : current)}
              />
            ) : !sessions.length ? (
              <div className="empty-hint">{sessionListEmptyText({ botSurface, favoritesOnly }, {
                noBots: t('play.sidebar.noBots'),
                noSessions: t('play.sidebar.noSessions'),
                noFavorites: t('play.sidebar.noFavorites')
              })}</div>
            ) : sessions.length ? (
              sessionGroups.map((group) => (
                <section key={group.bucket} className="session-date-group">
                  <h3 className="session-date-group__label">{sessionGroupHeading(group.bucket, group.label, t)}</h3>
                  <div className="session-date-group__items">
                    {group.sessions.map(renderSession)}
                  </div>
                </section>
              ))
            ) : null}
            <GrokHistorySource surface={playSurface} />
          </div>
        </aside>
  );

  const renderChatHeader = () => (
            <header className={`chat-panel-header chat-panel-header--floating${headerBotName ? ' chat-panel-header--bot' : ''}${mobileBotBarOpen ? ' is-mobile-open' : ''}`}>
      <div className="chat-panel-header__text">
        {renderTitleRow()}
        <ChatPlainHeaderStatus
          botSurface={botSurface}
          hasSession={Boolean(selectedSessionId)}
          agentId={chat.agentId}
          agentName={plainAgentName(agents, chat.agentId)}
          status={selectedSession?.status}
        />
        {mobileBotBarOpen && <div className="mobile-bot-secondary">{renderHeaderDetails()}{headerBotId && <BotPermissionsLink botId={headerBotId} botName={headerTitle} />}</div>}
      </div>
      {renderHeaderActions()}
    </header>
  );

  const renderTitleRow = () => (
                <div className="chat-panel-header__title-row">
                  {sidebarCollapsed ? <PlaySidebarToggle collapsed onToggle={togglePlaySidebar} /> : null}
                  {headerBotName ? (
                    <BotFace
                      name={headerBotName}
                      mood={headerFaceMood}
                      size="md"
                      testId="chat-header-face"
                      className="chat-panel-header__face"
                    />
                  ) : null}
                  <h2 className="chat-panel-title" id="playTitle">
                    {headerBotId ? <BotDetailToggle botId={headerBotId} name={headerTitle} open={botDetailOpen} onToggle={() => setBotDetailOpen(open => !open)} /> : headerTitle}
                  </h2>
                  <SidechatEntry />
                  <SidechatReturn />
                  <button
                    type="button"
                    className="chat-panel-header__mobile-toggle"
                    data-testid="mobile-bot-bar-toggle"
                    aria-expanded={mobileBotBarOpen}
                    aria-controls="chatHeaderDetails"
                    onClick={() => setMobileBotBarOpen(open => !open)}
                  >
                    {t(mobileBotBarOpen ? 'mobile.botBarCollapse' : 'mobile.botBarExpand')}
                  </button>
                </div>
  );

  const renderHeaderDetails = () => (
                <div className="chat-panel-header__details" id="chatHeaderDetails">
                {headerBotId && <BotWorkSummary botId={headerBotId} />}
                {selectedSessionId ? (
                  <div className="session-chrome" id="playMeta">
                    {chrome?.status || selectedSession?.status ? (
                      <span className="session-chrome__chip">
                        <span className={statusDotClass(chrome?.status ?? selectedSession?.status ?? '')} />
                        {headerStatusText}
                      </span>
                    ) : null}
                    <span className="session-chrome__chip" title={t('play.chrome.autonomyTitle')}>
                      {t(autonomyKey(chat.autonomyLevel))}
                    </span>
                    {chrome?.usageCostUsd != null || tokens != null ? (
                      <span className="session-chrome__chip" title={t('play.chrome.costTitle')}>
                        {formatCostUsd(chrome?.usageCostUsd)}
                        {tokens != null ? ` · ${tokens} tok` : ''}
                      </span>
                    ) : null}
                    <DebugOnly>{!headerBotId && (chrome?.goalEnabled || chrome?.goalCondition) ? (
                      <span
                        className={`session-chrome__chip${goalMet === true ? ' is-ok' : goalMet === false ? ' is-warn' : ''}`}
                        title={chrome?.goalCondition || t('play.chrome.noGoal')}
                      >
                        {goalMet === true ? t('play.chrome.goalMet') : t('play.chrome.goalOpen')}
                        {chrome?.goalTurnsUsed != null
                          ? ` ${chrome.goalTurnsUsed}${chrome.goalMaxTurns != null ? `/${chrome.goalMaxTurns}` : ''}`
                          : ''}
                      </span>
                    ) : null}</DebugOnly>
                  </div>
                ) : null}
                </div>
  );

  const renderHeaderActions = () => (
              <div className="chat-panel-header__actions play-toolbar">
                <DebugOnly><GoalHistory key={selectedSessionId} sessionId={selectedSessionId} botId={headerBotId ?? undefined} /></DebugOnly>
                {accountMenu}
                <DebugOnly><button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={!selectedSessionId}
                  onClick={onOpenTrace}
                  title={t('play.chrome.traceTitle')}
                >
                  {t('play.trace')}
                </button></DebugOnly>
                <div className="more-menu" ref={moreMenuRef}>
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm${moreMenuOpen ? ' is-open' : ''}`}
                    aria-haspopup="menu"
                    aria-expanded={moreMenuOpen}
                    aria-label={t('play.header.more')}
                    title={t('play.header.more')}
                    onClick={() => setMoreMenuOpen((v) => !v)}
                  >
                    ⋯
                  </button>
                  {moreMenuOpen ? (
                    <div className="more-menu__pop" role="menu">
                      <button type="button" role="menuitem" className="more-menu__item more-menu__action rail-toggle" aria-label={t(railCollapsed ? 'polish.expandRail' : 'polish.collapseRail')} title={t(railCollapsed ? 'polish.expandRail' : 'polish.collapseRail')} aria-expanded={!railCollapsed} onClick={() => {
                        const feed = chat.playMessagesRef.current;
                        const anchor = readFeedAnchor(feed);
                        const nearBottom = feedNearBottom(feed);
                        if (!nearBottom) chat.playStickToBottomRef.current = false;
                        const absoluteTop = (feed?.getBoundingClientRect().top ?? 0) + (anchor.offset ?? 0);
                        chat.feedScrollIntentRef.current = railToggleIntent(nearBottom, anchor, absoluteTop);
                        togglePlayRail();
                        setMoreMenuOpen(false);
                      }}><WorkspaceIcon kind="panel" />{t(railCollapsed ? 'polish.expandRail' : 'polish.collapseRail')}</button>
                      {!mobileBotBarOpen && <details className="bot-header-secondary"><summary>{t('play.rowMenu.advanced')}</summary>
                        {renderHeaderDetails()}
                        {headerBotId && <BotPermissionsLink botId={headerBotId} botName={headerBotName || headerTitle} />}
                      </details>}
                <SessionFavoriteButton
                  session={favoriteSessionForHeader(selectedSession, catalogSessions, selectedSessionId)}
                  onUpdated={onSessionFavorite}
                  onFailed={(detail) => chat.setPlayStatus({ text: t('play.favorite.failed', { detail }), err: true })}
                />
                      <SessionBriefToggle compact />
                      <label
                        className="toggle toggle--compact more-menu__item"
                        title={t('play.chrome.modelViewTitle')}
                      >
                        <input
                          type="checkbox"
                          checked={chat.showModelView}
                          disabled={!selectedSessionId}
                          onChange={(e) => chat.setShowModelView(e.target.checked)}
                          aria-label={t('play.chrome.modelViewAria')}
                        />
                        <span>{t('play.modelView')}</span>
                      </label>
                    </div>
                  ) : null}
                </div>
              </div>
  );

  const renderFeedShell = () => (
              <div className="chat-feed-shell">
                <PlayTranscript
                  layoutKey={railHidden ? 'collapsed' : 'expanded'}
                  chat={chat}
                  selectedSessionId={selectedSessionId}
                  sessionApprovals={sessionApprovals}
                  turnFeedStatLines={turnFeedStatLines}
                  botSurface={botSurface}
                  defaultBotLoadState={defaultBotLoadState}
                  replyQuoteBot={
                    botSurface && chat.botId
                      ? { id: chat.botId, name: selectedBot?.name?.trim() || headerBotName || chat.botId }
                      : null
                  }
                  onQuoteReply={botSurface ? chat.quoteReply : undefined}
                  footer={
                    <>
                      {feedHasTurns && !statsLive ? <DebugOnly><ChatStopReasonFooter outcome={chrome?.outcome} /></DebugOnly> : null}
                      <ChatVoiceTurnOverlay sessionId={selectedSessionId} />
                    </>
                  }
                  onOpenModelSetup={onOpenModelSetup}
                  onNewSession={onNewSession}
                  onApprovalsChanged={onApprovalsChanged}
                  onAttachStream={onAttachStream}
                  childTaskEntries={streamChildTasks}
                  onOpenChildTask={(sessionId) => {
                    setOpenGroupId(null);
                    onSelectSession(sessionId);
                  }}
                  sessionBrief={sessionBrief}
                />
                {chat.showJumpToLatest ? (
                  <button
                    type="button"
                    className="chat-jump-to-latest"
                    aria-label={t('play.chrome.jumpLatest')}
                    title={t('play.chrome.jumpLatest')}
                    onClick={chat.requestScrollPlayToBottom}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path
                        d="m6 9 6 6 6-6"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                ) : null}
              </div>
  );

  const renderComposerLead = () => (
    <>
                <ModelOnboardingBanner compact onConfigure={onOpenModelSetup} />
                <DefaultBotErrorBanner
                  botSurface={botSurface}
                  selectedSessionId={selectedSessionId}
                  botId={chat.botId}
                  state={defaultBotLoadState}
                  error={defaultBotError}
                  onRetry={onRetryDefaultBot}
                />
                <PlayBotGoalsCompact botId={headerBotId} sessionId={selectedSessionId} />
                {headerBotId && selectedSessionId && <DebugOnly><BotGoals key={`${headerBotId}:${selectedSessionId}`} botId={headerBotId} sessionId={selectedSessionId} selectedGoalId={chat.selectedGoalId} onSelectGoal={chat.setSelectedGoalId} /></DebugOnly>}
                {(firstTask.phase === 'visible' || firstTask.storageFailed) && headerBotId &&
                  <BotFirstTask key={headerBotId} storageFailed={firstTask.storageFailed} onDismiss={() => { firstTask.dismiss(); chat.playInputRef.current?.focus({ preventScroll: true }); }} botId={headerBotId} needsModel={chat.needsModelSetup} onChoose={(prompt) => chooseFirstTaskExample(chat.playInput, prompt, chat.setPlayInput, chat.playInputRef.current)} onConfigureModel={onOpenModelSetup} />}
                {chat.needsModelSetup && selectedSessionId ? (
                  <div className="model-setup-banner" role="status">
                    <span>{t('play.chrome.needsModel')}</span>
                    <button type="button" className="btn btn-primary btn-sm" onClick={onOpenModelSetup}>
                      {t('play.empty.setupCta')}
                    </button>
                  </div>
                ) : null}
                {selectedSessionId ? <SessionRecapBar {...sessionRecap} /> : null}
    </>
  );

  const renderComposerFace = () => (
    <>
                  {botSurface && (selectedBot?.name || headerBotName) ? (
                    <BotFace
                      name={selectedBot?.name || headerBotName}
                      mood={pickerFaceMood}
                      testId="composer-bot-face"
                      className="chat-composer__bot-face"
                    />
                  ) : null}
    </>
  );

  const renderAttachButton = () => (
                  <button
                    type="button"
                    className={`btn btn-ghost btn-icon btn-sm chat-composer__attach${attachOpen ? ' is-open' : ''}`}
                    aria-expanded={attachOpen}
                    aria-controls="composerAttachPanel"
                    title={t('play.attach')}
                    aria-label={t('play.attach')}
                    onClick={() => setAttachOpen((v) => !v)}
                  >
                    +
                  </button>
  );

  const renderComposerField = () => (
                  <div className="chat-composer-field">
                  <textarea
                    ref={chat.playInputRef}
                    id="playInput"
                    className="chat-composer-input"
                    rows={1}
                    placeholder={showGhost ? '' : hintView.placeholder}
                    title={hintView.hintVisible ? t('play.composer.nextHintTab') : undefined}
                    data-next-hint={hintView.hintVisible ? 'shown' : 'off'}
                    autoComplete="off"
                    value={hintView.value}
                    aria-describedby={showGhost ? 'playInputSuggestion' : undefined}
                    aria-keyshortcuts={hintView.hintVisible ? 'Tab' : showGhost ? 'Tab Escape' : undefined}
                    onChange={(e) => {
                      chat.noteComposerTyped();
                      chat.setPlayInput(composerDraftFromTyping(e.target.value, nextHint).draft);
                    }}
                    onFocus={() => {
                      setComposerFocused(true);
                      chat.noteComposerFocus();
                    }}
                    onBlur={() => {
                      setComposerFocused(false);
                      chat.noteComposerBlur();
                    }}
                    onCompositionStart={onComposerCompositionStart}
                    onCompositionEnd={onComposerCompositionEnd}
                    onKeyDown={onComposerKeyDown}
                    onPaste={(event) => forwardPastedFiles(event.clipboardData, uploadFilesWithVoice)}
                  />
                  {showGhost ? (
                    <span id="playInputSuggestion" className="chat-composer-ghost">
                      <span className="chat-composer-ghost__text" aria-hidden="true">
                        {chat.ghostSuggestion}
                      </span>
                      <span className="chat-composer-ghost__hint">{suggestionHint}</span>
                    </span>
                  ) : null}
                  </div>
  );

  const renderMicButton = () => (
    <>
                  <PlayDictationButton chat={chat} />
                  <PlayVoiceNoteButton chat={chat} />
                  <RealtimeVoiceTrigger />
    </>
  );

  const renderStopButton = () => (
    <>
                  {(chat.playSending || Boolean(chat.streamOverlay) || chat.waitTyping) ? (
                    <button
                      type="button"
                      className="chat-stop-btn"
                      id="btnStopChat"
                      aria-label={t('play.composer.stopGenerate')}
                      title={t('play.composer.stopTitle')}
                      onClick={() => onCancelSession()}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <rect x="4" y="4" width="16" height="16" rx="2" />
                      </svg>
                      <span>{t('play.stop')}</span>
                    </button>
                  ) : null}
    </>
  );

  const renderSendButton = () => (
                  <button
                    type="button"
                    className={`chat-send-btn${chatRunning && !steerDisabled ? ' chat-send-btn--steer' : ''}`}
                    id="btnSend"
                    aria-label={chatRunning ? (steerDisabled ? t('play.composer.interruptDisabled') : t('play.interrupt')) : t('play.send')}
                    title={
                      chat.workspaceAvailability.blocked
                        ? chat.workspaceAvailability.reason || t('play.composer.workspaceBlocked')
                        : chatRunning
                          ? steerDisabled
                            ? t('play.composer.interruptDisabled')
                            : immediateSteer || chat.steerInterruptPolicy !== 'queue'
                              ? t('play.composer.steerHint')
                              : t('play.composer.queueHint')
                          : t('play.send')
                    }
                    disabled={composerSendDisabled(chat.composerUnavailable, steerDisabled, chatRunning, chat.playInput, chat.pendingContext, chat.pendingAttachmentIds.length > 0)}
                    onClick={sendPlayMessageWithVoice}
                  >
                    {chat.playSending || Boolean(chat.streamOverlay) || chat.waitTyping ? (
                      <span className="chat-send-btn__steer-icon" title={t('play.composer.steerGuide')}>⚡</span>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                        <path d="M3.478 2.404a.75.75 0 0 0-.926.941l2.432 7.905H13.5a.75.75 0 0 1 0 1.5H4.984l-2.432 7.905a.75.75 0 0 0 .926.94 60.519 60.519 0 0 0 18.445-8.986.75.75 0 0 0 0-1.218A60.517 60.517 0 0 0 3.478 2.404Z" />
                      </svg>
                    )}
                  </button>
  );

  const renderComposerShell = () => (
    <>
                <PlayVoiceComposerBar sessionId={selectedSessionId} />
                <div className="composer-preview-row">
                  <ComposerReplyQuote
                    quote={botSurface ? chat.replyQuote : null}
                    surface="direct"
                    onCancel={chat.cancelReplyQuote}
                  />
                </div>
                <label className="sr-only" htmlFor="playInput">
                  {t('play.messageContent')}
                </label>
                <div
                  className={composerClassName('chat-composer', chat.composerAckFlash)}
                  data-testid="composer-drop-target"
                  data-surface={botSurface ? 'bot' : 'chat'}
                  data-first-task={headerBotId ? firstTask.phase : undefined}
                  onDragOver={allowComposerFiles}
                  onDrop={event => {
                    const files = droppedComposerFiles(event);
                    if (files.length) uploadFilesWithVoice(files);
                  }}
                >
                  <ComposerContextChips items={chat.pendingContext} onRemove={chat.removePendingContext} />
      {renderComposerFace()}
      {renderAttachButton()}
      {renderComposerField()}
      {renderMicButton()}
      {renderStopButton()}
      {renderSendButton()}
                </div>
    </>
  );

  const renderComposerDock = () => (
                <div className="chat-composer-dock">
                  <div className="chat-composer-dock__left">
                    <div className="chat-composer-dock__pickers">
                    {!botSurface ? <>
                    <ComposerModelPicker
                      options={enabledModelOptions}
                      modelRef={chat.modelRef}
                      defaultRef={chat.modelCatalog?.catalog.defaultRef ?? null}
                      onSelect={(next) => void chat.saveModelRef(next)}
                      onManage={onOpenModelSetup}
                      lockedReason={
                        composerModelLocked(chat.botModelOverride) ? t('play.botModel.composerLocked') : undefined
                      }
                    />
                    <button
                      type="button"
                      ref={configBtnRef}
                      className={`composer-config-summary${configOpen ? ' is-open' : ''}`}
                      aria-expanded={configOpen}
                      aria-controls="composerConfigPanel"
                      aria-label={
                        chat.steerInbox.length > 0
                          ? `${configOpen ? t('play.composer.configClose') : t('play.composer.configOpen')} · ${t('play.composer.configQueueBadge', { count: chat.steerInbox.length })}`
                          : configOpen
                            ? t('play.composer.configClose')
                            : t('play.composer.configOpen')
                      }
                      onClick={() => setConfigOpen((v) => !v)}
                    >
                      {t('play.settings.title')}
                      {chat.steerInbox.length > 0 ? (
                        <span className="composer-config-summary__badge">{chat.steerInbox.length}</span>
                      ) : null}
                      <span className="composer-config-summary__chevron" aria-hidden="true">
                        ▾
                      </span>
                    </button>
                    </> : null}
                    <WorkspacePicker
                      binding={chat.workspaceBinding}
                      bound={chat.workspaceBindingBound}
                      onBindingChange={(next) => void chat.saveWorkspaceBinding(next)}
                      onAvailabilityChange={chat.setWorkspaceAvailability}
                    />
                    </div>
                  </div>
                  <p
                    id="playStatus"
                    className={`chat-composer-hint${chat.playStatus.ok ? ' ok' : ''}${chat.playStatus.err || (!chat.playStatus.text && chat.workspaceAvailability.blocked) ? ' err' : ''}`}
                    role="status"
                  >
                    {composerStatusText}
                  </p>
                  <AttachmentUploadCancelButton
                    uploading={chat.attachmentUploading}
                    onCancel={chat.cancelFileUpload}
                    label={t('play.composer.cancelUpload')}
                  />
                </div>
  );

  const renderAttachPanel = () => (
    <>
                {attachOpen ? (
                  <div id="composerAttachPanel" className="composer-attach-panel">
                    <input
                      type="file"
                      id="playImageFile"
                      className="sr-only"
                      multiple
                      onChange={(e) => {
                        const files = e.target.files;
                        if (!files?.length) return;
                        uploadFilesWithVoice(files);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => document.getElementById('playImageFile')?.click()}
                    >
                      {t('play.composer.localFile')}
                    </button>
                    <input
                      type="url"
                      id="playImageUrl"
                      className="chat-image-url"
                      placeholder={t('play.composer.urlPlaceholder')}
                      autoComplete="off"
                      value={chat.imageUrlInput}
                      onChange={(e) => chat.setImageUrlInput(e.target.value)}
                    />
                    <button type="button" className="btn btn-secondary btn-sm" onClick={fetchUrlWithVoice}>
                      {t('play.composer.fetchUrl')}
                    </button>
                  </div>
                ) : null}
    </>
  );

  const renderConfigPanel = () => (
    <>
                {configOpen && !botSurface ? (
                  <SessionSettingsPanel
                    panelRef={configPanelRef}
                    chat={chat}
                    botSurface={botSurface}
                    botLocked={botLocked}
                    chatRunning={chatRunning}
                    selectedSessionId={selectedSessionId}
                    goalCommitted={chrome?.goalCondition ?? ''}
                    execPreset={execPreset}
                    agentSelectValue={agentSelectValue}
                    agentOptions={renderAgentOptions(true)}
                    onExecPreset={applyExecPreset}
                    onSupportAgent={applySupportAgent}
                    onNavigate={() => setConfigOpen(false)}
                  />
                ) : null}
    </>
  );

  const renderPendingImages = () => (
                <>
                <PendingMediaPreviewStrip items={chat.pendingMedia} onRemove={chat.removePendingMedia} />
                <div id="pendingImages" className="pending-images" aria-label={t('play.composer.pendingAria')}>
                  {visibleFileChipIds(chat.pendingImageAssetIds, chat.hiddenMediaIds()).map((id) => (
                    <span key={id} className="pending-img-row">
                      <span className="chip chip-muted" title={id}>
                        {t('play.composer.pendingImage', { id: id.slice(0, 14) })}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => chat.setPendingImageAssetIds((x) => x.filter((y) => y !== id))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {visibleFileChipIds(chat.pendingAttachmentIds, chat.hiddenMediaIds()).map((id) => (
                    <span key={`att-${id}`} className="pending-img-row">
                      <span className="chip chip-muted" title={id}>
                        {chat.attachmentLabels[id] ?? t('play.composer.pendingAttachment', { id: id.slice(-8) })}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-label={t('play.composer.removeContext', { name: chat.attachmentLabels[id] })}
                        onClick={() => chat.setPendingAttachmentIds((x) => x.filter((y) => y !== id))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
                </>
  );

  const renderChatBody = () => (
    <div className="chat-panel-body">
      {renderFeedShell()}
      <div className="chat-composer-outer">
        {renderComposerLead()}
        {renderPendingImages()}
        {renderComposerShell()}
        {renderComposerDock()}
        {renderAttachPanel()}
        {renderConfigPanel()}
      </div>
    </div>
  );

  const renderPlayMain = () => (
        <div className={botDetailMainClass(botDetailVisible)}>
          {botSurface && openGroupId ? <PlayBotGroupChat key={openGroupId} roomId={openGroupId} bots={botRoster} onOpenWork={id=>{setOpenGroupId(null);onSelectSession(id);}} /> : null}
          <div className="play-main chat-panel" hidden={botSurface && openGroupId != null}>
      {renderChatHeader()}
            <DebugOnly><GoalStatusCard sessionId={selectedSessionId} /></DebugOnly>
      {renderChatBody()}
          </div>
          <BotDetailPane onClose={() => setBotDetailOpen(false)} visible={botDetailVisible} botId={headerBotId} botName={headerBotName} agentId={selectedBot?.agentId} childTasks={detailChildTasks} onOpenChildTask={(sessionId) => {
            setOpenGroupId(null);
            onSelectSession(sessionId);
          }} />
    </div>
  );

  const renderPlayRail = () => (
        <aside className="play-rail" hidden={railHidden}>
          <div className="play-rail__tabs" role="tablist" aria-label={t('play.rail.aria')}>
            <SidechatEntry tab />
            <button
              type="button"
              role="tab"
              className={`play-rail__tab${railTab === 'activity' ? ' active' : ''}`}
              aria-selected={railTab === 'activity'}
              onClick={() => setRailTab('activity')}
            >
              {t('play.rail.activity')}
            </button>
            <button
              type="button"
              role="tab"
              className={`play-rail__tab${railTab === 'context' ? ' active' : ''}`}
              aria-selected={railTab === 'context'}
              onClick={() => setRailTab('context')}
            >
              {t('play.rail.context')}
            </button>
            <button
              type="button"
              role="tab"
              className={`play-rail__tab${railTab === 'artifacts' ? ' active' : ''}`}
              aria-selected={railTab === 'artifacts'}
              onClick={() => setRailTab('artifacts')}
            >
              {t('play.rail.artifacts')}
            </button>
            <button
              type="button"
              role="tab"
              className={`play-rail__tab${railTab === 'trajectory' ? ' active' : ''}`}
              aria-selected={railTab === 'trajectory'}
              onClick={() => setRailTab('trajectory')}
            >
              {t('play.rail.trajectory')}
            </button>
            {botSurface ? (
              <button
                type="button"
                role="tab"
                className={`play-rail__tab${railTab === 'cron' ? ' active' : ''}`}
                aria-selected={railTab === 'cron'}
                onClick={() => setRailTab('cron')}
              >
                {t('play.cron')}
              </button>
            ) : null}
          </div>
          <div className="play-rail__body">
            {railTab === 'activity' ? (
              <ActivityPanel
                items={activityItems}
                botSessionId={selectedSessionId}
                showBotWork={botSurface}
              />
            ) : railTab === 'context' ? (
              <ContextStackPanel
                sessionId={selectedSessionId}
                running={chatRunning}
                messageCount={chat.sessionMessages.length}
              />
            ) : railTab === 'artifacts' ? (
              <ArtifactRail items={artifacts} />
            ) : railTab === 'trajectory' ? (
              <TrajectoryPanel sessionId={selectedSessionId} />
            ) : (
              <BotCronPanel botId={chat.botId || null} botName={selectedBot?.name} />
            )}
          </div>
        </aside>
  );

  return (
    <RealtimeVoiceDock
      sessionId={selectedSessionId}
      defaultAgentId={playVoiceDefaultAgentId(botSurface, selectedBot?.agentId)}
      hangupOnSessionChange={false}
      renderBar={false}
      onSessionCreated={onSelectSession}
      onTranscriptPersisted={() => { void chat.refreshPlayPanel(); }}
    >
      <VoiceControllerBridge
        targetRef={voiceRef}
        speechDictating={chat.speechDictating}
        stopSpeechDictation={chat.toggleSpeechDictation}
      />
      <PlayVoiceFloatingPill
        currentSessionId={selectedSessionId}
        awayFromCallView={isAwayFromVoiceView(active, botSurface, openGroupId)}
        sessions={voiceCatalogSessions(catalogSessions, sessions)}
        bots={bots}
        onReturnToCall={returnToVoiceCall}
      />
      <SidechatWorkspace
        sessionId={selectedSessionId}
        enabled={sidechatAvailable(active, openGroupId, chat.showModelView)}
        chat={chat}
        onNavigate={onSidechatNavigate}
      >
        <section className={`panel ${active ? 'active' : ''}`} id="panel-play">
          {renderCreateDialog()}
          {renderMobileBar()}
          <div className={`play-layout play-layout--rail${railHidden ? ' is-rail-collapsed' : ''}${sidebarCollapsed && !mobileSessionsOpen ? ' is-sidebar-collapsed' : ''}${mobileSessionsOpen ? ' mobile-sessions-open' : ''}`} data-play-surface={playSurface}>
            {renderPlaySidebar()}
            {renderPlayMain()}
            {renderPlayRail()}
            <SidechatDock />
          </div>
        </section>
      </SidechatWorkspace>
    </RealtimeVoiceDock>
  );
}

function sidechatAvailable(active: boolean, room: string | null, modelView: boolean) {
  return active && !room && !modelView;
}
