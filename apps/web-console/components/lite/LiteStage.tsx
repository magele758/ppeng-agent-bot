'use client';

import type { LiteLiveStreamState, LiteMessageView, LiteOptimisticUser } from '@/lib/lite/types';
import { LiteFeed, type LiteFeedProps } from './LiteFeed';
import { LiteWelcome } from './LiteWelcome';
import { liteShowsWelcome, liteStreamForFeed, visibleMessages } from './lite-transcript';

export interface LiteStageProps {
  sessionId: string;
  messages: readonly LiteMessageView[];
  optimistic: LiteOptimisticUser | null;
  liveStream: LiteLiveStreamState | null;
  streamVisible: boolean;
  needsSetup: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadingTranscript: boolean;
  onLoadOlder: () => void;
  onRetry: (text: string, sourceMessageId?: string) => void;
  onStarter: (prompt: string) => void;
  feedRef?: LiteFeedProps['feedRef'];
}

/** Welcome when the transcript is empty; otherwise the message feed. */
export function LiteStage(props: LiteStageProps) {
  if (props.loadingTranscript) return <LiteFeed {...feedProps(props)} />;
  if (showWelcome(props)) return <LiteWelcome needsSetup={props.needsSetup} onStarter={props.onStarter} />;
  return <LiteFeed {...feedProps(props)} />;
}

function showWelcome(props: LiteStageProps): boolean {
  const stream = liteStreamForFeed(props.liveStream, props.streamVisible);
  return liteShowsWelcome({
    loadingTranscript: false,
    messageCount: visibleMessages(props.messages).length,
    hasOptimistic: props.optimistic !== null,
    streamVisible: stream !== null,
  });
}

function feedProps(props: LiteStageProps): LiteFeedProps {
  return {
    sessionId: props.sessionId,
    messages: props.messages,
    optimistic: props.optimistic,
    liveStream: props.liveStream,
    streamVisible: props.streamVisible,
    hasMore: props.hasMore,
    loadingMore: props.loadingMore,
    loadingTranscript: props.loadingTranscript,
    onLoadOlder: props.onLoadOlder,
    onRetry: props.onRetry,
    feedRef: props.feedRef,
  };
}
