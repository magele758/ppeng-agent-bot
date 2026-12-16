'use client';

import { A2uiSurface } from '@/components/a2ui/A2uiSurface';
import { foldA2uiMessages } from '@/components/a2ui/fold';
import type { A2uiMessage, SurfaceState } from '@/components/a2ui/types';

export function LiteA2uiList({
  envelopes,
  sessionId,
}: {
  envelopes: readonly A2uiMessage[];
  sessionId: string;
}) {
  const surfaces = liveSurfaces(envelopes);
  if (surfaces.length === 0) return null;
  return surfaces.map((state) => (
    <LiteA2uiSurface key={surfaceKey(state)} state={state} sessionId={sessionId} />
  ));
}

function liveSurfaces(envelopes: readonly A2uiMessage[]): SurfaceState[] {
  return [...foldA2uiMessages(envelopes.slice()).values()].filter(isLiveSurface);
}

function isLiveSurface(state: SurfaceState): boolean {
  if (state.deleted) return false;
  return state.surfaceId.trim().length > 0;
}

function surfaceKey(state: SurfaceState): string {
  return `${state.surfaceId}:${state.generation ?? 0}`;
}

function LiteA2uiSurface({ state, sessionId }: { state: SurfaceState; sessionId: string }) {
  return (
    <div className="lite-a2ui" data-surface-id={state.surfaceId} data-catalog-id={state.catalogId}>
      <A2uiSurface state={state} sessionId={sessionId} />
    </div>
  );
}
