'use client';

import { useRef, useState } from 'react';
import { api } from '@/lib/api';
import {
  isUploadCanceledError,
  xhrUploadAttachment,
  type UploadedAttachment
} from '@/lib/attachment-upload';
import { useI18n } from '@/lib/i18n';

type Input = { file?: File; url?: string };

export function useChatAttachments(options: {
  ensureSession(): Promise<string>;
  activeSession(): string | null;
  draftKey: string;
  add(id: string): void;
  report(status: { text: string; ok?: boolean; err?: boolean }): void;
}) {
  const { t } = useI18n();
  const [count, setCount] = useState(0);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const pending = useRef(0);
  const sessions = useRef(new Map<string, Promise<string>>());
  const abortsRef = useRef(new Set<AbortController>());

  function sessionForDraft() {
    const key = options.draftKey;
    const requests = sessions.current;
    const existing = requests.get(key);
    if (existing) return existing;
    const request = options.ensureSession().finally(() => requests.delete(key));
    requests.set(key, request);
    return request;
  }

  function recordAttachment(sid: string, attachment: UploadedAttachment) {
    assertStored(attachment);
    if (options.activeSession() !== sid) return;
    const notice = availabilityNotice(attachment);
    const name = attachment.fileName + ' · ' + attachment.id.slice(-8);
    setLabels((current) => ({ ...current, [attachment.id]: [name, notice].filter(Boolean).join(' · ') }));
    options.add(attachment.id);
    return notice;
  }

  async function uploadStreamFile(sid: string, file: File, signal: AbortSignal) {
    const { attachment } = await xhrUploadAttachment({
      sessionId: sid,
      file,
      signal,
      fallbackError: t('play.status.uploadFailed'),
      onProgress: (percent) => {
        options.report({ text: t('play.status.uploadingFile', { name: file.name, percent }) });
      }
    });
    return recordAttachment(sid, attachment);
  }

  async function uploadRemoteUrl(sid: string, url: string) {
    const { attachment } = (await api('/api/sessions/' + sid + '/attachments/fetch-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    })) as { attachment: UploadedAttachment };
    return recordAttachment(sid, attachment);
  }

  async function ingest(sid: string, input: Input, signal: AbortSignal) {
    if (input.file) return uploadStreamFile(sid, input.file, signal);
    return uploadRemoteUrl(sid, input.url ?? '');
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
    signal: AbortSignal,
    warnings: string[],
    errors: string[]
  ): Promise<boolean> {
    try {
      const warning = await ingest(sid, input, signal);
      if (warning) warnings.push(warning);
      return false;
    } catch (error) {
      return recordIngestFailure(error, errors);
    }
  }

  async function ingestBatch(
    sid: string,
    inputs: Input[],
    signal: AbortSignal,
    warnings: string[],
    errors: string[]
  ): Promise<boolean> {
    if (signal.aborted) return true;
    for (const input of inputs) {
      if (await ingestSingle(sid, input, signal, warnings, errors)) return true;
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
        canceled = await ingestBatch(sid, inputs, ctrl.signal, warnings, errors);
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

  return {
    labels,
    uploading: count > 0,
    isUploading: () => pending.current > 0,
    cancelUpload,
    files: (files: FileList | File[]) => upload(Array.from(files, (file) => ({ file }))),
    url: (url: string) => upload([{ url }])
  };
}
