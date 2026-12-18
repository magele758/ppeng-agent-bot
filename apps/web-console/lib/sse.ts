/**
 * 累加 SSE 帧并解析 `event:` / `data:` 块。
 * 与 `packages/daemon-client/src/sse.ts` 同一套规则：LF 与 CRLF、注释行、
 * 分隔空行被从中间切断的半包，以及非法 JSON。只回调 JSON 解析成功的事件。
 * 每个函数的圈复杂度保持 ≤ 5（控制台 0% 覆盖棘轮）。
 */
export function feedSseBuffer(
  buf: string,
  chunk: Uint8Array,
  decoder: TextDecoder,
  onEvent: (event: string, payload: unknown) => void
): string {
  const pending = splitTrailingCarriage(buf + decoder.decode(chunk, { stream: true }));
  const normalized = pending.body.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const parts = normalized.split('\n\n');
  const tail = takeIncomplete(parts) + pending.held;
  for (const block of parts) dispatchSseBlock(block, onEvent);
  return tail;
}

function splitTrailingCarriage(text: string): { body: string; held: string } {
  if (!text.endsWith('\r')) return { body: text, held: '' };
  return { body: text.slice(0, -1), held: '\r' };
}

function takeIncomplete(parts: string[]): string {
  const tail = parts.pop();
  if (tail === undefined) return '';
  return tail;
}

function dispatchSseBlock(block: string, onEvent: (event: string, payload: unknown) => void): void {
  const parsed = parseSseBlock(block);
  if (!parsed) return;
  onEvent(parsed.event, parsed.payload);
}

function parseSseBlock(block: string): { event: string; payload: unknown } | undefined {
  const fields = collectSseFields(block);
  if (!fields.event || fields.dataLines.length === 0) return undefined;
  return parseJsonEvent(fields.event, fields.dataLines.join('\n'));
}

function collectSseFields(block: string): { event: string; dataLines: string[] } {
  const dataLines: string[] = [];
  let eventName = '';
  for (const line of block.split('\n')) {
    const field = classifyLine(line);
    if (field.kind === 'event') eventName = field.value;
    else if (field.kind === 'data') dataLines.push(field.value);
  }
  return { event: eventName, dataLines };
}

function classifyLine(line: string): { kind: 'event' | 'data' | 'skip'; value: string } {
  if (skipSseLine(line)) return { kind: 'skip', value: '' };
  const field = readSseField(line);
  if (!field || !isEventOrData(field.name)) return { kind: 'skip', value: '' };
  return { kind: field.name, value: field.value };
}

function skipSseLine(line: string): boolean {
  return line.length === 0 || line.startsWith(':');
}

function isEventOrData(name: string): name is 'event' | 'data' {
  return name === 'event' || name === 'data';
}

function readSseField(line: string): { name: string; value: string } | undefined {
  const colon = line.indexOf(':');
  if (colon <= 0) return undefined;
  return { name: line.slice(0, colon), value: stripOneSpace(line.slice(colon + 1)) };
}

function stripOneSpace(value: string): string {
  if (!value.startsWith(' ')) return value;
  return value.slice(1);
}

function parseJsonEvent(event: string, raw: string): { event: string; payload: unknown } | undefined {
  try {
    return { event, payload: JSON.parse(raw) };
  } catch {
    return undefined;
  }
}
