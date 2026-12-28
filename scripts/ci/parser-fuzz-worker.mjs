/**
 * Worker half of run-parser-fuzz.mjs: runs every parser and its invariants on this thread.
 * It publishes its position before each call so the parent can kill a hang and rebuild the input.
 */
import { performance } from 'node:perf_hooks';
import { parentPort, workerData } from 'node:worker_threads';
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
import { buildRound, FUZZ_PARSERS, HANG_MS, mulberry32, PROGRESS } from './run-parser-fuzz.mjs';

function objectDepth(value) {
  if (value === null || typeof value !== 'object') return 0;
  let maxChild = 0;
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) maxChild = Math.max(maxChild, objectDepth(child));
  return maxChild + 1;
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

function checkSse(sseText) {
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

const { seed, iterations, durationMs, checksModule, progress } = workerData;
const checks = {
  feedSseBuffer: checkSse,
  validateA2uiStream: checkA2ui,
  parseA2uiActionMessageText: checkAction,
  parseModelToolArguments: checkTool,
  renderMarkdown: checkMarkdown,
  matchCommandHardline: checkHardline,
  ...(checksModule ? (await import(checksModule)).default : {})
};

function exercise(round) {
  for (const [index, [parser, field]] of FUZZ_PARSERS.entries()) {
    progress[PROGRESS.PARSER] = index;
    Atomics.add(progress, PROGRESS.BEAT, 1);
    const result = checks[parser](round[field]);
    if (!result.ok) return result;
  }
  return null;
}

const rand = mulberry32(seed);
const deadline = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
const roundLimit = Number.isFinite(iterations) && iterations > 0 ? iterations : (deadline === null ? 200 : Infinity);
const started = performance.now();
let rounds = 0;
let failure = null;
while (rounds < roundLimit && (deadline === null || performance.now() - started < deadline)) {
  progress[PROGRESS.ROUND] = rounds;
  progress[PROGRESS.RNG] = rand.state();
  failure = exercise(buildRound(rand));
  if (failure) break;
  rounds += 1;
}
parentPort.postMessage({ rounds, failure, elapsedMs: performance.now() - started });
