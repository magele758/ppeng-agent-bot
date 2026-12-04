import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attachmentStreamHeaders,
  attachmentStreamUrl,
  bytesToMegabytesInput,
  formatUploadPercent,
  isUploadCanceledError,
  megabytesInputToBytes,
  parseStreamUploadResponse,
  shouldEmitUploadProgress,
  UploadCanceledError,
  xhrUploadAttachment
} from './attachment-upload.ts';

test('attachmentStreamUrl and headers encode UTF-8 filenames without base64 body [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  assert.equal(attachmentStreamUrl('sess_abc'), '/api/sessions/sess_abc/attachments/stream');
  const headers = attachmentStreamHeaders('销售报表 2026.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(headers['Content-Type'], 'application/octet-stream');
  assert.equal(decodeURIComponent(headers['X-File-Name']), '销售报表 2026.xlsx');
  assert.match(headers['X-File-Mime'], /spreadsheetml/);
});

test('progress formatting and throttling behave predictably [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  assert.equal(formatUploadPercent(50, 200), '25%');
  assert.equal(formatUploadPercent(250, 200), '100%');
  assert.equal(formatUploadPercent(0, 0), '0%');
  assert.equal(shouldEmitUploadProgress(150, 0, 200), false);
  assert.equal(shouldEmitUploadProgress(200, 0, 200), true);
});

test('parseStreamUploadResponse parses 201 payload and surfaces server error [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  const ok = parseStreamUploadResponse(
    201,
    JSON.stringify({ attachment: { id: 'att_1', fileName: 'a.xlsx', kind: 'workspace', status: 'ready', localRelPath: 'attachments/s/att_1/original.xlsx' } }),
    'fallback'
  );
  assert.equal(ok.attachment.id, 'att_1');
  assert.throws(
    () => parseStreamUploadResponse(413, JSON.stringify({ error: '超过软配额' }), 'fallback'),
    /超过软配额/
  );
});

test('quota megabytes conversion supports 0 unlimited and positive MB values [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  assert.equal(bytesToMegabytesInput(0), '0');
  assert.equal(bytesToMegabytesInput(512 * 1024 * 1024), '512');
  assert.equal(megabytesInputToBytes('0'), 0);
  assert.equal(megabytesInputToBytes(''), 0);
  assert.equal(megabytesInputToBytes('25'), 25 * 1024 * 1024);
  assert.equal(megabytesInputToBytes('-5'), null);
});

test('xhrUploadAttachment rejects immediately with UploadCanceledError when pre-aborted [AC:unlimited-file-multiturn-extract#AC-7]', async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const fakeFile = new File(['hello'], 'hello.txt', { type: 'text/plain' });
  await assert.rejects(
    () =>
      xhrUploadAttachment({
        sessionId: 'sess_1',
        file: fakeFile,
        signal: ctrl.signal,
        fallbackError: 'upload failed'
      }),
    (err: unknown) => isUploadCanceledError(err) && err instanceof UploadCanceledError
  );
});
