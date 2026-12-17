'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, FormEvent, KeyboardEvent, MutableRefObject } from 'react';
import { COMPOSITION_ENTER_GUARD_MS, decideComposerEnter } from '@/lib/composer-enter';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';
import { LITE_IMAGE_ACCEPT } from '@/lib/lite/session-list';
import type { LiteModelCatalogState, LitePendingImage, LiteSubmitPayload } from '@/lib/lite/types';
import type { ModelRef } from '@/lib/model-providers';
import type { ApprovalItem } from '@/lib/types';
import { RealtimeVoiceDock, RealtimeVoiceTrigger } from '../RealtimeVoiceBar';
import { LiteApprovalCard } from './LiteApprovalCard';
import { LiteIcon } from './LiteIcons';
import { LiteModelPicker } from './LiteModelPicker';
import {
  applyLiteEnter,
  composerCanSubmit,
  composerPlaceholderKey,
  composerPrimaryKey,
  composerSendMode,
  errorAfterImageRemoval,
  imageProblemKey,
  ingestComposerFiles,
  liteComposerApprovals,
  liteEnterState,
  litePickerLocked,
  mergePendingImages,
  nextImageId,
  pastedImageFiles,
  remainingImageSlots,
  runLiteDecision,
  submitLiteDraft,
  withoutImage,
  type LiteCompositionFlags,
} from './lite-composer-state';

export interface LiteComposerProps {
  busy: boolean;
  modelState: LiteModelCatalogState;
  /** Force the picker closed. A Bot `modelOverride` also locks it. */
  modelLocked?: boolean;
  sessionMetadata?: Record<string, unknown>;
  approvals: readonly ApprovalItem[];
  onSubmit: (payload: LiteSubmitPayload) => void | Promise<void>;
  onStop: () => void;
  onSelectModel: (ref: ModelRef) => void;
  onDecide: (approvalId: string, decision: 'approve' | 'reject') => void | Promise<void>;
  sessionId?: string | null;
  onVoiceSessionCreated?: (sessionId: string) => void;
  onTranscriptPersisted?: (transcript: string) => void;
}

interface DraftIngestRefs {
  id: MutableRefObject<number>;
  images: MutableRefObject<LitePendingImage[]>;
  version: MutableRefObject<number>;
}

/**
 * Flat composer for /lite. `onSubmit` should paint the optimistic bubble synchronously;
 * this component then clears the draft. While `busy`, the same submit is a steer.
 */
export function LiteComposer(props: LiteComposerProps) {
  const draft = useLiteDraft(props.onSubmit);
  return (
    <section className="lite-composer-dock" data-busy={busyFlag(props.busy)}>
      <RealtimeVoiceDock
        sessionId={props.sessionId}
        onSessionCreated={props.onVoiceSessionCreated}
        onTranscriptPersisted={props.onTranscriptPersisted}
      >
        <div className="lite-composer-dock__inner">
          <LiteApprovalStack approvals={props.approvals} onDecide={props.onDecide} />
          <ComposerShell
            draft={draft}
            busy={props.busy}
            modelState={props.modelState}
            locked={litePickerLocked(props.modelLocked, props.sessionMetadata)}
            onSelectModel={props.onSelectModel}
            onStop={props.onStop}
          />
        </div>
      </RealtimeVoiceDock>
    </section>
  );
}

function LiteApprovalStack({
  approvals,
  onDecide,
}: {
  approvals: readonly ApprovalItem[];
  onDecide: (approvalId: string, decision: 'approve' | 'reject') => void | Promise<void>;
}) {
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [errorId, setErrorId] = useState<string | null>(null);
  const decide = (id: string, decision: 'approve' | 'reject') => {
    void runLiteDecision(id, decision, onDecide, setDecidingId, setErrorId);
  };
  return (
    <>
      {liteComposerApprovals(approvals).map((approval) => (
        <LiteApprovalCard
          key={approval.id}
          approval={approval}
          submitting={approval.id === decidingId}
          failed={approval.id === errorId}
          onDecide={decide}
        />
      ))}
    </>
  );
}

interface LiteDraft {
  text: string;
  setText: (value: string) => void;
  images: LitePendingImage[];
  imageError: MessageKey | null;
  submit: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onFiles: (files: readonly File[]) => void;
  removeImage: (id: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

function useLiteDraft(onSubmit: (payload: LiteSubmitPayload) => void | Promise<void>): LiteDraft {
  const [text, setText] = useState('');
  const [images, setImages] = useState<LitePendingImage[]>([]);
  const [imageError, setImageError] = useState<MessageKey | null>(null);
  const composition = useCompositionGuard();
  const idRef = useRef(0);
  const imagesRef = useRef<LitePendingImage[]>([]);
  const versionRef = useRef(0);
  useEffect(() => () => { versionRef.current += 1; }, []);
  const refs: DraftIngestRefs = { id: idRef, images: imagesRef, version: versionRef };
  const applyImages = (next: LitePendingImage[]) => {
    imagesRef.current = next;
    setImages(next);
  };
  const submit = () => submitComposerDraft({
    text,
    images: imagesRef.current,
    onSubmit,
    setText,
    applyImages,
    setImageError,
    versionRef,
  });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => onDraftKeyDown(event, composition.flags(), submit);
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    onDraftPaste(event, (files) => addIncoming(files, refs, applyImages, setImageError));
  };
  const onFiles = (files: readonly File[]) => addIncoming(files, refs, applyImages, setImageError);
  const removeImage = (id: string) => {
    applyImages(withoutImage(imagesRef.current, id));
    setImageError(errorAfterImageRemoval);
  };
  return {
    text,
    setText,
    images,
    imageError,
    submit,
    onKeyDown,
    onPaste,
    onFiles,
    removeImage,
    onCompositionStart: composition.onStart,
    onCompositionEnd: composition.onEnd,
  };
}

function submitComposerDraft(input: {
  text: string;
  images: readonly LitePendingImage[];
  onSubmit: (payload: LiteSubmitPayload) => void | Promise<void>;
  setText: (value: string) => void;
  applyImages: (value: LitePendingImage[]) => void;
  setImageError: (value: null) => void;
  versionRef: MutableRefObject<number>;
}): void {
  const payload = submitLiteDraft({
    text: input.text,
    images: input.images,
    onSubmit: input.onSubmit,
    setText: input.setText,
    setImages: input.applyImages,
    setImageError: input.setImageError,
  });
  if (payload) input.versionRef.current += 1;
}

function useCompositionGuard() {
  const activeRef = useRef(false);
  const endedRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => clearGuardTimer(timerRef), []);
  return {
    flags: () => compositionFlags(activeRef.current, endedRef.current),
    onStart: () => startComposition(activeRef, endedRef, timerRef),
    onEnd: () => endComposition(activeRef, endedRef, timerRef),
  };
}

function ComposerShell({
  draft,
  busy,
  modelState,
  locked,
  onSelectModel,
  onStop,
}: {
  draft: LiteDraft;
  busy: boolean;
  modelState: LiteModelCatalogState;
  locked: boolean;
  onSelectModel: (ref: ModelRef) => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  const placeholder = t(composerPlaceholderKey(busy));
  const sendLabel = t(composerPrimaryKey(busy));
  return (
    <form
      className="lite-composer"
      data-send-mode={composerSendMode(busy)}
      onSubmit={(event) => submitComposerForm(event, draft.submit)}
    >
      <AttachmentRow images={draft.images} removeLabel={t('lite.removeImage')} onRemove={draft.removeImage} />
      <textarea
        className="lite-composer__textarea"
        value={draft.text}
        placeholder={placeholder}
        rows={2}
        aria-label={placeholder}
        onChange={(event) => draft.setText(event.target.value)}
        onKeyDown={draft.onKeyDown}
        onPaste={draft.onPaste}
        onCompositionStart={draft.onCompositionStart}
        onCompositionEnd={draft.onCompositionEnd}
      />
      <ComposerFooter
        draft={draft}
        busy={busy}
        canSubmit={composerCanSubmit(draft.text, draft.images)}
        modelState={modelState}
        locked={locked}
        attachLabel={t('lite.attachImage')}
        sendLabel={sendLabel}
        stopLabel={t('lite.stop')}
        onSelectModel={onSelectModel}
        onStop={onStop}
      />
      <ImageError message={translateImageError(draft.imageError, t)} />
    </form>
  );
}

function ComposerFooter(props: {
  draft: LiteDraft;
  busy: boolean;
  canSubmit: boolean;
  modelState: LiteModelCatalogState;
  locked: boolean;
  attachLabel: string;
  sendLabel: string;
  stopLabel: string;
  onSelectModel: (ref: ModelRef) => void;
  onStop: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="lite-composer__footer">
      <div className="lite-composer__left">
        <AttachControl fileRef={fileRef} label={props.attachLabel} onFiles={props.draft.onFiles} />
        <RealtimeVoiceTrigger />
        <LiteModelPicker modelState={props.modelState} locked={props.locked} onSelect={props.onSelectModel} />
      </div>
      <div className="lite-composer__right">
        <StopButton busy={props.busy} label={props.stopLabel} onStop={props.onStop} />
        <SendButton canSubmit={props.canSubmit} label={props.sendLabel} />
      </div>
    </div>
  );
}

function AttachmentRow({
  images,
  removeLabel,
  onRemove,
}: {
  images: readonly LitePendingImage[];
  removeLabel: string;
  onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  if (images.length === 0) return null;
  return (
    <div className="lite-composer__attachments">
      {images.map((image) => (
        <AttachmentChip
          key={image.id}
          image={image}
          removeLabel={removeLabel}
          fallbackName={t('lite.imageAltFallback')}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

export function LiteAttachmentList({
  images,
  removeLabel,
  onRemove,
}: {
  images: readonly LitePendingImage[];
  removeLabel: string;
  onRemove: (id: string) => void;
}) {
  return <AttachmentRow images={images} removeLabel={removeLabel} onRemove={onRemove} />;
}

function AttachmentChip({
  image,
  removeLabel,
  fallbackName,
  onRemove,
}: {
  image: LitePendingImage;
  removeLabel: string;
  fallbackName: string;
  onRemove: (id: string) => void;
}) {
  const name = shownImageName(image.name, fallbackName);
  return (
    <span className="lite-attachment-chip">
      <img className="lite-attachment-chip__thumb" src={image.dataUrl} alt={name} />
      <span className="lite-attachment-chip__name">{name}</span>
      <button
        type="button"
        className="lite-attachment-chip__remove"
        aria-label={removeLabel}
        onClick={() => onRemove(image.id)}
      >
        <LiteIcon name="close" />
      </button>
    </span>
  );
}

function AttachControl({
  fileRef,
  label,
  onFiles,
}: {
  fileRef: MutableRefObject<HTMLInputElement | null>;
  label: string;
  onFiles: (files: readonly File[]) => void;
}) {
  return (
    <>
      <button
        type="button"
        className="lite-btn lite-btn--ghost lite-btn--icon"
        aria-label={label}
        onClick={() => fileRef.current?.click()}
      >
        <LiteIcon name="paperclip" />
      </button>
      <input
        ref={fileRef}
        className="lite-sr-only"
        type="file"
        accept={LITE_IMAGE_ACCEPT}
        multiple
        aria-label={label}
        onChange={(event) => takeFileInput(event, onFiles)}
      />
    </>
  );
}

function StopButton({ busy, label, onStop }: { busy: boolean; label: string; onStop: () => void }) {
  if (!busy) return null;
  return (
    <button type="button" className="lite-btn lite-btn--danger lite-btn--icon" aria-label={label} onClick={onStop}>
      <LiteIcon name="stop" />
    </button>
  );
}

function SendButton({ canSubmit, label }: { canSubmit: boolean; label: string }) {
  return (
    <button type="submit" className="lite-btn lite-btn--primary lite-btn--sm" aria-label={label} disabled={!canSubmit}>
      <LiteIcon name="send" />
      <span>{label}</span>
    </button>
  );
}

function ImageError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p className="lite-error-inline" role="alert">
      {message}
    </p>
  );
}

function shownImageName(name: string, fallback: string): string {
  if (name) return name;
  return fallback;
}

function busyFlag(busy: boolean): 'true' | 'false' {
  if (busy) return 'true';
  return 'false';
}

function submitComposerForm(event: FormEvent, submit: () => void): void {
  event.preventDefault();
  submit();
}

function onDraftKeyDown(
  event: KeyboardEvent<HTMLTextAreaElement>,
  flags: LiteCompositionFlags,
  submit: () => void,
): void {
  const decision = decideComposerEnter(liteEnterState(enterKey(event), event.nativeEvent.keyCode, flags));
  applyLiteEnter(decision, () => event.preventDefault(), submit);
}

function enterKey(event: KeyboardEvent<HTMLTextAreaElement>) {
  return {
    key: event.key,
    shiftKey: event.shiftKey,
    isComposing: event.nativeEvent.isComposing,
    keyCode: event.keyCode,
  };
}

function onDraftPaste(event: ClipboardEvent<HTMLTextAreaElement>, upload: (files: File[]) => void): void {
  const files = pastedImageFiles(event.clipboardData);
  if (files.length === 0) return;
  event.preventDefault();
  upload(files);
}

function takeFileInput(event: ChangeEvent<HTMLInputElement>, onFiles: (files: readonly File[]) => void): void {
  const files = copyFileList(event.target.files);
  event.target.value = '';
  onFiles(files);
}

function copyFileList(files: FileList | null): File[] {
  if (!files) return [];
  return Array.from(files);
}

function addIncoming(
  files: readonly File[],
  refs: DraftIngestRefs,
  applyImages: (next: LitePendingImage[]) => void,
  setImageError: (value: MessageKey | null) => void,
): void {
  if (files.length === 0) return;
  void ingestAndStore(files, refs, applyImages, setImageError);
}

async function ingestAndStore(
  files: readonly File[],
  refs: DraftIngestRefs,
  applyImages: (next: LitePendingImage[]) => void,
  setImageError: (value: MessageKey | null) => void,
): Promise<void> {
  const version = refs.version.current;
  const remaining = remainingImageSlots(refs.images.current.length);
  const batch = await ingestComposerFiles(files, remaining, readFileAsDataUrl, () => takeImageId(refs.id));
  if (refs.version.current !== version) return;
  const merged = mergePendingImages(refs.images.current, batch.images);
  applyImages(merged.images);
  setImageError(imageProblemKey({ ...batch, limitReached: batch.limitReached || merged.limitReached }));
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolveReadResult(reader.result, resolve, reject);
    reader.onerror = () => reject(readError(reader.error));
    reader.readAsDataURL(file);
  });
}

function resolveReadResult(
  result: string | ArrayBuffer | null,
  resolve: (value: string) => void,
  reject: (error: Error) => void,
): void {
  if (typeof result === 'string' && result.length > 0) {
    resolve(result);
    return;
  }
  reject(new Error('read-failed'));
}

function readError(error: DOMException | null): Error {
  if (error) return error;
  return new Error('read-failed');
}

function takeImageId(idRef: MutableRefObject<number>): string {
  idRef.current += 1;
  return nextImageId(idRef.current);
}

function translateImageError(key: MessageKey | null, t: (key: MessageKey) => string): string {
  if (!key) return '';
  return t(key);
}

function compositionFlags(active: boolean, ended: boolean): LiteCompositionFlags {
  return { compositionActive: active, compositionJustEnded: ended };
}

function startComposition(
  active: MutableRefObject<boolean>,
  ended: MutableRefObject<boolean>,
  timer: MutableRefObject<number | null>,
): void {
  active.current = true;
  ended.current = false;
  clearGuardTimer(timer);
}

function endComposition(
  active: MutableRefObject<boolean>,
  ended: MutableRefObject<boolean>,
  timer: MutableRefObject<number | null>,
): void {
  active.current = false;
  ended.current = true;
  clearGuardTimer(timer);
  timer.current = window.setTimeout(() => {
    ended.current = false;
    timer.current = null;
  }, COMPOSITION_ENTER_GUARD_MS);
}

function clearGuardTimer(timer: MutableRefObject<number | null>): void {
  if (timer.current == null) return;
  window.clearTimeout(timer.current);
  timer.current = null;
}
