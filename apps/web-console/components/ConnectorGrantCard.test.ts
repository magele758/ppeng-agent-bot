import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate } from '../lib/i18n/t.ts';
import { en } from '../lib/i18n/messages/en/index.ts';
import { zh } from '../lib/i18n/messages/zh/index.ts';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const localRequire = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');
const cardFile = path.join(webRoot, 'components/ConnectorGrantCard.tsx');
const chatFile = path.join(webRoot, 'components/ChatTurns.tsx');
const bannerFile = path.join(webRoot, 'components/ApprovalBanner.tsx');

const SECRET = 'super-secret-acme-value';

const NEEDS_GRANT = JSON.stringify({
  card: {
    kind: 'connector_grant',
    id: 'plugin:acme',
    title: 'Acme',
    authKind: 'bearer',
    secretEnv: 'ACME_TOKEN',
    authState: 'needsGrant',
    note: SECRET
  }
});

interface GrantCall {
  path: string;
  body: unknown;
}

function loadCard(): {
  html: (content: string) => string;
  click: (id: string) => void;
  grants: GrantCall[];
} {
  const grants: GrantCall[] = [];
  const jsxRuntime = localRequire('react/jsx-runtime') as {
    jsx: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
    jsxs: (type: unknown, props: Record<string, unknown> | null, key?: unknown) => unknown;
  };
  const clicks = new Map<string, () => void>();
  const watch = (orig: typeof jsxRuntime.jsx) => (type: unknown, props: Record<string, unknown> | null, key?: unknown) => {
    if (props && typeof props.onClick === 'function' && typeof props['data-grant'] === 'string') {
      clicks.set(props['data-grant'], props.onClick as () => void);
    }
    return orig(type, props, key);
  };
  const wrappedJsx = { ...jsxRuntime, jsx: watch(jsxRuntime.jsx), jsxs: watch(jsxRuntime.jsxs) };
  const loader = createTsxModuleLoader({
    webRoot,
    jsxRuntime: wrappedJsx,
    i18n: { useI18n: () => ({ t: (key: string, vars?: Record<string, string | number>) => translate(en, key, vars) }) },
    stub(id) {
      if (id === '@/lib/api') {
        return {
          api: async (resourcePath: string, init?: RequestInit) => {
            if (init?.method === 'POST' && resourcePath.includes('/grant')) {
              grants.push({ path: resourcePath, body: init.body ? JSON.parse(String(init.body)) : {} });
            }
            return {};
          }
        };
      }
      return undefined;
    }
  });
  const loaded = loader.load(cardFile);
  const Fill = loaded.ConnectorGrantFill as (props: { content: string }) => React.ReactElement;
  return {
    grants,
    html(content: string) {
      clicks.clear();
      return renderToStaticMarkup(React.createElement(Fill, { content }));
    },
    click(id: string) {
      const click = clicks.get(id);
      if (!click) throw new Error(`no grant button for ${id}`);
      click();
    }
  };
}

test('chat grant card mounts and Grant posts a SecretVault name [AC:connector-authorization#AC-5]', async () => {
  const chat = readFileSync(chatFile, 'utf8');
  const banner = readFileSync(bannerFile, 'utf8');
  assert.match(chat, /<ConnectorGrantFill content=\{content\} modelView=\{modelView\} \/>/);
  assert.match(banner, /approvalBannerShowsGrant\(kind\)/);
  assert.match(banner, /<ConnectorGrantApproval toolName="connector_grant" args=\{args\} \/>/);

  const card = loadCard();
  const html = card.html(NEEDS_GRANT);
  assert.match(html, /data-auth-state="needsGrant"/);
  assert.match(html, /data-grant="plugin:acme"/);
  assert.match(html, />Grant</);
  assert.equal(html.includes(SECRET), false);
  assert.doesNotMatch(html, /type="password"/);

  const zhPrompt = translate(zh, 'play.approval.connectorGrantPrompt', { title: 'Acme' });
  assert.match(zhPrompt, /授权 Acme/);
  const enPrompt = translate(en, 'play.approval.connectorGrantPrompt', { title: 'Acme' });
  assert.match(enPrompt, /Grant Acme/);

  card.click('plugin:acme');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(card.grants.length, 1);
  assert.deepEqual(card.grants[0], { path: '/api/connectors/plugin%3Aacme/grant', body: { secretEnv: 'ACME_TOKEN' } });
  assert.equal(JSON.stringify(card.grants).includes(SECRET), false);
});
