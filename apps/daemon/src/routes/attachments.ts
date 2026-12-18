/**
 * Attachment ingest + listing, and ingestion/browser Lab settings.
 */

import {
  AppError,
  AuthorizationError,
  errorMessage,
  hasPersistedBrowserSettings,
  hasPersistedIngestionSettings,
  hasPersistedMediaSettings,
  hasPersistedWebSettings,
  isImageProcessingAvailable,
  NotFoundError,
  probeMediaTools,
  readBrowserSettings,
  readIngestionSettings,
  readMediaSettings,
  redactMediaSettings,
  detectLocalProxyFakeIpInterfaces,
  readModelCatalog,
  readWebSettings,
  resolveProxyFakeIpMode,
  resolveWebSearchTemplate,
  ValidationError,
  writeBrowserSettings,
  writeIngestionSettings,
  writeMediaSettings,
  writeWebSettings,
  type BrowserSettingsPatch,
  type IngestionSettingsPatch,
  type MediaSettingsPatch,
  type RawAgentRuntime,
  type WebSettingsPatch
} from '@ppeng/agent-core';
import { openArtifactForDownload } from '../artifact-port.js';
import { mediaEtag, mediaMime, resolveStateFile, serveLocalByteRange } from '../byte-range.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteSpec } from '../routing.js';
import { json } from '../http-utils.js';
import { wrapSessionIdRoutes } from '../session-guard.js';

const MEDIA_PATCH_KEYS = [
  'sttBaseUrl',
  'sttApiKey',
  'sttModel',
  'sttLanguage',
  'audioMaxBytes',
  'videoMaxBytes',
  'videoMaxKeyframes',
  'videoExtractAudio',
  'imageNormalizeMaxDim',
  'imageNormalizeMaxBytes',
  'contextMediaHighWaterBytes',
  'contextMediaLowWaterBytes',
  'hotAudioTurns',
  'hotVideoTurns',
  'geminiInlineMaxBytes'
] as const;

function mediaRecord(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object') return undefined;
  return body as Record<string, unknown>;
}

function skipMediaKey(key: string, record: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return true;
  return key === 'sttApiKey' && record.sttApiKey === '***';
}

function httpEndpoint(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  let protocol = '';
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    return false;
  }
  return protocol === 'http:' || protocol === 'https:';
}

function defaultOpenAiProvider(runtime: RawAgentRuntime) {
  const catalog = readModelCatalog(runtime.store);
  const providerId = catalog.defaultRef?.providerId;
  if (!providerId) return undefined;
  return catalog.providers.find((item) => item.id === providerId);
}

function providerSttReady(provider: { kind: string; apiKey: string; baseUrl: string } | undefined): boolean {
  if (!provider || provider.kind !== 'openai-compatible') return false;
  if (!provider.apiKey.trim()) return false;
  return httpEndpoint(provider.baseUrl);
}

function mediaSttConfigured(sttBaseUrl: string, fallbackReady: boolean): boolean {
  if (httpEndpoint(sttBaseUrl)) return true;
  if (sttBaseUrl.trim()) return false;
  return fallbackReady;
}

function mediaSettingsPatch(body: unknown): MediaSettingsPatch {
  const record = mediaRecord(body);
  if (!record) return {};
  const patch: Record<string, unknown> = {};
  for (const key of MEDIA_PATCH_KEYS) {
    if (skipMediaKey(key, record)) continue;
    patch[key] = record[key];
  }
  return patch as MediaSettingsPatch;
}

async function mediaSettingsView(runtime: RawAgentRuntime, source: 'ui' | 'default') {
  const settings = readMediaSettings(runtime.store);
  const redacted = redactMediaSettings(settings);
  const tools = await probeMediaTools();
  const sharpAvailable = await isImageProcessingAvailable();
  return {
    settings: redacted,
    effective: {
      ...redacted,
      source,
      ffmpegAvailable: tools.ffmpegAvailable,
      ffprobeAvailable: tools.ffprobeAvailable,
      sharpAvailable,
      sttConfigured: mediaSttConfigured(settings.sttBaseUrl, providerSttReady(defaultOpenAiProvider(runtime)))
    }
  };
}

function serveSessionAttachment(
  runtime: RawAgentRuntime,
  sessionId: string,
  attachmentId: string,
  request: IncomingMessage,
  response: ServerResponse
): void {
  const attachment = runtime.store.getAttachment(attachmentId);
  if (!attachment) throw new NotFoundError('Attachment', attachmentId);
  if (attachment.sessionId !== sessionId) {
    throw new AuthorizationError('Forbidden: attachment is not accessible');
  }
  const absPath = resolveStateFile(runtime.stateDir, attachment.localRelPath);
  if (!absPath) throw new NotFoundError('Attachment', attachmentId);
  serveLocalByteRange(request, response, {
    absPath,
    mimeType: mediaMime(attachment.mimeType),
    etag: mediaEtag(attachment.sha256, attachment.id)
  });
}

function proxyWebEffective(runtime: RawAgentRuntime) {
  return {
    proxyFakeIpMode: resolveProxyFakeIpMode(runtime.store, process.env),
    fakeIpInterfaceDetected: detectLocalProxyFakeIpInterfaces().size > 0
  };
}

function effectiveSearchUrl(runtime: RawAgentRuntime): string {
  return resolveWebSearchTemplate(runtime.store, process.env) ?? '';
}

async function ingestStreamUpload(runtime: RawAgentRuntime, id: string, request: IncomingMessage) {
  try {
    return await runtime.ingestAttachmentStream(id, request);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new ValidationError(errorMessage(error));
  }
}

export function attachmentRoutes(runtime: RawAgentRuntime): RouteSpec[] {
  return wrapSessionIdRoutes(runtime, [
    {
      method: 'GET',
      pattern: '/api/media/settings',
      handler: async ({ response }) => {
        const source = hasPersistedMediaSettings(runtime.store) ? 'ui' : 'default';
        json(response, 200, await mediaSettingsView(runtime, source));
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/media/settings',
      handler: async ({ readBody, response }) => {
        writeMediaSettings(runtime.store, mediaSettingsPatch(await readBody()));
        json(response, 200, await mediaSettingsView(runtime, 'ui'));
      }
    },
    {
      method: 'GET',
      pattern: '/api/ingestion/settings',
      handler: ({ response }) => {
        const settings = readIngestionSettings(runtime.store);
        json(response, 200, {
          settings,
          effective: {
            ...settings,
            source: hasPersistedIngestionSettings(runtime.store) ? 'ui' : 'default'
          }
        });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/ingestion/settings',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as IngestionSettingsPatch;
        const settings = writeIngestionSettings(runtime.store, body ?? {});
        if (body && 'libraryDirs' in body) runtime.refreshLibraryIndex();
        json(response, 200, { settings, effective: { ...settings, source: 'ui' } });
      }
    },
    {
      method: 'GET',
      pattern: '/api/browser/settings',
      handler: ({ response }) => {
        const settings = readBrowserSettings(runtime.store);
        json(response, 200, {
          settings,
          effective: {
            enabled: settings.enabled,
            source: hasPersistedBrowserSettings(runtime.store) ? 'ui' : 'env_or_default'
          }
        });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/browser/settings',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as BrowserSettingsPatch;
        const settings = writeBrowserSettings(runtime.store, body ?? {});
        json(response, 200, { settings, effective: { enabled: settings.enabled, source: 'ui' } });
      }
    },
    {
      method: 'GET',
      pattern: '/api/web/settings',
      handler: ({ response }) => {
        const settings = readWebSettings(runtime.store);
        const searchUrl = resolveWebSearchTemplate(runtime.store, process.env) ?? '';
        json(response, 200, {
          settings,
          effective: {
            searchUrl,
            configured: Boolean(searchUrl),
            source: hasPersistedWebSettings(runtime.store)
              ? 'ui'
              : process.env.RAW_AGENT_WEB_SEARCH_URL?.trim()
                ? 'env_or_default'
                : 'default',
            ...proxyWebEffective(runtime)
          }
        });
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/web/settings',
      handler: async ({ readBody, response }) => {
        const body = (await readBody()) as WebSettingsPatch;
        const settings = writeWebSettings(runtime.store, body ?? {}, process.env);
        const searchUrl = effectiveSearchUrl(runtime);
        json(response, 200, {
          settings,
          effective: {
            searchUrl,
            configured: Boolean(searchUrl),
            source: 'ui',
            ...proxyWebEffective(runtime)
          }
        });
      }
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/attachments/ingest-base64',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        try {
          const result = await runtime.ingestAttachmentBase64(id, {
            dataBase64: String(body.dataBase64 ?? body.dataUrl ?? ''),
            mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
            fileName: typeof body.fileName === 'string' ? body.fileName : typeof body.filename === 'string' ? body.filename : undefined
          });
          json(response, 201, result);
        } catch (error) {
          throw error instanceof AppError ? error : new ValidationError(errorMessage(error));
        }
      }
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/attachments/stream',
      handler: async ({ requireParam, request, response }) => {
        const result = await ingestStreamUpload(runtime, requireParam('id'), request);
        json(response, 201, result);
      }
    },
    {
      method: 'POST',
      pattern: '/api/sessions/:id/attachments/fetch-url',
      handler: async ({ requireParam, readBody, response }) => {
        const id = requireParam('id');
        const body = (await readBody()) as Record<string, unknown>;
        const url = String(body.url ?? '').trim();
        if (!url) throw new ValidationError('Missing url');
        try {
          const result = await runtime.ingestAttachmentFromUrl(id, {
            url,
            fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
            mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined
          });
          json(response, 201, result);
        } catch (error) {
          throw error instanceof AppError ? error : new ValidationError(errorMessage(error));
        }
      }
    },
    {
      method: 'GET',
      pattern: '/api/sessions/:id/attachments',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        if (!runtime.getSession(id)) throw new NotFoundError('Session', id);
        json(response, 200, { attachments: runtime.listSessionAttachments(id) });
      }
    },
    {
      method: 'GET',
      pattern: '/api/sessions/:id/attachments/:attachmentId',
      handler: ({ requireParam, request, response }) => {
        serveSessionAttachment(runtime, requireParam('id'), requireParam('attachmentId'), request, response);
      }
    },
    {
      method: 'GET',
      pattern: '/api/sessions/:id/artifacts',
      handler: ({ requireParam, response }) => {
        const id = requireParam('id');
        if (!runtime.getSession(id)) throw new NotFoundError('Session', id);
        json(response, 200, { artifacts: runtime.listSessionArtifacts(id) });
      }
    },
    {
      method: 'GET',
      pattern: '/api/artifact/:id/download',
      handler: ({ requireParam, response }) => {
        const opened = openArtifactForDownload(runtime, requireParam('id'));
        response.statusCode = 200;
        response.setHeader('content-type', opened.mimeType);
        response.setHeader('content-disposition', `attachment; filename="${opened.fileName}"`);
        response.end(opened.bytes);
      }
    }
  ]);
}
