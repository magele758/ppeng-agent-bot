/** Display-only defense. Authorization and actual arguments remain server-owned. */
function sanitized(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitized);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key, /password|secret|token|api.?key|authorization|cookie|private.?key/i.test(key) ? '[REDACTED]' : sanitized(entry),
    ]));
  }
  return value;
}

const PREVIEW_MAX_CHARS = 600;

function clipPreview(text: string): string {
  if (text.length <= PREVIEW_MAX_CHARS) return text;
  return `${text.slice(0, PREVIEW_MAX_CHARS)}\n…`;
}

function firstString(details: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    if (typeof details[key] === 'string' && details[key]) return details[key] as string;
  }
  return null;
}

export interface ApprovalEditSnippet {
  before: string;
  after: string;
}

function extractEditSnippet(details: Record<string, unknown>): ApprovalEditSnippet | null {
  const before = firstString(details, ['oldText', 'old_string', 'search']);
  const after = firstString(details, ['newText', 'new_string', 'replace']);
  if (before === null || after === null) return null;
  return { before: clipPreview(before), after: clipPreview(after) };
}

export function approvalPreview(args: Record<string, unknown> | undefined) {
  const details = sanitized(args ?? {}) as Record<string, unknown>;
  const rawContent = firstString(details, ['text', 'message', 'body', 'content']);
  return {
    target: firstString(details, ['receiveId', 'recipient', 'to', 'botId', 'roomId', 'sessionId', 'path', 'url', 'id']),
    content: rawContent ? clipPreview(rawContent) : null,
    editSnippet: extractEditSnippet(details),
    details,
  };
}
