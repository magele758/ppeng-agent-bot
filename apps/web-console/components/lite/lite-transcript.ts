import type { LiteLiveStreamState, LiteMessageView } from '../../lib/lite/types.ts';

export interface LiteWelcomeInput {
  loadingTranscript: boolean;
  messageCount: number;
  hasOptimistic: boolean;
  streamVisible: boolean;
}

/** Empty new-chat and empty transcripts stay on the welcome screen. */
export function liteShowsWelcome(input: LiteWelcomeInput): boolean {
  if (input.loadingTranscript) return false;
  if (input.messageCount > 0) return false;
  if (input.hasOptimistic) return false;
  return !input.streamVisible;
}

/** Drop a live turn that belongs to another session before it reaches the feed. */
export function liteStreamForFeed(
  state: LiteLiveStreamState | null,
  visible: boolean,
): LiteLiveStreamState | null {
  if (!visible) return null;
  if (!state) return null;
  if (!streamHasPaint(state)) return null;
  return state;
}

export function visibleMessages(messages: readonly LiteMessageView[]): LiteMessageView[] {
  return messages.filter(isVisibleMessage);
}

export function lastRetryText(messages: readonly LiteMessageView[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = userText(messages[index]);
    if (text) return text;
  }
  return '';
}

export function isRetryTarget(
  view: LiteMessageView,
  index: number,
  total: number,
  retryText: string,
): boolean {
  if (view.role !== 'assistant') return false;
  if (!retryText) return false;
  return index === total - 1;
}

export function liteToolFailed(ok: boolean | undefined, pending: boolean): boolean {
  if (pending) return false;
  return ok === false;
}

function streamHasPaint(state: LiteLiveStreamState): boolean {
  if (state.streaming) return true;
  if (state.waiting) return true;
  if (state.error) return true;
  return state.segments.length > 0;
}

function isVisibleMessage(view: LiteMessageView): boolean {
  return view.hasVisibleContent;
}

function userText(view: LiteMessageView | undefined): string {
  if (!view) return '';
  if (view.role !== 'user') return '';
  return view.text.trim();
}
