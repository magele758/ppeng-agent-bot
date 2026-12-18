import type { ChatMessage } from '../../lib/types.ts';
import type { LiteLiveStreamState, LiteMessageView, LiteSubmitPayload } from '../../lib/lite/types.ts';
import { retryMessageBody, userMessageText } from '../../lib/user-message-actions.ts';

/** Private stand-in so a media-only user turn still enables retry. Not user text. */
const MEDIA_ONLY_RETRY = '\u2060';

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
  const view = latestUserView(messages);
  if (!view) return '';
  return retryLabel(view);
}

/** Persisted id of the latest user turn. Empty when that row has no SessionMessage id. */
export function lastRetrySourceId(messages: readonly LiteMessageView[]): string {
  return viewSourceId(latestUserView(messages));
}

/** Resend the latest user turn, including a media-only one. A starter that is not that turn stays plain text. */
export function liteRetrySubmit(
  messages: readonly ChatMessage[],
  requested: string,
  sourceMessageId = '',
): LiteSubmitPayload {
  const message = retryMessageFor(messages, requested, sourceMessageId);
  if (!message) return plainRetry(requested);
  return payloadFromRetry(message);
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

function latestUserView(messages: readonly LiteMessageView[]): LiteMessageView | undefined {
  return messages.findLast((view) => view.role === 'user');
}

function retryLabel(view: LiteMessageView): string {
  const text = view.text.trim();
  if (text) return text;
  if (hasRetryMedia(view)) return MEDIA_ONLY_RETRY;
  return '';
}

function hasRetryMedia(view: LiteMessageView): boolean {
  return view.images.length > 0 || view.audio.length > 0 || view.video.length > 0;
}

function viewSourceId(view: LiteMessageView | undefined): string {
  if (!view?.sourceMessageId) return '';
  return view.sourceMessageId;
}

function retryMessageFor(
  messages: readonly ChatMessage[],
  requested: string,
  sourceMessageId: string,
): ChatMessage | undefined {
  return userBySourceId(messages, sourceMessageId) ?? userByRetryText(messages, requested);
}

function userBySourceId(messages: readonly ChatMessage[], sourceMessageId: string): ChatMessage | undefined {
  const id = sourceMessageId.trim();
  if (!id) return undefined;
  return messages.findLast((message) => userHasId(message, id));
}

function userHasId(message: ChatMessage, id: string): boolean {
  if (message.role !== 'user') return false;
  return persistedMessageId(message) === id;
}

function persistedMessageId(message: ChatMessage): string {
  const raw = (message as { id?: unknown }).id;
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function userByRetryText(messages: readonly ChatMessage[], requested: string): ChatMessage | undefined {
  const message = latestUserMessage(messages);
  if (!message || !sameRetry(requested, message)) return undefined;
  return message;
}

function latestUserMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  return messages.findLast((message) => message.role === 'user');
}

function sameRetry(requested: string, message: ChatMessage): boolean {
  return requested === MEDIA_ONLY_RETRY || requested === userMessageText(message);
}

function plainRetry(requested: string): LiteSubmitPayload {
  return { text: requested === MEDIA_ONLY_RETRY ? '' : requested, images: [] };
}

function payloadFromRetry(message: ChatMessage): LiteSubmitPayload {
  const body = retryMessageBody(message);
  return {
    text: body.message,
    images: [],
    imageAssetIds: body.imageAssetIds,
    attachmentIds: body.attachmentIds,
  };
}
