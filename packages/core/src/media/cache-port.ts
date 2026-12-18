import { createId, nowIso } from '../id.js';
import type { MediaDerivationKind, MediaDerivationRecord } from './types.js';

/** Narrow store surface used by image, audio, and Gemini derivation writers. */
export interface MediaDerivationCachePort {
  getMediaDerivation(
    sha256: string,
    kind: MediaDerivationKind,
    variantKey: string
  ): MediaDerivationRecord | undefined;
  upsertMediaDerivation(record: MediaDerivationRecord): MediaDerivationRecord;
}

export function newMediaDerivationRecord(
  input: Omit<MediaDerivationRecord, 'id' | 'createdAt' | 'lastAccessedAt'> & {
    id?: string;
    createdAt?: string;
    lastAccessedAt?: string;
  }
): MediaDerivationRecord {
  const now = nowIso();
  return {
    id: input.id ? input.id : createId('mdrv'),
    sessionId: input.sessionId,
    sha256: input.sha256,
    kind: input.kind,
    variantKey: input.variantKey,
    payloadJson: input.payloadJson,
    localRelPath: input.localRelPath,
    sizeBytes: input.sizeBytes,
    createdAt: input.createdAt ?? now,
    lastAccessedAt: input.lastAccessedAt ?? now,
    expiresAt: input.expiresAt
  };
}
