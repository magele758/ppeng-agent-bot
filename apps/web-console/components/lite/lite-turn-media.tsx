'use client';

import { useEffect, useRef, useState } from 'react';
import { MediaPartPlayer } from '@/components/MediaPartPlayer';
import { useI18n } from '@/lib/i18n';
import type { LiteMediaClip } from '@/lib/lite/types';
import type { AudioPart, VideoPart } from '@/lib/types';
import type { LiteTurnImage } from './lite-turn-images';

export function TurnImageButton({ src, alt, label }: { src: string; alt: string; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="chat-image-thumb" data-testid="chat-image-thumb" aria-label={label} onClick={() => setOpen(true)}>
        <img src={src} alt={alt} />
      </button>
      <TurnImageDialog src={src} alt={alt} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

export function LiteImageFrames({ images }: { images: LiteTurnImage[] }) {
  const { t } = useI18n();
  if (images.length === 0) return null;
  const label = t('media.composer.lightboxView');
  return (
    <div className="lite-turn__images">
      {images.map((image) => (
        <TurnImageButton key={image.key} src={image.src} alt={image.alt} label={label} />
      ))}
    </div>
  );
}

export function LiteClipList({
  sessionId,
  clips,
  kind,
}: {
  sessionId: string;
  clips: readonly LiteMediaClip[];
  kind: 'audio' | 'video';
}) {
  return clips.map((clip, index) => (
    <MediaPartPlayer key={clipKey(clip.assetId, index)} sessionId={sessionId} part={clipPlayerPart(clip, kind)} />
  ));
}

export function clipPlayerPart(clip: LiteMediaClip, kind: 'audio' | 'video'): AudioPart | VideoPart {
  if (kind === 'audio') return audioPart(clip);
  return videoPart(clip);
}

function audioPart(clip: LiteMediaClip): AudioPart {
  return { type: 'audio', assetId: clip.assetId, mimeType: clip.mimeType, fileName: clip.fileName, durationMs: clip.durationMs };
}

function videoPart(clip: LiteMediaClip): VideoPart {
  return {
    type: 'video',
    assetId: clip.assetId,
    mimeType: clip.mimeType,
    fileName: clip.fileName,
    durationMs: clip.durationMs,
    posterAssetId: clip.posterAssetId,
  };
}

function clipKey(assetId: string, index: number): string {
  return `${assetId}-${index}`;
}

function TurnImageDialog({ src, alt, open, onClose }: { src: string; alt: string; open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    syncTurnDialog(ref.current, open);
  }, [open]);
  return (
    <dialog ref={ref} className="chat-image-lightbox" aria-label={alt} onClose={onClose} onClick={(event) => closeTurnDialog(event, onClose)}>
      <img src={src} alt={alt} />
      <button type="button" className="chat-image-lightbox__close" onClick={onClose}>{t('common.close')}</button>
    </dialog>
  );
}

function syncTurnDialog(dialog: HTMLDialogElement | null, open: boolean): void {
  if (!dialog) return;
  if (open) showTurnDialog(dialog);
  else closeOpenDialog(dialog);
}

function showTurnDialog(dialog: HTMLDialogElement): void {
  if (!dialog.open) dialog.showModal();
}

function closeOpenDialog(dialog: HTMLDialogElement): void {
  if (dialog.open) dialog.close();
}

function closeTurnDialog(event: { target: EventTarget | null; currentTarget: EventTarget | null }, onClose: () => void): void {
  if (event.target === event.currentTarget) onClose();
}
