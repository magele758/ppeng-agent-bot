'use client';

import { useVoiceRecorder, type VoiceRecorderHandle } from '@/lib/use-voice-recorder';
import { formatDurationMs } from '@/lib/media-utils';
import { useI18n } from '@/lib/i18n';

export type VoiceNoteButtonProps = {
  disabled?: boolean;
  onRecorded: (file: File) => void;
  recorder?: VoiceRecorderHandle;
};

export async function deliverVoiceNote(recorder: VoiceRecorderHandle, onRecorded: (file: File) => void): Promise<void> {
  const file = await recorder.stop();
  if (file) onRecorded(file);
}

function VoiceBars() {
  return (
    <svg className="voice-note-btn__icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="9" width="2" height="6" rx="1" fill="currentColor" />
      <rect x="8" y="5" width="2" height="14" rx="1" fill="currentColor" />
      <rect x="13" y="8" width="2" height="8" rx="1" fill="currentColor" />
      <rect x="18" y="6" width="2" height="12" rx="1" fill="currentColor" />
    </svg>
  );
}

function VoiceNoteIdle({ disabled, onStart }: { disabled?: boolean; onStart: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="voice-note-btn"
      data-testid="voice-note-start"
      aria-label={t('media.composer.recordVoice')}
      title={t('media.composer.recordStart')}
      disabled={disabled}
      onClick={() => { void onStart(); }}
    >
      <VoiceBars />
    </button>
  );
}

function VoiceNoteLive({
  elapsedMs,
  onStop,
  onCancel
}: {
  elapsedMs: number;
  onStop: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const duration = formatDurationMs(elapsedMs);
  return (
    <span className="voice-note-btn voice-note-btn--live" role="group" aria-label={t('media.composer.recordDuration', { duration })}>
      <span className="voice-note-btn__dot" aria-hidden="true" />
      <span className="voice-note-btn__time">{duration}</span>
      <button type="button" className="voice-note-btn__stop" data-testid="voice-note-stop" aria-label={t('media.composer.recordStopAttach')} onClick={onStop}>
        {t('media.composer.recordStopAttach')}
      </button>
      <button type="button" className="voice-note-btn__cancel" data-testid="voice-note-cancel" aria-label={t('media.composer.recordCancel')} onClick={onCancel}>
        {t('media.composer.recordCancel')}
      </button>
    </span>
  );
}

function VoiceNoteError({ code }: { code: string | null }) {
  const { t } = useI18n();
  if (code !== 'mic_unavailable') return null;
  return <span className="voice-note-btn__error" role="alert">{t('media.composer.micUnavailable')}</span>;
}

function idleDisabled(disabled: boolean | undefined, supported: boolean): boolean {
  if (disabled) return true;
  return !supported;
}

function VoiceNoteFace({
  recorder,
  disabled,
  onRecorded
}: {
  recorder: VoiceRecorderHandle;
  disabled?: boolean;
  onRecorded: (file: File) => void;
}) {
  if (recorder.recording) {
    return (
      <VoiceNoteLive
        elapsedMs={recorder.elapsedMs}
        onStop={() => { void deliverVoiceNote(recorder, onRecorded); }}
        onCancel={() => recorder.cancel()}
      />
    );
  }
  return <VoiceNoteIdle disabled={idleDisabled(disabled, recorder.supported)} onStart={() => { void recorder.start(); }} />;
}

export function VoiceNoteButton({ disabled, onRecorded, recorder }: VoiceNoteButtonProps) {
  const live = useVoiceRecorder();
  const active = recorder ?? live;
  return (
    <span className="voice-note-slot">
      <VoiceNoteFace recorder={active} disabled={disabled} onRecorded={onRecorded} />
      <VoiceNoteError code={active.error} />
    </span>
  );
}
