import assert from 'node:assert/strict';
import { access, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { extractHead, readAttachmentWindow, searchAttachmentContent } from '../dist/ingestion/head/index.js';

async function fixture(t, fileName, content) {
  const dir = await mkdtemp(join(tmpdir(), 'attachment-readers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const absPath = join(dir, fileName);
  await writeFile(absPath, content);
  return { dir, absPath, fileName, id: 'attachment' };
}

test('CSV identifies GBK and streams the requested records [AC:unlimited-file-multiturn-extract#AC-2] [AC:unlimited-file-multiturn-extract#AC-4]', async (t) => {
  const input = await fixture(t, 'table.csv', Buffer.concat([
    Buffer.from('name,value\r\n'), Buffer.from('d6d0cec4', 'hex'), Buffer.from(',10\r\nnext,20\r\n')
  ]));
  const head = await extractHead(input.absPath, input.fileName);
  assert.equal(head.encoding, 'gbk');
  assert.deepEqual(head.structure.csv?.columns, ['name', 'value']);
  const result = await readAttachmentWindow({ ...input, structure: head.structure }, { startLine: 2, lineCount: 1 });
  assert.match(result.content, /中文,10/);
  assert.equal(result.range.startLine, 2);
  assert.equal(result.next?.startLine, 3);
  const search = await searchAttachmentContent([{ ...input, structure: head.structure }], {
    where: [{ column: 'value', op: 'gt', value: 15 }]
  });
  assert.equal(search.matches[0]?.line, 3);
});

async function writeZip(input, entries, { zip64 = false, split = false, encrypted = false, offset = 0 } = {}) {
  const file = await open(input.absPath, 'w');
  const directory = [];
  let position = offset;
  try {
    for (const [name, content] of Object.entries(entries)) {
      const nameBytes = Buffer.from(name);
      const payload = Buffer.from(content);
      const compressed = deflateRawSync(payload);
      const crc = crc32(payload);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(zip64 ? 45 : 20, 4);
      local.writeUInt16LE(encrypted ? 1 : 0, 6);
      local.writeUInt16LE(8, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed.length, 18);
      local.writeUInt32LE(payload.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(zip64 ? 45 : 20, 4);
      central.writeUInt16LE(zip64 ? 45 : 20, 6);
      central.writeUInt16LE(encrypted ? 1 : 0, 8);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(zip64 ? 0xffffffff : compressed.length, 20);
      central.writeUInt32LE(zip64 ? 0xffffffff : payload.length, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt16LE(zip64 ? 28 : 0, 30);
      central.writeUInt32LE(zip64 ? 0xffffffff : position, 42);
      const extra = Buffer.alloc(zip64 ? 28 : 0);
      if (zip64) {
        extra.writeUInt16LE(1, 0);
        extra.writeUInt16LE(24, 2);
        extra.writeBigUInt64LE(BigInt(payload.length), 4);
        extra.writeBigUInt64LE(BigInt(compressed.length), 12);
        extra.writeBigUInt64LE(BigInt(position), 20);
      }
      directory.push(central, nameBytes, extra);
      const record = Buffer.concat([local, nameBytes, compressed]);
      await file.write(record, 0, record.length, position);
      position += record.length;
    }
    const central = Buffer.concat(directory);
    await file.write(central, 0, central.length, position);
    const centralEnd = position + central.length;
    const count = Object.keys(entries).length;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(split ? 1 : 0, 4);
    end.writeUInt16LE(zip64 ? 0xffff : count, 8);
    end.writeUInt16LE(zip64 ? 0xffff : count, 10);
    end.writeUInt32LE(zip64 ? 0xffffffff : central.length, 12);
    end.writeUInt32LE(zip64 ? 0xffffffff : position, 16);
    if (!zip64) {
      await file.write(end, 0, end.length, centralEnd);
      return;
    }
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(BigInt(central.length), 40);
    record.writeBigUInt64LE(BigInt(position), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(centralEnd), 8);
    locator.writeUInt32LE(1, 16);
    const trailer = Buffer.concat([record, locator, end]);
    await file.write(trailer, 0, trailer.length, centralEnd);
  } finally {
    await file.close();
  }
}

function inline(row, col, content) {
  return `<c r="${col}${row}" t="inlineStr"><is><t>${content}</t></is></c>`;
}

function number(row, col, value) {
  return `<c r="${col}${row}"><v>${value}</v></c>`;
}

function worksheet(ref, rows) {
  return `<x:worksheet xmlns:x="urn:sheet"><x:dimension ref="${ref}"/><sheetData>${rows}</sheetData></x:worksheet>`;
}

function row(index, ...cells) {
  return `<x:row r="${index}">${cells.join('')}</x:row>`;
}

function workbook(sheets, sharedStrings) {
  const entries = {
    'xl/workbook.xml': `<x:workbook xmlns:x="urn:workbook" xmlns:r="urn:rels"><x:sheets>${sheets.map(({ name, hidden }, i) =>
      `<x:sheet r:id="id${i}" name="${name}"${hidden ? ' state="veryHidden"' : ''}/>`).join('')}</x:sheets></x:workbook>`,
    'xl/_rels/workbook.xml.rels': `<p:Relationships xmlns:p="urn:rels">${sheets.map((_, i) =>
      `<p:Relationship Id="id${i}" Target="${i % 2 === 0 ? '' : '/xl/'}worksheets/s${i}.xml"/>`).join('')}</p:Relationships>`
  };
  sheets.forEach(({ xml }, i) => { entries[`xl/worksheets/s${i}.xml`] = xml; });
  if (sharedStrings) entries['xl/sharedStrings.xml'] = sharedStrings;
  return entries;
}

test('ZIP64 locates a real sparse 4 GiB offset and extracts only requested shared strings [AC:unlimited-file-multiturn-extract#AC-1] [AC:unlimited-file-multiturn-extract#AC-2] [AC:unlimited-file-multiturn-extract#AC-4]', async (t) => {
  const input = await fixture(t, 'large.xlsx', '');
  const sst = '<sst>' + '<si><t>' + 'unused'.repeat(70) + '</t></si>' + '<si><t>large unused string</t></si>'.repeat(24_000)
    + '<si><r><t>目标</t></r><r><t>名称</t></r></si></sst>';
  const rows = row(1, '<c r="A1" t="s"><v>24001</v></c>', inline(1, 'C', 'Value'))
    + row(3, inline(3, 'A', 'alpha'), number(3, 'C', 12))
    + row(8, inline(8, 'A', 'beta'), number(8, 'C', 20));
  await writeZip(input, workbook([{ name: 'Data &amp; more', xml: worksheet('A1:C8', rows) }], sst), {
    zip64: true, offset: 2 ** 32 + 123
  });
  const head = await extractHead(input.absPath, input.fileName, { headSampleLines: 1 });
  assert.equal(head.status, 'ready');
  assert.ok(head.structure.byteSize > 2 ** 32);
  assert.equal(head.structure.xlsx.sharedStringsTruncated, false);
  const [sheet] = head.structure.xlsx.sheets;
  assert.deepEqual(sheet.columns, ['目标名称', 'B', 'Value']);
  assert.equal(sheet.name, 'Data & more');
  assert.equal(sheet.ref, 'A1:C8');
  assert.equal(sheet.rows, 8);
  assert.equal(sheet.previewRows, 1);
  assert.deepEqual(sheet.columnStats[2], { name: 'Value', nonNullCount: 1, numericCount: 1, min: 12, max: 12, sum: 12 });
  assert.match(head.headPreview, /alpha\t\t12/);
  assert.doesNotMatch(head.headPreview, /unused|beta/);

  const result = await readAttachmentWindow({ ...input, structure: head.structure }, { startRow: 2, endRow: 4, columns: ['目标名称', 'Value'] });
  assert.deepEqual(result.range, { sheet: 'Data & more', startRow: 2, endRow: 4 });
  assert.equal(result.content, '\nalpha\t12\n');
  assert.equal(result.next?.startRow, 5);
  const resumed = await readAttachmentWindow({ ...input, structure: head.structure }, { sheet: 0, rowOffset: 7, maxRows: 1, columns: 'A:C' });
  assert.equal(resumed.content, 'beta\t\t20');
  assert.equal(resumed.next, null);

  const clipped = await readAttachmentWindow({ ...input, structure: head.structure }, {
    startRow: 3, endRow: 3, columns: ['目标名称'], maxChars: 3
  });
  assert.equal(clipped.content, 'alp');
  assert.equal(clipped.next.startRow, 3);
  const rest = await readAttachmentWindow({ ...input, structure: head.structure }, clipped.next);
  assert.equal(rest.content, 'ha');
  assert.equal(rest.range.endRow, 3);
});

test('Office degrades with actionable reasons for OLE, ZIP encryption and split archives [AC:unlimited-file-multiturn-extract#AC-2]', async (t) => {
  const ole = await fixture(t, 'protected.xlsx', Buffer.from('d0cf11e0a1b11ae1', 'hex'));
  const encrypted = await fixture(t, 'encrypted.docx', '');
  await writeZip(encrypted, { 'word/document.xml': '<document/>' }, { encrypted: true });
  const split = await fixture(t, 'split.xlsx', '');
  await writeZip(split, { 'xl/workbook.xml': '<workbook/>' }, { split: true });
  for (const [input, reason] of [[ole, /OLE\/CFB.*加密/], [encrypted, /加密/], [split, /分卷/]]) {
    const head = await extractHead(input.absPath, input.fileName);
    assert.equal(head.status, 'degraded');
    assert.equal(head.headPreview, '');
    assert.match(head.structure.reason, reason);
  }
});

test('XLSX combines where conditions, named columns, visible sheets and cursors [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const input = await fixture(t, 'search.xlsx', '');
  function market(amount, name) {
    return worksheet('A1:C12', row(1, inline(1, 'A', 'Name'), inline(1, 'B', 'Amount'), inline(1, 'C', 'State'))
      + row(4, inline(4, 'A', name), number(4, 'B', amount), inline(4, 'C', 'accepted'))
      + row(12, inline(12, 'A', 'alpha rejected'), number(12, 'B', 7), inline(12, 'C', 'rejected')));
  }
  await writeZip(input, workbook([
    { name: 'First', xml: market(6, 'Alpha East') },
    { name: 'Hidden', hidden: true, xml: market(8, 'Alpha Private') },
    { name: 'Last', xml: market(9, 'Alpha West') }
  ]));
  const where = [
    { column: 'Amount', op: 'between', value: [5, 10] },
    { column: 'Amount', op: 'gte', value: 6 },
    { column: 'Amount', op: 'lte', value: 9 },
    { column: 'State', op: 'eq', value: 'accepted' },
    { column: 'State', op: 'ne', value: 'rejected' },
    { column: 'Name', op: 'contains', value: 'alpha' },
    { column: 'Name', op: 'regex', value: '^Alpha [A-Z]\\w+$' }
  ];
  const opts = { query: 'Alpha', columns: ['Name'], where, maxResults: 1 };
  const first = await searchAttachmentContent([input], opts);
  assert.deepEqual(first.matches.map(({ sheet, row, cell }) => [sheet, row, cell]), [['First', 4, 'A4']]);
  assert.equal(first.scanned.complete, false);
  assert.ok(first.nextCursor);
  const second = await searchAttachmentContent([input], { ...opts, cursor: first.nextCursor });
  assert.deepEqual(second.matches.map(({ sheet, row }) => [sheet, row]), [['Last', 4]]);
  const third = await searchAttachmentContent([input], { ...opts, cursor: second.nextCursor });
  assert.equal(third.scanned.complete, true);
  assert.deepEqual(third.matches, []);
  const timed = await searchAttachmentContent([input], { ...opts, budgetMs: 1 });
  assert.equal(timed.scanned.complete, false);
  assert.ok(timed.nextCursor);
  const resumed = await searchAttachmentContent([input], { ...opts, cursor: timed.nextCursor, maxResults: 10 });
  assert.deepEqual([...timed.matches, ...resumed.matches].map(({ sheet }) => sheet), ['First', 'Last']);
  const hidden = await searchAttachmentContent([input], { ...opts, sheet: 'Hidden' });
  assert.equal(hidden.matches[0]?.sheet, 'Hidden');
  await assert.rejects(searchAttachmentContent([input], { query: '(a+)+$', mode: 'regex' }), /正则/);
});

test('deep XLSX windows share an indexed cache, rebuild changed originals and evict least recent caches [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const input = await fixture(t, 'original.xlsx', '');
  const a = { ...input, derivedDir: join(input.dir, 'attachment-a', 'derived'), sessionAttachmentsDir: input.dir };
  const b = { ...a, id: 'b', absPath: join(input.dir, 'original.b.xlsx'), derivedDir: join(input.dir, 'attachment-b', 'derived') };
  const c = { ...a, id: 'c', absPath: join(input.dir, 'original.c.xlsx'), derivedDir: join(input.dir, 'attachment-c', 'derived') };
  const make = (suffix) => {
    const data = Array.from({ length: 1249 }, (_, i) =>
      row(i + 2, `<c r="A${i + 2}" t="s"><v>${i}</v></c>`, number(i + 2, 'B', i + 2))).join('');
    const shared = '<sst>' + Array.from({ length: 1249 }, (_, i) => `<si><t>item${i + 2}-${suffix}</t></si>`).join('') + '</sst>';
    return workbook([{
      name: 'Rows', xml: worksheet('A1:B1250', row(1, inline(1, 'A', 'Label'), inline(1, 'B', 'Amount')) + data)
    }], shared);
  };
  await writeZip(a, make('one'));
  const args = { startRow: 1200, endRow: 1201 };
  const [first, concurrent] = await Promise.all([readAttachmentWindow(a, args), readAttachmentWindow(a, args)]);
  assert.equal(first.source, 'derived');
  assert.equal(concurrent.content, first.content);
  assert.equal(first.content, 'item1200-one\t1200\nitem1201-one\t1201');
  assert.equal((await stat(join(a.derivedDir, 'sheet-0.rowidx'))).size, 3 * 16);
  const shallow = await readAttachmentWindow(a, { startRow: 2, endRow: 2 });
  assert.equal(shallow.source, 'derived');
  const search = await searchAttachmentContent([a], { query: 'item1200-one', budgetMs: 1000 });
  assert.equal(search.matches[0]?.row, 1200);
  const before = await extractHead(a.absPath, a.fileName);
  await writeZip(a, make('new-version'));
  const changed = await readAttachmentWindow({ ...a, structure: before.structure }, args);
  assert.equal(changed.integrity, 'original_modified');
  assert.equal(changed.source, 'derived');
  assert.match(changed.content, /item1200-new-version/);

  await writeZip(b, make('two'));
  await writeZip(c, make('three'));
  await readAttachmentWindow(b, args);
  await readAttachmentWindow(a, args); // a is more recent than b.
  const aBytes = (await stat(join(a.derivedDir, 'sheet-0.tsv'))).size + 48;
  const bBytes = (await stat(join(b.derivedDir, 'sheet-0.tsv'))).size + 48;
  const newest = await readAttachmentWindow({ ...c, maxDerivedBytes: aBytes + bBytes + 4000 }, args);
  assert.equal(newest.source, 'derived');
  await assert.rejects(access(join(b.derivedDir, 'state.json')), { code: 'ENOENT' });
  await access(join(a.derivedDir, 'state.json'));
  await Promise.all([a, b, c].map(({ absPath }) => access(absPath)));
});

function paragraph(text, properties = '') {
  return `<w:p>${properties}<w:r><w:t>${text}</w:t></w:r></w:p>`;
}

test('DOCX extracts outline, table text, heading sections and paragraph positions [AC:unlimited-file-multiturn-extract#AC-2] [AC:unlimited-file-multiturn-extract#AC-4] [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const input = await fixture(t, 'chapters.docx', '');
  const doc = '<w:document xmlns:w="urn:w"><w:body>'
    + paragraph('Overview', '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')
    + paragraph('Intro text')
    + '<w:tbl><w:tr><w:tc>' + paragraph('table word') + '</w:tc></w:tr></w:tbl>'
    + paragraph('细节', '<w:pPr><w:pStyle w:val="标题 2"/></w:pPr>')
    + paragraph('specific needle')
    + paragraph('Summary', '<w:pPr><w:outlineLvl w:val="0"/></w:pPr>')
    + paragraph('Closing text')
    + '</w:body></w:document>';
  await writeZip(input, { 'word/document.xml': doc });
  const head = await extractHead(input.absPath, input.fileName, { headSampleLines: 3 });
  assert.deepEqual(head.structure.docx.headings, [
    { level: 1, text: 'Overview', para: 1 }, { level: 2, text: '细节', para: 4 }, { level: 1, text: 'Summary', para: 6 }
  ]);
  assert.equal(head.structure.docx.tables, 1);
  assert.match(head.headPreview, /table word/);
  const section = await readAttachmentWindow({ ...input, structure: head.structure }, { section: '细节', paraCount: 1 });
  assert.equal(section.range.startPara, 4);
  assert.equal(section.next.startPara, 5);
  const second = await readAttachmentWindow({ ...input, structure: head.structure }, section.next);
  assert.match(second.content, /specific needle/);
  assert.doesNotMatch(second.content, /Summary/);
  const matches = await searchAttachmentContent([input], { query: 'needle' });
  assert.deepEqual(matches.matches.map(({ para, section }) => [para, section]), [[5, '细节']]);
});

function pdf(textPages) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${textPages.length} /Kids [${textPages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  for (const text of textPages) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`);
    const stream = deflateSync(Buffer.from(text));
    objects.push(Buffer.concat([
      Buffer.from(`<< /Filter /FlateDecode /Length ${stream.length} >>\nstream\n`), stream, Buffer.from('\nendstream')
    ]));
  }
  const chunks = [Buffer.from('%PDF-1.5\n')];
  const offsets = [];
  let offset = chunks[0].length;
  for (const [i, object] of objects.entries()) {
    offsets.push(offset);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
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

test('PDF extracts real text by page and falls back to bounded FlateDecode [AC:unlimited-file-multiturn-extract#AC-2] [AC:unlimited-file-multiturn-extract#AC-4] [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const input = await fixture(t, 'paged.pdf', pdf([
    'BT /F1 12 Tf 10 500 Td (First page) Tj ET',
    'BT /F1 12 Tf 10 500 Td [(Second) 0 ( page needle)] TJ ET',
    'BT /F1 12 Tf 10 500 Td (Third page needle) Tj ET'
  ]));
  const native = await extractHead(input.absPath, input.fileName);
  assert.equal(native.status, 'ready');
  assert.equal(native.structure.pdf.pages, 3);
  assert.equal(native.structure.pdf.hasTextLayer, true);
  assert.match(native.headPreview, /First page/);
  assert.doesNotMatch(native.headPreview, /Third page/);

  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = '/missing-pdf-tools-for-test';
  const fallback = await extractHead(input.absPath, input.fileName);
  assert.equal(fallback.status, 'ready');
  assert.equal(fallback.structure.pdf.pages, 3);
  const page = await readAttachmentWindow({ ...input, structure: fallback.structure }, { pageStart: 2, pageEnd: 2 });
  assert.match(page.content, /Second page needle/);
  assert.equal(page.range.pageStart, 2);
  assert.equal(page.next.pageStart, 3);

  const first = await searchAttachmentContent([{ ...input, structure: fallback.structure }], { query: 'needle', maxResults: 1 });
  assert.equal(first.matches[0]?.page, 2);
  assert.ok(first.nextCursor);
  const next = await searchAttachmentContent([{ ...input, structure: fallback.structure }], { query: 'needle', cursor: first.nextCursor });
  assert.deepEqual(next.matches.map(({ page }) => page), [3]);

  const empty = await fixture(t, 'empty.pdf', pdf(['0 0 0 rg 10 10 100 100 re f']));
  const degraded = await extractHead(empty.absPath, empty.fileName);
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.statusReason, 'pdf_no_text_layer');
  assert.equal(degraded.structure.pdf.hasTextLayer, false);
  assert.equal(degraded.headPreview, '');
  assert.match(degraded.structure.reason, /文字|扫描件/);
});

test('text boundaries preserve UTF-8, byte and character offsets, CSV quoting and log tail [AC:unlimited-file-multiturn-extract#AC-2] [AC:unlimited-file-multiturn-extract#AC-4] [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const log = await fixture(t, 'server.log', 'x'.repeat(32_767) + '😀\n' + 'y'.repeat(70_000) + '\nfinal log note');
  const head = await extractHead(log.absPath, log.fileName);
  assert.equal(head.encoding, 'utf-8');
  assert.equal(head.structure.text.tailIncluded, true);
  assert.match(head.headPreview, /final log note/);
  assert.doesNotMatch(head.headPreview, /�/);

  const small = await fixture(t, 'offsets.txt', 'a中文😀\nlast');
  const byte = await readAttachmentWindow(small, { byteOffset: 1, maxChars: 2 });
  assert.equal(byte.content, '中文');
  assert.equal(byte.range.nextByteOffset, 7);
  assert.equal((await readAttachmentWindow(small, byte.next)).content, '😀');
  assert.equal((await readAttachmentWindow(small, { offset: 3, maxChars: 2 })).content, '😀');
  const csv = await fixture(t, 'records.csv', 'Name;Amount;Notes\n"Multi\nname";9;"x;y"\nNext;1;other');
  const result = await searchAttachmentContent([csv], {
    where: [{ column: 'Amount', op: 'lt', value: 10 }, { column: 'Notes', op: 'eq', value: 'x;y' }],
    contextLines: 1
  });
  assert.equal(result.matches[0]?.line, 2);
  assert.match(result.matches[0].preview, /Multi\nname/);
  assert.match(result.matches[0].preview, /Next;1;other/);

  const longLine = await fixture(t, 'regex.txt', 'a'.repeat(60_000) + '!\nxxxababa123end');
  const failed = await searchAttachmentContent([longLine], { query: 'a+$', mode: 'regex', budgetMs: 1000 });
  assert.deepEqual(failed.matches, []);
  assert.equal(failed.scanned.complete, true);
  const repeated = await searchAttachmentContent([longLine], { query: 'aba[0-9]{2,}(?:end)$', mode: 'regex' });
  assert.equal(repeated.matches[0]?.line, 2);
});

test('PPTX previews two slides in presentation order [AC:unlimited-file-multiturn-extract#AC-2]', async (t) => {
  const input = await fixture(t, 'slides.pptx', '');
  const slide = (text) => `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
  await writeZip(input, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="urn:p" xmlns:r="urn:r"><p:sldIdLst>'
      + '<p:sldId r:id="r11" id="256"/><p:sldId id="257" r:id="r2"/><p:sldId id="258" r:id="r1"/>'
      + '</p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships>'
      + '<Relationship Id="r2" Type="urn:/slide" Target="slides/slide2.xml"/>'
      + '<Relationship Id="r11" Type="urn:/slide" Target="/ppt/slides/slide11.xml"/>'
      + '</Relationships>',
    'ppt/slides/slide11.xml': slide('First slide'),
    'ppt/slides/slide2.xml': slide('Second &amp; more'),
    'ppt/slides/slide1.xml': slide('Late slide')
  });
  const head = await extractHead(input.absPath, input.fileName);
  assert.deepEqual(head.structure.pptx, { slideCount: 3, previewSlides: 2 });
  assert.match(head.headPreview, /First slide[\s\S]*Second & more/);
  assert.doesNotMatch(head.headPreview, /Late slide/);
});
