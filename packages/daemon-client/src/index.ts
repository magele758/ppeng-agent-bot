export { DaemonClient, DaemonError, createDaemonClient, resolveDaemonBaseUrl } from './client.js';
export type { DaemonClientOptions } from './client.js';
export { feedSseBuffer } from './sse.js';
export type {
  AttachmentStreamUploadOptions,
  AttachmentUploadResult,
  ChatMessage,
  MessagePart,
  ModelStreamChunk,
  SessionSummary
} from './types.js';
