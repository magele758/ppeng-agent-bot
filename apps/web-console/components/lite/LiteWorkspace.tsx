'use client';

import { useLayoutEffect, useMemo, useRef } from 'react';
import { feedNearBottom, scrollTopAfterPrepend } from '@/lib/feed-window';
import { parseLiteMessages } from '@/lib/lite/message-parts';
import { LiteComposer } from './LiteComposer';
import { LiteHeader } from './LiteHeader';
import { LiteSidebar } from './LiteSidebar';
import { LiteStage } from './LiteStage';
import { useLiteWorkspace } from './use-lite-workspace';

type Workspace = ReturnType<typeof useLiteWorkspace>;

export function LiteWorkspace() {
  const workspace = useLiteWorkspace();
  const collapsed = !workspace.sidebarOpen;
  return (
    <div className="lite-root">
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
    </div>
  );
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
      <WorkspaceComposer workspace={workspace} />
    </>
  );
}

function WorkspaceComposer({ workspace }: { workspace: Workspace }) {
  if (workspace.openingBot) return null;
  return (
    <LiteComposer
      busy={workspace.isBusy}
      modelState={workspace.modelState}
      modelLocked={workspace.modelChanging || workspace.activeBot !== null || workspace.activeSession?.metadata?.canonicalBotChat === true}
      sessionMetadata={workspace.activeSession?.metadata}
      approvals={workspace.pendingApprovals}
      sessionId={workspace.selectedSessionId}
      onSubmit={workspace.sendPrompt}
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
