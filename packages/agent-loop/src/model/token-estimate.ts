import type { ImagePart, SessionMessage } from '../types.js';

/** Rough token estimate (~4 chars per token) for context budgeting. */
export function estimateTokensFromText(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Rough fixed cost per image part for context budgeting (VL tiles are expensive). */
const IMAGE_PART_TOKEN_ESTIMATE = 1200;

export interface EstimateMessageTokensOptions {
  isColdImage?: (assetId: string) => boolean;
}

type TokenEstimatePart = {
  type: string;
  text?: string;
  content?: string;
  input?: unknown;
  assetId?: string;
  source?: ImagePart['source'];
  durationMs?: number;
};

/** Duration-aware audio tokens. Missing or non-positive duration stays the flat 3000. */
export function estimateAudioTokens(durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(120_000, Math.max(300, Math.ceil((durationMs / 1000) * 32)));
  }
  return 3000;
}

/** Duration-aware video tokens. Missing or non-positive duration stays the flat 10000. */
export function estimateVideoTokens(durationMs?: number): number {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return Math.min(200_000, Math.max(2000, Math.ceil((durationMs / 1000) * 256)));
  }
  return 10000;
}

type TokenEstimateMessage = { role: string; parts: readonly TokenEstimatePart[] };

function estimateImageTokens(part: TokenEstimatePart, options?: EstimateMessageTokensOptions): number {
  if (!part.source && part.assetId !== undefined && options?.isColdImage?.(part.assetId)) {
    return estimateTokensFromText(`[archived image ${part.assetId}]`);
  }
  return IMAGE_PART_TOKEN_ESTIMATE;
}

// Preserve one-argument calls that budget a partial message, such as a single media part.
export function estimateMessageTokens(messages: readonly TokenEstimateMessage[]): number;
export function estimateMessageTokens(messages: readonly SessionMessage[], options?: EstimateMessageTokensOptions): number;
export function estimateMessageTokens(messages: readonly TokenEstimateMessage[], options?: EstimateMessageTokensOptions): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    for (const part of message.parts) {
      if (part.type === 'text' && typeof part.text === 'string') {
        total += estimateTokensFromText(part.text);
      }
      if (part.type === 'reasoning' && typeof part.text === 'string') {
        total += estimateTokensFromText(part.text);
      }
      if (part.type === 'image') {
        total += estimateImageTokens(part, options);
      }
      if (part.type === 'audio') total += estimateAudioTokens(part.durationMs);
      if (part.type === 'video') total += estimateVideoTokens(part.durationMs);
      if (part.type === 'tool_call') {
        const s = part.input !== undefined ? JSON.stringify(part.input) : '';
        total += estimateTokensFromText(s);
      }
      if (part.type === 'tool_result' && typeof part.content === 'string') {
        total += estimateTokensFromText(part.content);
      }
    }
  }
  return total;
}
