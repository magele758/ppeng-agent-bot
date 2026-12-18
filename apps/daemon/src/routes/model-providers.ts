/**
 * Lab model providers: configure base URL + API key, scan /v1/models, pick in chat.
 * GET/POST/PATCH/DELETE /api/model-providers
 * POST /api/model-providers/preview-scan
 * POST /api/model-providers/:id/scan
 * Persisted in daemon_control KV. No new RAW_AGENT_* switches.
 */

import {
  NotFoundError,
  ValidationError,
  deleteProvider,
  listRemoteModels,
  mergeScannedModels,
  parseMediaProfile,
  parseModelRef,
  parseProviderKind,
  parseThinkingMode,
  patchCatalogRouting,
  patchProvider,
  publicCatalogPayload,
  publicProvider,
  readModelCatalog,
  setCatalogDefaultRef,
  suggestProviderName,
  upsertProvider,
  type ModelProviderPatch,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import type { RouteSpec } from '../routing.js';
import { json } from '../http-utils.js';

function scanFailureText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function httpStatusSummary(message: string): string {
  const matched = /^HTTP (\d+):/.exec(message);
  if (!matched) return message;
  const tail = message.match(/\([^()]*\)\s*$/);
  if (!tail) return `HTTP ${matched[1]}`;
  return `HTTP ${matched[1]} ${tail[0].trim()}`;
}

function publicHttpUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[redacted-url]';
    return url.origin + url.pathname;
  } catch {
    return '[redacted-url]';
  }
}

function scrubUrls(text: string): string {
  return text.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s)'"]+/g, (raw) => publicHttpUrl(raw));
}

function scrubCredentialText(text: string): string {
  return text
    .replace(/[^\s/?#@]*:[^\s/?#@]*@/g, '')
    .replace(/[?#][^\s)'"]*/g, '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|token|secret|password)=([^&\s]+)/gi, '$1=[redacted]');
}

function redactScanError(message: string): string {
  return scrubCredentialText(scrubUrls(httpStatusSummary(message))).slice(0, 300);
}

function redactScanNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactScanNode);
  if (!value || typeof value !== 'object') return value;
  return redactScanRecord(value as Record<string, unknown>);
}

function assignScanField(out: Record<string, unknown>, key: string, child: unknown): void {
  if (key === 'scanError' && typeof child === 'string') {
    out[key] = redactScanError(child);
    return;
  }
  if (key === 'error' && typeof child === 'string') {
    out[key] = redactScanError(child);
    return;
  }
  out[key] = redactScanNode(child);
}

function redactScanRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) assignScanField(out, key, child);
  return out;
}

function sendJson(response: Parameters<typeof json>[0], status: number, body: unknown): void {
  json(response, status, redactScanNode(body));
}

function mediaProfileForCreate(value: unknown): 'openai' | 'qwen-omni' | undefined {
  if (value == null || value === '') return undefined;
  const parsed = parseMediaProfile(value);
  if (!parsed) throw new ValidationError('mediaProfile must be openai or qwen-omni');
  return parsed;
}

function mediaProfileForPatch(value: unknown): 'openai' | 'qwen-omni' | null {
  if (value === null) return null;
  const parsed = parseMediaProfile(value);
  if (!parsed) throw new ValidationError('mediaProfile must be openai or qwen-omni');
  return parsed;
}

function mediaProfilePatch(body: Record<string, unknown>): Pick<ModelProviderPatch, 'mediaProfile'> | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'mediaProfile')) return undefined;
  return { mediaProfile: mediaProfileForPatch(body.mediaProfile) };
}

function collectModelRefs(value: unknown[]): Array<{ providerId: string; modelId: string }> {
  const refs: Array<{ providerId: string; modelId: string }> = [];
  for (const item of value) {
    const ref = parseModelRef(item);
    if (ref) refs.push(ref);
  }
  return refs;
}

function fallbackRefsFromBody(value: unknown): Array<{ providerId: string; modelId: string }> | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value)) return undefined;
  return collectModelRefs(value);
}

function catalogModelsAfterScan(store: Parameters<typeof readModelCatalog>[0], id: string) {
  const fresh = readModelCatalog(store).providers.find((item) => item.id === id);
  if (!fresh) throw new NotFoundError('ModelProvider', id);
  return fresh.models;
}

export function modelProviderRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  return [
    {
      method: 'GET',
      pattern: '/api/model-providers',
      handler: ({ response }) => {
        sendJson(response, 200, publicCatalogPayload(runtime.store, process.env));
      }
    },
    {
      method: 'POST',
      pattern: '/api/model-providers',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const kind = parseProviderKind(body.kind) ?? 'openai-compatible';
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        const nameRaw = typeof body.name === 'string' ? body.name.trim() : '';
        const name = nameRaw || suggestProviderName(baseUrl, kind);
        if (kind !== 'heuristic') {
          if (!baseUrl) throw new ValidationError('baseUrl is required');
          if (!apiKey) throw new ValidationError('apiKey is required');
        }
        const provider = upsertProvider(runtime.store, {
          name,
          kind,
          baseUrl,
          apiKey,
          useJsonMode: body.useJsonMode !== false,
          httpKind: typeof body.httpKind === 'string' ? (body.httpKind as 'chat_completions' | 'responses') : undefined,
          mediaProfile: mediaProfileForCreate(body.mediaProfile),
          models: Array.isArray(body.models) ? (body.models as ModelProviderPatch['models']) : undefined
        });
        sendJson(response, 201, {
          provider: publicProvider(provider, 'ui'),
          ...publicCatalogPayload(runtime.store, process.env)
        });
      }
    },
    {
      method: 'POST',
      pattern: '/api/model-providers/preview-scan',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const kind = parseProviderKind(body.kind) ?? 'openai-compatible';
        const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        if (kind === 'heuristic') {
          sendJson(response, 200, {
            ok: true,
            models: [{ id: 'heuristic' }],
            endpoint: '',
            suggestedName: suggestProviderName(baseUrl, kind)
          });
          return;
        }
        try {
          const listed = await listRemoteModels({ kind, baseUrl, apiKey });
          sendJson(response, 200, {
            ok: true,
            models: listed.models,
            endpoint: listed.endpoint,
            suggestedName: suggestProviderName(baseUrl, kind)
          });
        } catch (e) {
          const message = redactScanError(scanFailureText(e));
          sendJson(response, 200, {
            ok: false,
            error: message,
            models: [],
            suggestedName: suggestProviderName(baseUrl, kind)
          });
        }
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/model-providers/routing',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const thinkingMode =
          body.thinkingMode === null ? null : parseThinkingMode(body.thinkingMode);
        if (body.thinkingMode != null && body.thinkingMode !== null && !thinkingMode) {
          throw new ValidationError('thinkingMode must be on|off|auto');
        }
        const fallbackRefs = fallbackRefsFromBody(body.fallbackRefs);
        const routingPatch: {
          thinkingMode: typeof thinkingMode;
          fallbackRefs: typeof fallbackRefs;
          capabilityTiers?: unknown;
        } = { thinkingMode, fallbackRefs };
        if (Object.prototype.hasOwnProperty.call(body, 'capabilityTiers')) {
          routingPatch.capabilityTiers = body.capabilityTiers;
        }
        patchCatalogRouting(runtime.store, routingPatch);
        sendJson(response, 200, publicCatalogPayload(runtime.store, process.env));
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/model-providers/default',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as Record<string, unknown>;
        const ref =
          body.defaultRef === null ? null : parseModelRef(body.defaultRef) ?? parseModelRef(body);
        if (body.defaultRef !== null && !ref) {
          throw new ValidationError('defaultRef.providerId and defaultRef.modelId are required');
        }
        setCatalogDefaultRef(runtime.store, ref ?? null);
        sendJson(response, 200, publicCatalogPayload(runtime.store, process.env));
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/model-providers/:id',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const patch: ModelProviderPatch = {};
        if (typeof body.name === 'string') patch.name = body.name;
        const kind = parseProviderKind(body.kind);
        if (kind) patch.kind = kind;
        if (typeof body.baseUrl === 'string') patch.baseUrl = body.baseUrl;
        if (typeof body.apiKey === 'string') patch.apiKey = body.apiKey;
        if (typeof body.useJsonMode === 'boolean') patch.useJsonMode = body.useJsonMode;
        if (body.httpKind === null) patch.httpKind = null;
        else if (typeof body.httpKind === 'string') {
          patch.httpKind = body.httpKind as 'chat_completions' | 'responses';
        }
        Object.assign(patch, mediaProfilePatch(body));
        if (Array.isArray(body.models)) {
          patch.models = body.models as ModelProviderPatch['models'];
        }
        const provider = patchProvider(runtime.store, id, patch);
        if (!provider) throw new NotFoundError('ModelProvider', id);
        sendJson(response, 200, {
          provider: publicProvider(provider, 'ui'),
          ...publicCatalogPayload(runtime.store, process.env)
        });
      }
    },
    {
      method: 'DELETE',
      pattern: '/api/model-providers/:id',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        if (!deleteProvider(runtime.store, id)) throw new NotFoundError('ModelProvider', id);
        sendJson(response, 200, { ok: true, ...publicCatalogPayload(runtime.store, process.env) });
      }
    },
    {
      method: 'POST',
      pattern: '/api/model-providers/:id/scan',
      handler: async ({ requireParam, response }) => {
        const id = requireParam('id');
        const catalog = readModelCatalog(runtime.store);
        const provider = catalog.providers.find((p) => p.id === id);
        if (!provider) throw new NotFoundError('ModelProvider', id);
        try {
          const listed = await listRemoteModels({
            kind: provider.kind,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey
          });
          const models = mergeScannedModels(catalogModelsAfterScan(runtime.store, id), listed.models);
          const updated = patchProvider(runtime.store, id, {
            models,
            scannedAt: new Date().toISOString(),
            scanError: null
          });
          const current = readModelCatalog(runtime.store);
          const firstEnabled = models.find((m) => m.enabled);
          if (!current.defaultRef && firstEnabled) {
            setCatalogDefaultRef(runtime.store, { providerId: id, modelId: firstEnabled.id });
          }
          sendJson(response, 200, {
            ok: true,
            scanned: listed.models.length,
            endpoint: listed.endpoint,
            provider: publicProvider(updated!, 'ui'),
            ...publicCatalogPayload(runtime.store, process.env)
          });
        } catch (e) {
          const message = redactScanError(scanFailureText(e));
          const updated = patchProvider(runtime.store, id, { scanError: message });
          sendJson(response, 200, {
            ok: false,
            error: message,
            provider: updated ? publicProvider(updated, 'ui') : undefined,
            ...publicCatalogPayload(runtime.store, process.env)
          });
        }
      }
    }
  ];
}
