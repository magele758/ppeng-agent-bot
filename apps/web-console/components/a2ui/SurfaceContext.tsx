'use client';

/**
 * Cross-message A2UI surface accumulator.
 *
 * A single surface can grow across multiple `a2ui_render` calls — the agent
 * may first send `createSurface + updateComponents` and later only an
 * `updateDataModel` envelope. Each call lands as its own SurfaceUpdatePart
 * on a different tool message, so the renderer must fold ALL parts for the
 * same surfaceId together (per spec §"Server to client updates"). It then
 * renders the accumulated state exactly once — at the last surface_update
 * part for that surface — so the user sees one canvas evolving instead of
 * snapshots of partial states.
 *
 * Usage:
 *   <SurfaceContextProvider messages={messages}>
 *     {... chat turns ...}
 *   </SurfaceContextProvider>
 *
 *   inside SurfaceUpdateBlock:
 *     const ctx = useSurfaceContext();
 *     const key = `${msgIdx}-${partIdx}`;
 *     if (ctx.latestKey.get(surfaceId) !== key) return null;
 *     const state = ctx.states.get(surfaceId);
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { parseA2uiActionModelPatch } from '@/lib/a2ui-action-display';
import type { ChatMessage, MessagePart } from '@/lib/types';
import { applyA2uiActionModelPatch, applyA2uiMessage } from './fold';
import type { A2uiMessage, SurfaceState } from './types';

export interface SurfaceContextValue {
  /** Accumulated final state per surfaceId after folding every surface_update part. */
  states: Map<string, SurfaceState>;
  /** surfaceId → opaque key of the surface_update part that is the "latest" position. */
  latestKey: Map<string, string>;
}

const EMPTY: SurfaceContextValue = {
  states: new Map(),
  latestKey: new Map()
};

const Ctx = createContext<SurfaceContextValue>(EMPTY);

export function useSurfaceContext(): SurfaceContextValue {
  return useContext(Ctx);
}

/** Stable key for a surface_update part inside a particular message position. */
export function surfacePartKey(msgIdx: number, partIdx: number): string {
  return `m${msgIdx}-p${partIdx}`;
}

function applySurfaceUpdatePart(
  states: Map<string, SurfaceState>,
  latestKey: Map<string, string>,
  part: Extract<MessagePart, { type: 'surface_update' }>,
  key: string
): Map<string, SurfaceState> {
  let next = states;
  const envelopes = (part.messages ?? []) as A2uiMessage[];
  for (const env of envelopes) next = applyA2uiMessage(next, env);
  latestKey.set(part.surfaceId, key);
  return next;
}

export interface PersistedSurfaceMeta {
  dataModel?: Record<string, unknown>;
  dataRevision?: number;
  assistantRevision?: number;
  generation?: number;
}

function applyUserActionBump(states: Map<string, SurfaceState>, text: string): Map<string, SurfaceState> {
  const parsed = parseA2uiActionModelPatch(text);
  if (!parsed) return states;
  return applyA2uiActionModelPatch(states, parsed.surfaceId, parsed.patch, {
    generation: parsed.generation,
    truncated: parsed.truncated
  });
}

function hasPersistedModel(meta: PersistedSurfaceMeta): boolean {
  return Boolean(meta.dataModel) && typeof meta.dataRevision === 'number';
}

function persistedGenerationMatches(surface: SurfaceState, meta: PersistedSurfaceMeta): boolean {
  return (meta.generation ?? 0) === (surface.generation ?? 0);
}

function shouldAdoptPersisted(surface: SurfaceState, meta: PersistedSurfaceMeta): boolean {
  if (!hasPersistedModel(meta)) return false;
  return persistedGenerationMatches(surface, meta) && (meta.dataRevision as number) >= surface.dataRevision;
}

function applyPersistedMeta(surface: SurfaceState, meta: PersistedSurfaceMeta): SurfaceState {
  const assistantRevision = meta.assistantRevision ?? surface.assistantRevision;
  return { ...surface, dataModel: meta.dataModel!, dataRevision: meta.dataRevision!, assistantRevision };
}

function overlayPersistedSurfaces(
  states: Map<string, SurfaceState>,
  persisted?: Record<string, PersistedSurfaceMeta>
): Map<string, SurfaceState> {
  if (!persisted) return states;
  const next = new Map(states);
  for (const [id, surface] of next) {
    const meta = persisted[id];
    if (meta && shouldAdoptPersisted(surface, meta)) {
      next.set(id, applyPersistedMeta(surface, meta));
    }
  }
  return next;
}

function applyMessageParts(
  states: Map<string, SurfaceState>,
  latestKey: Map<string, string>,
  role: string,
  parts: MessagePart[],
  msgIdx: number
): Map<string, SurfaceState> {
  let next = states;
  for (let pi = 0; pi < parts.length; pi += 1) {
    const part = parts[pi];
    if (part.type === 'surface_update') {
      next = applySurfaceUpdatePart(next, latestKey, part, surfacePartKey(msgIdx, pi));
    } else if (role === 'user' && part.type === 'text') {
      next = applyUserActionBump(next, part.text);
    }
  }
  return next;
}

export function buildSurfaceContext(
  messages: ChatMessage[],
  persistedSurfaces?: Record<string, PersistedSurfaceMeta>
): SurfaceContextValue {
  let states = new Map<string, SurfaceState>();
  const latestKey = new Map<string, string>();
  for (let mi = 0; mi < messages.length; mi += 1) {
    const msg = messages[mi];
    if (!msg?.parts) continue;
    states = applyMessageParts(states, latestKey, msg.role, msg.parts as MessagePart[], mi);
  }
  return { states: overlayPersistedSurfaces(states, persistedSurfaces), latestKey };
}

export function SurfaceContextProvider({
  messages,
  children
}: {
  messages: ChatMessage[];
  children: ReactNode;
}) {
  const value = useMemo(() => buildSurfaceContext(messages), [messages]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
