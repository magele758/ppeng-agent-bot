/**
 * Server-side A2UI surface state accumulator, draft storage, action validation,
 * and model send-view projection (contract stub for Wave 1 implementation).
 */

import type { SessionMessage, SessionRecord } from '../types.js';
import type { A2uiAction, A2uiComponent, A2uiMessage } from './protocol.js';

export interface A2uiDraftEntry {
  dataRevision: number;
  dataModel: Record<string, unknown>;
  updatedAt: string;
}

export interface PersistedA2uiSurface {
  surfaceId: string;
  catalogId: string;
  components: Record<string, A2uiComponent>;
  dataModel: Record<string, unknown>;
  sendDataModel: boolean;
  deleted?: boolean;
  dataRevision: number;
}

export interface ValidatedA2uiAction extends A2uiAction {
  surfaceId: string;
  name: string;
  context: Record<string, unknown>;
}

export class A2uiActionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'A2uiActionValidationError';
  }
}

export function foldSessionA2uiSurfaces(
  _session: SessionRecord,
  _messages: readonly SessionMessage[]
): Map<string, PersistedA2uiSurface> {
  return new Map();
}

export function applyA2uiEnvelopesToSessionMetadata(
  metadata: Record<string, unknown>,
  _envelopes: readonly A2uiMessage[]
): Record<string, unknown> {
  return { ...metadata };
}

export function recordSessionA2uiDraft(
  metadata: Record<string, unknown>,
  _input: { surfaceId: string; dataRevision: number; dataModel: Record<string, unknown> }
): Record<string, unknown> {
  return { ...metadata };
}

export function validateAndBoundA2uiAction(input: {
  session: SessionRecord;
  messages: readonly SessionMessage[];
  body: Record<string, unknown>;
}): { payload: ValidatedA2uiAction; nextMetadata: Record<string, unknown> } {
  const surfaceId = String(input.body.surfaceId ?? '').trim();
  const name = String(input.body.name ?? '').trim();
  if (!surfaceId || !name) {
    throw new A2uiActionValidationError('surfaceId and name are required');
  }
  const context =
    input.body.context && typeof input.body.context === 'object' && !Array.isArray(input.body.context)
      ? (input.body.context as Record<string, unknown>)
      : {};
  return {
    payload: { surfaceId, name, context },
    nextMetadata: { ...(input.session.metadata ?? {}) }
  };
}

export function parseA2uiActionMessageText(_text: string): ValidatedA2uiAction | undefined {
  return undefined;
}

export function projectA2uiMessagesForModel(
  _session: SessionRecord,
  messages: SessionMessage[],
  _options?: { maxSnapshotChars?: number }
): SessionMessage[] {
  return messages;
}
