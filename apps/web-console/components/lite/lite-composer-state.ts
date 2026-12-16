import { approvalShownLines } from '../../lib/approval-feed.ts';
import { approvalPreview } from '../../lib/approval-preview.ts';
import { isPendingApproval } from '../../lib/approvals.ts';
import { composerModelLocked, parseBotModelOverride } from '../../lib/bot-model.ts';
import {
  decideComposerEnter,
  IME_COMPOSITION_KEY_CODE,
  type ComposerEnterDecision,
  type ComposerEnterState,
} from '../../lib/composer-enter.ts';
import { pastedComposerFiles, type PastedDataLike } from '../../lib/composer-paste.ts';
import type { MessageKey } from '../../lib/i18n/messages/types.ts';
import { formatToolJsonPreview } from '../../lib/lite/message-parts.ts';
import {
  fileDataUrlToBase64,
  isAllowedLiteImageMime,
  isLiteImageBase64WithinLimit,
  isLiteImageWithinBytes,
  LITE_MAX_IMAGES_PER_MESSAGE,
  normalizeLiteImageMime,
  type LiteAllowedImageMime,
} from '../../lib/lite/session-list.ts';
import type { LitePendingImage, LiteSubmitPayload } from '../../lib/lite/types.ts';
import { encodeModelValue, isEnvFallbackOption, type ModelPickerOption, type ModelRef } from '../../lib/model-providers.ts';
import type { ApprovalItem } from '../../lib/types.ts';

export interface LiteEnterKey {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
}

export interface LiteCompositionFlags {
  compositionActive: boolean;
  compositionJustEnded: boolean;
}

export interface LiteImageSource {
  name: string;
  type: string;
  size: number;
}

export interface LiteApprovalFace {
  id: string;
  toolName: string;
  reason: string;
  argsText: string;
}

export type LiteImageRejection = 'unsupported-type' | 'too-large' | 'limit-reached';

export type LitePendingImageResult = LitePendingImage | 'unsupported-type' | 'too-large';

export type LiteIngestDraft = LitePendingImage | LiteImageRejection | 'read-failed';

export interface LiteIngestFlags {
  unsupportedType?: boolean;
  tooLarge?: boolean;
  limitReached?: boolean;
  readFailed?: boolean;
}

export interface LiteIngestBatch {
  images: LitePendingImage[];
  unsupportedType: boolean;
  tooLarge: boolean;
  limitReached: boolean;
  readFailed: boolean;
}

export interface LiteImageMergeResult {
  images: LitePendingImage[];
  limitReached: boolean;
}

/** Enter sends; Shift+Enter and IME confirmation do not. */
export function liteEnterState(key: LiteEnterKey, nativeKeyCode: number, flags: LiteCompositionFlags): ComposerEnterState {
  return {
    key: key.key,
    shiftKey: key.shiftKey,
    isComposing: key.isComposing,
    keyCode: imeKeyCode(key.keyCode, nativeKeyCode),
    compositionActive: flags.compositionActive,
    compositionJustEnded: flags.compositionJustEnded,
  };
}

export function applyLiteEnter(decision: ComposerEnterDecision, preventDefault: () => void, submit: () => void): void {
  if (decision.preventDefault) preventDefault();
  if (decision.send) submit();
}

export function composerEnterShouldSend(state: ComposerEnterState, payload: LiteSubmitPayload | null): boolean {
  if (!payload) return false;
  return decideComposerEnter(state).send;
}

/** Blank drafts do not send. Text is trimmed; images can send alone. */
export function composerPayload(text: string, images: readonly LitePendingImage[]): LiteSubmitPayload | null {
  const trimmed = text.trim();
  if (!hasComposerContent(trimmed, images)) return null;
  return { text: trimmed, images: [...images] };
}

export function composerCanSubmit(text: string, images: readonly LitePendingImage[]): boolean {
  return composerPayload(text, images) !== null;
}

/** Notify the parent first so it can paint the optimistic bubble, then clear the draft. */
export function submitLiteDraft(input: {
  text: string;
  images: readonly LitePendingImage[];
  onSubmit: (payload: LiteSubmitPayload) => void;
  setText: (value: string) => void;
  setImages: (value: LitePendingImage[]) => void;
  setImageError: (value: null) => void;
}): LiteSubmitPayload | null {
  const payload = composerPayload(input.text, input.images);
  if (!payload) return null;
  input.onSubmit(payload);
  clearLiteDraft(input);
  return payload;
}

export function composerSendMode(busy: boolean): 'steer' | 'send' {
  if (busy) return 'steer';
  return 'send';
}

export function composerPlaceholderKey(busy: boolean): MessageKey {
  if (busy) return 'lite.composerSteerPlaceholder';
  return 'lite.composerPlaceholder';
}

export function composerPrimaryKey(busy: boolean): MessageKey {
  if (busy) return 'lite.steer';
  return 'lite.send';
}

export function imageWithinLimit(sizeBytes: number): boolean {
  return isLiteImageWithinBytes(sizeBytes);
}

export function imageFileName(name: string): string {
  return name.trim();
}

export function imageFileMime(type: string): LiteAllowedImageMime | null {
  return normalizeLiteImageMime(type);
}

export function classifyComposerImage(
  file: LiteImageSource,
  remainingSlots: number,
): LiteImageRejection | null {
  if (!imageFileMime(file.type)) return 'unsupported-type';
  if (!imageWithinLimit(file.size)) return 'too-large';
  if (remainingSlots <= 0) return 'limit-reached';
  return null;
}

export function pendingImageFromDataUrl(input: {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes: number;
}): LitePendingImageResult {
  const mimeType = imageFileMime(input.mimeType);
  if (!mimeType) return 'unsupported-type';
  const dataBase64 = fileDataUrlToBase64(input.dataUrl);
  if (!imageWithinLimit(input.sizeBytes) || !isLiteImageBase64WithinLimit(dataBase64)) return 'too-large';
  return {
    id: input.id,
    name: imageFileName(input.name),
    mimeType,
    dataUrl: input.dataUrl,
    dataBase64,
    sizeBytes: input.sizeBytes,
  };
}

const IMAGE_PROBLEM_ORDER: ReadonlyArray<readonly [keyof LiteIngestFlags, MessageKey]> = [
  ['unsupportedType', 'lite.imageUnsupportedType'],
  ['tooLarge', 'lite.imageTooLarge'],
  ['limitReached', 'lite.imageLimitReached'],
  ['readFailed', 'lite.imageUploadFailed'],
];

export function imageProblemKey(flags: LiteIngestFlags): MessageKey | null {
  const match = IMAGE_PROBLEM_ORDER.find(([flag]) => Boolean(flags[flag]));
  return match ? match[1] : null;
}

export function acceptedImageFiles<T extends LiteImageSource>(files: readonly T[]): T[] {
  return files.filter(isComposerImage);
}

export function pastedImageFiles(data: PastedDataLike | null | undefined): File[] {
  return pastedComposerFiles(data).filter(isImageCandidate);
}

export function remainingImageSlots(currentCount: number): number {
  return Math.max(0, LITE_MAX_IMAGES_PER_MESSAGE - currentCount);
}

export function mergePendingImages(
  current: readonly LitePendingImage[],
  added: readonly LitePendingImage[],
): LiteImageMergeResult {
  const combined = [...current, ...added];
  if (combined.length <= LITE_MAX_IMAGES_PER_MESSAGE) {
    return { images: combined, limitReached: false };
  }
  return {
    images: combined.slice(0, LITE_MAX_IMAGES_PER_MESSAGE),
    limitReached: true,
  };
}

export function appendImages(current: readonly LitePendingImage[], added: readonly LitePendingImage[]): LitePendingImage[] {
  return mergePendingImages(current, added).images;
}

export function errorAfterImageRemoval(currentError: MessageKey | null): MessageKey | null {
  if (currentError === 'lite.imageLimitReached') return null;
  return currentError;
}

export async function ingestComposerFiles<T extends LiteImageSource>(
  files: readonly T[],
  initialSlots: number,
  readDataUrl: (file: T) => Promise<string>,
  nextId: () => string,
): Promise<LiteIngestBatch> {
  const batch = emptyIngestBatch();
  let remaining = Math.max(0, initialSlots);
  for (const file of files) {
    const draft = await ingestComposerFile(file, remaining, readDataUrl, nextId);
    if (typeof draft !== 'string') remaining = Math.max(0, remaining - 1);
    recordIngestDraft(batch, draft);
  }
  return batch;
}

export function withoutImage(images: readonly LitePendingImage[], id: string): LitePendingImage[] {
  return images.filter((image) => image.id !== id);
}

export function nextImageId(seed: number): string {
  return `lite-img-${seed}`;
}

export function liteComposerApprovals(approvals: readonly ApprovalItem[]): ApprovalItem[] {
  return approvals.filter(isPendingApproval);
}

export function liteApprovalFace(approval: ApprovalItem): LiteApprovalFace {
  return {
    id: approval.id,
    toolName: approval.toolName,
    reason: approvalReasonText(approval),
    argsText: approvalArgsPreview(approval.args),
  };
}

export function approvalApproveLabel(submitting: boolean, approve: string, submittingLabel: string): string {
  if (submitting) return submittingLabel;
  return approve;
}

export async function runLiteDecision(
  id: string,
  decision: 'approve' | 'reject',
  onDecide: (id: string, decision: 'approve' | 'reject') => void | Promise<void>,
  setDecidingId: (id: string | null) => void,
  setErrorId: (id: string | null) => void,
): Promise<void> {
  setDecidingId(id);
  setErrorId(null);
  try {
    await onDecide(id, decision);
    setDecidingId(null);
  } catch {
    setDecidingId(null);
    setErrorId(id);
  }
}

export function visibleLiteModels(options: readonly ModelPickerOption[]): ModelPickerOption[] {
  return options.filter(isPickableModel);
}

export function modelOptionSelected(option: ModelPickerOption, selected: ModelRef | null): boolean {
  if (!selected) return false;
  return sameModel(option, selected);
}

export function modelOptionClass(selected: boolean): string {
  if (selected) return 'lite-model-option is-selected';
  return 'lite-model-option';
}

export function findSelectedModel(options: readonly ModelPickerOption[], selected: ModelRef | null): ModelPickerOption | null {
  return options.find((option) => modelOptionSelected(option, selected)) ?? null;
}

export function modelTriggerText(model: ModelPickerOption | null, emptyLabel: string): string {
  if (!model) return emptyLabel;
  return model.modelId;
}

export function modelTriggerTitle(model: ModelPickerOption | null): string {
  if (!model) return '';
  return `${model.providerName} ${model.modelId}`;
}

export function modelOptionValue(option: ModelPickerOption): string {
  return encodeModelValue(option);
}

export function emptyModelLabelKey(needsSetup: boolean): MessageKey {
  if (needsSetup) return 'lite.modelNone';
  return 'lite.modelDefault';
}

export function modelSetupLabelKey(needsSetup: boolean): MessageKey {
  if (needsSetup) return 'lite.modelUnconfiguredAction';
  return 'lite.fullSettings';
}

/** A Bot pin locks the shared picker. Unpinned chats keep the catalog choice. */
export function liteModelLocked(metadata: Record<string, unknown> | undefined): boolean {
  return composerModelLocked(parseBotModelOverride(metadata));
}

export function litePickerLocked(modelLocked: boolean | undefined, metadata: Record<string, unknown> | undefined): boolean {
  if (modelLocked) return true;
  return liteModelLocked(metadata);
}

function imeKeyCode(eventCode: number, nativeCode: number): number {
  if (eventCode === IME_COMPOSITION_KEY_CODE) return IME_COMPOSITION_KEY_CODE;
  if (nativeCode === IME_COMPOSITION_KEY_CODE) return IME_COMPOSITION_KEY_CODE;
  return eventCode;
}

function hasComposerContent(text: string, images: readonly LitePendingImage[]): boolean {
  if (text) return true;
  return images.length > 0;
}

function clearLiteDraft(input: {
  setText: (value: string) => void;
  setImages: (value: LitePendingImage[]) => void;
  setImageError: (value: null) => void;
}): void {
  input.setText('');
  input.setImages([]);
  input.setImageError(null);
}

function isComposerImage(file: LiteImageSource): boolean {
  return isAllowedLiteImageMime(file.type);
}

function isImageCandidate(file: LiteImageSource): boolean {
  return file.type.trim().toLowerCase().startsWith('image/');
}

const REJECTION_FLAGS: Record<Exclude<LiteIngestDraft, LitePendingImage>, keyof Omit<LiteIngestBatch, 'images'>> = {
  'unsupported-type': 'unsupportedType',
  'too-large': 'tooLarge',
  'limit-reached': 'limitReached',
  'read-failed': 'readFailed',
};

function emptyIngestBatch(): LiteIngestBatch {
  return { images: [], unsupportedType: false, tooLarge: false, limitReached: false, readFailed: false };
}

function recordIngestDraft(batch: LiteIngestBatch, draft: LiteIngestDraft): void {
  if (typeof draft === 'string') {
    batch[REJECTION_FLAGS[draft]] = true;
    return;
  }
  batch.images.push(draft);
}

async function ingestComposerFile<T extends LiteImageSource>(
  file: T,
  remainingSlots: number,
  readDataUrl: (file: T) => Promise<string>,
  nextId: () => string,
): Promise<LiteIngestDraft> {
  const rejection = classifyComposerImage(file, remainingSlots);
  if (rejection) return rejection;
  try {
    return pendingImageFromDataUrl({
      id: nextId(),
      name: imageFileName(file.name),
      mimeType: file.type,
      dataUrl: await readDataUrl(file),
      sizeBytes: file.size,
    });
  } catch {
    return 'read-failed';
  }
}

function approvalReasonText(approval: Pick<ApprovalItem, 'toolName' | 'reason' | 'args'>): string {
  const lines = approvalShownLines(approval, '');
  return firstCopy(lines.reason, lines.question);
}

function firstCopy(reason: string | null, question: string | null): string {
  if (reason) return reason;
  if (question) return question;
  return '';
}

function approvalArgsPreview(args: Record<string, unknown> | undefined): string {
  const details = approvalPreview(args).details;
  if (Object.keys(details).length === 0) return '';
  return formatToolJsonPreview(details);
}

function isPickableModel(option: ModelPickerOption): boolean {
  return !isEnvFallbackOption(option);
}

function sameModel(option: ModelPickerOption, selected: ModelRef): boolean {
  return option.providerId === selected.providerId && option.modelId === selected.modelId;
}
