'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { roomAttachmentUrl, sessionAttachmentUrl } from '@/lib/api';
import { chatImageSrc } from '@/lib/chat-images';
import { formatDurationMs, formatMediaBytes } from '@/lib/media-utils';
import { useI18n } from '@/lib/i18n';
import type { AudioPart, VideoPart } from '@/lib/types';

export type MediaPlayablePart = AudioPart | VideoPart;

export type MediaPartPlayerProps = {
  sessionId: string;
  part: MediaPlayablePart;
  /** Group chat overrides the byte URL. Poster stays on the session image route. */
  roomId?: string;
};

export type PendingMediaKind = 'image' | 'audio' | 'video';

export type PendingMediaItem = {
  id: string;
  kind: PendingMediaKind;
  name: string;
  sizeBytes?: number;
  previewUrl?: string;
  durationMs?: number;
  file?: File;
  attachmentId?: string;
  imageAssetId?: string;
};

export type PendingMediaPreviewStripProps = {
  items: readonly PendingMediaItem[];
  onRemove: (id: string) => void;
  scope?: 'composer' | 'room';
};

export type OptimisticMediaStripProps = {
  items?: readonly PendingMediaItem[];
};

type LabelScope = 'composer' | 'room' | undefined;

export function mediaDownloadSrc(sessionId: string, assetId: string, roomId?: string): string {
  if (roomId) return roomAttachmentUrl(roomId, assetId);
  return sessionAttachmentUrl(sessionId, assetId);
}

export function videoPosterSrc(sessionId: string, posterAssetId?: string): string | undefined {
  if (!posterAssetId) return undefined;
  return chatImageSrc(sessionId, posterAssetId);
}

export function previewObjectUrl(file: File | undefined, kind: string): string | undefined {
  if (!file || typeof URL.createObjectURL !== 'function') return undefined;
  if (kind !== 'image' && kind !== 'video') return undefined;
  return URL.createObjectURL(file);
}

export function releaseObjectUrl(url: string | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL.revokeObjectURL !== 'function') return;
  URL.revokeObjectURL(url);
}

function durationLabel(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return '';
  return formatDurationMs(ms);
}

function sizeLabel(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '';
  return formatMediaBytes(bytes);
}

function MediaFileName({ name }: { name?: string }) {
  if (!name) return null;
  return <span className="media-part-card__name">{name}</span>;
}

function MediaDuration({ ms }: { ms?: number }) {
  const label = durationLabel(ms);
  if (!label) return null;
  return <span className="media-part-card__duration">{label}</span>;
}

function AudioCard({ sessionId, part, roomId }: { sessionId: string; part: AudioPart; roomId?: string }) {
  const { t } = useI18n();
  const src = mediaDownloadSrc(sessionId, part.assetId, roomId);
  return (
    <div className="media-part-card" data-kind="audio" data-testid="media-part-audio">
      <MediaFileName name={part.fileName} />
      <MediaDuration ms={part.durationMs} />
      <audio controls preload="metadata" src={src} aria-label={t('media.composer.playAudio')} />
    </div>
  );
}

function VideoEl({ src, poster, label }: { src: string; poster?: string; label: string }) {
  if (poster) return <video controls preload="metadata" src={src} poster={poster} aria-label={label} />;
  return <video controls preload="metadata" src={src} aria-label={label} />;
}

function VideoCard({ sessionId, part, roomId }: { sessionId: string; part: VideoPart; roomId?: string }) {
  const { t } = useI18n();
  const src = mediaDownloadSrc(sessionId, part.assetId, roomId);
  const poster = videoPosterSrc(sessionId, part.posterAssetId);
  return (
    <div className="media-part-card" data-kind="video" data-testid="media-part-video">
      <MediaFileName name={part.fileName} />
      <MediaDuration ms={part.durationMs} />
      <VideoEl src={src} poster={poster} label={t('media.composer.playVideo')} />
    </div>
  );
}

export function MediaPartPlayer({ sessionId, part, roomId }: MediaPartPlayerProps) {
  if (part.type === 'audio') return <AudioCard sessionId={sessionId} part={part} roomId={roomId} />;
  if (part.type === 'video') return <VideoCard sessionId={sessionId} part={part} roomId={roomId} />;
  return null;
}

function createdPreview(item: PendingMediaItem): string | undefined {
  if (item.previewUrl || !item.file) return undefined;
  return previewObjectUrl(item.file, item.kind);
}

function useOwnedPreview(item: PendingMediaItem): string | undefined {
  const [owned, setOwned] = useState<string | undefined>();
  useEffect(() => {
    const created = createdPreview(item);
    if (!created) return;
    setOwned(created);
    return () => URL.revokeObjectURL(created);
  }, [item.previewUrl, item.file, item.kind]);
  return item.previewUrl ?? owned;
}

function syncDialog(dialog: HTMLDialogElement | null, open: boolean) {
  if (!dialog) return;
  if (open) return showDialog(dialog);
  closeDialog(dialog);
}

function showDialog(dialog: HTMLDialogElement) {
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialog: HTMLDialogElement) {
  if (dialog.open) dialog.close();
}

function closeOnBackdrop(event: { target: EventTarget | null; currentTarget: EventTarget | null }, onClose: () => void) {
  if (event.target === event.currentTarget) onClose();
}

function LightboxClose({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="chat-image-lightbox__close" onClick={onClose}>
      {t('common.close')}
    </button>
  );
}

function ImageLightbox({ src, alt, open, onClose }: { src: string; alt: string; open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    syncDialog(ref.current, open);
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="chat-image-lightbox"
      aria-label={alt}
      onClose={onClose}
      onClick={(event) => closeOnBackdrop(event, onClose)}
    >
      <img src={src} alt={alt} />
      <LightboxClose onClose={onClose} />
    </dialog>
  );
}

function RemovePreviewButton({ id, label, onRemove }: { id: string; label: string; onRemove: (id: string) => void }) {
  return (
    <button type="button" className="media-preview-strip__remove" aria-label={label} onClick={() => onRemove(id)}>
      ×
    </button>
  );
}

function MediaSizeChip({ text }: { text: string }) {
  if (!text) return null;
  return <span className="media-preview-strip__size">{text}</span>;
}

function PendingImageThumb({
  item,
  onRemove,
  enlargeLabel,
  removeLabel
}: {
  item: PendingMediaItem;
  onRemove: (id: string) => void;
  enlargeLabel: string;
  removeLabel: string;
}) {
  const src = useOwnedPreview(item);
  const [open, setOpen] = useState(false);
  if (!src) return <NameChip item={item} onRemove={onRemove} removeLabel={removeLabel} />;
  return (
    <span className="media-preview-strip__item" data-kind="image">
      <button type="button" className="chat-image-thumb" aria-label={enlargeLabel} onClick={() => setOpen(true)}>
        <img src={src} alt={item.name} />
      </button>
      <ImageLightbox src={src} alt={item.name} open={open} onClose={() => setOpen(false)} />
      <RemovePreviewButton id={item.id} label={removeLabel} onRemove={onRemove} />
    </span>
  );
}

function NameChip({
  item,
  onRemove,
  removeLabel
}: {
  item: PendingMediaItem;
  onRemove: (id: string) => void;
  removeLabel: string;
}) {
  return (
    <span className="media-preview-strip__item" data-kind={item.kind}>
      <span className="media-preview-strip__badge">{item.name}</span>
      <RemovePreviewButton id={item.id} label={removeLabel} onRemove={onRemove} />
    </span>
  );
}

function PendingAudioChip({
  item,
  onRemove,
  removeLabel
}: {
  item: PendingMediaItem;
  onRemove: (id: string) => void;
  removeLabel: string;
}) {
  const { t } = useI18n();
  return (
    <span className="media-preview-strip__item" data-kind="audio">
      <span className="media-preview-strip__badge" aria-label={t('media.composer.playAudio')}>{item.name}</span>
      <MediaSizeChip text={sizeLabel(item.sizeBytes)} />
      <RemovePreviewButton id={item.id} label={removeLabel} onRemove={onRemove} />
    </span>
  );
}

function PendingVideoThumb({
  item,
  onRemove,
  removeLabel
}: {
  item: PendingMediaItem;
  onRemove: (id: string) => void;
  removeLabel: string;
}) {
  const src = useOwnedPreview(item);
  return (
    <span className="media-preview-strip__item" data-kind="video">
      <video className="media-preview-strip__video" muted preload="metadata" src={src} />
      <MediaSizeChip text={sizeLabel(item.sizeBytes)} />
      <RemovePreviewButton id={item.id} label={removeLabel} onRemove={onRemove} />
    </span>
  );
}

function pendingLabelKey(scope: LabelScope): 'media.composer.pendingPreview' | 'media.room.pendingPreview' {
  if (scope === 'room') return 'media.room.pendingPreview';
  return 'media.composer.pendingPreview';
}

function removeLabelKey(scope: LabelScope): 'media.composer.removePreview' | 'media.room.removePreview' {
  if (scope === 'room') return 'media.room.removePreview';
  return 'media.composer.removePreview';
}

function lightboxLabelKey(scope: LabelScope): 'media.composer.lightboxView' | 'media.room.lightboxView' {
  if (scope === 'room') return 'media.room.lightboxView';
  return 'media.composer.lightboxView';
}

function PreviewCell({
  item,
  onRemove,
  scope
}: {
  item: PendingMediaItem;
  onRemove: (id: string) => void;
  scope?: 'composer' | 'room';
}) {
  const { t } = useI18n();
  const removeLabel = t(removeLabelKey(scope));
  if (item.kind === 'image') {
    return <PendingImageThumb item={item} onRemove={onRemove} enlargeLabel={t(lightboxLabelKey(scope))} removeLabel={removeLabel} />;
  }
  if (item.kind === 'video') return <PendingVideoThumb item={item} onRemove={onRemove} removeLabel={removeLabel} />;
  return <PendingAudioChip item={item} onRemove={onRemove} removeLabel={removeLabel} />;
}

export function PendingMediaPreviewStrip({ items, onRemove, scope }: PendingMediaPreviewStripProps) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <div className="media-preview-strip" aria-label={t(pendingLabelKey(scope))} data-testid="pending-media-strip">
      {items.map((item) => <PreviewCell key={item.id} item={item} onRemove={onRemove} scope={scope} />)}
    </div>
  );
}

function OptimisticImage({ item }: { item: PendingMediaItem }) {
  const { t } = useI18n();
  if (!item.previewUrl) return null;
  return (
    <span className="media-preview-strip__item" data-kind="image" data-testid="optimistic-image">
      <img className="chat-image-thumb" src={item.previewUrl} alt={item.name || t('media.composer.lightboxView')} />
    </span>
  );
}

function MediaBadge({ item, kind }: { item: PendingMediaItem; kind: 'audio' | 'video' }) {
  const { t } = useI18n();
  const label = kind === 'audio' ? t('media.composer.playAudio') : t('media.composer.playVideo');
  return (
    <span className="media-preview-strip__badge" data-kind={kind} data-testid={`optimistic-${kind}`}>
      {label} {item.name}
    </span>
  );
}

function OptimisticCell({ item }: { item: PendingMediaItem }): ReactNode {
  if (item.kind === 'image') return <OptimisticImage item={item} />;
  if (item.kind === 'audio') return <MediaBadge item={item} kind="audio" />;
  if (item.kind === 'video') return <MediaBadge item={item} kind="video" />;
  return null;
}

export function OptimisticMediaStrip({ items }: OptimisticMediaStripProps) {
  const list = items ?? [];
  if (list.length === 0) return null;
  return (
    <div className="media-preview-strip media-preview-strip--optimistic" data-testid="optimistic-media">
      {list.map((item) => <OptimisticCell key={item.id} item={item} />)}
    </div>
  );
}
