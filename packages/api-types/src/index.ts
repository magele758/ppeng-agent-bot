export type {
  MessageRole,
  ContextFileSource,
  ContextFolderEntry,
  ContextFolderSource,
  ContextSource,
  TextPart,
  ReasoningPart,
  ImageRetentionTier,
  ImagePart,
  AudioPart,
  VideoPart,
  MediaPart,
  MediaSource,
  ModelInputModality,
  ToolCallPart,
  HttpProblemDetails,
  ToolResultPart,
  SurfaceUpdatePart,
  MessagePart,
} from './message-parts.js';

export type {
  ApiMessagePart,
  ApiChatMessage,
  ApiSessionSummary,
  ApiAgentInfo,
  ApiBotInfo,
  ApiTaskSummary,
  ApiSocialPostScheduleItem,
  ApiApprovalItem,
  ApiMailItem,
} from './api-views.js';

export { filterSessionsByQuery, type SessionSearchable } from './session-query.js';

export type { SidechatAnchor, SidechatStatus, SidechatGrasp, SidechatThread, SidechatMessage, SidechatDetail, SidechatMatch, SidechatSearchHit } from './sidechat.js';

export type { MagpieCacheSummary, MagpieCacheModel, MagpieCacheWindow } from './magpie-cache.js';
