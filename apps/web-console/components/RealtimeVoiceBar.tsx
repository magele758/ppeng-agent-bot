'use client';

import { createContext, useContext, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { RealtimeVoiceCallPhase } from '@/lib/realtime-voice.ts';
import type { RealtimeVoiceTransportMode } from '@/lib/realtime-voice-transport.ts';
import {
  IDLE_CONTROLLER,
  useRealtimeVoice,
  type RealtimeVoiceController,
  type RealtimeVoiceToolChip,
  type UseRealtimeVoiceOptions,
  type VoiceErrorCode,
} from '@/lib/use-realtime-voice.ts';
import { LiteIcon } from './lite/LiteIcons';

type TranslateFn = (key: MessageKey, vars?: Record<string, string | number>) => string;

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
  renderBar?: boolean;
  children?: ReactNode;
}

export function useRealtimeVoiceContext(): RealtimeVoiceController {
  return useContext(VoiceContext);
}

function useResolvedVoice(explicit?: RealtimeVoiceController): RealtimeVoiceController {
  const fromContext = useRealtimeVoiceContext();
  return explicit ?? fromContext;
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

function flagAttr(value: boolean | undefined): 'true' | 'false' {
  return value ? 'true' : 'false';
}

function safeLevel(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function displayLevel(voice: RealtimeVoiceController): number {
  if (voice.phase === 'speaking') return safeLevel(voice.outputRms);
  return safeLevel(voice.level);
}

function levelStyle(level: number): CSSProperties {
  return { '--rv-level': String(level) } as CSSProperties;
}

function trimmedText(value: string | null | undefined): string {
  return value?.trim() ?? '';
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

function renderWaveBar(bar: { key: string; y: number }): ReactElement {
  return <i key={bar.key} style={{ transform: `scaleY(${bar.y})` }} />;
}

function resolveTransportMode(mode: RealtimeVoiceTransportMode | undefined): RealtimeVoiceTransportMode {
  return mode === 'http_sse' ? 'http_sse' : 'ws';
}

function transportClass(mode: RealtimeVoiceTransportMode): string {
  return mode === 'http_sse' ? 'rv-transport rv-transport--http' : 'rv-transport rv-transport--ws';
}

function transportLabelKey(mode: RealtimeVoiceTransportMode): MessageKey {
  return mode === 'http_sse' ? 'realtimeVoice.call.transportHttp' : 'realtimeVoice.call.transportWs';
}

function toolListOf(tools: readonly RealtimeVoiceToolChip[] | undefined): readonly RealtimeVoiceToolChip[] {
  return tools ?? [];
}

function toolChipClass(status: RealtimeVoiceToolChip['status']): string {
  return `rv-tool rv-tool--${status}`;
}

function toolChipLabel(tool: RealtimeVoiceToolChip, t: TranslateFn): string {
  if (tool.status === 'pending') return t('realtimeVoice.call.toolPendingApproval', { name: tool.name });
  if (tool.status === 'running') return t('realtimeVoice.call.toolRunning', { name: tool.name });
  return tool.name;
}

function hasError(voice: RealtimeVoiceController): boolean {
  if (voice.errorCode !== '') return true;
  return Boolean(trimmedText(voice.errorDetail));
}

function showErrorBanner(voice: RealtimeVoiceController): boolean {
  return voice.enabled && hasError(voice);
}

export function RealtimeVoiceProvider({
  voice,
  renderBar = true,
  children,
}: {
  voice: RealtimeVoiceController;
  renderBar?: boolean;
  children?: ReactNode;
}): ReactElement {
  return (
    <VoiceContext.Provider value={voice}>
      {renderBar ? <RealtimeVoiceBar /> : null}
      {children}
    </VoiceContext.Provider>
  );
}

export function RealtimeVoiceDock(props: RealtimeVoiceDockProps): ReactElement {
  const { t } = useI18n();
  const { children, renderBar, sessionTitle, ...options } = props;
  const voice = useRealtimeVoice({ ...options, sessionTitle: sessionTitle ?? t('realtimeVoice.call.start') });
  return (
    <RealtimeVoiceProvider voice={voice} renderBar={renderBar}>
      {children}
    </RealtimeVoiceProvider>
  );
}

export function RealtimeVoiceTrigger({ voice }: { voice?: RealtimeVoiceController } = {}): ReactElement | null {
  const current = useResolvedVoice(voice);
  if (!showTrigger(current)) return null;
  return <TriggerButton voice={current} />;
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

export function RealtimeVoiceBar({ voice }: { voice?: RealtimeVoiceController } = {}): ReactElement | null {
  const current = useResolvedVoice(voice);
  if (current.active) return <ActiveCallBar voice={current} />;
  if (showErrorBanner(current)) return <ErrorBannerBar voice={current} />;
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
      <ErrorLine code={voice.errorCode} detail={voice.errorDetail} />
      <RetryButton voice={voice} />
      <HangupButton voice={voice} />
    </div>
  );
}

function ActiveCallBar({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const activeLevel = displayLevel(voice);
  return (
    <div
      className="rv-dock"
      data-testid="realtime-voice-bar"
      data-phase={voice.phase}
      data-muted={flagAttr(voice.muted)}
      data-reconnecting={flagAttr(voice.reconnecting)}
      style={levelStyle(activeLevel)}
      role="status"
    >
      <LevelMark level={activeLevel} />
      <PhaseBadge phase={voice.phase} />
      <TransportBadge mode={voice.transportMode} />
      <VoiceBadge label={voice.voiceLabel} />
      <ReconnectingNotice reconnecting={voice.reconnecting} />
      <Caption text={voice.caption} />
      <ToolChips tools={voice.activeTools} fallbackName={voice.toolName} />
      <MuteButton voice={voice} />
      <InterruptButton voice={voice} />
      <ActiveRetryButton voice={voice} />
      <HangupButton voice={voice} />
      <MutedHint muted={voice.muted} />
      <ErrorLine code={voice.errorCode} detail={voice.errorDetail} />
    </div>
  );
}

function LevelMark({ level }: { level: number }): ReactElement {
  return (
    <span className="rv-level" aria-hidden="true">
      <span className="rv-level__dot" />
      <span className="rv-level__wave">{levelBars(level).map(renderWaveBar)}</span>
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

function TransportBadge({ mode }: { mode?: RealtimeVoiceTransportMode }): ReactElement {
  const { t } = useI18n();
  const resolved = resolveTransportMode(mode);
  return (
    <span
      className={transportClass(resolved)}
      data-testid="realtime-voice-transport"
      data-transport={resolved}
    >
      {t(transportLabelKey(resolved))}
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

function ReconnectingNotice({ reconnecting }: { reconnecting?: boolean }): ReactElement | null {
  if (!reconnecting) return null;
  return <ReconnectingText />;
}

function ReconnectingText(): ReactElement {
  const { t } = useI18n();
  return (
    <span className="rv-reconnecting" data-testid="realtime-voice-reconnecting">
      {t('realtimeVoice.call.reconnecting')}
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

function ToolChips({
  tools,
  fallbackName,
}: {
  tools?: readonly RealtimeVoiceToolChip[];
  fallbackName: string;
}): ReactElement | null {
  const items = toolListOf(tools);
  if (items.length > 0) return <ToolChipList tools={items} />;
  if (!fallbackName) return null;
  return <ToolLine name={fallbackName} />;
}

function ToolChipList({ tools }: { tools: readonly RealtimeVoiceToolChip[] }): ReactElement {
  return (
    <span className="rv-tools" data-testid="realtime-voice-tools">
      {tools.map(renderToolChip)}
    </span>
  );
}

function renderToolChip(tool: RealtimeVoiceToolChip): ReactElement {
  return <ToolChip key={tool.id} tool={tool} />;
}

function ToolChip({ tool }: { tool: RealtimeVoiceToolChip }): ReactElement {
  const { t } = useI18n();
  return (
    <span
      className={toolChipClass(tool.status)}
      data-testid="realtime-voice-tool-chip"
      data-tool-status={tool.status}
    >
      {toolChipLabel(tool, t)}
      <ToolSummary summary={tool.summary} />
    </span>
  );
}

function ToolSummary({ summary }: { summary?: string }): ReactElement | null {
  if (!trimmedText(summary)) return null;
  return <span className="rv-tool__summary">{summary}</span>;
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
    <button
      type="button"
      className="rv-btn"
      data-testid="realtime-voice-interrupt"
      disabled={voice.phase !== 'speaking'}
      onClick={() => voice.interrupt()}
    >
      {label}
    </button>
  );
}

function RetryButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="rv-btn rv-btn--retry"
      data-testid="realtime-voice-retry"
      onClick={() => voice.retry()}
    >
      {t('realtimeVoice.call.retry')}
    </button>
  );
}

function ActiveRetryButton({ voice }: { voice: RealtimeVoiceController }): ReactElement | null {
  if (voice.phase !== 'error') return null;
  return <RetryButton voice={voice} />;
}

function HangupButton({ voice }: { voice: RealtimeVoiceController }): ReactElement {
  const { t } = useI18n();
  const label = t('realtimeVoice.call.hangup');
  return (
    <button
      type="button"
      className="rv-btn rv-btn--hangup"
      data-testid="realtime-voice-hangup"
      onClick={() => voice.hangup()}
    >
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

function ErrorLine({ code, detail }: { code: VoiceErrorCode; detail?: string | null }): ReactElement | null {
  const key = errorKey(code);
  const trimmed = trimmedText(detail);
  if (trimmed) return <ErrorWithDetail messageKey={key} detail={trimmed} />;
  if (key) return <ErrorPlainText messageKey={key} />;
  return null;
}

function ErrorWithDetail({ messageKey, detail }: { messageKey: MessageKey | null; detail: string }): ReactElement {
  return (
    <p className="rv-error">
      <ErrorLabel messageKey={messageKey} />
      {messageKey ? ' ' : null}
      <span className="rv-error__detail" data-testid="realtime-voice-error-detail">
        {detail}
      </span>
    </p>
  );
}

function ErrorLabel({ messageKey }: { messageKey: MessageKey | null }): ReactElement | null {
  const { t } = useI18n();
  if (!messageKey) return null;
  return <>{t(messageKey)}</>;
}

function ErrorPlainText({ messageKey }: { messageKey: MessageKey }): ReactElement {
  const { t } = useI18n();
  return <p className="rv-error">{t(messageKey)}</p>;
}
