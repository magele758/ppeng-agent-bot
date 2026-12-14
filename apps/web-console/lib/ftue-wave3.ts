/** Pure low-complexity helpers for FTUE Wave 3 settings, empty states, memory, bots, and copy polish. */

const INTERNAL_BOT_AGENT_RE = /^bot_[0-9a-f]{12,}$/i;
const ENGLISH_PROMPT_LEAD_RE = /^(?:you are|act as|as an?|role:|system:|coordinate authorized bots)\b/i;
const INTERNAL_TOOL_PROMPT_RE = /\b(?:bot_[a-z_]+|read_file|write_file|edit_file)\b/;

export function isDemoAdapter(adapter: string | undefined | null): boolean {
  return (adapter ?? '').trim().toLowerCase() === 'heuristic';
}

export function sandboxOptionDisabled(
  option: string,
  currentMode: string,
  cloudflareConfigured: boolean
): boolean {
  if (option === currentMode) return false;
  if (option === 'container') return true;
  if (option === 'cloudflare-computer') return !cloudflareConfigured;
  return false;
}

export function buildMemoryQueryParams(scope: string, selectedSessionId: string | null): URLSearchParams {
  const params = new URLSearchParams({ scope, limit: '200' });
  if (scope.startsWith('session.') && selectedSessionId) {
    params.set('sessionId', selectedSessionId);
  }
  return params;
}

export function shouldHideEmptySuppressions(rowCount: number, error: string): boolean {
  return rowCount === 0 && !error;
}

export function formatBotAgentBadge(
  agentId: string,
  agents: ReadonlyArray<{ id: string; name?: string }>,
  fallbackLabel: string
): string {
  const matched = agents.find((item) => item.id === agentId);
  if (matched?.name?.trim()) return matched.name.trim();
  if (!agentId || INTERNAL_BOT_AGENT_RE.test(agentId)) return fallbackLabel;
  return agentId;
}

function isRawEnglishPrompt(text: string): boolean {
  if (/[\u4e00-\u9fff]/.test(text)) return false;
  return ENGLISH_PROMPT_LEAD_RE.test(text) || INTERNAL_TOOL_PROMPT_RE.test(text);
}

export function formatBotCardDescription(description: string | undefined, fallback: string): string {
  const text = (description ?? '').trim();
  if (!text) return '';
  return isRawEnglishPrompt(text) ? fallback : text;
}

export function localIsoDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isObsidianVaultMissingError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return text.includes('obsidian_vault_required');
}
