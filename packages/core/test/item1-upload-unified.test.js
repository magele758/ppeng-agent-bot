import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { RawAgentRuntime } from '../dist/index.js';
import { AttachmentIngestService } from '../dist/ingestion/attachment-ingest-service.js';
import { buildAttachmentCard } from '../dist/ingestion/attachment-card.js';
import { chatAttachmentTool } from '../dist/tools/chat-attachment-tool.js';
import { searchChatAttachmentTool } from '../dist/tools/search-chat-attachment-tool.js';
import { createLogger } from '../dist/logger.js';

const AC = '[AC:file-multiimage-session-memory#AC-1]';

function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = Buffer.from(name);
    const payload = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const crc = crc32(payload);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const chunk = Buffer.concat([local, nameBytes, payload]);
    locals.push(chunk);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(payload.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBytes]));
    offset += chunk.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function xlsxBytes(needle) {
  const cell = (row, col, text) => `<c r="${col}${row}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const sheet = `<x:worksheet xmlns:x="urn:sheet"><x:dimension ref="A1:B2"/><sheetData>`
    + `<x:row r="1">${cell(1, 'A', 'name')}${cell(1, 'B', 'qty')}</x:row>`
    + `<x:row r="2">${cell(2, 'A', needle)}${cell(2, 'B', '3')}</x:row>`
    + `</sheetData></x:worksheet>`;
  const workbook = '<x:workbook xmlns:x="urn:workbook" xmlns:r="urn:rels"><x:sheets>'
    + '<x:sheet r:id="id0" name="Upload"/></x:sheets></x:workbook>';
  const rels = '<p:Relationships xmlns:p="urn:rels"><p:Relationship Id="id0" Target="worksheets/s0.xml"/></p:Relationships>';
  return zipStore({
    'xl/workbook.xml': workbook,
    'xl/_rels/workbook.xml.rels': rels,
    'xl/worksheets/s0.xml': sheet
  });
}

function pdfBytes(text) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [4 0 R] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'
  ];
  const stream = Buffer.from(`BT /F1 12 Tf 10 500 Td (${text}) Tj ET`);
  objects.push(Buffer.concat([
    Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
    stream,
    Buffer.from('\nendstream')
  ]));
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let offset = chunks[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(offset);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
    chunks.push(chunk);
    offset += chunk.length;
  }
  chunks.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((value) => `${String(value).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`
  ));
  return Buffer.concat(chunks);
}

function gbkCsvBytes() {
  return Buffer.concat([
    Buffer.from('name,value\n'),
    Buffer.from('d6d0cec4', 'hex'),
    Buffer.from(',8\n')
  ]);
}

function listen(files) {
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '/').split('?')[0].replace(/^\//, ''));
    const body = files.get(name);
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(body.length)
    });
    res.end(body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        href(name) {
          return `http://127.0.0.1:${address.port}/${encodeURIComponent(name)}`;
        },
        close() {
          return new Promise((done) => server.close(() => done()));
        }
      });
    });
  });
}

function openEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'upload-unified-'));
  const runtime = new RawAgentRuntime({ repoRoot: root, stateDir: root });
  const svc = new AttachmentIngestService({ store: runtime.store, stateDir: root, log: createLogger('upload-unified') });
  const session = runtime.createChatSession({ title: 'upload-unified' });
  t.after(async () => {
    await runtime.destroy();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, runtime, svc, session };
}

function toolCtx(env) {
  return {
    session: env.runtime.getSession(env.session.id),
    stateDir: env.root,
    repoRoot: env.root,
    workspaceRoot: env.root,
    agent: { id: 'test' }
  };
}

async function uploadThree(env, origin, fileName, bytes, mimeType) {
  const base64 = await env.svc.ingestBase64(env.session.id, {
    dataBase64: bytes.toString('base64'),
    fileName,
    mimeType
  });
  const stream = await env.svc.ingestStream(env.session.id, Readable.from([bytes]), { fileName, mimeType });
  const url = await env.svc.ingestFromUrl(env.session.id, {
    url: origin.href(fileName),
    fileName,
    mimeType
  });
  return [base64.attachment, stream.attachment, url.attachment];
}

function assertUnified(rows, bytes) {
  const sha = sha256Of(bytes);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.sha256, sha);
    assert.equal(row.sizeBytes, bytes.length);
    assert.ok(row.structure, row.fileName);
    assert.equal(row.structure.extractor, rows[0].structure.extractor);
    assert.notEqual(row.statusReason, 'pdf_placeholder');
  }
}

test(`${AC} base64, stream and local URL share sha256, structure, card, read and search`, async (t) => {
  const env = openEnv(t);
  const csv = Buffer.from('name,qty\ncsv-needle-upload,7\n');
  const xlsx = xlsxBytes('xlsx-needle-upload');
  const pdf = pdfBytes('pdf-needle-upload');
  const gbk = gbkCsvBytes();
  const files = new Map([
    ['rows.csv', csv],
    ['sheet.xlsx', xlsx],
    ['page.pdf', pdf],
    ['gbk.csv', gbk]
  ]);
  const origin = await listen(files);
  t.after(() => origin.close());
  const previousPrivate = process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
  process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = '1';
  t.after(() => {
    if (previousPrivate === undefined) delete process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
    else process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = previousPrivate;
  });

  const csvRows = await uploadThree(env, origin, 'rows.csv', csv, 'text/csv');
  const xlsxRows = await uploadThree(env, origin, 'sheet.xlsx', xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const pdfRows = await uploadThree(env, origin, 'page.pdf', pdf, 'application/pdf');
  const gbkRows = await uploadThree(env, origin, 'gbk.csv', gbk, 'text/csv');
  assertUnified(csvRows, csv);
  assertUnified(xlsxRows, xlsx);
  assertUnified(pdfRows, pdf);
  assertUnified(gbkRows, gbk);

  for (const row of csvRows) {
    assert.equal(row.structure.extractor, 'csv');
    assert.deepEqual(row.structure.csv.columns, ['name', 'qty']);
    assert.match(row.headPreview, /csv-needle-upload/);
  }
  for (const row of xlsxRows) {
    assert.equal(row.structure.extractor, 'xlsx');
    assert.equal(row.structure.xlsx.sheets[0].name, 'Upload');
    assert.match(row.headPreview, /xlsx-needle-upload/);
  }
  for (const row of pdfRows) {
    assert.equal(row.structure.extractor, 'pdf');
    assert.equal(row.structure.pdf.pages, 1);
    assert.equal(row.structure.pdf.hasTextLayer, true);
    assert.match(row.headPreview, /pdf-needle-upload/);
  }
  for (const row of gbkRows) {
    assert.equal(row.encoding, 'gbk');
    assert.equal(row.structure.encoding, 'gbk');
    assert.deepEqual(row.structure.csv.columns, ['name', 'value']);
  }

  const sent = [...csvRows, ...xlsxRows, ...pdfRows, ...gbkRows];
  for (const row of sent) env.runtime.sendUserMessage(env.session.id, `see ${row.fileName}`, { attachmentIds: [row.id] });
  const card = buildAttachmentCard({ store: env.runtime.store, sessionId: env.session.id, maxTokens: 8000 });
  for (const row of sent) assert.match(card, new RegExp(row.id));
  assert.match(card, /header: name, qty/);
  assert.match(card, /Upload/);
  assert.match(card, /1 pages/);

  const reader = chatAttachmentTool(env.runtime.store);
  const searcher = searchChatAttachmentTool(env.runtime.store);
  const ctx = toolCtx(env);
  const samples = [
    { row: csvRows[0], read: { startLine: 2, lineCount: 1 }, needle: 'csv-needle-upload' },
    { row: csvRows[1], read: { startLine: 2, lineCount: 1 }, needle: 'csv-needle-upload' },
    { row: csvRows[2], read: { startLine: 2, lineCount: 1 }, needle: 'csv-needle-upload' },
    { row: xlsxRows[0], read: { startRow: 2, endRow: 2 }, needle: 'xlsx-needle-upload' },
    { row: xlsxRows[1], read: { sheet: 'Upload', startRow: 2, endRow: 2 }, needle: 'xlsx-needle-upload' },
    { row: xlsxRows[2], read: { startRow: 2, endRow: 2 }, needle: 'xlsx-needle-upload' },
    { row: pdfRows[0], read: { pageStart: 1, pageEnd: 1 }, needle: 'pdf-needle-upload' },
    { row: pdfRows[1], read: { pageStart: 1, pageEnd: 1 }, needle: 'pdf-needle-upload' },
    { row: pdfRows[2], read: { pageStart: 1, pageEnd: 1 }, needle: 'pdf-needle-upload' },
    { row: gbkRows[0], read: { startLine: 2, lineCount: 1 }, needle: '中文' }
  ];
  for (const sample of samples) {
    const read = await reader.execute(ctx, { id: sample.row.id, ...sample.read });
    assert.equal(read.ok, true, read.content);
    assert.match(read.content, new RegExp(sample.needle));
    const found = await searcher.execute(ctx, { id: sample.row.id, query: sample.needle });
    assert.equal(found.ok, true, found.content);
    assert.match(found.content, new RegExp(sample.needle));
  }
});

test(`${AC} an oversized image degrades on the navigation card and read_chat_attachment`, async (t) => {
  const env = openEnv(t);
  const previous = process.env.RAW_AGENT_IMAGE_MAX_BYTES;
  process.env.RAW_AGENT_IMAGE_MAX_BYTES = '4';
  t.after(() => {
    if (previous === undefined) delete process.env.RAW_AGENT_IMAGE_MAX_BYTES;
    else process.env.RAW_AGENT_IMAGE_MAX_BYTES = previous;
  });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
  const saved = await env.svc.ingestBase64(env.session.id, {
    dataBase64: png.toString('base64'),
    fileName: 'huge.png',
    mimeType: 'image/png'
  });
  assert.equal(saved.attachment.status, 'degraded');
  assert.equal(saved.attachment.statusReason, 'image_too_large_for_inline');
  assert.equal(saved.attachment.imageAssetId, undefined);
  assert.equal(saved.attachment.kind, 'image');
  env.runtime.sendUserMessage(env.session.id, '大图', { attachmentIds: [saved.attachment.id] });
  const card = buildAttachmentCard({ store: env.runtime.store, sessionId: env.session.id });
  assert.match(card, /degraded: image_too_large_for_inline/);
  const read = await chatAttachmentTool(env.runtime.store).execute(toolCtx(env), { id: saved.attachment.id });
  assert.equal(read.ok, true, read.content);
  const body = JSON.parse(read.content);
  assert.equal(body.file, 'huge.png');
  assert.equal(body.id, saved.attachment.id);
  assert.equal(body.kind, 'image');
  assert.equal(body.sizeBytes, png.length);
  assert.equal(body.status, 'degraded');
  assert.equal(body.reason, 'image_too_large_for_inline');
  assert.notEqual(body.content, '');
  assert.match(body.content, /原件已落盘/);
  assert.match(body.content, /超出内联图片字节大小上限/);
});

test('jsonl uploaded with application/octet-stream extracts unified head via base64, stream and URL [AC:file-multiimage-session-memory#AC-1]', async (t) => {
  const env = openEnv(t);
  const bytes = Buffer.from('{"id":1,"note":"first-jsonl"}\n{"id":2,"note":"second-jsonl"}\n', 'utf8');
  const origin = await listen(new Map([['events.jsonl', bytes]]));
  t.after(() => origin.close());
  const previousPrivate = process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
  process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = '1';
  t.after(() => {
    if (previousPrivate === undefined) delete process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE;
    else process.env.RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE = previousPrivate;
  });
  const rows = await uploadThree(env, origin, 'events.jsonl', bytes, 'application/octet-stream');
  assertUnified(rows, bytes);
  for (const row of rows) {
    assert.equal(row.structure?.extractor, 'jsonl');
    assert.match(row.headPreview ?? '', /first-jsonl/);
  }
});
