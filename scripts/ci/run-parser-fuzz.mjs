#!/usr/bin/env node
/**
 * Deterministic parser fuzz. No third-party fuzzer.
 * Unit tests call runParserFuzz({ iterations: 200 }). Nightly passes --duration-ms 60000 --seed <n>.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { feedSseBuffer as feedWebSse } from '../../apps/web-console/lib/sse.ts';
import { renderMarkdown } from '../../apps/web-console/lib/markdown.ts';
import { feedSseBuffer as feedDaemonSse } from '../../packages/daemon-client/src/sse.ts';
import {
  getCatalog,
  parseA2uiActionMessageText,
  validateA2uiStream
} from '../../packages/core/dist/a2ui/index.js';
import { parseModelToolArguments } from '../../packages/agent-loop/dist/model/parse-tool-arguments.js';
import { matchCommandHardline } from '../../packages/core/dist/sandbox/command-hardline.js';

const HANG_MS = 1000;
const ALPHABET = 'abc<>"\'/\\{}[]()`;$|:& \n\tjavascript:script<script>';

export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state |= 0;
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function randString(rand, maxLen) {
  const length = Math.floor(rand() * maxLen);
  let text = '';
  for (let i = 0; i < length; i += 1) text += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  return text;
}

function objectDepth(value) {
  if (value === null || typeof value !== 'object') return 0;
  let maxChild = 0;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) maxChild = Math.max(maxChild, objectDepth(child));
  return maxChild + 1;
}

function pick(rand, values) {
  return values[Math.floor(rand() * values.length)];
}

function buildRound(rand) {
  const catalogs = [
    'https://a2ui.org/specification/v0_9/basic_catalog.json',
    'https://ppeng.dev/agent-core/a2ui/v1',
    'https://evil.example/unregistered',
    '',
    randString(rand, 12)
  ];
  const surfaceId = rand() < 0.2 ? '' : `s${Math.floor(rand() * 3)}`;
  const catalogId = pick(rand, catalogs);
  const kind = Math.floor(rand() * 5);
  let messages;
  if (kind === 0) messages = [{ version: rand() < 0.85 ? 'v0.9' : 'v9', createSurface: { surfaceId, catalogId } }];
  else if (kind === 1) {
    messages = [{
      version: 'v0.9',
      updateComponents: {
        surfaceId,
        components: [{ id: 'root', component: rand() < 0.5 ? 'Text' : 'NotAThing', text: randString(rand, 8) }]
      }
    }];
  } else if (kind === 2) messages = [{ version: 'v0.9', deleteSurface: { surfaceId } }];
  else if (kind === 3) messages = [{ version: 'v0.9', updateDataModel: { surfaceId, path: '/', value: { n: Math.floor(rand() * 5) } } }];
  else messages = [null, { version: 'v0.9', createSurface: { surfaceId, catalogId }, updateComponents: { surfaceId, components: [] } }];

  let toolRaw = '0';
  const depth = Math.floor(rand() * 40);
  for (let i = 0; i < depth; i += 1) toolRaw = `{"k":${toolRaw}}`;
  if (rand() < 0.3) toolRaw = randString(rand, 48);
  if (rand() < 0.1) toolRaw = '{"a":';
  if (rand() < 0.05) toolRaw = null;

  const sseText = pick(rand, [
    'event: ping\ndata: {"n":1}\n\n',
    'event: x\ndata: not-json\n\n',
    randString(rand, 40),
    'event: a\ndata: {"ok":true}\n\npartial',
    '\n\n',
    'event: model\ndata: {"text":"<script>"}\n\n'
  ]);
  const markdown = pick(rand, [
    randString(rand, 80),
    '<script>alert(1)</script>',
    '[x](javascript:alert(1))',
    'javascript:alert(1)',
    '<a href="javascript:alert(1)">x</a>',
    '**bold** <img src=x onerror=alert(1)>',
    '<html><body><script>bad()</script></body></html>'
  ]) + randString(rand, 16);
  const command = pick(rand, [
    '',
    'ls',
    'rm -rf /',
    randString(rand, 60),
    'echo $(whoami)',
    ':(){ :|:& };:',
    `${'('.repeat(Math.floor(rand() * 30))}true${')'.repeat(12)}`
  ]);
  const actionText = rand() < 0.5
    ? `[a2ui:action ${randString(rand, 6) || 'go'}] ${JSON.stringify({ surfaceId: surfaceId || 's', name: 'go', x: 1 })}`
    : randString(rand, 40);
  return { messages, toolRaw, sseText, markdown, command, actionText };
}

function callBounded(parser, input, fn) {
  const started = performance.now();
  try {
    const value = fn();
    if (performance.now() - started > HANG_MS) {
      return { ok: false, parser, input, error: `hung > ${HANG_MS}ms` };
    }
    return { ok: true, value };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return { ok: false, parser, input, error: message, name: error instanceof Error ? error.name : '' };
  }
}

function feedBoth(sseText) {
  const encoded = new TextEncoder().encode(sseText);
  for (const [side, feed] of [['web-console', feedWebSse], ['daemon-client', feedDaemonSse]]) {
    const decoder = new TextDecoder();
    const result = callBounded('feedSseBuffer', { side, sseText }, () => {
      const tail = feed('', encoded, decoder, () => undefined);
      if (typeof tail !== 'string') throw new Error('SSE tail is not a string');
      return tail;
    });
    if (!result.ok) return result;
  }
  return { ok: true };
}

function checkA2ui(messages) {
  const result = callBounded('validateA2uiStream', messages, () => validateA2uiStream(messages));
  if (!result.ok) {
    if (result.name === 'A2uiValidationError') return { ok: true };
    return result;
  }
  for (const surface of result.value.surfaces.values()) {
    if (surface.catalogId && !getCatalog(surface.catalogId)) {
      return { ok: false, parser: 'validateA2uiStream', input: messages, error: `unregistered catalog ${surface.catalogId}` };
    }
  }
  return { ok: true };
}

function checkAction(actionText) {
  const result = callBounded('parseA2uiActionMessageText', actionText, () => parseA2uiActionMessageText(actionText));
  if (!result.ok) return result;
  if (result.value !== undefined && (result.value === null || typeof result.value !== 'object')) {
    return { ok: false, parser: 'parseA2uiActionMessageText', input: actionText, error: 'action was not an object' };
  }
  return { ok: true };
}

function checkTool(toolRaw) {
  const result = callBounded('parseModelToolArguments', toolRaw, () => parseModelToolArguments(toolRaw));
  if (!result.ok) return result;
  const depth = objectDepth(result.value);
  if (depth > 32) {
    return { ok: false, parser: 'parseModelToolArguments', input: toolRaw, error: `tool JSON depth ${depth}` };
  }
  return { ok: true };
}

function checkMarkdown(markdown) {
  const result = callBounded('renderMarkdown', markdown, () => renderMarkdown(markdown));
  if (!result.ok) return result;
  if (typeof result.value !== 'string') {
    return { ok: false, parser: 'renderMarkdown', input: markdown, error: 'markdown output is not a string' };
  }
  if (/<script/i.test(result.value)) {
    return { ok: false, parser: 'renderMarkdown', input: markdown, error: 'unescaped <script' };
  }
  if (/<[^>]*\b(?:href|src|action)\s*=\s*['"]?\s*javascript\s*:/i.test(result.value)) {
    return { ok: false, parser: 'renderMarkdown', input: markdown, error: 'unescaped javascript: url' };
  }
  return { ok: true };
}

function checkHardline(command) {
  const result = callBounded('matchCommandHardline', command, () => matchCommandHardline(command));
  if (!result.ok) return result;
  if (result.value !== null && (typeof result.value !== 'object')) {
    return { ok: false, parser: 'matchCommandHardline', input: command, error: 'hardline match was not an object' };
  }
  return { ok: true };
}

function exercise(round) {
  const steps = [
    () => feedBoth(round.sseText),
    () => checkA2ui(round.messages),
    () => checkAction(round.actionText),
    () => checkTool(round.toolRaw),
    () => checkMarkdown(round.markdown),
    () => checkHardline(round.command)
  ];
  for (const step of steps) {
    const result = step();
    if (!result.ok) return result;
  }
  return null;
}

export async function runParserFuzz({ seed = 1, iterations, durationMs, reproPath } = {}) {
  const rand = mulberry32(Number(seed) >>> 0);
  const roundLimit = Number.isFinite(iterations) && iterations > 0 ? iterations : (Number.isFinite(durationMs) && durationMs > 0 ? Infinity : 200);
  const deadline = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
  const started = performance.now();
  let rounds = 0;
  while (rounds < roundLimit && (deadline === null || performance.now() - started < deadline)) {
    const round = buildRound(rand);
    const failure = exercise(round);
    if (failure) {
      const repro = {
        seed: Number(seed) >>> 0,
        round: rounds,
        parser: failure.parser,
        input: failure.input ?? null,
        error: failure.error
      };
      if (reproPath) {
        mkdirSync(dirname(resolve(reproPath)), { recursive: true });
        writeFileSync(reproPath, `${JSON.stringify(repro, null, 2)}\n`);
      }
      return { ok: false, rounds, elapsedMs: performance.now() - started, repro };
    }
    rounds += 1;
  }
  return { ok: true, rounds, elapsedMs: performance.now() - started };
}

function invokedAsCli() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return process.argv[index + 1];
}

if (invokedAsCli()) {
  const durationRaw = option('--duration-ms', '');
  const iterationsRaw = option('--iterations', '');
  const result = await runParserFuzz({
    seed: Number(option('--seed', '1')),
    durationMs: durationRaw === '' ? undefined : Number(durationRaw),
    iterations: iterationsRaw === '' ? undefined : Number(iterationsRaw),
    reproPath: option('--repro', `${tmpdir()}/parser-fuzz-repro.json`)
  });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
