'use client';

import { createContext, useContext, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { RealtimeVoiceCallPhase } from '@/lib/realtime-voice.ts';
import {
  IDLE_CONTROLLER,
  useRealtimeVoice,
  type RealtimeVoiceController,
  type UseRealtimeVoiceOptions,
  type VoiceErrorCode,
} from '@/lib/use-realtime-voice.ts';
import { LiteIcon } from './lite/LiteIcons';

const VoiceContext = createContext<RealtimeVoiceController>(IDLE_CONTROLLER);

const PHASE_KEYS: Record<RealtimeVoiceCallPhase, MessageKey> = {
  connecting: 'realtimeVoice.call.phaseConnecting',
  ready: 'realtimeVoice.call.phaseReady',
  listening: 'realtimeVoice.call.phaseListening',
  speaking: 'realtimeVoice.call.phaseSpeaking',
  tool_running: 'realtimeVoice.call.phaseToolRunning',
  closed: 'realtimeVoice.call.hangup',
  error: 'realtimeVoice.call.phaseError',
};

const ERROR_KEYS: Record<Exclude<VoiceErrorCode, ''>, MessageKey> = {
  mic: 'realtimeVoice.call.micUnavailable',
  session: 'realtimeVoice.call.noSession',
  call: 'realtimeVoice.call.phaseError',
};

const BAR_INDEXES = [0, 1, 2, 3] as const;

export interface RealtimeVoiceDockProps extends UseRealtimeVoiceOptions {
  children?: ReactNode;
}

function useVoice(): RealtimeVoiceController {
  return useContext(VoiceContext);
}

function showTrigger(voice: RealtimeVoiceController): boolean {
  return voice.enabled && !voice.active;
}

function isCallPhase(phase: string): phase is RealtimeVoiceCallPhase {
  return Object.prototype.hasOwnProperty.call(PHASE_KEYS, phase);
}

function phaseKey(phase: string): MessageKey {
  if (isCallPhase(phase)) return PHASE_KEYS[phase];
  return 'realtimeVoice.call.phaseConnecting';
}

function muteLabelKey(muted: boolean): MessageKey {
  return muted ? 'realtimeVoice.call.unmute' : 'realtimeVoice.call.mute';
}

function errorKey(code: VoiceErrorCode): MessageKey | null {
  if (!code) return null;
  return ERROR_KEYS[code];
}

function flagAttr(value: boolean): 'true' | 'false' {
  return value ? 'true' : 'false';
}

function levelStyle(level: number): CSSProperties {
  return { '--rv-level': String(level) } as CSSProperties;
}

function captionText(text: string, placeholder: string): string {
  const trimmed = text.trim();
  return trimmed ? trimmed : placeholder;
}

function barScale(level: number, index: number): number {
  const wave = Math.abs(Math.sin(index + 1));
  return Math.min(1, Math.max(0.28, 0.35 + level * (0.65 + wave * 0.35)));
}

function levelBars(level: number): Array<{ key: string; y: number }> {
  return BAR_INDEXES.map((index) => ({ key: `b${index}`, y: barScale(level, index) }));
}

function renderBar(bar: { key: string; y: number }): ReactElement {
  return <i key={bar.key} style={{ transform: `scaleY(${bar.y})` }} />;
}

export function RealtimeVoiceProvider({
  voice,
  children,
}: {
  voice: RealtimeVoiceController;
  children?: ReactNode;
}): ReactElement {
  return (
    <VoiceContext.Provider value={voice}>
      <RealtimeVoiceBar />
      {children}
    </VoiceContext.Provider>
  );
}

export function RealtimeVoiceDock(props: RealtimeVoiceDockProps): ReactElement {
  const { t } = useI18n();
  const { children, sessionTitle, ...options } = props;
  const voice = useRealtimeVoice({ ...options, sessionTitle: sessionTitle ?? t('realtimeVoice.call.start') });
  return <RealtimeVoiceProvider voice={voice}>{children}</RealtimeVoiceProvider>;
}

export function RealtimeVoiceTrigger(): ReactElement | null {
  const voice = useVoice();
  if (!showTrigger(voice)) return null;
  return <TriggerButton voice={voice} />;
}

function TriggerButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  const label = t('realtimeVoice.call.start');
  return (
    <button
      type="button"
      className="rv-trigger"
      data-testid="realtime-voice-trigger"
      aria-label={t('realtimeVoice.call.startTitle')}
      title={t('realtimeVoice.call.startTitle')}
      onClick={() => voice.start()}
    >
      <LiteIcon name="waveform" />
      <span className="rv-sr">{label}</span>
    </button>
  );
}

function showErrorBanner(voice: RealtimeVoiceController): boolean {
  return voice.enabled && voice.errorCode !== '';
}

export function RealtimeVoiceBar(): ReactElement | null {
  const voice = useVoice();
  if (voice.active) return <ActiveCallBar voice={voice} />;
  if (showErrorBanner(voice)) return <ErrorBannerBar voice={voice} />;
  return null;
}

function ErrorBannerBar({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  return (
    <div
      className="rv-dock rv-dock--error"
      data-testid="realtime-voice-bar"
      data-phase="error"
      role="alert"
    >
      <ErrorLine code={voice.errorCode} />
      <HangupButton voice={voice} />
    </div>
  );
}

function ActiveCallBar({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  return (
    <div
      className="rv-dock"
      data-testid="realtime-voice-bar"
      data-phase={voice.phase}
      data-muted={flagAttr(voice.muted)}
      style={levelStyle(voice.level)}
      role="status"
    >
      <LevelMark level={voice.level} />
      <PhaseBadge phase={voice.phase} />
      <VoiceBadge label={voice.voiceLabel} />
      <Caption text={voice.caption} />
      <ToolLine name={voice.toolName} />
      <MuteButton voice={voice} />
      <InterruptButton voice={voice} />
      <HangupButton voice={voice} />
      <MutedHint muted={voice.muted} />
      <ErrorLine code={voice.errorCode} />
    </div>
  );
}

function LevelMark({ level }: { level: number }): ReactElement {
  return (
    <span className="rv-level" aria-hidden="true">
      <span className="rv-level__dot" />
      <span className="rv-level__wave">{levelBars(level).map(renderBar)}</span>
    </span>
  );
}

function PhaseBadge({ phase }: { phase: string }): ReactElement {
  const { t } = useI18n();
  return (
    <span className="rv-phase" data-testid="realtime-voice-phase">
      {t(phaseKey(phase))}
    </span>
  );
}

function VoiceBadge({ label }: { label: string }): ReactElement {
  const { t } = useI18n();
  return (
    <span className="rv-voice" data-testid="realtime-voice-voice">
      {t('realtimeVoice.call.voiceBadge', { voice: label })}
    </span>
  );
}

function Caption({ text }: { text: string }): ReactElement {
  const { t } = useI18n();
  return (
    <p className="rv-caption" data-testid="realtime-voice-caption" aria-live="polite">
      {captionText(text, t('realtimeVoice.call.captionPlaceholder'))}
    </p>
  );
}

function ToolLine({ name }: { name: string }): ReactElement | null {
  const { t } = useI18n();
  if (!name) return null;
  return <span className="rv-tool">{t('realtimeVoice.call.toolRunning', { name })}</span>;
}

function MuteButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  const label = t(muteLabelKey(voice.muted));
  return (
    <button
      type="button"
      className="rv-btn"
      data-testid="realtime-voice-mute"
      aria-pressed={voice.muted}
      onClick={() => voice.toggleMute()}
    >
      {label}
    </button>
  );
}

function InterruptButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  const label = t('realtimeVoice.call.interrupt');
  return (
    <button type="button" className="rv-btn" data-testid="realtime-voice-interrupt" onClick={() => voice.interrupt()}>
      {label}
    </button>
  );
}

function HangupButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  const label = t('realtimeVoice.call.hangup');
  return (
    <button type="button" className="rv-btn rv-btn--hangup" data-testid="realtime-voice-hangup" onClick={() => voice.hangup()}>
      {label}
    </button>
  );
}

function MutedHint({ muted }: { muted: boolean }): ReactElement | null {
  if (!muted) return null;
  return <MutedHintText />;
}

function MutedHintText(): ReactElement {
  const { t } = useI18n();
  return <p className="rv-hint">{t('realtimeVoice.call.mutedHint')}</p>;
}

function ErrorLine({ code }: { code: VoiceErrorCode }): ReactElement | null {
  const key = errorKey(code);
  if (!key) return null;
  return <ErrorText messageKey={key} />;
}

function ErrorText({ messageKey }: { messageKey: MessageKey }): ReactElement {
  const { t } = useI18n();
  return <p className="rv-error">{t(messageKey)}</p>;
}
