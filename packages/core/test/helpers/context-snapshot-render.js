/**
 * Test-only normalized view of a model request.
 * Reads prepared blocks, a ModelTurnInput, or a chat wire body.
 * Does not write snapshots and does not change what the model is sent.
 */
import { STABLE_SYSTEM_VERSION } from '../../dist/model/prompt-builder.js';
import { preparedContextSnapshotBlocks } from '../../dist/session/context-snapshots.js';
import { isToolResultStub } from '../../dist/session/tool-result-stub.js';

const TEXT_CAP = 1500;
const LONG_TOOL_CHARS = 180;
const PRUNED_TOOL_MARK = 'History source: retained original messages';
const PRUNED_PREVIEW = /\[pruned \d+ chars/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const TOKEN_RE = /\b\d+\s*tokens\b/gi;

const EMPTY_WINDOW = 131072;

export function stableSystemTag() {
  return `<STABLE_SYSTEM ${STABLE_SYSTEM_VERSION}>`;
}

function asTurns(value) {
  if (typeof value === 'function') return [value];
  if (Array.isArray(value)) return value;
  return [];
}

function cloneData(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function cloneTurnInput(input) {
  return {
    sessionId: input?.sessionId,
    systemPrompt: input?.systemPrompt ?? '',
    cacheStablePrefix: input?.cacheStablePrefix,
    promptCacheKey: input?.promptCacheKey,
    reasoningEffort: input?.reasoningEffort,
    sessionPhase: input?.sessionPhase ? cloneData(input.sessionPhase) : undefined,
    messages: cloneData(input?.messages ?? []),
    tools: (input?.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: cloneData(tool.inputSchema ?? {})
    }))
  };
}

function parentIdOf(script) {
  const source = script.parentSessionId;
  if (typeof source === 'function') return source() || '';
  return typeof source === 'string' ? source : '';
}

function trackFor(script, input) {
  const parentId = parentIdOf(script);
  if (!parentId) return 'parent';
  if (input?.sessionId && input.sessionId !== parentId) return 'child';
  return 'parent';
}

/**
 * Scripted model that keeps a deep copy of every ModelTurnInput,
 * split into parent and child session tracks.
 *
 * `script` may be a function, an array of turn results, or
 * `{ parent, child, parentSessionId, summarize }`.
 */
export function createCapturedScriptedAdapter(script = {}) {
  const normalized = typeof script === 'function' || Array.isArray(script)
    ? { parent: asTurns(script), child: asTurns(script) }
    : {
        parent: asTurns(script.parent ?? script.turns ?? []),
        child: asTurns(script.child ?? []),
        parentSessionId: script.parentSessionId,
        summarize: script.summarize
      };
  const all = [];
  const parent = [];
  const child = [];
  const bySession = new Map();
  const summaryInputs = [];
  let parentIndex = 0;
  let childIndex = 0;

  function capture(input) {
    const copy = cloneTurnInput(input);
    all.push(copy);
    const sid = input?.sessionId ?? '';
    if (!bySession.has(sid)) bySession.set(sid, []);
    bySession.get(sid).push(copy);
    const track = trackFor(normalized, input);
    (track === 'child' ? child : parent).push(copy);
    return track;
  }

  function stepFor(track) {
    const turns = track === 'child' ? normalized.child : normalized.parent;
    const index = track === 'child' ? childIndex++ : parentIndex++;
    if (turns.length === 0) return undefined;
    return turns[Math.min(index, turns.length - 1)];
  }

  return {
    name: 'captured-scripted',
    inputs: all,
    parentInputs: parent,
    childInputs: child,
    summaryInputs,
    inputsBySession(sessionId) {
      return bySession.get(sessionId) ?? [];
    },
    async runTurn(input) {
      const track = capture(input);
      const step = stepFor(track);
      if (!step) {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      }
      const result = typeof step === 'function' ? await step(input, { track }) : step;
      return result ?? { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
    },
    async summarizeMessages(input) {
      summaryInputs.push({
        agent: input?.agent ? { id: input.agent.id, name: input.agent.name } : undefined,
        reason: input?.reason,
        messages: cloneData(input?.messages ?? [])
      });
      if (typeof normalized.summarize === 'function') return normalized.summarize(input);
      return 'summary';
    }
  };
}

function classify(input) {
  if (Array.isArray(input)) return 'blocks';
  if (!input || typeof input !== 'object') return 'unknown';
  if (Array.isArray(input.blocks) && !Array.isArray(input.messages)) return 'payload';
  if (!Array.isArray(input.messages)) return 'unknown';
  const sample = input.messages.find(Boolean);
  if (typeof input.systemPrompt === 'string' || input.cacheStablePrefix || (sample && Array.isArray(sample.parts))) {
    return 'turn';
  }
  return 'wire';
}

function toolNamesFromUnknown(tools) {
  return [...(tools ?? [])]
    .map((tool) => tool?.function?.name ?? tool?.name)
    .filter((name) => typeof name === 'string' && name.length > 0)
    .sort((a, b) => a.localeCompare(b));
}

function toolNamesFromText(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return toolNamesFromUnknown(parsed);
  } catch { /* name list fallback */ }
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

function countedTools(tools) {
  return (tools ?? []).map((tool) => ({
    name: tool?.function?.name ?? tool?.name ?? '',
    description: tool?.function?.description ?? tool?.description ?? '',
    inputSchema: tool?.function?.parameters ?? tool?.inputSchema ?? {}
  })).filter((tool) => tool.name);
}

function wireText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => part?.text ?? part?.content ?? '').filter(Boolean).join('\n');
}

function blocksFromWire(body) {
  const blocks = [];
  for (const message of body.messages ?? []) {
    const text = wireText(message?.content);
    if (message?.role === 'system') {
      blocks.push({ kind: 'system', label: '', text });
      continue;
    }
    if (message?.role === 'tool') {
      const stub = isStubText(text);
      blocks.push({
        kind: stub ? 'tool-stub' : 'tool-result',
        label: message.name ?? '',
        text
      });
      continue;
    }
    blocks.push({ kind: message?.role || 'user', label: '', text });
  }
  const names = toolNamesFromUnknown(body.tools);
  if (names.length > 0) {
    blocks.push({ kind: 'tools', label: String(names.length), text: JSON.stringify(names.map((name) => ({ name }))) });
  }
  return blocks;
}

function blocksFromTurn(input, opts) {
  return preparedContextSnapshotBlocks({
    sessionId: input.sessionId || opts.sessionId || 'session',
    systemPrompt: input.systemPrompt ?? '',
    tools: countedTools(input.tools),
    messages: input.messages ?? [],
    mode: opts.mode === 'canonical-bot' ? 'canonical-bot' : 'normal',
    maxContextTokens: opts.maxContextTokens ?? EMPTY_WINDOW
  });
}

export function viewBlocks(input, opts = {}) {
  const kind = classify(input);
  if (kind === 'blocks') return input;
  if (kind === 'payload') return input.blocks ?? [];
  if (kind === 'wire') return blocksFromWire(input);
  if (kind === 'turn') return blocksFromTurn(input, opts);
  return [];
}

function stablePrefixOf(text, opts, input) {
  const explicit = opts.stablePrefix || input?.cacheStablePrefix;
  if (typeof explicit === 'string' && explicit.length > 0 && text.startsWith(explicit)) return explicit;
  if (text.startsWith('You are ')) {
    const splitAt = text.indexOf('\n\n---\n\n');
    if (splitAt > 0) return text.slice(0, splitAt);
  }
  return '';
}

function todoCount(text) {
  const idx = text.indexOf('Todos:');
  if (idx < 0) return 0;
  const rest = text.slice(idx + 'Todos:'.length).trim();
  if (rest.startsWith('No active todos.')) return 0;
  if (!rest.startsWith('[')) return 0;
  let depth = 0;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '[') depth += 1;
    else if (rest[i] === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(rest.slice(0, i + 1));
          return Array.isArray(parsed) ? parsed.length : 0;
        } catch {
          return 0;
        }
      }
    }
  }
  return 0;
}

function goalCount(text) {
  return text.match(/Completion goal:/g)?.length ?? 0;
}

function skillTag(text) {
  if (/Skill disclosure \(lazy\)/.test(text)) return 'lazy';
  const entries = text.match(/^- .+/gm)?.length ?? 0;
  if (/Skill routing \(/.test(text)) return `shortlist:${entries}`;
  if (/Available skills/i.test(text) || /Skill catalog/i.test(text)) return `full:${entries}`;
  return 'none';
}

function dynamicTag(text) {
  const body = String(text ?? '').trim();
  if (!body) return '';
  if (body.startsWith('Per-turn runtime context') && !body.includes('Todos:')) return '';
  if (!/Todos:|Completion goal:|Skill |No bound task|Available skills|Skill catalog/i.test(body)) return '';
  return `<DYNAMIC todos=${todoCount(body)} goals=${goalCount(body)} skills=${skillTag(body)}>`;
}

function normalizeText(text, opts) {
  let out = String(text ?? '');
  const ids = [opts.sessionId, opts.inputSessionId, ...(opts.sessionIds ?? [])].filter((id) => typeof id === 'string' && id.length >= 8);
  for (const id of ids) out = out.split(id).join('<SESSION_ID>');
  out = out.replace(ISO_RE, '<TIMESTAMP>');
  out = out.replace(UUID_RE, '<UUID>');
  const replacements = [];
  if (typeof opts.tempDir === 'string' && opts.tempDir.length > 1) replacements.push([opts.tempDir, '<TEMP_DIR>']);
  for (const dir of opts.tempDirs ?? []) {
    if (typeof dir === 'string' && dir.length > 1) replacements.push([dir, '<TEMP_DIR>']);
  }
  if (typeof opts.cwd === 'string' && opts.cwd.length > 1) replacements.push([opts.cwd, '<CWD>']);
  replacements.sort((a, b) => b[0].length - a[0].length);
  for (const [path, token] of replacements) out = out.split(path).join(token);
  out = out.replace(/\/private\/var\/folders\/[^\s'")\]]+/g, '<TEMP_DIR>');
  out = out.replace(/\/var\/folders\/[^\s'")\]]+/g, '<TEMP_DIR>');
  out = out.replace(/\/tmp\/[^\s'")\]]+/g, '<TEMP_DIR>');
  out = out.replace(TOKEN_RE, '<TOKENS>');
  return out;
}

function oneLine(text, opts) {
  const flat = normalizeText(text, opts).replace(/\s+/g, ' ').trim();
  if (flat.length <= TEXT_CAP) return flat;
  return `${flat.slice(0, TEXT_CAP)}…`;
}

function isStubText(text) {
  const value = String(text ?? '');
  return isToolResultStub(value) || PRUNED_PREVIEW.test(value) || value.includes(PRUNED_TOOL_MARK);
}

function preservedSuffix(text, opts) {
  const found = (opts.preserveMarkers ?? []).filter((marker) => marker && text.includes(marker));
  return found.length > 0 ? ` ${found.join(' ')}` : '';
}

function splitRuntimeContext(content) {
  const open = '<runtime_context>\n';
  const close = '\n</runtime_context>';
  if (!content.startsWith(open)) return undefined;
  const end = content.indexOf(close);
  if (end < 0) return undefined;
  return {
    inner: content.slice(open.length, end),
    rest: content.slice(end + close.length).replace(/^\n+/, '')
  };
}

function renderSystem(text, opts, input) {
  const prefix = stablePrefixOf(text, opts, input);
  if (!prefix) return [`system: ${oneLine(text, opts)}`];
  const rest = text.slice(prefix.length).replace(/^\s*(?:---\s*)?/, '');
  const lines = [`system: ${stableSystemTag()}`];
  const dynamic = dynamicTag(rest);
  if (dynamic) lines.push(`system: ${dynamic}`);
  else if (rest.trim() && !rest.trim().startsWith('Per-turn runtime context')) {
    lines.push(`system: ${oneLine(rest, opts)}`);
  }
  return lines;
}

function renderUser(text, opts) {
  const runtime = splitRuntimeContext(text);
  if (!runtime) return `user: ${oneLine(text, opts)}`;
  const dynamic = dynamicTag(runtime.inner);
  const head = dynamic ? `<runtime_context> ${dynamic}` : '<runtime_context>';
  const rest = oneLine(runtime.rest, opts);
  return `user: ${rest ? `${head} ${rest}` : head}`;
}

function renderToolResult(block, opts) {
  const name = block.label || 'tool';
  if (block.kind === 'tool-stub' || isStubText(block.text)) return `tool-stub: ${name} <STUB>`;
  if (String(block.text ?? '').length > LONG_TOOL_CHARS) {
    return `tool-result: ${name} <TOOL_RESULT name=${name} bytes=${Buffer.byteLength(String(block.text ?? ''), 'utf8')}>`;
  }
  const body = oneLine(block.text, opts);
  return body ? `tool-result: ${name} ${body}` : `tool-result: ${name}`;
}

function renderBlock(block, opts, input) {
  switch (block.kind) {
    case 'system':
      return renderSystem(block.text ?? '', opts, input);
    case 'tools':
      return [`tools: ${toolNamesFromText(block.text).join(',')}`];
    case 'memory':
      return [`memory: <MEMORY_APPENDIX>${preservedSuffix(block.text ?? '', opts)}`];
    case 'working-log':
      return [`working-log: <WORKING_LOG>${preservedSuffix(block.text ?? '', opts)}`];
    case 'user':
      return [renderUser(block.text ?? '', opts)];
    case 'tool-result':
    case 'tool-stub':
      return [renderToolResult(block, opts)];
    case 'tool-call':
      return [`tool-call: ${block.label || oneLine(block.text, opts)}`];
    case 'image':
      return ['image: <IMAGE asset>'];
    default: {
      const body = oneLine(block.text ?? '', opts);
      return body ? [`${block.kind}: ${body}`] : [];
    }
  }
}

export function renderContextSnapshot(input, opts = {}) {
  const kind = classify(input);
  const renderOpts = {
    ...opts,
    inputSessionId: kind === 'turn' ? input.sessionId : opts.sessionId
  };
  const lines = [];
  for (const block of viewBlocks(input, renderOpts)) {
    lines.push(...renderBlock(block, renderOpts, kind === 'turn' ? input : undefined));
  }
  return lines.join('\n');
}

export function systemBlocks(view, opts = {}) {
  return viewBlocks(view, opts).filter((block) => block.kind === 'system').map((block) => block.text ?? '');
}

export function firstSystemText(view, opts = {}) {
  return systemBlocks(view, opts)[0] ?? '';
}

export function offeredToolNames(view, opts = {}) {
  if (view && Array.isArray(view.tools)) return toolNamesFromUnknown(view.tools);
  const block = viewBlocks(view, opts).find((item) => item.kind === 'tools');
  return block ? toolNamesFromText(block.text) : [];
}

export function toolResults(view, opts = {}) {
  if (view && Array.isArray(view.messages)) {
    const fromMessages = [];
    for (const message of view.messages) {
      if (Array.isArray(message?.parts)) {
        for (const part of message.parts) {
          if (part?.type !== 'tool_result') continue;
          const text = String(part.content ?? '');
          fromMessages.push({ name: part.name ?? '', stub: isStubText(text), text });
        }
      } else if (message?.role === 'tool') {
        const text = wireText(message.content);
        fromMessages.push({ name: message.name ?? '', stub: isStubText(text), text });
      }
    }
    return fromMessages;
  }
  return viewBlocks(view, opts)
    .filter((block) => block.kind === 'tool-result' || block.kind === 'tool-stub')
    .map((block) => ({
      name: block.label || '',
      stub: block.kind === 'tool-stub' || isStubText(block.text),
      text: block.text ?? ''
    }));
}

export function appendixBlocks(view, kind, opts = {}) {
  return viewBlocks(view, opts).filter((block) => block.kind === kind).map((block) => block.text ?? '');
}
