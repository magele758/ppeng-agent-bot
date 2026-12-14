/**
 * L1: Recovery — re-exports from separate modules.
 */

export { inferToolDomain, inferToolMutates, recoveryPolicyEnabled, SessionLoopGuard } from './session-loop-guard.js';
export type { LoopGuardToolCall, SessionLoopGuardSnapshot } from './session-loop-guard.js';
export {
  boundJsonDepth,
  MAX_SAFE_DEPTH,
  MAX_SAFE_NODES,
  normalizeBoundedValue,
  safeCanonicalJson,
  safeJsonStringify,
} from './safe-json.js';
export {
  applyRepeatGuard,
  classifyModelTier,
  DEFAULT_REPEAT_GUARD_MODE,
  isContentRepeatAbort,
  loopGuardStopReason,
  modelIdentity,
  parseRepeatGuardMode,
  repeatLimitsActive,
  resolveRepeatGuardMode,
} from './repeat-guard.js';
export type { ModelIdentityInput, ModelTier, RepeatGuardMode } from './repeat-guard.js';
export { findSimilarToolName } from './find-similar-tool-name.js';
