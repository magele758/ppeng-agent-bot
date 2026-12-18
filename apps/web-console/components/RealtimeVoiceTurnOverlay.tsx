'use client';

import type { ReactElement } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type {
  RealtimeVoiceController,
  RealtimeVoiceLiveTurn,
  RealtimeVoiceToolChip,
} from '@/lib/use-realtime-voice.ts';
import { LiteIcon } from './lite/LiteIcons';
import { useRealtimeVoiceContext } from './RealtimeVoiceBar';

type TranslateFn = ReturnType<typeof useI18n>['t'];

export interface RealtimeVoiceTurnOverlayProps {
  voice?: RealtimeVoiceController;
  sessionId?: string | null;
}

function trimText(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function flagAttr(value: boolean): 'true' | 'false' {
  return value ? 'true' : 'false';
}

function isDifferentSession(
  sessionId: string | null | undefined,
  activeSessionId: string | null,
): boolean {
  const current = trimText(sessionId);
  const active = trimText(activeSessionId);
  if (!current || !active) return false;
  return current !== active;
}

function turnTestId(role: RealtimeVoiceLiveTurn['role']): string {
  return role === 'user' ? 'realtime-voice-user-turn' : 'realtime-voice-assistant-turn';
}

function placeholderKeyForRole(role: RealtimeVoiceLiveTurn['role']): MessageKey {
  return role === 'user'
    ? 'realtimeVoice.call.userTranscribing'
    : 'realtimeVoice.call.captionPlaceholder';
}

function findToolByStatus(
  tools: readonly RealtimeVoiceToolChip[],
  status: RealtimeVoiceToolChip['status'],
): RealtimeVoiceToolChip | undefined {
  return tools.find((tool) => tool.status === status);
}

function selectPrimaryTool(tools: readonly RealtimeVoiceToolChip[]): RealtimeVoiceToolChip {
  return findToolByStatus(tools, 'pending') ?? findToolByStatus(tools, 'running') ?? tools[0];
}

function formatToolLabel(tool: RealtimeVoiceToolChip, t: TranslateFn): string {
  if (tool.status === 'pending') {
    return t('realtimeVoice.call.toolPendingApproval', { name: tool.name });
  }
  if (tool.status === 'running') {
    return t('realtimeVoice.call.toolRunning', { name: tool.name });
  }
  return tool.name;
}

export function shouldShowTurnOverlay(
  voice: RealtimeVoiceController,
  sessionId?: string | null,
): boolean {
  if (isDifferentSession(sessionId, voice.activeSessionId)) return false;
  return voice.liveTurns.length > 0 || voice.activeTools.length > 0;
}

export function RealtimeVoiceTurnOverlay(props: RealtimeVoiceTurnOverlayProps): ReactElement | null {
  const ctxVoice = useRealtimeVoiceContext();
  const voice: RealtimeVoiceController = props.voice ?? ctxVoice;
  if (!shouldShowTurnOverlay(voice, props.sessionId)) {
    return null;
  }
  return (
    <div
      className="rv-turn-overlay"
      data-testid="realtime-voice-turn-overlay"
      aria-live="polite"
    >
      {voice.liveTurns.map((turn) => (
        <LiveTurnRow key={`${turn.role}:${turn.id}`} turn={turn} />
      ))}
      <ActiveToolsDetails tools={voice.activeTools} />
    </div>
  );
}

function LiveTurnRow({ turn }: { turn: RealtimeVoiceLiveTurn }): ReactElement {
  return (
    <div
      className={`rv-turn rv-turn--${turn.role}`}
      data-testid={turnTestId(turn.role)}
      data-role={turn.role}
      data-pending={flagAttr(Boolean(turn.pending))}
      data-interrupted={flagAttr(Boolean(turn.interrupted))}
    >
      <TurnContent turn={turn} />
      <InterruptedBadge interrupted={Boolean(turn.interrupted)} />
    </div>
  );
}

function TurnContent({ turn }: { turn: RealtimeVoiceLiveTurn }): ReactElement {
  const { t } = useI18n();
  if (turn.text.trim()) {
    return <span className="rv-turn__text">{turn.text}</span>;
  }
  return (
    <span className="rv-turn__placeholder">
      {t(placeholderKeyForRole(turn.role))}
    </span>
  );
}

function InterruptedBadge({ interrupted }: { interrupted: boolean }): ReactElement | null {
  const { t } = useI18n();
  if (!interrupted) return null;
  return (
    <span
      className="rv-turn__badge rv-turn__badge--interrupted"
      data-testid="realtime-voice-turn-interrupted"
    >
      {t('realtimeVoice.call.interrupted')}
    </span>
  );
}

function ActiveToolsDetails({ tools }: { tools: readonly RealtimeVoiceToolChip[] }): ReactElement | null {
  const { t } = useI18n();
  if (tools.length === 0) return null;
  const primary = selectPrimaryTool(tools);
  return (
    <details className="rv-turn-tools" data-testid="realtime-voice-turn-tools">
      <summary className="rv-turn-tools__summary">
        <LiteIcon name="tool" size={13} />
        <span className="rv-turn-tools__label">{formatToolLabel(primary, t)}</span>
        <ToolsOverflowCount count={tools.length} />
      </summary>
      <ul className="rv-turn-tools__list">
        {tools.map((tool) => (
          <ToolListItem key={tool.id} tool={tool} />
        ))}
      </ul>
    </details>
  );
}

function ToolsOverflowCount({ count }: { count: number }): ReactElement | null {
  if (count <= 1) return null;
  return <span className="rv-turn-tools__count">{`+${count - 1}`}</span>;
}

function ToolListItem({ tool }: { tool: RealtimeVoiceToolChip }): ReactElement {
  const { t } = useI18n();
  return (
    <li
      className={`rv-turn-tools__item rv-tool--${tool.status}`}
      data-tool-status={tool.status}
    >
      <span className="rv-turn-tools__label">{formatToolLabel(tool, t)}</span>
      <ToolSummaryText summary={tool.summary} />
    </li>
  );
}

function ToolSummaryText({ summary }: { summary?: string }): ReactElement | null {
  const trimmed = trimText(summary);
  if (!trimmed) return null;
  return <span className="rv-turn-tools__summary-text">{trimmed}</span>;
}
