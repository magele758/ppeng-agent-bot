/** Parse the synthetic `[a2ui:action <name>] <json>` user message into a human-friendly bubble model. */

export interface A2uiActionField {
  key: string;
  value: string;
}

export interface A2uiActionBubble {
  name: string;
  surfaceId: string;
  label?: string;
  submittedFields: A2uiActionField[];
  truncated: boolean;
}

const ACTION_RE = /^\[a2ui:action ([^\]\n]+)\]\s*(\{[\s\S]*\})\s*$/;
const MAX_VALUE_CHARS = 200;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function summarizeValue(value: unknown): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}…` : text;
}

function fieldsOf(payload: Record<string, unknown>): A2uiActionField[] {
  const formState = asRecord(payload.formState);
  const source = Object.keys(formState).length > 0 ? formState : asRecord(payload.context);
  return Object.entries(source).map(([key, value]) => ({ key, value: summarizeValue(value) }));
}

function parsePayload(json: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(json));
  } catch {
    return undefined;
  }
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildBubble(name: string, payload: Record<string, unknown>): A2uiActionBubble {
  const label = stringField(payload.label);
  return {
    name,
    surfaceId: stringField(payload.surfaceId),
    ...(label ? { label } : {}),
    submittedFields: fieldsOf(payload),
    truncated: payload.truncated === true
  };
}

export function parseA2uiActionBubble(text: string): A2uiActionBubble | undefined {
  const match = ACTION_RE.exec(text.trim());
  const payload = match ? parsePayload(match[2]) : undefined;
  return match && payload ? buildBubble(match[1].trim(), payload) : undefined;
}
