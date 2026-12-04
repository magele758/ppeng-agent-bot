import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ATTACHMENT_STREAM_EXCLUDED_API_MATCHER,
  buildDaemonProxyHeaders,
  copyProxyResponseHeaders,
  daemonProxyErrorMessage,
  HUMAN_RELEASE_HEADER,
  isAttachmentStreamPathname,
  LAB_PROXY_HEADER,
  LAB_BROWSER_HOST_HEADER,
  proxyHeadersForStream,
  sanitizeProxyHeaders,
  stripHumanReleaseHeader
} from './daemon-proxy.ts';

test('sanitizeProxyHeaders drops hop-by-hop and keeps content-type', () => {
  const src = new Headers({
    host: '127.0.0.1:33815',
    connection: 'keep-alive',
    'content-length': '12',
    'content-type': 'application/json',
    authorization: 'Bearer x'
  });
  const out = sanitizeProxyHeaders(src);
  assert.equal(out.get('content-type'), 'application/json');
  assert.equal(out.get('authorization'), 'Bearer x');
  assert.equal(out.get('host'), null);
  assert.equal(out.get('connection'), null);
  assert.equal(out.get('content-length'), null);
});

test('proxyHeadersForStream preserves content-length and injects bearer [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  const src = new Headers({
    host: 'localhost:23000',
    'content-length': '15728640',
    'content-type': 'application/octet-stream',
    'x-file-name': 'sales.xlsx'
  });
  const out = proxyHeadersForStream(src, {
    browserHost: 'localhost:23000',
    nextHost: '127.0.0.1:23000',
    nextProtocol: 'http:',
    authToken: 'secret-token'
  });
  assert.equal(out.get('content-length'), '15728640');
  assert.equal(out.get('authorization'), 'Bearer secret-token');
  assert.equal(out.get(LAB_PROXY_HEADER), '1');
  assert.equal(out.get(LAB_BROWSER_HOST_HEADER), 'localhost:23000');
  assert.equal(out.get('host'), null);
});

test('attachment stream matcher excludes stream upload path while keeping normal api routes [AC:unlimited-file-multiturn-extract#AC-7]', () => {
  assert.equal(isAttachmentStreamPathname('/api/sessions/sess_123/attachments/stream'), true);
  assert.equal(isAttachmentStreamPathname('/api/sessions/sess_123/attachments/ingest-base64'), false);
  const re = new RegExp(`^${ATTACHMENT_STREAM_EXCLUDED_API_MATCHER}$`);
  assert.equal(re.test('/api/sessions/sess_123/attachments/stream'), false);
  assert.equal(re.test('/api/sessions/sess_123/attachments/ingest-base64'), true);
  assert.equal(re.test('/api/sessions/sess_123/messages'), true);
});

test('buildDaemonProxyHeaders respects existing client authorization', () => {
  const src = new Headers({ authorization: 'Bearer custom' });
  const out = buildDaemonProxyHeaders(src, {
    browserHost: null,
    nextHost: 'localhost:23000',
    nextProtocol: 'http:',
    authToken: 'env-token'
  });
  assert.equal(out.get('authorization'), 'Bearer custom');
});

test('copyProxyResponseHeaders keeps set-cookie list', () => {
  const src = new Headers();
  src.append('set-cookie', 'a=1');
  src.append('set-cookie', 'b=2');
  src.set('content-type', 'application/json');
  const out = copyProxyResponseHeaders(src);
  assert.equal(out.get('content-type'), 'application/json');
  const cookies =
    typeof out.getSetCookie === 'function' ? out.getSetCookie() : [out.get('set-cookie')];
  assert.ok(cookies.some((c) => String(c).includes('a=1')));
});

test('LAB_PROXY_HEADER is the daemon isolation marker', () => {
  assert.equal(LAB_PROXY_HEADER, 'x-ppeng-lab');
  assert.equal(LAB_BROWSER_HOST_HEADER, 'x-ppeng-browser-host');
});

test('forged Sec-Fetch-Site does not attach a release secret, and a client header is stripped', () => {
  const src = new Headers({
    'sec-fetch-site': 'same-origin',
    authorization: 'Bearer client',
    [HUMAN_RELEASE_HEADER]: 'forged-release-secret'
  });
  const outbound = sanitizeProxyHeaders(src);
  stripHumanReleaseHeader(outbound);
  assert.equal(outbound.get('sec-fetch-site'), 'same-origin');
  assert.equal(outbound.get(HUMAN_RELEASE_HEADER), null);
  assert.equal(outbound.get('authorization'), 'Bearer client');
});

test('daemonProxyErrorMessage includes cause', () => {
  const err = new Error('fetch failed');
  err.cause = new Error('other side closed');
  assert.equal(daemonProxyErrorMessage(err), 'fetch failed (other side closed)');
});
