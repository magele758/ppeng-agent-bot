#!/usr/bin/env node
/**
 * Deterministic parser fuzz. No third-party fuzzer.
 * Parsers run in parser-fuzz-worker.mjs: a synchronous infinite loop never gets back to its own
 * deadline check, so this thread watches the worker's heartbeat and terminates it after HANG_MS.
 * Unit tests call runParserFuzz({ iterations: 200 }). Nightly passes --duration-ms 60000 --seed <run id>.
 * Without --seed the CLI picks a fresh seed and logs it; passing that value back replays the run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isMainThread, Worker } from 'node:worker_threads';

export const HANG_MS = 1000;
const STARTUP_MS = 30_000;
const POLL_MS = 50;
const ALPHABET = 'abc<>"\'/\\{}[]()`;$|:& \n\tjavascript:script<script>';

/** Parser name and the round field it reads, in execution order. PROGRESS.PARSER indexes this list. */
export const FUZZ_PARSERS = [
  ['feedSseBuffer', 'sseText'],
  ['validateA2uiStream', 'messages'],
  ['parseA2uiActionMessageText', 'actionText'],
  ['parseModelToolArguments', 'toolRaw'],
  ['renderMarkdown', 'markdown'],
  ['matchCommandHardline', 'command']
];

/** Int32 slots shared with the worker. RNG is the generator state at the start of the current round. */
export const PROGRESS = { BEAT: 0, ROUND: 1, RNG: 2, PARSER: 3 };

export function mulberry32(seed) {
  let state = seed >>> 0;
  function next() {
    state |= 0;
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  }
  next.state = () => state;
  return next;
}

function randString(rand, maxLen) {
  const length = Math.floor(rand() * maxLen);
  let text = '';
  for (let i = 0; i < length; i += 1) text += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  return text;
}

function pick(rand, values) {
  return values[Math.floor(rand() * values.length)];
}

export function buildRound(rand) {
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

/** Rebuild the input a stopped worker was on. It cannot report it itself. */
function inFlightFailure(progress, error) {
  const [parser, field] = FUZZ_PARSERS[progress[PROGRESS.PARSER]];
  return { parser, input: buildRound(mulberry32(progress[PROGRESS.RNG]))[field], error };
}

async function superviseWorker(worker, progress) {
  let timer;
  try {
    return await new Promise((settle, reject) => {
      const stopped = (error, cause) => {
        if (progress[PROGRESS.BEAT] === 0) reject(new Error(`parser fuzz worker did not start: ${error}`, { cause }));
        else settle({ rounds: progress[PROGRESS.ROUND], failure: inFlightFailure(progress, error) });
      };
      worker.once('message', settle);
      worker.once('error', (error) => stopped(`worker crashed: ${error?.message ?? error}`, error));
      worker.once('exit', (code) => stopped(`worker exited with code ${code} before reporting`));
      let lastBeat = 0;
      let idlePolls = 0;
      // Count polls, not wall time: a stall of this thread must not look like a hung parser.
      timer = setInterval(() => {
        const beat = Atomics.load(progress, PROGRESS.BEAT);
        idlePolls = beat === lastBeat ? idlePolls + 1 : 0;
        lastBeat = beat;
        const limitMs = beat === 0 ? STARTUP_MS : HANG_MS;
        if (idlePolls * POLL_MS >= limitMs) stopped(`hung > ${limitMs}ms, worker terminated`);
      }, POLL_MS);
    });
  } finally {
    clearInterval(timer);
    await worker.terminate();
  }
}

/** checksModule: file URL whose default export replaces checks by parser name (tests inject hangs with it). */
export async function runParserFuzz({ seed = 1, iterations, durationMs, reproPath, checksModule } = {}) {
  const usedSeed = Number(seed) >>> 0;
  const progress = new Int32Array(new SharedArrayBuffer(4 * Object.keys(PROGRESS).length));
  const started = performance.now();
  const worker = new Worker(new URL('./parser-fuzz-worker.mjs', import.meta.url), {
    workerData: { seed: usedSeed, iterations, durationMs, checksModule, progress }
  });
  const { rounds, failure, elapsedMs = performance.now() - started } = await superviseWorker(worker, progress);
  if (!failure) return { ok: true, seed: usedSeed, rounds, elapsedMs };
  const repro = {
    seed: usedSeed,
    round: rounds,
    parser: failure.parser,
    input: failure.input ?? null,
    error: failure.error
  };
  if (reproPath) {
    mkdirSync(dirname(resolve(reproPath)), { recursive: true });
    writeFileSync(reproPath, `${JSON.stringify(repro, null, 2)}\n`);
  }
  return { ok: false, seed: usedSeed, rounds, elapsedMs, repro };
}

/** An explicit seed always wins. Otherwise each CI run or local call explores new inputs. */
export function resolveFuzzSeed(raw, { runId = process.env.GITHUB_RUN_ID, now = Date.now() } = {}) {
  if (raw === undefined) return (Number(runId) || now) >>> 0;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`--seed must be a non-negative integer, got "${raw}"`);
  }
  return Number(raw) >>> 0;
}

function invokedAsCli() {
  const entry = process.argv[1];
  if (!isMainThread || !entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return process.argv[index + 1] ?? '';
}

if (invokedAsCli()) {
  const durationRaw = option('--duration-ms', '');
  const iterationsRaw = option('--iterations', '');
  const seed = resolveFuzzSeed(option('--seed'));
  // Logged before the run so a cancelled job can still be replayed.
  console.error(`[parser-fuzz] seed ${seed}; replay with --seed ${seed}`);
  const result = await runParserFuzz({
    seed,
    durationMs: durationRaw === '' ? undefined : Number(durationRaw),
    iterations: iterationsRaw === '' ? undefined : Number(iterationsRaw),
    reproPath: option('--repro', `${tmpdir()}/parser-fuzz-repro.json`)
  });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
