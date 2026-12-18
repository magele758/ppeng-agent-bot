export * from './bots/bot-coaching.js';
export { resolveSessionBotGoal, goalScope } from './bots/goals/runtime-host.js';
/**
 * `@ppeng/agent-core` main entry — **whitelist only**.
 *
 * Stable surface lives in `./exports/public.ts`. This file does not
 * `export *` from `stores/*`, `storage.ts`, or sandbox provider modules.
 * Third parties that need WAL/store internals must use a deep path or
 * `@ppeng/agent-core/session` (`SessionSurfaceStore`), not this barrel.
 */
export * from './exports/public.js';

export { FactoryService } from './factory/service.js';
export {
  createRegisteredMachinePort,
  createRegisteredMachineTools,
  createDisconnectedBackend,
  createSshRegisteredMachineBackend,
  createDesktopAgentHub,
  getSharedDesktopAgentHub,
  setSharedDesktopAgentHubForTests,
  createDesktopAgentBackend,
  createDeviceLocalHub,
  getSharedDeviceLocalHub,
  setSharedDeviceLocalHubForTests,
  createDeviceLocalBackend,
  createCompositeRegisteredMachineBackend,
  createDesktopAgentHttpSseSession,
  createDeviceLocalHttpSseSession
} from './registered-machines/index.js';
export {
  createAgentInboxPort,
  type AgentInboxPort,
  type AgentInbox,
  type EmailThread,
  type EmailMessage
} from './agent-inbox/index.js';
export type {
  RegisteredMachinePort,
  RegisteredMachine,
  RegisteredMachineKind,
  RegisteredMachineBackend,
  RegisteredMachineOpResult,
  DesktopAgentHub,
  DesktopAgentHandlers,
  DesktopAgentHttpSseSession,
  DesktopAgentReply,
  DeviceLocalHub,
  DeviceLocalHandlers,
  DeviceLocalHttpSseSessionOptions
} from './registered-machines/index.js';
export type { FactoryMachine, FactoryTask, FactorySettings, FactoryTransport } from './factory/types.js';

export type { DevelopmentPolicy, DevelopmentSpec, DevelopmentState, DevelopmentPreflight } from './factory/development-types.js';
export { BotGoalService } from './bots/goals/service.js';
export { goalAlias, parseGoalAliasSeq } from './bots/goals/types.js';
export {
  GOAL_CONTROL_KEY_PREFIX,
  type RunningGoalControlOutcome,
  type RunningGoalControlIntentResult,
  type RunningGoalControlReceipt,
  type AdmitHumanSteerOptions,
  type HumanSteerAdmission
} from './exports/public.js';
export type { BotGoal, GoalSettings, GoalReport } from './bots/goals/types.js';
export { GOAL_STACK_TOOL_NAME, createGoalStackTool, buildBotGoalStackAppendix, type GoalStackToolHost } from './bots/goals/stack-tool.js';
export { DEFAULT_BOT_FINISH_SETTINGS, readBotFinishSettings, writeBotFinishSettings, type BotFinishSettings } from './bots/goals/finish-settings.js';
export {
  DEFAULT_GIT_CHECKPOINT_SETTINGS,
  GIT_CHECKPOINT_REF_PREFIX,
  GIT_CHECKPOINT_SETTINGS_KEY,
  captureGitCheckpoint,
  clearGitCheckpoints,
  createSessionGitCheckpointHooks,
  diffGitCheckpoint,
  listGitCheckpoints,
  readGitCheckpointSettings,
  rewindGitCheckpoint,
  safeCheckpointSessionSegment,
  writeGitCheckpointSettings,
  type GitCheckpointCaptureInput,
  type GitCheckpointCaptureResult,
  type GitCheckpointDiff,
  type GitCheckpointHookHost,
  type GitCheckpointRecord,
  type GitCheckpointRewindResult,
  type GitCheckpointSettings,
  type GitCheckpointStore,
} from './git-checkpoints/index.js';

export {
  CONTEXT_GRAPH_SETTINGS_KEY,
  DEFAULT_CONTEXT_GRAPH_SETTINGS,
  MIN_TURN_RECALL_MAX_CHARS,
  MAX_TURN_RECALL_MAX_CHARS,
  MIN_CG_SETTINGS_TIMEOUT_MS,
  MAX_CG_SETTINGS_TIMEOUT_MS,
  describeContextGraphConnection,
  normalizeContextGraphSettings,
  readContextGraphSettings,
  writeContextGraphSettings,
  type ContextGraphConnectionInfo,
  type ContextGraphSettings,
  type ContextGraphSettingsStore
} from './session/context-graph-settings.js';
export {
  fetchGraphPreview,
  probeContextGraphHealth,
  roomContextGraphId,
  sessionContextGraphId,
  type ContextGraphHealthStatus,
  type ContextGraphPreview
} from './session/context-graph-client.js';
export {
  CONTEXT_GRAPH_GRAPH_ID_KEY,
  CONTEXT_GRAPH_SYNCED_AT_KEY,
  PARENT_CONTEXT_GRAPH_ID_KEY,
  ROOM_CONTEXT_GRAPH_SYNC_PREFIX,
  isBotContextGraphSession,
  isSessionContextGraphSynced,
  markSessionContextGraphSynced,
  readRoomContextGraphSync,
  resolveSessionTargetGraphId,
  type ContextGraphRoomSyncRecord
} from './session/bot-context-graph.js';

export { updateTaskContract, contractAppendix, type TaskContract } from './session/task-contract.js';

export {
  MEDIA_SETTINGS_KEY,
  defaultMediaSettings,
  hasPersistedMediaSettings,
  normalizeMediaSettings,
  readMediaSettings,
  redactMediaSettings,
  writeMediaSettings,
  type MediaSettings,
  type MediaSettingsPatch,
  type MediaSettingsStore
} from './media/settings.js';
export type {
  AudioTranscriptDerivation,
  AudioTranscriptSegment,
  GeminiFileDerivation,
  ImageNormalizedDerivation,
  MediaDerivationKind,
  MediaDerivationRecord,
  MediaRuntimeCapabilitiesStatus,
  VideoBundleDerivation,
  VideoKeyframeEntry
} from './media/types.js';
export {
  AudioSttNotConfiguredError,
  isSttConfigured,
  ImageIntegrityRejectedError,
  VideoProcessorUnavailableError,
  normalizeImageForModel,
  probeMediaTools,
  processVideoForFallback,
  resolveDefaultSttFallbackEndpoint,
  transcribeAudioFile,
  uploadOrReuseGeminiFile
} from './media/index.js';
export { MediaDerivationStore, ensureMediaDerivationSchema } from './stores/media-derivation-store.js';
export {
  parseMediaProfile,
  resolveModelInputModalities,
  resolveModelMediaDescriptor,
  resolveModelMediaDescriptorForRef,
  supportsModelInputModalities
} from './model/provider-catalog.js';
export { isImageProcessingAvailable } from './image-assets.js';

export {LearningService} from './learning/service.js';
export {SourceLedger} from './learning/sources.js';
export { sourceScopeVerdict, scopeDenialReason } from './learning/source-scope-approval.js';
export {StepInboxStore} from './session/step-inbox.js';
export * from './guard/trigger-scope.js';
export * from './guard/rejection-ledger.js';
