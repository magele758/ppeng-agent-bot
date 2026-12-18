'use client';

import type { CSSProperties, ReactElement } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { RealtimeVoiceController } from '@/lib/use-realtime-voice.ts';
import { LiteIcon } from './lite/LiteIcons';
import { useRealtimeVoiceContext } from './RealtimeVoiceBar';

export interface RealtimeVoiceFloatingPillProps {
  voice?: RealtimeVoiceController;
  currentSessionId?: string | null;
  awayFromCallView?: boolean;
  sessionLabel?: string;
  onReturnToCall?: (sessionId: string) => void;
}

function trimText(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function flagAttr(value: boolean): 'true' | 'false' {
  return value ? 'true' : 'false';
}

function activeLevel(voice: RealtimeVoiceController): number {
  return voice.phase === 'speaking' ? voice.outputRms : voice.level;
}

function levelStyle(level: number): CSSProperties {
  return { '--rv-level': String(level) } as CSSProperties;
}

function muteLabelKey(muted: boolean): MessageKey {
  return muted ? 'realtimeVoice.call.unmute' : 'realtimeVoice.call.mute';
}

function resolveSessionLabel(
  sessionLabel: string | undefined,
  voice: RealtimeVoiceController,
  fallback: string,
): string {
  const candidates = [sessionLabel, voice.voiceLabel, voice.activeSessionId];
  for (const candidate of candidates) {
    const trimmed = trimText(candidate);
    if (trimmed) return trimmed;
  }
  return fallback;
}

export function shouldShowFloatingPill(
  voice: RealtimeVoiceController,
  currentSessionId?: string | null,
  awayFromCallView?: boolean,
): boolean {
  if (!voice.active) return false;
  if (awayFromCallView === true) return true;
  const activeId = trimText(voice.activeSessionId);
  if (!activeId) return false;
  return activeId !== trimText(currentSessionId);
}

export function RealtimeVoiceFloatingPill(props: RealtimeVoiceFloatingPillProps): ReactElement | null {
  const ctxVoice = useRealtimeVoiceContext();
  const voice: RealtimeVoiceController = props.voice ?? ctxVoice;
  if (!shouldShowFloatingPill(voice, props.currentSessionId, props.awayFromCallView)) {
    return null;
  }
  return (
    <FloatingPillView
      voice={voice}
      sessionLabel={props.sessionLabel}
      onReturnToCall={props.onReturnToCall}
    />
  );
}

function FloatingPillView({
  voice,
  sessionLabel,
  onReturnToCall,
}: {
  voice: RealtimeVoiceController;
  sessionLabel?: string;
  onReturnToCall?: (sessionId: string) => void;
}): ReactElement {
  const { t } = useI18n();
  const level = activeLevel(voice);
  const label = resolveSessionLabel(sessionLabel, voice, t('realtimeVoice.call.start'));
  return (
    <aside
      className="rv-floating-pill"
      data-testid="realtime-voice-floating-pill"
      data-phase={voice.phase}
      data-muted={flagAttr(voice.muted)}
      data-reconnecting={flagAttr(voice.reconnecting)}
      style={levelStyle(level)}
      role="status"
      aria-live="polite"
    >
      <span className="rv-level" aria-hidden="true">
        <span className="rv-level__dot" />
        <LiteIcon name="waveform" size={14} />
      </span>
      <span className="rv-floating-pill__label" data-testid="realtime-voice-floating-label">
        {t('realtimeVoice.call.floatingCallFrom', { session: label })}
      </span>
      <ReconnectingBadge reconnecting={voice.reconnecting} />
      <FloatingPillActions voice={voice} onReturnToCall={onReturnToCall} />
    </aside>
  );
}

function ReconnectingBadge({ reconnecting }: { reconnecting: boolean }): ReactElement | null {
  const { t } = useI18n();
  if (!reconnecting) return null;
  return (
    <span className="rv-reconnecting" data-testid="realtime-voice-floating-reconnecting">
      {t('realtimeVoice.call.reconnecting')}
    </span>
  );
}

function FloatingPillActions({
  voice,
  onReturnToCall,
}: {
  voice: RealtimeVoiceController;
  onReturnToCall?: (sessionId: string) => void;
}): ReactElement {
  return (
    <div className="rv-floating-pill__actions">
      <FloatingMuteButton voice={voice} />
      <FloatingReturnButton sessionId={voice.activeSessionId} onReturnToCall={onReturnToCall} />
      <FloatingHangupButton voice={voice} />
    </div>
  );
}

function FloatingMuteButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="rv-btn"
      data-testid="realtime-voice-floating-mute"
      aria-pressed={voice.muted}
      onClick={() => voice.toggleMute()}
    >
      {t(muteLabelKey(voice.muted))}
    </button>
  );
}

function FloatingReturnButton({
  sessionId,
  onReturnToCall,
}: {
  sessionId: string | null;
  onReturnToCall?: (sessionId: string) => void;
}): ReactElement | null {
  const { t } = useI18n();
  if (!onReturnToCall) return null;
  return (
    <button
      type="button"
      className="rv-btn"
      data-testid="realtime-voice-floating-return"
      onClick={() => onReturnToCall(sessionId ?? '')}
    >
      {t('realtimeVoice.call.returnToCall')}
    </button>
  );
}

function FloatingHangupButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="rv-btn rv-btn--hangup"
      data-testid="realtime-voice-floating-hangup"
      onClick={() => voice.hangup()}
    >
      {t('realtimeVoice.call.hangup')}
    </button>
  );
}
