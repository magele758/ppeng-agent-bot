'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { feedNearBottom, scrollTopAfterPrepend } from '@/lib/feed-window';
import { summarizeLitePayloadForVoice } from '@/lib/lite-media-draft';
import { parseLiteMessages } from '@/lib/lite/message-parts';
import type { LiteMessageView, LiteSubmitPayload } from '@/lib/lite/types';
import type { RealtimeVoiceController } from '@/lib/use-realtime-voice';
import { BotGoalsCompactBar } from '../bot-work/BotGoals';
import { RealtimeVoiceDock, useRealtimeVoiceContext } from '../RealtimeVoiceBar';
import { RealtimeVoiceFloatingPill } from '../RealtimeVoiceFloatingPill';
import { RealtimeVoiceTurnOverlay } from '../RealtimeVoiceTurnOverlay';
import { LiteComposer } from './LiteComposer';
import { LiteHeader } from './LiteHeader';
import { LiteSidebar } from './LiteSidebar';
import { LiteStage } from './LiteStage';
import { liteShowsWelcome, liteStreamForFeed, visibleMessages } from './lite-transcript';
import { useLiteWorkspace } from './use-lite-workspace';

type Workspace = ReturnType<typeof useLiteWorkspace>;

function liteVoiceAgentId(bot: Workspace['activeBot']): string | undefined {
  return bot?.agentId;
}

function findVoiceSessionLabel(workspace: Workspace, activeSessionId: string | null): string | undefined {
  if (!activeSessionId) return undefined;
  const bot = workspace.bots.find((item) => item.canonicalSessionId === activeSessionId);
  if (bot?.name) return bot.name;
  const session = workspace.sessions.find((item) => item.id === activeSessionId);
  return session?.title || undefined;
}

function returnToVoiceSession(workspace: Workspace, id: string): void {
  if (!id) return;
  void workspace.selectSession(id);
}

function LiteVoiceFloatingPill({ workspace }: { workspace: Workspace }) {
  const voice = useRealtimeVoiceContext();
  const sessionLabel = findVoiceSessionLabel(workspace, voice.activeSessionId);
  return (
    <RealtimeVoiceFloatingPill
      voice={voice}
      currentSessionId={workspace.selectedSessionId}
      sessionLabel={sessionLabel}
      onReturnToCall={(id) => returnToVoiceSession(workspace, id)}
    />
  );
}

export function LiteWorkspace() {
  const workspace = useLiteWorkspace();
  const collapsed = !workspace.sidebarOpen;
  return (
    <div className="lite-root">
      <RealtimeVoiceDock
        sessionId={workspace.selectedSessionId}
        defaultAgentId={liteVoiceAgentId(workspace.activeBot)}
        hangupOnSessionChange={false}
        renderBar={false}
        onSessionCreated={workspace.adoptVoiceSession}
        onTranscriptPersisted={workspace.refreshActiveTranscript}
      >
        <div className="lite-shell">
          <LiteSidebar
            bots={workspace.bots}
            sessions={workspace.sessions}
            loaded={workspace.overviewLoaded}
            selectedSessionId={workspace.selectedSessionId}
            activeBotId={workspace.activeBot?.id ?? null}
            searchQuery={workspace.searchQuery}
            collapsed={collapsed}
            mobileOpen={workspace.mobileDrawerOpen}
            onSearchChange={workspace.setSearchQuery}
            onClose={workspace.closeSidebar}
            onNewChat={workspace.startNewChat}
            onSelectSession={workspace.selectSession}
            onOpenBot={workspace.openBot}
            onDeleteSession={workspace.deleteSession}
          />
          <main className="lite-main">
            <LiteHeader
              title={workspace.activeSession?.title ?? ''}
              sidebarCollapsed={collapsed}
              mobileOpen={workspace.mobileDrawerOpen}
              themePref={workspace.themePref}
              locale={workspace.locale}
              banner={workspace.statusBanner}
              bannerTone="danger"
              onToggleSidebar={workspace.toggleSidebar}
              onThemePref={workspace.setThemePref}
              onLocale={workspace.setLocale}
              onDismissBanner={workspace.dismissBanner}
            />
            <WorkspaceConversation key={workspace.selectionKey} workspace={workspace} />
          </main>
        </div>
        <LiteVoiceFloatingPill workspace={workspace} />
      </RealtimeVoiceDock>
    </div>
  );
}

function stageShowsWelcome(workspace: Workspace, messages: readonly LiteMessageView[]): boolean {
  const stream = liteStreamForFeed(workspace.liveStream, workspace.streamVisible);
  return liteShowsWelcome({
    loadingTranscript: workspace.loadingTranscript,
    messageCount: visibleMessages(messages).length,
    hasOptimistic: workspace.optimisticUser !== null,
    streamVisible: stream !== null,
  });
}

function trimOverlaySessionId(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isForeignOverlaySession(activeSessionId: string | null, sessionId: string | null): boolean {
  const activeId = trimOverlaySessionId(activeSessionId);
  if (!activeId) return false;
  return activeId !== trimOverlaySessionId(sessionId);
}

function LiteWelcomeVoiceOverlay({
  workspace,
  messages,
}: {
  workspace: Workspace;
  messages: readonly LiteMessageView[];
}) {
  const voice = useRealtimeVoiceContext();
  if (!stageShowsWelcome(workspace, messages)) return null;
  if (isForeignOverlaySession(voice.activeSessionId, workspace.selectedSessionId)) return null;
  return <RealtimeVoiceTurnOverlay sessionId={workspace.selectedSessionId} />;
}

function LiteBotGoalsBar({ workspace }: { workspace: Workspace }) {
  const botId = workspace.activeBot?.id;
  const sessionId = workspace.selectedSessionId;
  if (!botId || !sessionId) return null;
  return <BotGoalsCompactBar key={`lite-goals:${botId}:${sessionId}`} botId={botId} sessionId={sessionId} />;
}

export function liteShowsSetupWarning(state: Pick<Workspace['modelState'], 'loaded' | 'needsSetup'>): boolean {
  return state.loaded && state.needsSetup;
}

function WorkspaceConversation({ workspace }: { workspace: Workspace }) {
  const messages = useMemo(() => parseLiteMessages(workspace.messages), [workspace.messages]);
  const feed = useWorkspaceFeed(workspace);
  return (
    <>
      <LiteStage
        sessionId={workspace.selectedSessionId ?? ''}
        messages={messages}
        optimistic={workspace.optimisticUser}
        liveStream={workspace.liveStream}
        streamVisible={workspace.streamVisible}
        needsSetup={liteShowsSetupWarning(workspace.modelState)}
        hasMore={workspace.hasMoreMessages}
        loadingMore={workspace.loadingMore}
        loadingTranscript={workspace.loadingTranscript}
        onLoadOlder={feed.loadOlder}
        onRetry={workspace.retryLastPrompt}
        onStarter={workspace.retryLastPrompt}
        feedRef={feed.ref}
      />
      <LiteWelcomeVoiceOverlay workspace={workspace} messages={messages} />
      <LiteBotGoalsBar workspace={workspace} />
      <WorkspaceComposer workspace={workspace} />
    </>
  );
}

function workspaceModelLocked(workspace: Workspace): boolean {
  if (workspace.modelChanging) return true;
  if (workspace.activeBot !== null) return true;
  return workspace.activeSession?.metadata?.canonicalBotChat === true;
}

type LiteVoiceSyncTarget = Pick<RealtimeVoiceController, 'active' | 'activeSessionId' | 'syncContext'>;

export interface LiteSendSyncObservation {
  statusBanner: string | null;
  currentDraftToken: unknown;
  originDraftToken: unknown;
  currentSelectionKey: number;
  originSelectionKey: number;
  originSessionId: string | null;
  currentSessionId: string | null;
  wasSteer: boolean;
  originStreamGeneration: number;
  currentStreamGeneration: number;
  originMessageCount: number;
  currentMessageCount: number;
  originLastMessageId: string | null;
  currentLastMessageId: string | null;
}

export interface LiteVoiceSubmitWorkspace {
  selectedSessionId: string | null;
  selectionKey: number;
  statusBanner: string | null;
  draftToken: unknown;
  isBusy: boolean;
  liveStream: { generation: number };
  messages: readonly unknown[];
  sendPrompt: (payload: LiteSubmitPayload) => Promise<void>;
}

interface PendingLiteSendSync {
  summary: string;
  originDraftToken: unknown;
  originSelectionKey: number;
  originSessionId: string | null;
  wasSteer: boolean;
  originStreamGeneration: number;
  originMessageCount: number;
  originLastMessageId: string | null;
  settled: boolean;
}

function lastLiteMessageId(messages: readonly unknown[]): string | null {
  const last = messages[messages.length - 1] as { id?: unknown } | undefined;
  return typeof last?.id === 'string' ? last.id : null;
}

function liteSendSessionDrifted(obs: LiteSendSyncObservation): boolean {
  if (obs.currentSelectionKey !== obs.originSelectionKey) return true;
  return obs.originSessionId !== null && obs.currentSessionId !== obs.originSessionId;
}

function liteSendHasFailureState(obs: LiteSendSyncObservation): boolean {
  if (obs.statusBanner !== null) return true;
  if (obs.currentDraftToken !== obs.originDraftToken) return true;
  return liteSendSessionDrifted(obs);
}

function liteTurnPersisted(obs: LiteSendSyncObservation): boolean {
  return obs.currentMessageCount > obs.originMessageCount
    || obs.currentLastMessageId !== obs.originLastMessageId;
}

export function isLiteSendConfirmed(obs: LiteSendSyncObservation): boolean {
  if (liteSendHasFailureState(obs)) return false;
  if (obs.wasSteer) return obs.currentStreamGeneration === obs.originStreamGeneration;
  return liteTurnPersisted(obs);
}

function voiceMatchesCurrentSession(voice: LiteVoiceSyncTarget, sessionId: string | null): boolean {
  if (!voice.active) return false;
  if (!voice.activeSessionId) return true;
  return voice.activeSessionId === sessionId;
}

function buildPendingLiteSend(
  workspace: LiteVoiceSubmitWorkspace,
  voice: LiteVoiceSyncTarget,
  payload: LiteSubmitPayload,
): PendingLiteSendSync | null {
  if (!voiceMatchesCurrentSession(voice, workspace.selectedSessionId)) return null;
  const summary = summarizeLitePayloadForVoice(payload);
  if (!summary) return null;
  return {
    summary,
    originDraftToken: workspace.draftToken,
    originSelectionKey: workspace.selectionKey,
    originSessionId: workspace.selectedSessionId,
    wasSteer: workspace.isBusy,
    originStreamGeneration: workspace.liveStream.generation,
    originMessageCount: workspace.messages.length,
    originLastMessageId: lastLiteMessageId(workspace.messages),
    settled: false,
  };
}

function drainSettledLiteSends(ref: MutableRefObject<PendingLiteSendSync[]>): PendingLiteSendSync[] {
  const settled = ref.current.filter((entry) => entry.settled);
  if (settled.length > 0) ref.current = ref.current.filter((entry) => !entry.settled);
  return settled;
}

function buildLiteSendObservation(
  workspace: LiteVoiceSubmitWorkspace,
  entry: PendingLiteSendSync,
): LiteSendSyncObservation {
  return {
    statusBanner: workspace.statusBanner,
    currentDraftToken: workspace.draftToken,
    originDraftToken: entry.originDraftToken,
    currentSelectionKey: workspace.selectionKey,
    originSelectionKey: entry.originSelectionKey,
    originSessionId: entry.originSessionId,
    currentSessionId: workspace.selectedSessionId,
    wasSteer: entry.wasSteer,
    originStreamGeneration: entry.originStreamGeneration,
    currentStreamGeneration: workspace.liveStream.generation,
    originMessageCount: entry.originMessageCount,
    currentMessageCount: workspace.messages.length,
    originLastMessageId: entry.originLastMessageId,
    currentLastMessageId: lastLiteMessageId(workspace.messages),
  };
}

function flushLiteSendSyncs(
  entries: readonly PendingLiteSendSync[],
  workspace: LiteVoiceSubmitWorkspace,
  voice: LiteVoiceSyncTarget,
): void {
  if (!voiceMatchesCurrentSession(voice, workspace.selectedSessionId)) return;
  for (const entry of entries) {
    if (isLiteSendConfirmed(buildLiteSendObservation(workspace, entry))) {
      void voice.syncContext(entry.summary);
    }
  }
}

async function runLiteSendWithSettle(
  pendingRef: MutableRefObject<PendingLiteSendSync[]>,
  entry: PendingLiteSendSync | null,
  send: () => Promise<void>,
  bump: () => void,
): Promise<void> {
  try {
    await send();
  } catch {
    if (entry) pendingRef.current = pendingRef.current.filter((item) => item !== entry);
    return;
  }
  if (!entry) return;
  entry.settled = true;
  bump();
}

export function useLiteVoiceSubmit(
  workspace: LiteVoiceSubmitWorkspace,
  voice: LiteVoiceSyncTarget,
): (payload: LiteSubmitPayload) => Promise<void> {
  const pendingRef = useRef<PendingLiteSendSync[]>([]);
  const latestRef = useRef({ workspace, voice });
  latestRef.current = { workspace, voice };
  const [syncTick, setSyncTick] = useState(0);
  const bump = () => setSyncTick((n) => n + 1);
  const lastId = lastLiteMessageId(workspace.messages);

  useEffect(() => {
    const settled = drainSettledLiteSends(pendingRef);
    if (settled.length === 0) return;
    flushLiteSendSyncs(settled, latestRef.current.workspace, latestRef.current.voice);
  }, [
    syncTick,
    workspace.selectedSessionId,
    workspace.selectionKey,
    workspace.statusBanner,
    workspace.draftToken,
    workspace.liveStream.generation,
    workspace.messages.length,
    lastId,
  ]);

  return (payload: LiteSubmitPayload) => {
    const current = latestRef.current.workspace;
    const entry = buildPendingLiteSend(current, latestRef.current.voice, payload);
    if (entry) pendingRef.current.push(entry);
    return runLiteSendWithSettle(pendingRef, entry, () => current.sendPrompt(payload), bump);
  };
}

function WorkspaceComposer({ workspace }: { workspace: Workspace }) {
  const voice = useRealtimeVoiceContext();
  const handleSubmit = useLiteVoiceSubmit(workspace, voice);
  if (workspace.openingBot) return null;
  return (
    <LiteComposer
      useExternalVoiceContext
      busy={workspace.isBusy}
      modelState={workspace.modelState}
      modelLocked={workspaceModelLocked(workspace)}
      sessionMetadata={workspace.activeSession?.metadata}
      approvals={workspace.pendingApprovals}
      sessionId={workspace.selectedSessionId}
      onSubmit={handleSubmit}
      onStop={workspace.stopGeneration}
      onSelectModel={workspace.selectModel}
      onDecide={workspace.decideApproval}
      onVoiceSessionCreated={workspace.adoptVoiceSession}
      onTranscriptPersisted={workspace.refreshActiveTranscript}
      restoreDraft={workspace.draftToken}
      activeTargetKey={workspace.activeTargetKey}
      draftKey={workspace.draftKey}
      draftStore={workspace.draftStore}
    />
  );
}

function useWorkspaceFeed(workspace: Workspace) {
  const ref = useRef<HTMLDivElement>(null);
  const previousHeight = useRef(0);
  const earlier = useRef<{ top: number; height: number } | null>(null);
  const { loadingMore, messages, optimisticUser, liveStream, loadOlderMessages } = workspace;

  useLayoutEffect(() => {
    const feed = ref.current;
    if (!feed) return;
    if (earlier.current) {
      if (loadingMore) return;
      feed.scrollTop = scrollTopAfterPrepend(earlier.current.top, earlier.current.height, feed.scrollHeight);
      earlier.current = null;
    } else if (feedNearBottom({ scrollHeight: previousHeight.current, scrollTop: feed.scrollTop, clientHeight: feed.clientHeight })) {
      feed.scrollTop = feed.scrollHeight;
    }
    previousHeight.current = feed.scrollHeight;
  }, [loadingMore, messages, liveStream]);

  useLayoutEffect(() => {
    if (optimisticUser && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [optimisticUser]);

  const loadOlder = () => {
    const feed = ref.current;
    if (!feed || earlier.current) return;
    earlier.current = { top: feed.scrollTop, height: feed.scrollHeight };
    void loadOlderMessages();
  };
  return { ref, loadOlder };
}
