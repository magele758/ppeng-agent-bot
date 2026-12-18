import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { AuthStore, RawAgentRuntime } from '../dist/index.js';
import { AttachmentIngestService } from '../dist/ingestion/attachment-ingest-service.js';
import { storeAttachmentStream } from '../dist/ingestion/stream-store.js';
import {
  INGESTION_SETTINGS_KEY,
  LEGACY_DEFAULT_DOWNLOAD_MAX_BYTES,
  readIngestionSettings,
  writeIngestionSettings
} from '../dist/ingestion/settings.js';
import { createLogger } from '../dist/logger.js';
import { SqliteStateStore } from '../dist/storage.js';
import { createDaemonApp } from '../../../apps/daemon/dist/app.js';

const AC = '[AC:unlimited-file-multiturn-extract#AC-1]';
const JSON_BODY_LIMIT = 2_000_000;

function openSvc() {
  const dir = mkdtempSync(join(tmpdir(), 'stream-up-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const svc = new AttachmentIngestService({ store, stateDir: dir, log: createLogger('stream-up-test') });
  const session = store.createSession({ title: 'stream', mode: 'chat', agentId: 'general' });
  return {
    dir,
    store,
    svc,
    session,
    close() {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function partials(dir) {
  const hits = [];
  const walk = (current) => {
    if (!existsSync(current)) return;
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.name.endsWith('.partial')) hits.push(path);
    }
  };
  walk(dir);
  return hits;
}

function chunked(payload, size) {
  const chunks = [];
  for (let offset = 0; offset < payload.length; offset += size) {
    chunks.push(payload.subarray(offset, Math.min(offset + size, payload.length)));
  }
  return Readable.from(chunks);
}

function statusOf(err) {
  assert.ok(err && typeof err === 'object');
  return err.statusCode;
}

test(`${AC} chunked upload above 3MB bypasses the 2MB JSON cap and checks SHA-256`, async () => {
  const env = openSvc();
  try {
    assert.equal(readIngestionSettings(env.store).maxBytes, 0);
    const payload = Buffer.alloc(3 * 1024 * 1024 + 17);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    const sha = createHash('sha256').update(payload).digest('hex');
    assert.ok(payload.toString('base64').length > JSON_BODY_LIMIT);
    const saved = await env.svc.ingestStream(env.session.id, chunked(payload, 64 * 1024), {
      fileName: 'big.bin',
      mimeType: 'application/octet-stream',
      expectedSha256: sha
    });
    assert.equal(saved.attachment.sha256, sha);
    assert.equal(saved.attachment.sizeBytes, payload.length);
    assert.equal(saved.attachment.localRelPath?.endsWith('.partial'), false);
    const onDisk = await readFile(join(env.dir, saved.attachment.localRelPath));
    assert.equal(createHash('sha256').update(onDisk).digest('hex'), sha);
    assert.match(saved.attachment.emitText ?? '', /并非全文/);
    assert.match(saved.attachment.emitText ?? '', /read_chat_attachment/);
    assert.match(saved.attachment.emitText ?? '', /search_chat_attachment/);
    assert.ok(saved.attachment.structure);
    assert.deepEqual(partials(env.dir), []);
  } finally {
    env.close();
  }
});

test(`${AC} a positive maxBytes soft quota returns 413 and deletes the partial`, async () => {
  const env = openSvc();
  try {
    writeIngestionSettings(env.store, { maxBytes: 64 * 1024 });
    const payload = Buffer.alloc(96 * 1024, 7);
    await assert.rejects(
      () => env.svc.ingestStream(env.session.id, chunked(payload, 64 * 1024), { fileName: 'over.bin' }),
      (err) => statusOf(err) === 413
    );
    assert.deepEqual(partials(env.dir), []);
    assert.equal(env.store.listAttachmentsForSession(env.session.id).length, 0);
  } finally {
    env.close();
  }
});

test(`${AC} diskReserveBytes shortfall returns 507 and leaves no partial`, async () => {
  const env = openSvc();
  try {
    const partial = join(env.dir, 'reserve.partial');
    const finalPath = join(env.dir, 'reserve.bin');
    await assert.rejects(
      () =>
        storeAttachmentStream({
          request: Readable.from([Buffer.from('hello')]),
          absPartial: partial,
          absFinal: finalPath,
          maxBytes: 0,
          diskReserveBytes: Number.MAX_SAFE_INTEGER,
          stateDir: env.dir,
          declaredSize: 5
        }),
      (err) => statusOf(err) === 507 && err.code === 'DISK_RESERVE_EXCEEDED'
    );
    assert.equal(existsSync(partial), false);
    assert.equal(existsSync(finalPath), false);
    await assert.rejects(
      () =>
        env.svc.ingestStream(env.session.id, Readable.from([Buffer.from('x')]), {
          fileName: 'disk.bin',
          declaredSize: Number.MAX_SAFE_INTEGER
        }),
      (err) => statusOf(err) === 507
    );
    assert.deepEqual(partials(env.dir), []);
    assert.equal(env.store.listAttachmentsForSession(env.session.id).length, 0);
  } finally {
    env.close();
  }
});

test(`${AC} a mid-stream abort leaves no partial file and no attachment row`, async () => {
  const env = openSvc();
  try {
    const body = new PassThrough();
    const pending = env.svc.ingestStream(env.session.id, body, { fileName: 'cut.bin' });
    body.write(Buffer.alloc(128 * 1024, 3));
    body.destroy(new Error('client gone'));
    await assert.rejects(pending);
    assert.deepEqual(partials(env.dir), []);
    assert.equal(env.store.listAttachmentsForSession(env.session.id).length, 0);
  } finally {
    env.close();
  }
});

test(`${AC} legacy 10MB without an explicit KV migrates to unlimited`, () => {
  const env = openSvc();
  try {
    env.store.setDaemonControl(INGESTION_SETTINGS_KEY, {
      enabled: true,
      maxBytes: LEGACY_DEFAULT_DOWNLOAD_MAX_BYTES
    });
    assert.equal(readIngestionSettings(env.store).maxBytes, 0);
    writeIngestionSettings(env.store, { maxBytes: LEGACY_DEFAULT_DOWNLOAD_MAX_BYTES });
    assert.equal(readIngestionSettings(env.store).maxBytes, LEGACY_DEFAULT_DOWNLOAD_MAX_BYTES);
  } finally {
    env.close();
  }
});

test(`${AC} stream headers sanitize the file name and reject an empty name`, async () => {
  const env = openSvc();
  try {
    const named = Readable.from([Buffer.from('hi')]);
    named.headers = {
      'x-file-name': encodeURIComponent('../../etc/passwd\u0000.txt'),
      'x-file-mime': 'text/plain'
    };
    const saved = await env.svc.ingestStream(env.session.id, named);
    assert.equal(saved.attachment.fileName, 'passwd.txt');
    const empty = Readable.from([Buffer.from('hi')]);
    empty.headers = { 'x-file-name': encodeURIComponent('..') };
    await assert.rejects(() => env.svc.ingestStream(env.session.id, empty), (err) => statusOf(err) === 400);
    assert.equal(env.store.listAttachmentsForSession(env.session.id).length, 1);
  } finally {
    env.close();
  }
});

test(`${AC} a checksum mismatch deletes the partial and does not record the upload`, async () => {
  const env = openSvc();
  try {
    await assert.rejects(
      () =>
        env.svc.ingestStream(env.session.id, Readable.from([Buffer.from('abc')]), {
          fileName: 'sum.bin',
          expectedSha256: '0'.repeat(64)
        }),
      (err) => statusOf(err) === 422 && err.code === 'CHECKSUM_MISMATCH'
    );
    assert.deepEqual(partials(env.dir), []);
    assert.equal(env.store.listAttachmentsForSession(env.session.id).length, 0);
  } finally {
    env.close();
  }
});

test(`${AC} a small image is stored once and an oversized image stays degraded on disk`, async () => {
  const env = openSvc();
  const previous = process.env.RAW_AGENT_IMAGE_MAX_BYTES;
  try {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    const small = await env.svc.ingestStream(env.session.id, Readable.from([png]), {
      fileName: 'a.png',
      mimeType: 'image/png'
    });
    assert.equal(small.attachment.kind, 'image');
    assert.equal(small.attachment.status, 'ready');
    assert.ok(small.imageAsset?.localRelPath);
    assert.equal(existsSync(join(env.dir, small.imageAsset.localRelPath)), true);
    assert.equal(small.attachment.localRelPath, undefined);
    process.env.RAW_AGENT_IMAGE_MAX_BYTES = '32';
    const big = await env.svc.ingestStream(env.session.id, Readable.from([png]), {
      fileName: 'b.png',
      mimeType: 'image/png'
    });
    assert.equal(big.attachment.status, 'degraded');
    assert.equal(big.attachment.statusReason, 'image_too_large_for_inline');
    assert.equal(existsSync(join(env.dir, big.attachment.localRelPath)), true);
  } finally {
    if (previous === undefined) delete process.env.RAW_AGENT_IMAGE_MAX_BYTES;
    else process.env.RAW_AGENT_IMAGE_MAX_BYTES = previous;
    env.close();
  }
});

test(`${AC} daemon stream route accepts a raw body without readBody`, async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'stream-repo-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'stream-state-'));
  const runtime = new RawAgentRuntime({
    repoRoot,
    stateDir,
    modelAdapter: {
      name: 'idle',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'ok' }] };
      },
      async summarizeMessages() {
        return '';
      }
    }
  });
  let bodyReads = 0;
  const app = createDaemonApp({
    runtime,
    authStore: new AuthStore(runtime.store.db),
    env: {},
    repoRoot,
    config: { storageCtx: {}, domainsMounted: [] },
    pkgName: 'stream',
    pkgVersion: '0.0.0',
    readBody: async () => {
      bodyReads += 1;
      throw new Error('stream route must not buffer the body');
    },
    readBodyLimit: JSON_BODY_LIMIT
  });
  const server = createServer(async (request, response) => {
    try {
      if (!(await app.handle(request, response))) {
        response.statusCode = 404;
        response.end();
      }
    } catch (error) {
      if (response.headersSent || response.writableEnded) return;
      response.statusCode = error.statusCode ?? 500;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ error: error.message, code: error.code }));
    }
  });
  server.requestTimeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const session = runtime.store.createSession({ title: 'http', mode: 'chat', agentId: 'general' });
    const payload = Buffer.concat([Buffer.alloc(JSON_BODY_LIMIT + 32, 9), randomBytes(16)]);
    const sha = createHash('sha256').update(payload).digest('hex');
    const posted = await postRaw(server.address().port, `/api/sessions/${session.id}/attachments/stream`, payload, {
      'x-file-name': 'via-http.bin',
      'x-file-mime': 'application/octet-stream',
      'x-content-sha256': sha,
      'content-length': String(payload.length)
    });
    assert.equal(bodyReads, 0);
    assert.equal(posted.status, 201, posted.text);
    assert.equal(posted.data.attachment.sha256, sha);
    assert.equal(posted.data.attachment.sizeBytes, payload.length);
    const serverSrc = readFileSync(new URL('../../../apps/daemon/src/server.ts', import.meta.url), 'utf8');
    assert.match(serverSrc, /server\.requestTimeout = 0;/);
    assert.match(serverSrc, /server\.headersTimeout = 60_000;/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.destroy();
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

function postRaw(port, path, payload, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode, data, text });
        });
      }
    );
    req.on('error', reject);
    const size = 64 * 1024;
    for (let offset = 0; offset < payload.length; offset += size) {
      req.write(payload.subarray(offset, offset + size));
    }
    req.end();
  });
}
