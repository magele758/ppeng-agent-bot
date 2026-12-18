'use client';

import type { MessageKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { isToolObservationCaption } from '@/lib/chat-images';
import { formatToolJsonPreview, renderLiteMarkdown } from '@/lib/lite/message-parts';
import type { LiteMediaClip, LiteMessageView, LiteOptimisticClip, LiteStreamSegment, LiteToolInvocation } from '@/lib/lite/types';
import { OptimisticMediaStrip } from '../MediaPartPlayer';
import { LiteA2uiList } from './LiteA2uiBlock';
import { LiteIcon } from './LiteIcons';
import { LiteProse } from './LiteProse';
import { LiteThinkingBlock } from './LiteThinkingBlock';
import { LiteToolBlock } from './LiteToolBlock';
import { LiteClipList, LiteImageFrames } from './lite-turn-media';
import type { LiteTurnImage } from './lite-turn-images';
import { persistedTurnImages } from './lite-turn-images';
import { liteToolFailed } from './lite-transcript';
import { useState } from 'react';

export type LiteTurnItemProps =
  | {
      kind: 'user';
      id: string;
      text: string;
      images: LiteTurnImage[];
      sessionId?: string;
      audio?: readonly LiteMediaClip[];
      video?: readonly LiteMediaClip[];
      clips?: readonly LiteOptimisticClip[];
      optimistic?: boolean;
    }
  | {
      kind: 'assistant';
      view: LiteMessageView;
      sessionId: string;
      onRetry?: () => void;
    }
  | {
      kind: 'stream';
      id: string;
      segments: LiteStreamSegment[];
      waiting: boolean;
      error: string | null;
      sessionId: string;
    };

export function LiteTurnItem(props: LiteTurnItemProps) {
  if (props.kind === 'user') {
    return (
      <UserTurn
        id={props.id}
        text={props.text}
        images={props.images}
        optimistic={props.optimistic === true}
        sessionId={props.sessionId}
        audio={props.audio}
        video={props.video}
        clips={props.clips}
      />
    );
  }
  if (props.kind === 'assistant') {
    return <AssistantTurn view={props.view} sessionId={props.sessionId} onRetry={props.onRetry} />;
  }
  return (
    <StreamTurn
      id={props.id}
      segments={props.segments}
      waiting={props.waiting}
      error={props.error}
      sessionId={props.sessionId}
    />
  );
}

export function LiteWaiting({ label }: { label: string }) {
  return (
    <div className="lite-waiting" role="status">
      <span className="lite-sr-only">{label}</span>
      <span className="lite-waiting__dot" />
      <span className="lite-waiting__dot" />
      <span className="lite-waiting__dot" />
    </div>
  );
}

function UserTurn({
  id,
  text,
  images,
  optimistic,
  sessionId = '',
  audio = [],
  video = [],
  clips = [],
}: {
  id: string;
  text: string;
  images: LiteTurnImage[];
  optimistic: boolean;
  sessionId?: string;
  audio?: readonly LiteMediaClip[];
  video?: readonly LiteMediaClip[];
  clips?: readonly LiteOptimisticClip[];
}) {
  const { t } = useI18n();
  return (
    <article className={userTurnClass(optimistic)} data-turn-id={id}>
      <TurnHeader labelKey="lite.roleUser" />
      <div className="lite-turn__bubble">
        <LiteImageFrames images={images} />
        <OptimisticMediaStrip items={clips} />
        <LiteClipList sessionId={sessionId} clips={audio} kind="audio" />
        <LiteClipList sessionId={sessionId} clips={video} kind="video" />
        <UserText text={displayUserText(text, t)} />
      </div>
    </article>
  );
}

function userTurnClass(optimistic: boolean): string {
  if (optimistic) return 'lite-turn lite-turn--user lite-turn--optimistic';
  return 'lite-turn lite-turn--user';
}

function displayUserText(text: string, t: (key: MessageKey) => string): string {
  if (isToolObservationCaption(text)) return t('lite.toolObservationCaption');
  return text;
}

function UserText({ text }: { text: string }) {
  if (!text) return null;
  return <p>{text}</p>;
}

function AssistantTurn({
  view,
  sessionId,
  onRetry,
}: {
  view: LiteMessageView;
  sessionId: string;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  return (
    <article className="lite-turn lite-turn--assistant" data-turn-id={view.id}>
      <TurnHeader labelKey="lite.roleAssistant" />
      <HistoryReasoning items={view.reasoning} />
      <AssistantTools tools={view.tools} />
      <LiteA2uiList envelopes={view.a2uiEnvelopes} sessionId={sessionId} />
      <LiteImageFrames images={persistedTurnImages(sessionId, view.images, t('lite.imageAltFallback'))} />
      <LiteClipList sessionId={sessionId} clips={view.audio} kind="audio" />
      <LiteClipList sessionId={sessionId} clips={view.video} kind="video" />
      <LiteProse html={renderLiteMarkdown(view.text)} />
      <TurnActions text={view.text} onRetry={onRetry} />
    </article>
  );
}

function HistoryReasoning({ items }: { items: string[] }) {
  return items.map((text, index) => (
    <LiteThinkingBlock key={reasoningKey(index)} text={text} defaultOpen={false} live={false} />
  ));
}

function reasoningKey(index: number): string {
  return `reasoning-${index}`;
}

function AssistantTools({ tools }: { tools: LiteToolInvocation[] }) {
  return tools.map((tool) => <AssistantTool key={tool.toolCallId} tool={tool} />);
}

function AssistantTool({ tool }: { tool: LiteToolInvocation }) {
  return (
    <LiteToolBlock
      name={tool.name}
      pending={tool.pending}
      failed={liteToolFailed(tool.ok, tool.pending)}
      inputText={formatToolJsonPreview(tool.input)}
      outputText={toolOutput(tool)}
      defaultOpen={false}
    />
  );
}

function toolOutput(tool: LiteToolInvocation): string {
  if (tool.pending) return '';
  return formatToolJsonPreview(tool.resultContent ?? '');
}

function StreamTurn({
  id,
  segments,
  waiting,
  error,
  sessionId,
}: {
  id: string;
  segments: LiteStreamSegment[];
  waiting: boolean;
  error: string | null;
  sessionId: string;
}) {
  return (
    <article className="lite-turn lite-turn--streaming" data-turn-id={id} aria-busy="true">
      <TurnHeader labelKey="lite.roleAssistant" />
      <div className="lite-turn__bubble">
        <WaitingDots waiting={waiting} />
        <StreamSegments segments={segments} sessionId={sessionId} />
        <StreamError error={error} />
      </div>
    </article>
  );
}

function WaitingDots({ waiting }: { waiting: boolean }) {
  const { t } = useI18n();
  if (!waiting) return null;
  return <LiteWaiting label={t('lite.thinkingLive')} />;
}

function StreamSegments({ segments, sessionId }: { segments: LiteStreamSegment[]; sessionId: string }) {
  return segments.map((segment) => <StreamSegment key={segment.id} segment={segment} sessionId={sessionId} />);
}

function StreamSegment({ segment, sessionId }: { segment: LiteStreamSegment; sessionId: string }) {
  if (segment.kind === 'reasoning') return <ReasoningSegment segment={segment} />;
  if (segment.kind === 'tool') return <ToolSegment segment={segment} />;
  if (segment.kind === 'a2ui') return <LiteA2uiList envelopes={segment.envelopes} sessionId={sessionId} />;
  return <LiteProse html={segment.html} />;
}

function ReasoningSegment({ segment }: { segment: Extract<LiteStreamSegment, { kind: 'reasoning' }> }) {
  return <LiteThinkingBlock text={segment.text} defaultOpen live />;
}

function ToolSegment({ segment }: { segment: Extract<LiteStreamSegment, { kind: 'tool' }> }) {
  return (
    <LiteToolBlock
      name={segment.name}
      pending
      failed={false}
      inputText={formatToolJsonPreview(segment.args)}
      outputText=""
      defaultOpen={false}
    />
  );
}

function StreamError({ error }: { error: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <p className="lite-error-inline" role="alert">
      {streamErrorText(error, t)}
    </p>
  );
}

function streamErrorText(error: string, t: (key: MessageKey) => string): string {
  if (error === 'error') return t('lite.errorStreamInterrupted');
  return error;
}

function TurnHeader({ labelKey }: { labelKey: 'lite.roleUser' | 'lite.roleAssistant' }) {
  const { t } = useI18n();
  return <div className="lite-turn__header">{t(labelKey)}</div>;
}

function TurnActions({ text, onRetry }: { text: string; onRetry?: () => void }) {
  if (!hasTurnActions(text, onRetry)) return null;
  return (
    <div className="lite-turn__actions">
      <CopySlot text={text} />
      <RetrySlot onRetry={onRetry} />
    </div>
  );
}

function hasTurnActions(text: string, onRetry?: () => void): boolean {
  if (text.trim()) return true;
  return Boolean(onRetry);
}

function CopySlot({ text }: { text: string }) {
  if (!text.trim()) return null;
  return <CopyButton text={text} />;
}

function RetrySlot({ onRetry }: { onRetry?: () => void }) {
  if (!onRetry) return null;
  return <RetryButton onRetry={onRetry} />;
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className="lite-turn__action-btn" onClick={() => copyTurnText(text, setCopied)}>
      <LiteIcon name={copiedIcon(copied)} />
      <span>{copiedLabel(copied, t)}</span>
    </button>
  );
}

function copiedIcon(copied: boolean): 'check' | 'copy' {
  if (copied) return 'check';
  return 'copy';
}

function copiedLabel(copied: boolean, t: (key: MessageKey) => string): string {
  if (copied) return t('lite.copied');
  return t('lite.copy');
}

function RetryButton({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="lite-turn__action-btn" onClick={onRetry}>
      <LiteIcon name="retry" />
      <span>{t('lite.retry')}</span>
    </button>
  );
}

function copyTurnText(text: string, setCopied: (value: boolean) => void): void {
  void writeTurnText(text).then((ok) => markCopied(ok, setCopied));
}

function markCopied(ok: boolean, setCopied: (value: boolean) => void): void {
  if (!ok) return;
  setCopied(true);
}

async function writeTurnText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
