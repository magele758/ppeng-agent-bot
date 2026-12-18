'use client';

import { useLayoutEffect, useMemo, useRef } from 'react';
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
        needsSetup={workspace.modelState.needsSetup}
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

function voiceMatchesCurrentSession(voice: RealtimeVoiceController, sessionId: string | null): boolean {
  if (!voice.active) return false;
  if (!voice.activeSessionId) return true;
  return voice.activeSessionId === sessionId;
}

function syncLiteVoiceContext(
  voice: RealtimeVoiceController,
  sessionId: string | null,
  payload: LiteSubmitPayload,
): void {
  if (!voiceMatchesCurrentSession(voice, sessionId)) return;
  const summary = summarizeLitePayloadForVoice(payload);
  if (summary) void voice.syncContext(summary);
}

function WorkspaceComposer({ workspace }: { workspace: Workspace }) {
  const voice = useRealtimeVoiceContext();
  if (workspace.openingBot) return null;
  const handleSubmit = (payload: LiteSubmitPayload) => {
    syncLiteVoiceContext(voice, workspace.selectedSessionId, payload);
    return workspace.sendPrompt(payload);
  };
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
