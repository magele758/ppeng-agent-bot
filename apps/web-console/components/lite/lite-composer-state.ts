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
import { fileDataUrlToBase64, LITE_MAX_IMAGE_BYTES } from '../../lib/lite/session-list.ts';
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

export interface LiteIngestFlags {
  tooLarge: boolean;
  readFailed: boolean;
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
  return sizeBytes <= LITE_MAX_IMAGE_BYTES;
}

export function imageFileName(name: string): string {
  return name.trim();
}

export function imageFileMime(type: string): string {
  if (type.startsWith('image/')) return type;
  return 'image/png';
}

export function pendingImageFromDataUrl(input: {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes: number;
}): LitePendingImage | 'too-large' {
  if (!imageWithinLimit(input.sizeBytes)) return 'too-large';
  return {
    id: input.id,
    name: imageFileName(input.name),
    mimeType: imageFileMime(input.mimeType),
    dataUrl: input.dataUrl,
    dataBase64: fileDataUrlToBase64(input.dataUrl),
    sizeBytes: input.sizeBytes,
  };
}

export function imageProblemKey(flags: LiteIngestFlags): MessageKey | null {
  if (flags.tooLarge) return 'lite.imageTooLarge';
  if (flags.readFailed) return 'lite.imageUploadFailed';
  return null;
}

export function acceptedImageFiles<T extends LiteImageSource>(files: readonly T[]): T[] {
  return files.filter(isComposerImage);
}

export function pastedImageFiles(data: PastedDataLike | null | undefined): File[] {
  return acceptedImageFiles(pastedComposerFiles(data));
}

export function appendImages(current: readonly LitePendingImage[], added: readonly LitePendingImage[]): LitePendingImage[] {
  return [...current, ...added];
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
  return file.type.startsWith('image/');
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
