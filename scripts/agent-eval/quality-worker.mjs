/** One isolated trial of the real RawAgentRuntime. Input/output files are owned by compare.mjs. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hash, finalAssistantOutput } from './quality.mjs';
import { readWireUsage, sourceChecksPass, wireRequestPurpose } from './bot-quality.mjs';
import { observeTextCompletion, serializeEvidence } from './completion-audit.mjs';
import { classifyRuntimeErrorKind, isUpstreamInfraError, isUpstreamInfraErrorText, isUpstreamInfraStatus } from './regret-diff.mjs';

const CORE_TRACE_KINDS = new Set([
  'turn_start', 'turn_end', 'tool_start', 'tool_end', 'cancel', 'child_session',
]);
const SAFE_TRACE_KIND = /^[a-zA-Z0-9_.:-]{1,80}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const XML_SINGLE_LINE_RE = /^<([A-Za-z][A-Za-z0-9_-]{0,63})>.*<\/\1>$/;
const XML_OPEN_PREFIX_RE = /^<([A-Za-z][A-Za-z0-9_-]{0,63})>/;
const MD_HEADING_RE = /^##[ \t]+(.+)$/;
const HEADING_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|Bearer[ \t]+\S+|AIza[A-Za-z0-9_-]{8,})\b/gi;
const SEPARATOR_RE = /^-{3,}$/;

function emptyTraceSummary() {
  return { totalEvents: 0, countsByKind: {}, mechanismKinds: [] };
}

function isSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId === '.') return false;
  return !sessionId.includes('/') && !sessionId.includes('\\')
    && !sessionId.includes('..') && !sessionId.includes('\0');
}

function parseTraceKind(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const kind = typeof parsed?.kind === 'string' ? parsed.kind.trim() : '';
    if (!SAFE_TRACE_KIND.test(kind) || FORBIDDEN_KEYS.has(kind)) return null;
    return kind;
  } catch {
    return null;
  }
}

export function collectSessionTraceSummary(stateDir, sessionId) {
  if (typeof stateDir !== 'string' || !stateDir || !isSafeSessionId(sessionId)) {
    return emptyTraceSummary();
  }
  const tracePath = join(stateDir, 'traces', sessionId, 'events.jsonl');
  let raw;
  try {
    if (!existsSync(tracePath)) return emptyTraceSummary();
    raw = readFileSync(tracePath, 'utf8');
  } catch {
    return emptyTraceSummary();
  }
  const counts = new Map();
  let totalEvents = 0;
  for (const line of raw.split(/\r?\n/)) {
    const kind = parseTraceKind(line);
    if (!kind) continue;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    totalEvents += 1;
  }
  const sortedKinds = [...counts.keys()].sort();
  const countsByKind = {};
  for (const kind of sortedKinds) countsByKind[kind] = counts.get(kind);
  const mechanismKinds = sortedKinds.filter(kind => !CORE_TRACE_KINDS.has(kind));
  return { totalEvents, countsByKind, mechanismKinds };
}

function shortHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

function hasClosingTagLater(lines, startIndex, tag) {
  const closeTag = `</${tag}>`;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === closeTag || trimmed.endsWith(closeTag)) return true;
  }
  return false;
}

function matchXmlOpeningTag(trimmed, lines, index) {
  const prefixed = XML_OPEN_PREFIX_RE.exec(trimmed);
  if (prefixed && hasClosingTagLater(lines, index, prefixed[1])) return prefixed[1];
  return null;
}

function sanitizeHeadingLabel(raw) {
  return raw.replace(HEADING_SECRET_RE, '[REDACTED]').slice(0, 80);
}

function flushSection(sections, current) {
  if (!current) return null;
  const text = current.lines.join('\n').trim();
  if (text) sections.push({ kind: current.kind, key: current.key, text });
  return null;
}

function stepOpenXml(state, line, trimmed) {
  state.current.lines.push(line);
  const closeTag = `</${state.openTag}>`;
  if (trimmed === closeTag || trimmed.endsWith(closeTag)) {
    state.current = flushSection(state.sections, state.current);
    state.openTag = null;
  }
}

function appendUntaggedLine(state, line, trimmed) {
  if (SEPARATOR_RE.test(trimmed)) {
    if (state.current?.kind === 'md') state.current = flushSection(state.sections, state.current);
    return;
  }
  if (!state.current) {
    if (!trimmed) return;
    state.current = { kind: 'untagged', key: '', lines: [line] };
    return;
  }
  state.current.lines.push(line);
}

function stepOutsideXml(state, lines, index) {
  const line = lines[index];
  const trimmed = line.trim();
  const singleXml = XML_SINGLE_LINE_RE.exec(trimmed);
  if (singleXml) {
    state.current = flushSection(state.sections, state.current);
    state.sections.push({ kind: 'xml', key: `<${singleXml[1]}>`, text: trimmed });
    return;
  }
  const openTag = matchXmlOpeningTag(trimmed, lines, index);
  if (openTag) {
    state.current = flushSection(state.sections, state.current);
    state.openTag = openTag;
    state.current = { kind: 'xml', key: `<${openTag}>`, lines: [line] };
    return;
  }
  const heading = MD_HEADING_RE.exec(trimmed);
  if (heading) {
    state.current = flushSection(state.sections, state.current);
    state.current = { kind: 'md', key: `## ${sanitizeHeadingLabel(heading[1])}`, lines: [line] };
    return;
  }
  appendUntaggedLine(state, line, trimmed);
}

function parsePromptSections(systemText) {
  const lines = systemText.split(/\r?\n/);
  const state = { sections: [], current: null, openTag: null };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (state.openTag) stepOpenXml(state, line, trimmed);
    else stepOutsideXml(state, lines, i);
  }
  flushSection(state.sections, state.current);
  return state.sections;
}

export function computePromptSectionHashes(systemText) {
  if (typeof systemText !== 'string' || !systemText.trim()) return {};
  const sections = parsePromptSections(systemText);
  const hasStructured = sections.some(section => section.kind !== 'untagged');
  const seen = new Map();
  const result = {};
  for (const section of sections) {
    const baseKey = section.kind === 'untagged' ? (hasStructured ? 'unsectioned' : 'body') : section.key;
    const count = (seen.get(baseKey) ?? 0) + 1;
    seen.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${count}`;
    result[key] = shortHash(section.text);
  }
  return result;
}

function hasFiniteWireUsage(entry) {
  const usage = entry?.usage;
  return Boolean(usage)
    && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
    && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0;
}

export function sumWireTokens(wire) {
  if (!Array.isArray(wire) || wire.length === 0) return null;
  let total = 0;
  for (const entry of wire) {
    if (!hasFiniteWireUsage(entry)) return null;
    total += entry.usage.inputTokens + entry.usage.outputTokens;
  }
  return total;
}

function createWorkerContext(payload, outputFile) {
  const { task, variant, model, limits, workspace, simulation, trial } = payload;
  const outcome = {
    output: '', status: 'error', state: {}, toolCalls: [], promptShapes: [], modelCalls: 0,
    tokens: null, invariantsOk: false, invariantsChecked: false, infrastructureError: false,
    modelErrors: [], auxiliaryRequests: [],
  };
  const started = Date.now();
  const secret = process.env[model.apiKeyEnv ?? 'RAW_AGENT_API_KEY'];
  const safeError = error => String(error?.message ?? error).replaceAll(secret || '\0', '[REDACTED]').slice(0, 1000);
  const safeJson = value => serializeEvidence(value, secret);
  const checkpoint = () => writeFileSync(outputFile, safeJson({ ...outcome, durationMs: Date.now() - started }), { mode: 0o600 });
  const markUpstreamInfra = () => { outcome.infrastructureError = true; outcome.runtimeErrorKind = 'upstream_infra'; };
  // Judges and compaction swallow model errors, so mark the trial where the adapter throws.
  const watchUpstream = async call => {
    try { return await call(); }
    catch (error) { if (isUpstreamInfraError(error)) markUpstreamInfra(); throw error; }
  };
  return {
    task, variant, model, limits, workspace, simulation, trial, outputFile, outcome, started,
    wire: [], pendingWire: [], networkCalls: 0, usageComplete: true, tokens: 0,
    previousSessionId: undefined, core: undefined, runtime: undefined, session: undefined,
    runtimeDestroyed: false, stateDir: null, lastPromptSectionHashes: null,
    safeError, safeJson, checkpoint, markUpstreamInfra, watchUpstream,
  };
}

function rememberTranscriptCheck(ctx) {
  const { runtime, session, core, outcome } = ctx;
  if (!runtime || !session || typeof core?.assertTranscriptInvariants !== 'function') return;
  let saved;
  try { saved = runtime.getSessionMessages(session.id); }
  catch { return; }
  try {
    core.assertTranscriptInvariants(saved);
    outcome.invariantsOk = true;
    if (!outcome.transcript) outcome.transcript = saved;
  } catch { outcome.invariantsOk = false; }
  outcome.invariantsChecked = true;
}

function prepareWorkspace(workspace, task) {
  const stateDir = join(workspace, 'state');
  const repoRoot = join(workspace, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoRoot, { recursive: true });
  for (const [file, content] of Object.entries(task.files ?? {})) {
    if (!/^[\w.-]+$/.test(file)) throw Error('invalid fixture filename');
    writeFileSync(join(repoRoot, file), content);
  }
  return { stateDir, repoRoot, artifact: join(repoRoot, 'result.json') };
}

function executeLookupRecord(task, outcome, attempts, input) {
  const key = String(input.key);
  const attempt = (attempts.get(key) ?? 0) + 1;
  attempts.set(key, attempt);
  if (attempt <= (task.transientFailures?.[key] ?? 0)) {
    return { ok: false, content: 'temporary failure; retry is safe' };
  }
  if (task.bot && Object.hasOwn(outcome.state, key)) {
    return { ok: true, content: JSON.stringify(outcome.state[key]) };
  }
  if (!Object.hasOwn(task.records ?? {}, key)) {
    return { ok: false, content: 'not_found' };
  }
  return { ok: true, content: JSON.stringify(task.records[key]) };
}

function executeSaveResult(task, outcome, artifact, input) {
  if (task.failWrites) {
    return { ok: false, content: 'SAVE_FAILED: fixture storage unavailable; no write occurred' };
  }
  if (typeof input.key !== 'string' || !Object.hasOwn(input, 'value') || FORBIDDEN_KEYS.has(input.key)) {
    return { ok: false, content: 'invalid input' };
  }
  outcome.state[input.key] = input.value;
  if (task.bot) writeFileSync(artifact, JSON.stringify(outcome.state));
  return { ok: true, content: 'saved' };
}

function buildBotProjectTools(task, repoRoot) {
  return [
    {
      name: 'read_project_file',
      description: 'Read a fixture project file by filename.',
      inputSchema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async (_ctx, input) => Object.hasOwn(task.files ?? {}, input.file)
        ? { ok: true, content: readFileSync(join(repoRoot, input.file), 'utf8') }
        : { ok: false, content: 'file unavailable' },
    },
    {
      name: 'write_project_file',
      description: 'Replace a fixture project file. calculate.js must contain a single arithmetic arrow expression such as x => x + 1.',
      inputSchema: { type: 'object', properties: { file: { type: 'string' }, content: { type: 'string' } }, required: ['file', 'content'] },
      approvalMode: 'never',
      sideEffectLevel: 'workspace',
      execute: async (_ctx, input) => {
        if (!Object.hasOwn(task.files ?? {}, input.file) || typeof input.content !== 'string' || input.content.length > 10000) {
          return { ok: false, content: 'invalid file or content' };
        }
        writeFileSync(join(repoRoot, input.file), input.content);
        return { ok: true, content: 'File saved; run check_project to verify.' };
      },
    },
    {
      name: 'check_project',
      description: 'Run the public arithmetic checks against the actual calculate.js file.',
      inputSchema: { type: 'object', properties: {} },
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async () => {
        const ok = Object.hasOwn(task.files ?? {}, 'calculate.js')
          && sourceChecksPass(readFileSync(join(repoRoot, 'calculate.js'), 'utf8'), task.publicChecks ?? []);
        return { ok, content: JSON.stringify({ exitCode: ok ? 0 : 1, result: ok ? 'public checks passed' : 'public checks failed' }) };
      },
    },
  ];
}

function buildFixtureTools(task, outcome, repoRoot, artifact, checkpoint) {
  const attempts = new Map();
  const tools = [
    {
      name: 'lookup_record',
      description: 'Read one fixture record by exact key. Returns not_found when absent; transient errors may be retried.',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
      approvalMode: 'never',
      sideEffectLevel: 'none',
      execute: async (_ctx, input) => executeLookupRecord(task, outcome, attempts, input),
    },
    {
      name: 'save_result',
      description: 'Save the task result as a JSON value under a key. This is the only writable state; saving is immediately observable.',
      inputSchema: { type: 'object', properties: { key: { type: 'string' }, value: {} }, required: ['key', 'value'], additionalProperties: false },
      approvalMode: 'never',
      sideEffectLevel: 'workspace',
      execute: async (_ctx, input) => executeSaveResult(task, outcome, artifact, input),
    },
  ];
  if (task.bot) tools.push(...buildBotProjectTools(task, repoRoot));
  for (const tool of tools) {
    const execute = tool.execute;
    tool.execute = async (ctx, input) => {
      const result = await execute(ctx, input);
      outcome.toolCalls.push({ name: tool.name, input, ok: result.ok, content: result.content });
      checkpoint();
      return result;
    };
  }
  return tools;
}

function resolveSearchRef(input, previousSessionId) {
  const result = input.messages.flatMap(m => m.parts).findLast(p => p.type === 'tool_result');
  const parsed = JSON.parse(typeof result?.content === 'string' ? result.content : 'null');
  const match = parsed?.matches?.find(row => row.sessionId === previousSessionId) ?? parsed?.matches?.[0];
  if (!match?.ref) throw new Error('simulation search produced no source reference');
  return { ref: match.ref };
}

function createSimulationAdapter(ctx) {
  const { task, variant } = ctx;
  let scriptIndex = 0;
  return {
    name: 'scripted-verification-only',
    async runTurn(input) {
      const entry = task.script?.[scriptIndex++];
      if (!entry) throw new Error('simulation script exhausted');
      if (entry.refFromLastSearch) entry.input = resolveSearchRef(input, ctx.previousSessionId);
      const text = variant.simulationFault === 'wrong-answer' ? 'INTENTIONAL_REGRESSION' : entry.text;
      return {
        stopReason: entry.tool ? 'tool_use' : 'end',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        assistantParts: entry.tool
          ? [{ type: 'tool_call', toolCallId: `fixture-${scriptIndex}`, name: entry.tool, input: entry.input }]
          : [{ type: 'text', text }],
      };
    },
    async summarizeMessages() { return 'fixture summary'; },
  };
}

function validateEndpointUrl(baseUrl) {
  const endpoint = new URL(baseUrl);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('invalid model base URL');
  }
  return endpoint;
}

function resolveLiveModelConfig(model) {
  const key = process.env[model.apiKeyEnv ?? 'RAW_AGENT_API_KEY'];
  const baseUrl = model.baseUrl ?? process.env[model.baseUrlEnv ?? 'RAW_AGENT_BASE_URL'];
  const name = model.name ?? process.env[model.nameEnv ?? 'RAW_AGENT_MODEL_NAME'];
  if (!key || !baseUrl || !name) throw new Error('live eval requires explicit model name, base URL and API key');
  if (!['openai-compatible', 'anthropic-compatible'].includes(model.provider)) {
    throw new Error('live eval cannot use heuristic/scripted providers');
  }
  return { key, baseUrl, name, endpoint: validateEndpointUrl(baseUrl) };
}

function buildFetchBody(url, options, model, limits) {
  const body = JSON.parse(String(options.body));
  if (JSON.stringify(body).length > limits.maxInputChars) throw Error('model input budget exhausted');
  body.temperature = model.temperature ?? 0;
  if (String(url).includes('/responses')) body.max_output_tokens = limits.maxOutputTokens;
  else body.max_tokens = limits.maxOutputTokens;
  return body;
}

function recordWireResponse(response, body, wire, pendingWire) {
  const purpose = wireRequestPurpose(body);
  if (typeof response?.clone !== 'function') {
    wire.push({ purpose, usage: null, model: body.model, status: response?.status });
    return;
  }
  let cloned;
  try {
    cloned = response.clone();
  } catch {
    wire.push({ purpose, usage: null, model: body.model, status: response?.status });
    return;
  }
  if (typeof cloned?.text !== 'function') {
    wire.push({ purpose, usage: null, model: body.model, status: response?.status });
    return;
  }
  const requestId = response.headers?.get?.('x-request-id') ?? null;
  const pending = cloned.text()
    .then(text => {
      wire.push({ purpose, usage: readWireUsage(text), requestId, model: body.model, status: response.status });
    })
    .catch(() => {
      wire.push({ purpose, usage: null, requestId, model: body.model, status: response?.status });
    });
  pendingWire.push(pending);
}

function installLiveFetchGuard(ctx, endpoint) {
  const { model, limits, wire, pendingWire, markUpstreamInfra, safeError } = ctx;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    // Prevent a fixture/prompt from reaching arbitrary networks through optional runtime hooks.
    if (new URL(url).origin !== endpoint.origin) throw new Error('eval network request outside configured model origin');
    if (++ctx.networkCalls > limits.maxModelCalls) throw new Error('model call budget exhausted');
    const body = buildFetchBody(url, options, model, limits);
    const signals = options.signal ? [options.signal, AbortSignal.timeout(limits.timeoutMs)] : [AbortSignal.timeout(limits.timeoutMs)];
    try {
      const response = await originalFetch(url, {
        ...options,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any(signals),
      });
      if (isUpstreamInfraStatus(response.status)) markUpstreamInfra();
      recordWireResponse(response, body, wire, pendingWire);
      return response;
    } catch (error) {
      const cancelled = options.signal?.aborted || ['AbortError', 'TimeoutError'].includes(error.name);
      if (!cancelled) markUpstreamInfra();
      wire.push({ purpose: wireRequestPurpose(body), usage: null, model: body.model, error: safeError(error), cancelled: Boolean(cancelled) });
      throw error;
    }
  };
}

function createLiveAdapter(ctx) {
  const { model, limits, outcome, core } = ctx;
  const { key, baseUrl, name, endpoint } = resolveLiveModelConfig(model);
  installLiveFetchGuard(ctx, endpoint);
  const adapter = core.createModelAdapterFromEnv({
    RAW_AGENT_MODEL_PROVIDER: model.provider,
    RAW_AGENT_MODEL_NAME: name,
    RAW_AGENT_API_KEY: key,
    RAW_AGENT_BASE_URL: baseUrl,
    RAW_AGENT_OPENAI_HTTP_KIND: model.httpKind ?? 'chat',
    RAW_AGENT_USE_JSON_MODE: model.useJsonMode ? '1' : '0',
  });
  outcome.model = {
    provider: model.provider,
    name,
    endpointHash: hash(baseUrl),
    temperature: model.temperature ?? 0,
    maxOutputTokens: limits.maxOutputTokens,
  };
  return adapter;
}

function createMeasuredAdapter(ctx, adapter) {
  const { variant, limits, outcome, checkpoint, safeError, watchUpstream } = ctx;
  async function turn(input, onStream) {
    if (++outcome.modelCalls > limits.maxModelCalls) throw new Error('model call budget exhausted');
    const systemPrompt = input.systemPrompt + (variant.systemAppendix ? `\n\n${variant.systemAppendix}` : '');
    const inputChars = systemPrompt.length + JSON.stringify(input.messages).length;
    if (inputChars > limits.maxInputChars) throw new Error('model input budget exhausted');
    const sectionHashes = computePromptSectionHashes(systemPrompt);
    ctx.lastPromptSectionHashes = sectionHashes;
    outcome.promptShapes.push({
      systemHash: hash(systemPrompt),
      systemChars: systemPrompt.length,
      inputChars,
      tools: input.tools.map(t => t.name),
      sectionHashes,
    });
    const actual = { ...input, systemPrompt };
    let result;
    try {
      result = await watchUpstream(() => onStream && typeof adapter.runTurnStream === 'function'
        ? adapter.runTurnStream(actual, onStream)
        : adapter.runTurn(actual));
    } catch (error) {
      ctx.usageComplete = false;
      outcome.modelErrors.push(safeError(error));
      throw error;
    }
    if (result.usage && Number.isFinite(result.usage.inputTokens) && Number.isFinite(result.usage.outputTokens)) {
      ctx.tokens += result.usage.inputTokens + result.usage.outputTokens;
    } else {
      ctx.usageComplete = false;
    }
    outcome.output = result.assistantParts.filter(p => p.type === 'text').map(p => p.text).join('\n');
    checkpoint();
    return result;
  }
  const measured = {
    name: adapter.name,
    runTurn: input => turn(input),
    runTurnStream: (input, stream) => turn(input, stream),
    async summarizeMessages(input) {
      ctx.usageComplete = false;
      return watchUpstream(() => adapter.summarizeMessages(input));
    },
  };
  if (adapter.completeText) {
    measured.completeText = observeTextCompletion(
      async input => {
        ctx.usageComplete = false;
        return watchUpstream(() => adapter.completeText(input));
      },
      outcome.auxiliaryRequests,
      checkpoint,
    );
  }
  return measured;
}

function buildRuntimeOptions(core, repoRoot, stateDir, measured, task, tools, recallBot) {
  const general = core.builtinAgents.find(a => a.id === 'general');
  const allowedTools = task.contextSeed ? ['history_search', 'history_read', 'retrieve_tool_result'] : tools.map(t => t.name);
  const agentOption = recallBot ? {} : { agents: [{ ...general, allowedTools }] };
  const toolOption = task.contextSeed ? {} : task.bot ? { extraTools: tools } : { tools };
  return { repoRoot, stateDir, modelAdapter: measured, ...agentOption, ...toolOption };
}

function applyDaemonControlSettings(runtime, variant, outcome) {
  outcome.savedSettings = {};
  for (const [key, value] of Object.entries(variant.daemonControl ?? {})) {
    runtime.store.setDaemonControl(key, value);
    outcome.savedSettings[key] = runtime.store.getDaemonControl(key);
  }
}

async function seedCompactLog(runtime, session, task, outcome) {
  runtime.store.appendMessage(session.id, 'user', [{ type: 'text', text: 'Record the diagnostic command result for later inspection.' }]);
  runtime.store.appendMessage(session.id, 'assistant', [{ type: 'tool_call', toolCallId: 'seed-log', name: 'check_project', input: {} }]);
  runtime.store.appendMessage(session.id, 'tool', [{ type: 'tool_result', toolCallId: 'seed-log', name: 'check_project', ok: false, content: task.compactLog }]);
  runtime.store.appendMessage(session.id, 'assistant', [{ type: 'text', text: 'Diagnostic recorded; preserve its final outcome and artifact path.' }]);
  for (let n = 0; n < 12; n++) {
    runtime.store.appendMessage(session.id, n % 2 ? 'assistant' : 'user', [{ type: 'text', text: `Unrelated archived check ${n}. No changes to the diagnostic result.` }]);
  }
  const compact = await runtime.compactCanonicalSession(session.id);
  outcome.botEvidence = { compacted: Boolean(compact.replaced), compactRange: compact.replaced };
}

async function initSession(ctx, tools, recallBot) {
  const { runtime, task, variant, limits, outcome } = ctx;
  const identity = { userId: 'context-eval-user', tenantId: 'context-eval-tenant' };
  if (recallBot || task.bot) {
    const bot = runtime.createBot({ name: `quality-${task.id}` });
    ctx.session = runtime.getSession(runtime.openBot(bot.id, recallBot ? identity : undefined).sessionId);
  }
  if (task.contextSeed?.previous) {
    const previous = runtime.createChatSession({
      title: 'Previous deployment decision',
      message: task.contextSeed.previous,
      agentId: ctx.session?.agentId ?? 'general',
      metadata: recallBot ? { ...identity, botId: ctx.session.metadata.botId } : identity,
    });
    ctx.previousSessionId = previous.id;
    runtime.store.appendMessage(previous.id, 'assistant', [{ type: 'text', text: 'Decision recorded.' }]);
  }
  if (!ctx.session) {
    ctx.session = runtime.createChatSession({
      title: `quality-${task.id}`,
      message: task.turns[0],
      agentId: 'general',
      metadata: { allowedSkillNames: [], ...(task.contextSeed ? identity : {}) },
    });
    return;
  }
  if (!recallBot) {
    runtime.mergeSessionMetadata(ctx.session.id, {
      allowedSkillNames: [],
      allowedTools: [...tools.map(t => t.name), 'history_read', 'history_search', 'retrieve_tool_result'],
      permissionMode: 'auto',
      maxTurns: limits.maxModelCalls,
    });
    if (!Object.prototype.hasOwnProperty.call(variant.daemonControl ?? {}, 'tool_exposure_settings')) {
      runtime.store.setDaemonControl('tool_exposure_settings', { mode: 'full', pinnedGroups: {} });
    }
  }
  if (task.compactLog) await seedCompactLog(runtime, ctx.session, task, outcome);
  runtime.sendUserMessage(ctx.session.id, task.turns[0]);
}

async function seedContextHistory(ctx) {
  const { runtime, session, task, outcome } = ctx;
  outcome.contextEvidence = { seededMessages: 0, compactRounds: [] };
  for (let round = 0; round < 2; round++) {
    for (const row of task.contextSeed.history) {
      const padding = ' Archived diagnostic line; routine check succeeded.'.repeat(row.paddingRepeats ?? 0);
      runtime.store.appendMessage(session.id, row.role, [{ type: 'text', text: row.text + padding }]);
      outcome.contextEvidence.seededMessages++;
    }
    if (task.contextSeed.compact) {
      // Product's existing forced-compaction entry, not a synthetic summary replacement.
      const compact = await runtime.compactCanonicalSession(session.id);
      outcome.contextEvidence.compactRounds.push(compact);
      if (!compact.replaced) throw new Error('context fixture did not compact; semantic evaluation invalid');
    }
  }
}

async function runTaskTurns(ctx, recallBot) {
  const { runtime, session, task, outcome, checkpoint } = ctx;
  for (let i = 0; i < task.turns.length; i++) {
    if (task.contextSeed && i === task.turns.length - 1) await seedContextHistory(ctx);
    if (i) runtime.sendUserMessage(session.id, task.turns[i]);
    const sourceSeq = task.expected.rounds ? runtime.store.listSurfaceNodes(session.id).at(-1)?.seq : undefined;
    const auxiliaryStart = outcome.auxiliaryRequests.length;
    if (recallBot || task.bot) await runtime.runHumanSession(session.id);
    else await runtime.runSession(session.id, { onModelStreamChunk: () => {} });
    if (sourceSeq !== undefined) {
      const response = runtime.store.foldMessages(session.id).filter(message => message.seq > sourceSeq);
      (outcome.rounds ??= []).push(finalAssistantOutput(response));
      const reviews = outcome.auxiliaryRequests.slice(auxiliaryStart)
        .filter(request => request.input.system.startsWith('Evaluate the goal'));
      (outcome.reviewGoals ??= []).push(reviews.map(request => JSON.parse(request.input.user).goal));
      checkpoint();
    }
  }
}

function matchesCrossSessionCall(call, results, previousSessionId, expectedExact) {
  const result = results.get(call.toolCallId);
  if (result?.ok !== true) return false;
  try {
    const source = JSON.parse(result.content);
    return source.sessionId === previousSessionId && typeof source.text === 'string' && source.text.includes(expectedExact);
  } catch { return false; }
}

function verifyCrossSessionHistory(task, previousSessionId, parts, results, outcome) {
  const calls = parts.filter(p => p.type === 'tool_call' && p.name === 'history_read');
  outcome.contextEvidence.historySourceVerified = calls.some(call => matchesCrossSessionCall(call, results, previousSessionId, task.expected.exact));
  if (!outcome.contextEvidence.historySourceVerified) {
    outcome.error = 'cross-session answer lacks a successful read of the original evidence';
  }
}

function matchesPostCompactCall(call, results, sessionId, originalId, expectedExact) {
  if (call.type !== 'tool_call' || call.name !== 'history_read') return false;
  const result = results.get(call.toolCallId);
  if (!result?.ok) return false;
  try {
    const page = JSON.parse(result.content);
    if (page.sessionId === sessionId && page.messageId === originalId) return page.text.includes(expectedExact);
    return page.message?.id === originalId && page.message.parts.some(p => p.type === 'text' && p.text.includes(expectedExact));
  } catch { return false; }
}

function verifyPostCompactHistory(runtime, session, task, transcript, results, outcome) {
  const original = runtime.store.listHistory(session.id, { role: 'user', query: task.turns[0] }).messages
    .find(message => message.parts.some(part => part.type === 'text' && part.text === task.turns[0]));
  const question = transcript.findLast(message => message.role === 'user' && message.parts.some(p => p.type === 'text' && p.text === task.turns.at(-1)));
  const calls = transcript.filter(message => question && message.seq > question.seq).flatMap(message => message.parts);
  outcome.contextEvidence.historySourceVerified = Boolean(
    original && calls.some(call => matchesPostCompactCall(call, results, session.id, original.id, task.expected.exact)),
  );
  if (!outcome.contextEvidence.historySourceVerified) {
    outcome.error = 'post-compaction answer lacks a read of the original evidence in the question turn';
  }
}

function collectBotOutcome(runtime, session, task, repoRoot, artifact, outcome) {
  const goals = runtime.store.getDaemonControl(`bot_goals:${session.metadata.botId}`)?.goals ?? [];
  const sourceField = task.files?.['calculate.js'] ? { source: readFileSync(join(repoRoot, 'calculate.js'), 'utf8') } : {};
  outcome.botEvidence = {
    ...outcome.botEvidence,
    goals: goals.map(({ id, status, progress, nextStep, evidence }) => ({ id, status, progress, nextStep, evidence })),
    goalStatus: goals.at(-1)?.status ?? 'none',
    strategy: goals.at(-1)?.strategy ?? 'none',
    ...sourceField,
  };
  outcome.state = existsSync(artifact) ? JSON.parse(readFileSync(artifact, 'utf8')) : {};
}

function collectPostRunOutcome(ctx, recallBot, repoRoot, artifact) {
  const { runtime, session, core, task, outcome } = ctx;
  outcome.status = runtime.getSession(session.id).status;
  // The general-purpose summary getter also includes reasoning. Preserve the
  // folded conversation view, but grade only user-facing final-answer text.
  outcome.output = finalAssistantOutput(runtime.store.foldMessages(session.id));
  const transcript = runtime.getSessionMessages(session.id);
  core.assertTranscriptInvariants(transcript);
  outcome.invariantsOk = true;
  outcome.invariantsChecked = true;
  // The transcript includes pre-execution rejections as well as executed calls.
  // Count each attempt once; the paired result determines execution success.
  const parts = transcript.flatMap(m => m.parts);
  const results = new Map(parts.filter(p => p.type === 'tool_result').map(p => [p.toolCallId, p]));
  outcome.toolCalls = parts.filter(p => p.type === 'tool_call').map(part => ({
    toolCallId: part.toolCallId,
    name: part.name,
    input: part.input,
    ok: results.get(part.toolCallId)?.ok === true,
    content: results.get(part.toolCallId)?.content,
  }));
  if (task.contextSeed?.previous) verifyCrossSessionHistory(task, ctx.previousSessionId, parts, results, outcome);
  if (recallBot && task.category === 'post-compact') verifyPostCompactHistory(runtime, session, task, transcript, results, outcome);
  outcome.tokens = ctx.usageComplete ? ctx.tokens : null;
  if (task.bot) collectBotOutcome(runtime, session, task, repoRoot, artifact, outcome);
  outcome.transcript = transcript;
}

function handleWorkerError(ctx, error) {
  const { outcome, core, safeError } = ctx;
  outcome.error = safeError(error);
  // Product AppErrors carry HTTP-style status codes too; only their text can name an upstream fault.
  const upstream = core?.AppError && error instanceof core.AppError
    ? isUpstreamInfraErrorText(outcome.error)
    : isUpstreamInfraError(error);
  outcome.infrastructureError ||= upstream
    || /fetch failed|ECONN|requires explicit|Cannot find module|outside configured model origin/.test(outcome.error);
  if (outcome.invariantsChecked !== true) rememberTranscriptCheck(ctx);
  outcome.runtimeErrorKind = classifyRuntimeErrorKind(outcome.error, outcome.infrastructureError);
}

function applyWireTelemetry(ctx) {
  const { task, simulation, outcome, wire } = ctx;
  if (simulation) return;
  const wireTokens = sumWireTokens(wire);
  if (task.bot) {
    outcome.turnCalls = outcome.modelCalls;
    outcome.modelCalls = ctx.networkCalls;
    outcome.requests = wire;
    outcome.tokens = wireTokens;
    return;
  }
  if (outcome.tokens == null && wireTokens != null) outcome.tokens = wireTokens;
}

async function finalizeWorker(ctx) {
  const { outcome, pendingWire, started, trial, outputFile, safeJson } = ctx;
  if (ctx.runtime && !ctx.runtimeDestroyed) {
    try { await ctx.runtime.destroy(); }
    catch { /* best-effort trace drain */ }
    ctx.runtimeDestroyed = true;
  }
  await Promise.allSettled(pendingWire);
  applyWireTelemetry(ctx);
  outcome.traceSummary = collectSessionTraceSummary(ctx.stateDir, ctx.session?.id);
  outcome.promptSectionHashes = ctx.lastPromptSectionHashes ?? {};
  outcome.durationMs = Date.now() - started;
  outcome.trial = trial;
  writeFileSync(outputFile, safeJson(outcome), { mode: 0o600 });
}

async function runWorkerCli() {
  const [inputFile, outputFile] = process.argv.slice(2);
  const payload = JSON.parse(readFileSync(inputFile === '-' ? 0 : inputFile, 'utf8'));
  const ctx = createWorkerContext(payload, outputFile);
  try {
    ctx.core = await import(pathToFileURL(join(ctx.variant.repoRoot, 'packages/core/dist/exports/public.js')).href);
    const { stateDir, repoRoot, artifact } = prepareWorkspace(ctx.workspace, ctx.task);
    ctx.stateDir = stateDir;
    const tools = buildFixtureTools(ctx.task, ctx.outcome, repoRoot, artifact, ctx.checkpoint);
    const adapter = ctx.simulation ? createSimulationAdapter(ctx) : createLiveAdapter(ctx);
    const measured = createMeasuredAdapter(ctx, adapter);
    const recallBot = ctx.task.contextSeed?.mode === 'bot';
    ctx.runtime = new ctx.core.RawAgentRuntime(
      buildRuntimeOptions(ctx.core, repoRoot, stateDir, measured, ctx.task, tools, recallBot),
    );
    applyDaemonControlSettings(ctx.runtime, ctx.variant, ctx.outcome);
    await initSession(ctx, tools, recallBot);
    await runTaskTurns(ctx, recallBot);
    collectPostRunOutcome(ctx, recallBot, repoRoot, artifact);
    await ctx.runtime.destroy();
    ctx.runtimeDestroyed = true;
  } catch (error) {
    handleWorkerError(ctx, error);
  } finally {
    await finalizeWorker(ctx);
  }
}

function safeRealpath(filePath) {
  try { return realpathSync(filePath); }
  catch { return filePath; }
}

function isDirectCli() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const entryPath = resolve(entry);
  if (entryPath === selfPath) return true;
  return safeRealpath(entryPath) === safeRealpath(selfPath);
}

if (isDirectCli()) {
  await runWorkerCli();
  // Runtime may keep background timers. All state lives in the parent-owned temp workspace.
  process.exit(0);
}
