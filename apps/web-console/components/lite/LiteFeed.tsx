'use client';

import type { Ref } from 'react';
import { useI18n } from '@/lib/i18n';
import type { LiteLiveStreamState, LiteMessageView, LiteOptimisticUser } from '@/lib/lite/types';
import { useRealtimeVoiceContext } from '../RealtimeVoiceBar';
import { RealtimeVoiceTurnOverlay } from '../RealtimeVoiceTurnOverlay';
import { LiteTurnItem } from './LiteTurnItem';
import { optimisticClipItems, optimisticTurnImages, persistedTurnImages } from './lite-turn-images';
import { isRetryTarget, lastRetrySourceId, lastRetryText, liteStreamForFeed, visibleMessages } from './lite-transcript';

export interface LiteFeedProps {
  sessionId: string;
  messages: readonly LiteMessageView[];
  optimistic: LiteOptimisticUser | null;
  liveStream: LiteLiveStreamState | null;
  streamVisible: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadingTranscript: boolean;
  onLoadOlder: () => void;
  onRetry: (text: string, sourceMessageId?: string) => void;
  feedRef?: Ref<HTMLDivElement>;
}

export function LiteFeed(props: LiteFeedProps) {
  if (props.loadingTranscript) return <LiteLoadingState />;
  return <FeedScroll {...props} />;
}

export function LiteLoadingState() {
  const { t } = useI18n();
  return (
    <div className="lite-loading-state" role="status">
      {t('lite.loadingSession')}
    </div>
  );
}

function FeedScroll(props: LiteFeedProps) {
  const messages = visibleMessages(props.messages);
  const retryText = lastRetryText(messages);
  const sourceMessageId = lastRetrySourceId(messages);
  const stream = liteStreamForFeed(props.liveStream, props.streamVisible);
  return (
    <div className="lite-feed" ref={props.feedRef}>
      <div className="lite-feed__inner">
        <LoadOlder hasMore={props.hasMore} loading={props.loadingMore} onLoad={props.onLoadOlder} />
        <FeedTurns messages={messages} sessionId={props.sessionId} retryText={retryText} sourceMessageId={sourceMessageId} onRetry={props.onRetry} />
        <OptimisticTurn user={props.optimistic} />
        <StreamSlot stream={stream} sessionId={props.sessionId} />
        <LiteFeedVoiceOverlay sessionId={props.sessionId} />
      </div>
    </div>
  );
}

function trimVoiceId(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isForeignFeedVoiceSession(activeSessionId: string | null, sessionId: string): boolean {
  const activeId = trimVoiceId(activeSessionId);
  if (!activeId) return false;
  return activeId !== trimVoiceId(sessionId);
}

function LiteFeedVoiceOverlay({ sessionId }: { sessionId: string }) {
  const voice = useRealtimeVoiceContext();
  if (isForeignFeedVoiceSession(voice.activeSessionId, sessionId)) return null;
  return <RealtimeVoiceTurnOverlay sessionId={sessionId} />;
}

function LoadOlder({ hasMore, loading, onLoad }: { hasMore: boolean; loading: boolean; onLoad: () => void }) {
  const { t } = useI18n();
  if (!hasMore) return null;
  return (
    <div className="lite-load-older">
      <button type="button" className="lite-btn lite-btn--ghost lite-btn--sm" disabled={loading} onClick={onLoad}>
        {loadOlderLabel(loading, t)}
      </button>
    </div>
  );
}

function loadOlderLabel(loading: boolean, t: (key: 'lite.loadingOlder' | 'lite.loadOlder') => string): string {
  if (loading) return t('lite.loadingOlder');
  return t('lite.loadOlder');
}

function FeedTurns({
  messages,
  sessionId,
  retryText,
  sourceMessageId,
  onRetry,
}: {
  messages: LiteMessageView[];
  sessionId: string;
  retryText: string;
  sourceMessageId: string;
  onRetry: (text: string, sourceMessageId?: string) => void;
}) {
  const total = messages.length;
  return messages.map((view, index) => (
    <PersistedTurn
      key={view.id}
      view={view}
      sessionId={sessionId}
      onRetry={retryFor(view, index, total, retryText, sourceMessageId, onRetry)}
    />
  ));
}

function retryFor(
  view: LiteMessageView,
  index: number,
  total: number,
  retryText: string,
  sourceMessageId: string,
  onRetry: (text: string, sourceMessageId?: string) => void,
): (() => void) | undefined {
  if (!isRetryTarget(view, index, total, retryText)) return undefined;
  return () => onRetry(retryText, sourceMessageId);
}

function PersistedTurn({
  view,
  sessionId,
  onRetry,
}: {
  view: LiteMessageView;
  sessionId: string;
  onRetry?: () => void;
}) {
  if (view.role === 'user') return <UserPersisted view={view} sessionId={sessionId} />;
  return <AssistantPersisted view={view} sessionId={sessionId} onRetry={onRetry} />;
}

function UserPersisted({ view, sessionId }: { view: LiteMessageView; sessionId: string }) {
  const { t } = useI18n();
  return (
    <LiteTurnItem
      kind="user"
      id={view.id}
      text={view.text}
      sessionId={sessionId}
      images={persistedTurnImages(sessionId, view.images, t('lite.imageAltFallback'))}
      audio={view.audio}
      video={view.video}
    />
  );
}

function AssistantPersisted({
  view,
  sessionId,
  onRetry,
}: {
  view: LiteMessageView;
  sessionId: string;
  onRetry?: () => void;
}) {
  return <LiteTurnItem kind="assistant" view={view} sessionId={sessionId} onRetry={onRetry} />;
}

function OptimisticTurn({ user }: { user: LiteOptimisticUser | null }) {
  const { t } = useI18n();
  if (!user) return null;
  return (
    <LiteTurnItem
      kind="user"
      id="lite-optimistic-user"
      text={user.text}
      images={optimisticTurnImages(user.imagePreviews, t('lite.imageAltFallback'))}
      clips={optimisticClipItems(user)}
      optimistic
    />
  );
}

function StreamSlot({ stream, sessionId }: { stream: LiteLiveStreamState | null; sessionId: string }) {
  if (!stream) return null;
  return (
    <LiteTurnItem
      kind="stream"
      id={streamTurnId(stream)}
      segments={stream.segments}
      waiting={stream.waiting}
      error={stream.error}
      sessionId={sessionId}
    />
  );
}

function streamTurnId(stream: LiteLiveStreamState): string {
  return `lite-stream-${stream.generation}`;
}
