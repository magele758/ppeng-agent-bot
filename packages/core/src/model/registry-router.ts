/**
 * Model registry routing: fallback across configured providers + thinking_mode.
 * Heuristic is the last resort when it supports the requested input.
 */

import type { ModelAdapter, SessionRecord } from '../types.js';
import type { ModelInputModality } from '@ppeng/api-types';
import type { ImageCompatibilityOptions } from './image-compatibility.js';
import { failClosedRoleAdapter, resolvePinnedRoleAdapter } from './role-pinning.js';
import {
  HEURISTIC_PROVIDER_ID,
  createAdapterFromProvider,
  createTurnAdapterFromProvider,
  envFallbackProvider,
  findProvider,
  heuristicProvider,
  readModelCatalog,
  resolveModelVlInputModalities,
  resolveSessionPreferredRef,
  supportsModelInputModalities,
  type CatalogModel,
  type ModelProvider,
  type ModelProviderCatalog,
  type ModelProvidersStore,
  type ModelRef
} from './provider-catalog.js';

export type ModelCapability = 'thinking' | 'vision' | 'tools' | 'text';
export type ThinkingMode = 'on' | 'off' | 'auto';

export interface RouteDecision {
  type: 'preferred' | 'thinking_mode' | 'fallback' | 'heuristic';
  message: string;
  data?: Record<string, unknown>;
}

export interface ModelRouteResult {
  primary: ModelAdapter;
  /** Catalog ref the primary adapter was actually built from; absent when it is the runtime/env fallback adapter. */
  primaryRef?: ModelRef;
  candidates: ModelAdapter[];
  decisions: RouteDecision[];
  thinkingMode: ThinkingMode;
  /** Set when an explicit handoff role could not be pinned. Candidates are not catalog fallbacks. */
  rolePinFailed?: boolean;
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS = new Set([400, 401, 403, 404, 405, 422]);
const RETRYABLE_MESSAGE =
  /rate.?limit|quota|overloaded|too many requests|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway ?time-?out|connection error|fetch failed|socket hang up|timeout|timed out|ECONN(?:RESET|ABORTED|REFUSED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|invalid model|model not found|unknown model/i;

export function parseThinkingMode(raw: unknown): ThinkingMode | undefined {
  if (raw === 'on' || raw === 'off' || raw === 'auto') return raw;
  return undefined;
}

export function extractStatusCode(err: unknown): number | undefined {
  let cur: unknown = err;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 5; depth++) {
    const value = cur as Record<string, unknown>;
    const raw = value.statusCode ?? value.status ?? (value.response as { status?: number } | undefined)?.status;
    const n = typeof raw === 'string' ? Number(raw) : raw;
    if (typeof n === 'number' && Number.isFinite(n) && n >= 100 && n < 600) return n;
    cur = value.cause;
  }
  return undefined;
}

export function shouldFallbackProviderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = extractStatusCode(err);
  if (status != null) {
    if (NON_RETRYABLE_STATUS.has(status) && status !== 404) return status === 404;
    if (RETRYABLE_STATUS.has(status)) return true;
    if (status === 404) return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return RETRYABLE_MESSAGE.test(message);
}

function modelCaps(model: CatalogModel | undefined): string[] {
  return Array.isArray(model?.capabilities) ? model!.capabilities.map(String) : [];
}

function matchesThinking(model: CatalogModel | undefined, mode: ThinkingMode): boolean {
  if (mode === 'auto') return true;
  const caps = modelCaps(model);
  const thinking = caps.includes('thinking');
  if (mode === 'off') return !thinking;
  return thinking || caps.length === 0;
}

function sessionThinkingMode(session: SessionRecord | undefined, catalog: ModelProviderCatalog): ThinkingMode {
  return parseThinkingMode(session?.metadata?.thinkingMode) ?? catalog.thinkingMode ?? 'auto';
}

function supportsRequiredModalities(
  provider: ModelProvider | undefined,
  modelId: string,
  required: readonly ModelInputModality[] | undefined
): boolean {
  if (!required?.length) return true;
  return provider !== undefined && supportsModelInputModalities(provider, modelId, required);
}

export function resolveRouteCandidates(input: {
  catalog: ModelProviderCatalog;
  session?: SessionRecord;
  env?: NodeJS.ProcessEnv;
  fallbackAdapter?: ModelAdapter;
  requiredModalities?: readonly ModelInputModality[];
}): {
  refs: ModelRef[];
  thinkingMode: ThinkingMode;
  decisions: RouteDecision[];
} {
  const catalog = input.catalog;
  const thinkingMode = sessionThinkingMode(input.session, catalog);
  const decisions: RouteDecision[] = [];
  const refs: ModelRef[] = [];
  const seen = new Set<string>();
  const acceptsTurn = (provider: ModelProvider | undefined, modelId: string) => {
    if (supportsRequiredModalities(provider, modelId, input.requiredModalities)) return true;
    const required = input.requiredModalities;
    if (!provider || !required || !hasMediaRequirement(required)) return false;
    if (!provider.models.some((model) => model.id === modelId && model.enabled !== false)) return false;
    const vlModalities = resolveModelVlInputModalities(provider, modelId, input.env, catalog.providers);
    return required.every((modality) => vlModalities.includes(modality));
  };
  const push = (ref: ModelRef, why: RouteDecision['type'], message: string) => {
    const key = `${ref.providerId}:${ref.modelId}`;
    if (seen.has(key)) return;
    if (input.requiredModalities?.length) {
      const provider = findProvider(catalog, ref.providerId, input.env);
      if (!acceptsTurn(provider, ref.modelId)) return;
    }
    seen.add(key);
    refs.push(ref);
    decisions.push({ type: why, message, data: { ...ref } });
  };

  const sessionPick = resolveSessionPreferredRef(catalog, input.session, input.env);
  const preferred = sessionPick.ref;
  if (sessionPick.overrideSkipped) {
    const label =
      typeof sessionPick.overrideSkipped === 'string'
        ? sessionPick.overrideSkipped
        : `${sessionPick.overrideSkipped.providerId}/${sessionPick.overrideSkipped.modelId}`;
    decisions.push({
      type: 'fallback',
      message: `modelOverride ${label} not configured; using global default`,
      data: { modelOverride: sessionPick.overrideSkipped }
    });
  }
  if (preferred) {
    const provider = catalog.providers.find((p) => p.id === preferred.providerId);
    const model = provider?.models.find((m) => m.id === preferred.modelId);
    if (!provider || sessionPick.source === 'override' || matchesThinking(model, thinkingMode)) {
      push(
        preferred,
        'preferred',
        `${sessionPick.source} ref ${preferred.providerId}/${preferred.modelId}`
      );
    } else {
      decisions.push({
        type: 'thinking_mode',
        message: `preferred model skipped for thinkingMode=${thinkingMode}`,
        data: { ...preferred, thinkingMode }
      });
    }
  }

  for (const ref of catalog.fallbackRefs ?? []) {
    const provider = catalog.providers.find((p) => p.id === ref.providerId);
    const model = provider?.models.find((m) => m.id === ref.modelId);
    if (model && !matchesThinking(model, thinkingMode)) {
      decisions.push({
        type: 'thinking_mode',
        message: `fallback skipped for thinkingMode=${thinkingMode}`,
        data: { ...ref, thinkingMode }
      });
      continue;
    }
    push(ref, 'fallback', `catalog fallback ${ref.providerId}/${ref.modelId}`);
  }

  for (const provider of catalog.providers) {
    if (provider.kind === 'heuristic') continue;
    const pick = provider.models.find((m) => m.enabled !== false && matchesThinking(m, thinkingMode)
      && acceptsTurn(provider, m.id));
    if (pick) push({ providerId: provider.id, modelId: pick.id }, 'fallback', `provider ${provider.id}`);
  }

  if (hasMediaRequirement(input.requiredModalities)) {
    const provider = envFallbackProvider(input.env);
    const model = provider?.models[0];
    if (provider && model && matchesThinking(model, thinkingMode)) {
      push({ providerId: provider.id, modelId: model.id }, 'fallback', 'environment model');
    }
  }
  push({ providerId: HEURISTIC_PROVIDER_ID, modelId: 'heuristic' }, 'heuristic', 'heuristic last resort');
  if (thinkingMode !== 'auto') {
    decisions.push({ type: 'thinking_mode', message: `thinkingMode=${thinkingMode}`, data: { thinkingMode } });
  }
  return { refs, thinkingMode, decisions };
}

/** Env/runtime fallback must not replace an explicit heuristic pick. */
function heuristicAdapter(fallback?: ModelAdapter): ModelAdapter {
  if (fallback?.name === 'heuristic') return fallback;
  return createAdapterFromProvider(heuristicProvider(), 'heuristic');
}

/**
 * Implicit last-resort heuristic (empty Lab catalog) must keep the runtime
 * adapter — tests inject MockLLM / scripted adapters this way. An explicit
 * Lab pick of heuristic still wins over env/runtime fallback.
 */
function adapterForHeuristicRef(
  fallback: ModelAdapter | undefined,
  explicitHeuristic: boolean,
  alreadyHasCandidate: boolean
): ModelAdapter {
  if (explicitHeuristic || alreadyHasCandidate) {
    return heuristicAdapter(fallback);
  }
  return fallback ?? heuristicAdapter();
}

function hasMediaRequirement(required: readonly ModelInputModality[] | undefined): boolean {
  return required?.some((modality) => modality !== 'text') ?? false;
}

function unavailableMediaAdapter(reason: string): ModelAdapter {
  const fail = async () => { throw new Error(reason); };
  return { name: 'unsupported-input-modalities', runTurn: fail, summarizeMessages: fail };
}

export function resolveModelRoute(input: {
  store: ModelProvidersStore;
  session?: SessionRecord;
  env?: NodeJS.ProcessEnv;
  fallbackAdapter?: ModelAdapter;
  requiredModalities?: readonly ModelInputModality[];
  compatibility?: ImageCompatibilityOptions;
}): ModelRouteResult {
  const catalog = readModelCatalog(input.store);
  const env = input.env ?? process.env;
  const pinned = resolvePinnedRoleAdapter({
    session: input.session,
    catalog,
    env,
    compatibility: input.compatibility,
    acceptsModel: (provider, modelId) => supportsRequiredModalities(provider, modelId, input.requiredModalities)
  });
  if (pinned.handled) {
    const thinkingMode = sessionThinkingMode(input.session, catalog);
    if (pinned.rolePinFailed || !pinned.adapter) {
      const adapter = failClosedRoleAdapter(pinned.reason);
      return {
        primary: adapter,
        candidates: [adapter],
        decisions: [{ type: 'fallback', message: pinned.reason, data: { failClosed: true, rolePinFailed: true } }],
        thinkingMode,
        rolePinFailed: true,
      };
    }
    return {
      primary: pinned.adapter,
      candidates: [pinned.adapter],
      decisions: [{ type: 'preferred', message: pinned.reason, data: { rolePinned: true } }],
      thinkingMode,
    };
  }
  const { refs, thinkingMode, decisions } = resolveRouteCandidates({
    catalog,
    session: input.session,
    env,
    fallbackAdapter: input.fallbackAdapter,
    requiredModalities: input.requiredModalities
  });
  const explicitHeuristic = resolveSessionPreferredRef(catalog, input.session, env).ref?.providerId === HEURISTIC_PROVIDER_ID;
  const adapters: ModelAdapter[] = [];
  const adapterRefs: ModelRef[] = [];
  for (const ref of refs) {
    if (ref.providerId === HEURISTIC_PROVIDER_ID) {
      adapters.push(
        adapterForHeuristicRef(input.fallbackAdapter, explicitHeuristic, adapters.length > 0)
      );
      adapterRefs.push(ref);
      continue;
    }
    const provider = findProvider(catalog, ref.providerId, env);
    if (!provider) continue;
    if (provider.kind !== 'heuristic' && (!provider.apiKey.trim() || !provider.baseUrl.trim())) {
      continue;
    }
    adapters.push(createTurnAdapterFromProvider(provider, ref.modelId, env, catalog.providers, input.compatibility));
    adapterRefs.push(ref);
  }
  if (adapters.length === 0) {
    if (input.requiredModalities?.length) {
      const reason = `No model supports the required input modalities: ${input.requiredModalities.join(', ')}`;
      decisions.push({ type: 'fallback', message: reason, data: { requiredModalities: input.requiredModalities } });
      return { primary: unavailableMediaAdapter(reason), candidates: [], decisions, thinkingMode };
    }
    adapters.push(input.fallbackAdapter ?? heuristicAdapter());
  }
  return {
    primary: adapters[0]!,
    ...(adapterRefs[0] ? { primaryRef: adapterRefs[0] } : {}),
    candidates: adapters,
    decisions,
    thinkingMode
  };
}

export async function withProviderFallback<T>(
  candidates: Array<{ adapter: ModelAdapter; label?: string }>,
  invoke: (adapter: ModelAdapter, index: number) => Promise<T>,
  options?: { shouldFallback?: (err: unknown) => boolean }
): Promise<T> {
  const shouldFallback = options?.shouldFallback ?? shouldFallbackProviderError;
  let lastError: unknown;
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]!;
    try {
      return await invoke(item.adapter, i);
    } catch (err) {
      lastError = err;
      const can = i < candidates.length - 1 && shouldFallback(err);
      if (!can) throw err;
    }
  }
  throw lastError;
}

export type { CatalogModel };
