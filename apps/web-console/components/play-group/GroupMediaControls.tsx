'use client';

import { useRef } from 'react';
import type { ChangeEvent } from 'react';
import { PendingMediaPreviewStrip, type PendingMediaItem } from '@/components/MediaPartPlayer';
import { VoiceNoteButton } from '@/components/VoiceNoteButton';
import { useI18n } from '@/lib/i18n';
import { MEDIA_FILE_ACCEPT } from '@/lib/media-utils';

export function GroupMediaControls({
  disabled,
  pending,
  onFiles,
  onRemove,
}: {
  disabled: boolean;
  pending: readonly PendingMediaItem[];
  onFiles: (files: readonly File[]) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  const fileRef = useRef<HTMLInputElement>(null);
  const label = t('media.room.uploadMedia');
  return (
    <div className="play-group-media" data-testid="group-media-controls">
      <PendingMediaPreviewStrip items={pending} onRemove={onRemove} scope="room" />
      <button type="button" className="btn btn-ghost btn-sm" aria-label={label} disabled={disabled} onClick={() => fileRef.current?.click()}>
        {label}
      </button>
      <input
        ref={fileRef}
        data-testid="group-media-file"
        className="play-group-media__file"
        type="file"
        accept={MEDIA_FILE_ACCEPT}
        multiple
        aria-label={label}
        onChange={(event) => takeGroupFiles(event, onFiles)}
      />
      <VoiceNoteButton disabled={disabled} onRecorded={(file) => onFiles([file])} />
    </div>
  );
}

function takeGroupFiles(event: ChangeEvent<HTMLInputElement>, onFiles: (files: readonly File[]) => void): void {
  const files = listedFiles(event.target.files);
  event.target.value = '';
  if (files.length === 0) return;
  onFiles(files);
}

function listedFiles(files: FileList | null): File[] {
  if (!files) return [];
  return Array.from(files);
}
