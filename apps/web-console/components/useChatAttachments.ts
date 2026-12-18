'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import {
  isUploadCanceledError,
  xhrUploadAttachment,
  type UploadedAttachment
} from '@/lib/attachment-upload';
import { classifyFileMediaKind } from '@/lib/media-utils';
import { useI18n } from '@/lib/i18n';
import {
  previewObjectUrl,
  releaseObjectUrl,
  type PendingMediaItem,
  type PendingMediaKind
} from './MediaPartPlayer';

type Input = { file?: File; url?: string };

type StagedMedia = {
  localId: string;
  kind: string;
  name: string;
  sizeBytes?: number;
  previewUrl?: string;
  attachmentId?: string;
  imageAssetId?: string;
};

function isStripKind(kind: string): kind is PendingMediaKind {
  return kind === 'image' || kind === 'audio' || kind === 'video';
}

function fileNameOf(file: File | undefined, url: string | undefined, localId: string): string {
  if (file?.name) return file.name;
  if (url) return url;
  return localId;
}

function stagedFromInput(input: Input, localId: string): StagedMedia {
  const file = input.file;
  const kind = file ? classifyFileMediaKind(file) : 'other';
  return {
    localId,
    kind,
    name: fileNameOf(file, input.url, localId),
    sizeBytes: file?.size,
    previewUrl: previewObjectUrl(file, kind)
  };
}

function resolvedKind(item: StagedMedia, attachment: UploadedAttachment): string {
  if (isStripKind(attachment.kind)) return attachment.kind;
  return item.kind;
}

function boundItem(item: StagedMedia, localId: string, attachment: UploadedAttachment): StagedMedia {
  if (item.localId !== localId) return item;
  return {
    ...item,
    attachmentId: attachment.id,
    imageAssetId: attachment.imageAssetId,
    kind: resolvedKind(item, attachment),
    name: attachment.fileName || item.name
  };
}

function toPendingItem(item: StagedMedia): PendingMediaItem {
  return {
    id: item.localId,
    kind: stripKind(item.kind),
    name: item.name,
    sizeBytes: item.sizeBytes,
    previewUrl: item.previewUrl,
    attachmentId: item.attachmentId,
    imageAssetId: item.imageAssetId
  };
}

function stripKind(kind: string): PendingMediaKind {
  if (kind === 'audio') return 'audio';
  if (kind === 'video') return 'video';
  return 'image';
}

function fromPendingItem(item: PendingMediaItem): StagedMedia {
  return {
    localId: item.id,
    kind: item.kind,
    name: item.name,
    sizeBytes: item.sizeBytes,
    previewUrl: item.previewUrl,
    attachmentId: item.attachmentId,
    imageAssetId: item.imageAssetId
  };
}

function mediaPreviews(items: readonly StagedMedia[]): PendingMediaItem[] {
  return items.filter((item) => isStripKind(item.kind)).map(toPendingItem);
}

function addMediaIds(ids: Set<string>, item: StagedMedia) {
  if (!isStripKind(item.kind)) return;
  if (item.attachmentId) ids.add(item.attachmentId);
  if (item.imageAssetId) ids.add(item.imageAssetId);
}

function ownedPreviewUrl(item: StagedMedia | undefined): string | undefined {
  if (!item) return undefined;
  return item.previewUrl;
}

export function droppedUploadSettlement(
  dropped: ReadonlyMap<string, string | undefined>,
  localId: string,
): { accept: boolean; releaseUrl?: string } {
  if (dropped.has(localId)) return { accept: false, releaseUrl: dropped.get(localId) };
  return { accept: true };
}

export function useChatAttachments(options: {
  ensureSession(): Promise<string>;
  activeSession(): string | null;
  draftKey: string;
  add(id: string): void;
  remove?(id: string): void;
  addImage?(id: string): void;
  removeImage?(id: string): void;
  report(status: { text: string; ok?: boolean; err?: boolean }): void;
}) {
  const { t } = useI18n();
  const [count, setCount] = useState(0);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [previews, setPreviews] = useState<StagedMedia[]>([]);
  const previewsRef = useRef<StagedMedia[]>([]);
  const droppedRef = useRef(new Map<string, string | undefined>());
  const seq = useRef(0);
  const pending = useRef(0);
  const sessions = useRef(new Map<string, Promise<string>>());
  const abortsRef = useRef(new Set<AbortController>());

  useEffect(() => () => {
    for (const item of previewsRef.current) releaseObjectUrl(item.previewUrl);
  }, []);

  function nextLocalId(): string {
    seq.current += 1;
    return `pending-${seq.current}`;
  }

  function rememberPreviews(next: StagedMedia[]) {
    previewsRef.current = next;
    setPreviews(next);
  }

  function stageInput(input: Input): string {
    const localId = nextLocalId();
    rememberPreviews([...previewsRef.current, stagedFromInput(input, localId)]);
    return localId;
  }

  function bindUploaded(localId: string, attachment: UploadedAttachment) {
    rememberPreviews(previewsRef.current.map((item) => boundItem(item, localId, attachment)));
  }

  function rememberImage(attachment: UploadedAttachment) {
    const id = attachment.imageAssetId;
    if (!id || !options.addImage) return;
    options.addImage(id);
  }

  function sessionForDraft() {
    const key = options.draftKey;
    const requests = sessions.current;
    const existing = requests.get(key);
    if (existing) return existing;
    const request = options.ensureSession().finally(() => requests.delete(key));
    requests.set(key, request);
    return request;
  }

  function recordAttachment(sid: string, attachment: UploadedAttachment, localId: string) {
    const settlement = droppedUploadSettlement(droppedRef.current, localId);
    if (!settlement.accept) {
      releaseObjectUrl(settlement.releaseUrl);
      dropPreview(localId);
      return;
    }
    assertStored(attachment);
    if (options.activeSession() !== sid) return;
    const notice = availabilityNotice(attachment);
    const name = attachment.fileName + ' · ' + attachment.id.slice(-8);
    setLabels((current) => ({ ...current, [attachment.id]: [name, notice].filter(Boolean).join(' · ') }));
    options.add(attachment.id);
    rememberImage(attachment);
    bindUploaded(localId, attachment);
    return notice;
  }

  async function uploadStreamFile(sid: string, file: File, signal: AbortSignal, localId: string) {
    const { attachment } = await xhrUploadAttachment({
      sessionId: sid,
      file,
      signal,
      fallbackError: t('play.status.uploadFailed'),
      onProgress: (percent) => {
        options.report({ text: t('play.status.uploadingFile', { name: file.name, percent }) });
      }
    });
    return recordAttachment(sid, attachment, localId);
  }

  async function uploadRemoteUrl(sid: string, url: string, localId: string) {
    const { attachment } = (await api('/api/sessions/' + sid + '/attachments/fetch-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    })) as { attachment: UploadedAttachment };
    return recordAttachment(sid, attachment, localId);
  }

  async function ingest(sid: string, input: Input, signal: AbortSignal, localId: string) {
    if (input.file) return uploadStreamFile(sid, input.file, signal, localId);
    return uploadRemoteUrl(sid, input.url ?? '', localId);
  }

  function assertStored(attachment: UploadedAttachment) {
    const stored = attachment.localRelPath || attachment.imageAssetId;
    if (attachment.status === 'failed' || !stored) {
      throw new Error(attachment.statusReason ?? t('play.status.uploadFailed'));
    }
  }

  function availabilityNotice(attachment: UploadedAttachment) {
    if (attachment.status === 'degraded') return attachment.statusReason || t('play.status.originalOnly');
  }

  function recordIngestFailure(error: unknown, errors: string[]): boolean {
    if (isUploadCanceledError(error)) return true;
    errors.push(error instanceof Error ? error.message : String(error));
    return false;
  }

  async function ingestSingle(
    sid: string,
    input: Input,
    localId: string,
    signal: AbortSignal,
    warnings: string[],
    errors: string[]
  ): Promise<boolean> {
    try {
      const warning = await ingest(sid, input, signal, localId);
      if (warning) warnings.push(warning);
      return false;
    } catch (error) {
      return recordIngestFailure(error, errors);
    }
  }

  function localIdAt(localIds: string[], index: number): string {
    return localIds[index] ?? '';
  }

  async function ingestAt(
    sid: string,
    inputs: Input[],
    localIds: string[],
    index: number,
    signal: AbortSignal,
    warnings: string[],
    errors: string[]
  ): Promise<boolean> {
    const input = inputs[index];
    if (!input) return false;
    return ingestSingle(sid, input, localIdAt(localIds, index), signal, warnings, errors);
  }

  async function ingestBatch(
    sid: string,
    inputs: Input[],
    localIds: string[],
    signal: AbortSignal,
    warnings: string[],
    errors: string[]
  ): Promise<boolean> {
    if (signal.aborted) return true;
    for (let index = 0; index < inputs.length; index += 1) {
      if (await ingestAt(sid, inputs, localIds, index, signal, warnings, errors)) return true;
    }
    return false;
  }

  const queues = useRef(new Map<string, Promise<void>>());

  async function enqueue(sid: string, task: () => Promise<void>) {
    const previous = queues.current.get(sid) ?? Promise.resolve();
    const next = previous.then(task, task);
    queues.current.set(sid, next);
    try {
      await next;
    } finally {
      if (queues.current.get(sid) === next) queues.current.delete(sid);
    }
  }

  function finishReport(canceled: boolean, countAdded: number, warnings: string[], errors: string[]) {
    if (canceled) {
      options.report({ text: t('play.status.uploadCanceled') });
      return false;
    }
    const message =
      [...errors, ...warnings].join(' · ') || t('play.status.addedFiles', { count: countAdded });
    options.report({ text: message, err: errors.length > 0, ok: errors.length === 0 });
    return errors.length === 0;
  }

  async function upload(inputs: Input[]) {
    const localIds = inputs.map(stageInput);
    options.report({ text: t('play.status.uploadingFiles') });
    const errors: string[] = [];
    const warnings: string[] = [];
    const ctrl = new AbortController();
    abortsRef.current.add(ctrl);
    let canceled = false;
    pending.current++;
    setCount((n) => n + 1);
    try {
      const sid = await sessionForDraft();
      await enqueue(sid, async () => {
        canceled = await ingestBatch(sid, inputs, localIds, ctrl.signal, warnings, errors);
      });
      if (options.activeSession() !== sid) return;
      return finishReport(canceled, inputs.length, warnings, errors);
    } catch (error) {
      options.report({ text: String(error), err: true });
    } finally {
      abortsRef.current.delete(ctrl);
      pending.current--;
      setCount((n) => n - 1);
    }
  }

  function cancelUpload() {
    for (const ctrl of abortsRef.current) ctrl.abort();
  }

  function forgetAttachment(item: StagedMedia) {
    if (!item.attachmentId || !options.remove) return;
    options.remove(item.attachmentId);
  }

  function forgetImage(item: StagedMedia) {
    if (!item.imageAssetId || !options.removeImage) return;
    options.removeImage(item.imageAssetId);
  }

  function forgetIds(item: StagedMedia | undefined) {
    if (!item) return;
    forgetAttachment(item);
    forgetImage(item);
  }

  function dropPreview(id: string) {
    const next = previewsRef.current.filter((entry) => entry.localId !== id && entry.attachmentId !== id);
    rememberPreviews(next);
  }

  function removePreview(id: string) {
    const item = previewsRef.current.find((entry) => entry.localId === id || entry.attachmentId === id);
    if (item) droppedRef.current.set(item.localId, item.previewUrl);
    releaseObjectUrl(ownedPreviewUrl(item));
    dropPreview(id);
    forgetIds(item);
  }

  function takeMediaPreviews(): PendingMediaItem[] {
    const taken = previewsRef.current.filter((entry) => isStripKind(entry.kind));
    const stay = previewsRef.current.filter((entry) => !isStripKind(entry.kind));
    rememberPreviews(stay);
    return taken.map(toPendingItem);
  }

  function restorePreviews(items: readonly PendingMediaItem[]) {
    rememberPreviews([...previewsRef.current, ...items.map(fromPendingItem)]);
  }

  function releasePreviews() {
    for (const item of previewsRef.current) releaseObjectUrl(item.previewUrl);
    rememberPreviews([]);
  }

  function mediaAttachmentIds(): Set<string> {
    const ids = new Set<string>();
    for (const item of previewsRef.current) addMediaIds(ids, item);
    return ids;
  }

  return {
    labels,
    previews: mediaPreviews(previews),
    mediaAttachmentIds,
    removePreview,
    takeMediaPreviews,
    restorePreviews,
    releasePreviews,
    uploading: count > 0,
    isUploading: () => pending.current > 0,
    cancelUpload,
    files: (files: FileList | File[]) => upload(Array.from(files, (file) => ({ file }))),
    url: (url: string) => upload([{ url }])
  };
}
