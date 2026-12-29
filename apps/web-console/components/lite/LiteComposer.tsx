'use client';

import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, FormEvent, KeyboardEvent, MutableRefObject, ReactNode } from 'react';
import { COMPOSITION_ENTER_GUARD_MS, decideComposerEnter } from '@/lib/composer-enter';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';
import {
  formatLiteSubmitWithTextFiles,
  ingestLiteTextFiles,
  isLiteTextLogFile,
  LITE_TEXT_FILE_ACCEPT,
  mergePendingTextFiles,
  pastedLiteFiles,
  remainingTextFileSlots,
  splitLiteIncomingFiles,
  withoutTextFile,
  type LitePendingTextFile,
} from '@/lib/lite-media-draft';
import { MEDIA_FILE_ACCEPT } from '@/lib/media-utils';
import type { LiteModelCatalogState, LitePendingImage, LiteSubmitPayload } from '@/lib/lite/types';
import type { ModelRef } from '@/lib/model-providers';
import type { ApprovalItem } from '@/lib/types';
import type { RealtimeVoiceController } from '@/lib/use-realtime-voice';
import { PendingMediaPreviewStrip } from '../MediaPartPlayer';
import { RealtimeVoiceBar, RealtimeVoiceDock, RealtimeVoiceTrigger, useRealtimeVoiceContext } from '../RealtimeVoiceBar';
import { VoiceNoteButton } from '../VoiceNoteButton';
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
  liteComposerApprovals,
  liteEnterState,
  litePickerLocked,
  mergePendingImages,
  nextImageId,
  remainingImageSlots,
  runLiteDecision,
  submitLiteDraft,
  withoutImage,
  type LiteCompositionFlags,
} from './lite-composer-state';
import {
  applyRestoredDraft,
  dropLiteFiles,
  pastedMediaFiles,
  releaseLitePreview,
  showLiteDrag,
  stageComposerFiles,
  toPendingItems,
  type LiteDraftToken,
} from './lite-media-draft';
import {
  readLiteDraft,
  releaseUnstashedLiteDrafts,
  shouldAdoptLiteDraft,
  writeLiteDraft,
  type LiteDraftStore,
} from './lite-unsent-drafts';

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
  useExternalVoiceContext?: boolean;
  onVoiceSessionCreated?: (sessionId: string) => void;
  onTranscriptPersisted?: (transcript: string) => void;
  restoreDraft?: LiteDraftToken | null;
  /** Restores `restoreDraft` only when this matches `restoreDraft.targetKey`. */
  activeTargetKey?: string;
  /** Conversation key for per-bot/per-session unsent draft persistence. */
  draftKey?: string;
  draftStore?: LiteDraftStore;
}

interface DraftIngestRefs {
  id: MutableRefObject<number>;
  images: MutableRefObject<LitePendingImage[]>;
  textFiles: MutableRefObject<LitePendingTextFile[]>;
  version: MutableRefObject<number>;
}

/**
 * Flat composer for /lite. `onSubmit` should paint the optimistic bubble synchronously;
 * this component then clears the draft. While `busy`, the same submit is a steer.
 */
export function LiteComposer(props: LiteComposerProps) {
  const draft = useLiteDraft(props.onSubmit, props.restoreDraft, props.activeTargetKey, props.draftKey, props.draftStore);
  return (
    <section className="lite-composer-dock" data-busy={busyFlag(props.busy)}>
      <LiteVoiceHost
        useExternalVoiceContext={props.useExternalVoiceContext}
        sessionId={props.sessionId}
        onVoiceSessionCreated={props.onVoiceSessionCreated}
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
      </LiteVoiceHost>
    </section>
  );
}

function isForeignVoiceSession(voice: RealtimeVoiceController, sessionId?: string | null): boolean {
  if (!voice.active || !voice.activeSessionId) return false;
  return voice.activeSessionId !== (sessionId ?? '').trim();
}

function LiteComposerVoiceBar({ sessionId }: { sessionId?: string | null }) {
  const voice = useRealtimeVoiceContext();
  if (isForeignVoiceSession(voice, sessionId)) return null;
  return <RealtimeVoiceBar voice={voice} />;
}

function LiteVoiceHost(props: {
  useExternalVoiceContext?: boolean;
  sessionId?: string | null;
  onVoiceSessionCreated?: (sessionId: string) => void;
  onTranscriptPersisted?: (transcript: string) => void;
  children: ReactNode;
}) {
  if (props.useExternalVoiceContext) {
    return (
      <>
        <LiteComposerVoiceBar sessionId={props.sessionId} />
        {props.children}
      </>
    );
  }
  return (
    <RealtimeVoiceDock
      sessionId={props.sessionId}
      hangupOnSessionChange={false}
      onSessionCreated={props.onVoiceSessionCreated}
      onTranscriptPersisted={props.onTranscriptPersisted}
    >
      {props.children}
    </RealtimeVoiceDock>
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
  textFiles: LitePendingTextFile[];
  imageError: MessageKey | null;
  dragOver: boolean;
  setDragOver: (active: boolean) => void;
  previewItems: ReturnType<typeof toPendingItems>;
  submit: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onFiles: (files: readonly File[]) => void;
  removeImage: (id: string) => void;
  removeTextFile: (id: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
}

function useLiteDraft(
  onSubmit: (payload: LiteSubmitPayload) => void | Promise<void>,
  restoreDraft: LiteDraftToken | null | undefined,
  activeTargetKey = '',
  draftKey = '',
  draftStore?: LiteDraftStore,
): LiteDraft {
  const [initial] = useState(() => readLiteDraft(draftStore, draftKey));
  const [text, setText] = useState(initial.text);
  const [images, setImages] = useState<LitePendingImage[]>(initial.images);
  const [textFiles, setTextFiles] = useState<LitePendingTextFile[]>(initial.textFiles);
  const [imageError, setImageError] = useState<MessageKey | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const composition = useCompositionGuard();
  const idRef = useRef(0);
  const textRef = useRef(initial.text);
  const imagesRef = useRef<LitePendingImage[]>(initial.images);
  const textFilesRef = useRef<LitePendingTextFile[]>(initial.textFiles);
  const versionRef = useRef(0);
  const seenRestore = useRef(0);
  const draftKeyRef = useRef(draftKey);
  const draftStoreRef = useRef(draftStore);
  draftStoreRef.current = draftStore;
  const syncDraft = () => writeLiteDraft(draftStoreRef.current, draftKeyRef.current, {
    text: textRef.current,
    images: imagesRef.current,
    textFiles: textFilesRef.current,
  });
  const applyText = (next: string) => {
    textRef.current = next;
    setText(next);
    syncDraft();
  };
  const applyImages = (next: LitePendingImage[]) => {
    imagesRef.current = next;
    setImages(next);
    syncDraft();
  };
  const applyTextFiles = (next: LitePendingTextFile[]) => {
    textFilesRef.current = next;
    setTextFiles(next);
    syncDraft();
  };
  useEffect(() => {
    syncDraftOnKeyChange({
      prevKey: draftKeyRef.current,
      nextKey: draftKey,
      store: draftStoreRef.current,
      textRef,
      imagesRef,
      textFilesRef,
      versionRef,
      setText,
      setImages,
      setTextFiles,
      setImageError,
    });
    draftKeyRef.current = draftKey;
  }, [draftKey]);
  useEffect(() => () => {
    versionRef.current += 1;
    releaseUnstashedLiteDrafts(imagesRef.current, draftStoreRef.current);
  }, []);
  useEffect(() => {
    applyRestoredDraft(restoreDraft, activeTargetKey, seenRestore, applyText, applyImages, versionRef);
  }, [restoreDraft, activeTargetKey]);
  const refs: DraftIngestRefs = { id: idRef, images: imagesRef, textFiles: textFilesRef, version: versionRef };
  const submit = () => submitComposerDraft({
    text: textRef.current,
    images: imagesRef.current,
    textFiles: textFilesRef.current,
    onSubmit,
    setText: applyText,
    applyImages,
    applyTextFiles,
    setImageError,
    versionRef,
  });
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => onDraftKeyDown(event, composition.flags(), submit);
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    onDraftPaste(event, (files) => addIncoming(files, refs, applyImages, applyTextFiles, setImageError));
  };
  const onFiles = (files: readonly File[]) => addIncoming(files, refs, applyImages, applyTextFiles, setImageError);
  const removeImage = (id: string) => {
    releaseLitePreview(imagesRef.current, id);
    applyImages(withoutImage(imagesRef.current, id));
    setImageError(errorAfterImageRemoval);
  };
  const removeTextFile = (id: string) => {
    applyTextFiles(withoutTextFile(textFilesRef.current, id));
    setImageError(errorAfterImageRemoval);
  };
  return {
    text,
    setText: applyText,
    images,
    textFiles,
    imageError,
    dragOver,
    setDragOver,
    previewItems: toPendingItems(images),
    submit,
    onKeyDown,
    onPaste,
    onFiles,
    removeImage,
    removeTextFile,
    onCompositionStart: composition.onStart,
    onCompositionEnd: composition.onEnd,
  };
}

function syncDraftOnKeyChange(input: {
  prevKey: string;
  nextKey: string;
  store: LiteDraftStore | undefined;
  textRef: MutableRefObject<string>;
  imagesRef: MutableRefObject<LitePendingImage[]>;
  textFilesRef: MutableRefObject<LitePendingTextFile[]>;
  versionRef: MutableRefObject<number>;
  setText: (value: string) => void;
  setImages: (value: LitePendingImage[]) => void;
  setTextFiles: (value: LitePendingTextFile[]) => void;
  setImageError: (value: MessageKey | null) => void;
}): void {
  if (input.prevKey === input.nextKey) return;
  if (shouldAdoptLiteDraft(input.prevKey, input.nextKey)) {
    writeLiteDraft(input.store, input.nextKey, {
      text: input.textRef.current,
      images: input.imagesRef.current,
      textFiles: input.textFilesRef.current,
    });
    return;
  }
  const restored = readLiteDraft(input.store, input.nextKey);
  input.versionRef.current += 1;
  input.textRef.current = restored.text;
  input.imagesRef.current = restored.images;
  input.textFilesRef.current = restored.textFiles;
  input.setText(restored.text);
  input.setImages(restored.images);
  input.setTextFiles(restored.textFiles);
  input.setImageError(null);
}

function submitComposerDraft(input: {
  text: string;
  images: readonly LitePendingImage[];
  textFiles: readonly LitePendingTextFile[];
  onSubmit: (payload: LiteSubmitPayload) => void | Promise<void>;
  setText: (value: string) => void;
  applyImages: (value: LitePendingImage[]) => void;
  applyTextFiles: (value: LitePendingTextFile[]) => void;
  setImageError: (value: null) => void;
  versionRef: MutableRefObject<number>;
}): void {
  const mergedText = formatLiteSubmitWithTextFiles(input.text, input.textFiles);
  const payload = submitLiteDraft({
    text: mergedText,
    images: input.images,
    onSubmit: input.onSubmit,
    setText: input.setText,
    setImages: input.applyImages,
    setImageError: input.setImageError,
  });
  if (!payload) return;
  input.applyTextFiles([]);
  input.versionRef.current += 1;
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
      data-testid="lite-composer-drop"
      onDragOver={(event) => showLiteDrag(event, draft.setDragOver)}
      onDragLeave={() => draft.setDragOver(false)}
      onDrop={(event) => dropLiteFiles(event, draft.onFiles, draft.setDragOver)}
      onSubmit={(event) => submitComposerForm(event, draft.submit)}
    >
      <LiteDropHint active={draft.dragOver} />
      <PendingMediaPreviewStrip items={draft.previewItems} onRemove={draft.removeImage} />
      <TextFileAttachmentRow
        files={draft.textFiles}
        fallbackName={t('play.attachment')}
        removeLabel={t('lite.removeImage')}
        onRemove={draft.removeTextFile}
      />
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
        canSubmit={liteDraftCanSubmit(draft.text, draft.images, draft.textFiles)}
        modelState={modelState}
        locked={locked}
        attachLabel={t('lite.attachImage')}
        attachTextLabel={t('play.attach')}
        uploadLabel={t('media.composer.uploadMedia')}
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
  attachTextLabel: string;
  uploadLabel: string;
  sendLabel: string;
  stopLabel: string;
  onSelectModel: (ref: ModelRef) => void;
  onStop: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const textFileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="lite-composer__footer">
      <div className="lite-composer__left">
        <AttachControl fileRef={fileRef} label={props.attachLabel} title={props.uploadLabel} onFiles={props.draft.onFiles} />
        <TextFileAttachControl fileRef={textFileRef} label={props.attachTextLabel} onFiles={props.draft.onFiles} />
        <LiteVoiceNoteButton busy={props.busy} onFiles={props.draft.onFiles} />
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

function LiteVoiceNoteButton({ busy, onFiles }: { busy: boolean; onFiles: (files: readonly File[]) => void }) {
  const voice = useRealtimeVoiceContext();
  return <VoiceNoteButton disabled={busy || voice.active} onRecorded={(file) => onFiles([file])} />;
}

function TextFileAttachmentRow({
  files,
  fallbackName,
  removeLabel,
  onRemove,
}: {
  files: readonly LitePendingTextFile[];
  fallbackName: string;
  removeLabel: string;
  onRemove: (id: string) => void;
}) {
  if (files.length === 0) return null;
  return (
    <div className="lite-composer__attachments" data-testid="lite-text-file-attachments">
      {files.map((file) => (
        <TextFileAttachmentChip
          key={file.id}
          file={file}
          fallbackName={fallbackName}
          removeLabel={removeLabel}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

function TextFileAttachmentChip({
  file,
  fallbackName,
  removeLabel,
  onRemove,
}: {
  file: LitePendingTextFile;
  fallbackName: string;
  removeLabel: string;
  onRemove: (id: string) => void;
}) {
  const name = shownImageName(file.name, fallbackName);
  return (
    <span className="lite-attachment-chip" data-testid="lite-text-file-chip" data-file-name={name}>
      <LiteIcon name="terminal" size={14} />
      <span className="lite-attachment-chip__name">{name}</span>
      <button
        type="button"
        className="lite-attachment-chip__remove"
        aria-label={removeLabel}
        onClick={() => onRemove(file.id)}
      >
        <LiteIcon name="close" />
      </button>
    </span>
  );
}

function LiteDropHint({ active }: { active: boolean }) {
  const { t } = useI18n();
  if (!active) return null;
  return <p className="lite-drop-hint" data-testid="lite-drop-hint">{t('media.composer.dropRelease')}</p>;
}

function AttachControl({
  fileRef,
  label,
  title,
  onFiles,
}: {
  fileRef: MutableRefObject<HTMLInputElement | null>;
  label: string;
  title: string;
  onFiles: (files: readonly File[]) => void;
}) {
  return (
    <>
      <button
        type="button"
        className="lite-btn lite-btn--ghost lite-btn--icon"
        aria-label={label}
        title={title}
        onClick={() => fileRef.current?.click()}
      >
        <LiteIcon name="paperclip" />
      </button>
      <input
        ref={fileRef}
        className="lite-sr-only"
        type="file"
        accept={MEDIA_FILE_ACCEPT}
        multiple
        data-testid="lite-media-file"
        aria-label={label}
        onChange={(event) => takeFileInput(event, onFiles)}
      />
    </>
  );
}

function TextFileAttachControl({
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
        data-testid="lite-attach-text-file"
        aria-label={label}
        title={label}
        onClick={() => fileRef.current?.click()}
      >
        <LiteIcon name="terminal" />
      </button>
      <input
        ref={fileRef}
        className="lite-sr-only"
        type="file"
        accept={LITE_TEXT_FILE_ACCEPT}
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

function liteDraftCanSubmit(
  text: string,
  images: readonly LitePendingImage[],
  textFiles: readonly LitePendingTextFile[],
): boolean {
  if (textFiles.length > 0) return true;
  return composerCanSubmit(text, images);
}

function collectPastedFiles(clipboard: DataTransfer | null): File[] {
  const media = pastedMediaFiles(clipboard);
  const textLogs = pastedLiteFiles(clipboard).filter(isLiteTextLogFile);
  if (textLogs.length === 0) return media;
  if (media.length === 0) return textLogs;
  return [...media, ...textLogs];
}

function onDraftPaste(event: ClipboardEvent<HTMLTextAreaElement>, upload: (files: File[]) => void): void {
  const files = collectPastedFiles(event.clipboardData);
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
  applyTextFiles: (next: LitePendingTextFile[]) => void,
  setImageError: (value: MessageKey | null) => void,
): void {
  if (files.length === 0) return;
  void ingestSplitFiles(files, refs, applyImages, applyTextFiles, setImageError);
}

async function ingestSplitFiles(
  files: readonly File[],
  refs: DraftIngestRefs,
  applyImages: (next: LitePendingImage[]) => void,
  applyTextFiles: (next: LitePendingTextFile[]) => void,
  setImageError: (value: MessageKey | null) => void,
): Promise<void> {
  const version = refs.version.current;
  const { images, textFiles } = splitLiteIncomingFiles(files);
  const mediaErr = stageMediaFiles(images, refs, applyImages);
  const textErr = await maybeIngestTextFiles(textFiles, version, refs, applyTextFiles);
  if (refs.version.current !== version) return;
  setImageError(mediaErr ?? textErr);
}

function stageMediaFiles(
  files: readonly File[],
  refs: DraftIngestRefs,
  applyImages: (next: LitePendingImage[]) => void,
): MessageKey | null {
  if (files.length === 0) return null;
  const batch = stageComposerFiles(files, remainingImageSlots(refs.images.current.length), () => takeImageId(refs.id));
  const merged = mergePendingImages(refs.images.current, batch.images);
  applyImages(merged.images);
  return imageProblemKey(stagedFlags(batch, merged.limitReached));
}

async function maybeIngestTextFiles(
  files: readonly File[],
  version: number,
  refs: DraftIngestRefs,
  applyTextFiles: (next: LitePendingTextFile[]) => void,
): Promise<MessageKey | null> {
  if (files.length === 0) return null;
  const remaining = remainingTextFileSlots(refs.textFiles.current.length);
  const batch = await ingestLiteTextFiles(files, remaining, readFileAsText, () => takeTextFileId(refs.id));
  if (refs.version.current !== version) return null;
  const merged = mergePendingTextFiles(refs.textFiles.current, batch.files);
  applyTextFiles(merged.files);
  return imageProblemKey({ ...batch, limitReached: batch.limitReached || merged.limitReached });
}

function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolveTextResult(reader.result, resolve, reject);
    reader.onerror = () => reject(fileReadError(reader.error));
    reader.readAsText(file);
  });
}

function fileReadError(error: DOMException | null): Error {
  if (error) return error;
  return new Error('read-failed');
}

function resolveTextResult(
  result: string | ArrayBuffer | null,
  resolve: (value: string) => void,
  reject: (error: Error) => void,
): void {
  if (typeof result === 'string') {
    resolve(result);
    return;
  }
  reject(new Error('read-failed'));
}

function takeTextFileId(idRef: MutableRefObject<number>): string {
  idRef.current += 1;
  return `lite-txt-${idRef.current}`;
}

function stagedFlags(batch: { unsupportedType: boolean; tooLarge: boolean; limitReached: boolean; readFailed: boolean }, limitReached: boolean) {
  return { ...batch, limitReached: batch.limitReached || limitReached };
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
