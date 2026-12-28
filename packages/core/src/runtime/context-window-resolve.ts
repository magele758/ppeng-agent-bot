/**
 * Context window resolution shared by non-Bot session paths.
 *
 * Precedence:
 * 1. Explicit positive safe integer in `env.RAW_AGENT_MODEL_CONTEXT_TOKENS`
 *    (the repository's canonical env override read by `resolveMaxContextTokens`
 *    in `packages/agent-loop/src/session/session-budget.ts`; no duplicate
 *    context-window env var is introduced).
 * 2. Catalog-declared `adapter.contextWindow` when it is a safe integer >= 1024
 *    (matching `provider-catalog.ts` `normalizeModels` and `session/history/window.ts`
 *    `savedFallback`/`writeBotContextSettings` lower bound; note that Bot's
 *    `resolveBotContextTokens` puts `declaredContextTokens` ahead of env).
 * 3. Caller-supplied `fallbackMaxTokens`.
 */

const MIN_ADAPTER_CONTEXT_WINDOW_TOKENS = 1024;
const POSITIVE_INTEGER_RE = /^\d+$/;

function parsePositiveEnvInt(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!POSITIVE_INTEGER_RE.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseDeclaredAdapterWindow(
  adapter: { contextWindow?: number } | undefined
): number | undefined {
  const declared = adapter?.contextWindow;
  if (
    typeof declared === 'number' &&
    Number.isSafeInteger(declared) &&
    declared >= MIN_ADAPTER_CONTEXT_WINDOW_TOKENS
  ) {
    return declared;
  }
  return undefined;
}

/** Resolve the effective model context window tokens for a session request. */
export function resolveSessionContextWindowTokens(
  adapter: { contextWindow?: number } | undefined,
  env: Record<string, string | undefined>,
  fallbackMaxTokens: number
): number {
  const envOverride = parsePositiveEnvInt(env.RAW_AGENT_MODEL_CONTEXT_TOKENS);
  if (envOverride !== undefined) return envOverride;
  const adapterWindow = parseDeclaredAdapterWindow(adapter);
  if (adapterWindow !== undefined) return adapterWindow;
  return fallbackMaxTokens;
}
