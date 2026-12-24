import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';
import { getMessage } from '../../../lib/i18n/t.ts';
import { SUB_PAGES } from '../../../lib/nav.ts';
import { createTsxModuleLoader } from '../../../test-utils/tsx-module-loader.ts';

const KNOWLEDGE_DIR = import.meta.dirname;
const WEB_ROOT = path.resolve(KNOWLEDGE_DIR, '../../..');
const KNOWLEDGE_SECTION_PATH = path.join(KNOWLEDGE_DIR, 'KnowledgeSection.tsx');
const INTEGRATIONS_PATH = path.resolve(KNOWLEDGE_DIR, '../settings/categories/integrations.tsx');

interface SectionStubProps {
  id?: string;
  title?: string;
  nav?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}

interface SubTabsStubProps {
  items: Array<{ id: string; label: string }>;
  active: string | null;
}

interface SettingsEntryShape {
  id: string;
  category: string;
  tier: string;
  titleKey: string;
  keywordsKey?: string;
  advanced?: boolean;
  render: (ctx: Record<string, unknown>) => React.ReactNode;
}

function loadKnowledgeSection(options: {
  activeSub: string;
  navigate: (section: string, sub?: string | null, pane?: string | null) => void;
  onCaptureBridgeProps?: (props: { onOpenSettings?: () => void }) => void;
}) {
  const loader = createTsxModuleLoader({
    webRoot: WEB_ROOT,
    stub(id) {
      if (id === '../shell/useSectionNav') {
        return {
          useSectionNav: () => ({
            sub: options.activeSub,
            select: () => undefined,
            subs: SUB_PAGES.knowledge
          })
        };
      }
      if (id === '../../shell/LabProvider') {
        return {
          useLab: () => ({
            navigate: options.navigate
          })
        };
      }
      if (id === '../ui' || id === '../../ui') {
        return {
          AdvancedToggle: () => React.createElement('button', { 'data-testid': 'advanced-toggle' }, 'advanced'),
          Section: ({ id: sectionId, title, nav, actions, children }: SectionStubProps) =>
            React.createElement('section', { id: sectionId, 'data-title': title }, nav, actions, children),
          SubTabs: ({ items, active }: SubTabsStubProps) =>
            React.createElement(
              'nav',
              { 'data-testid': 'sub-tabs', 'data-active': active ?? '' },
              items.map((item) => React.createElement('span', { key: item.id, 'data-sub': item.id }, item.label))
            )
        };
      }
      if (id === './StageABridgePanel') {
        return {
          StageABridgePanel: (props: { onOpenSettings?: () => void }) => {
            options.onCaptureBridgeProps?.(props);
            return React.createElement('div', { 'data-testid': 'stage-a-bridge-panel-stub' }, 'stage-a-bridge');
          }
        };
      }
      if (id === './LibraryDirsCard') {
        return { LibraryDirsCard: () => React.createElement('div', { 'data-testid': 'library-dirs-stub' }) };
      }
      if (id === '../../MemoryPanel') {
        return { MemoryPanel: () => React.createElement('div', { 'data-testid': 'memory-panel-stub' }) };
      }
      if (id === './SavedNotes') {
        return { SavedNotes: () => React.createElement('div', { 'data-testid': 'saved-notes-stub' }) };
      }
      if (id === './LibraryPagesPanel') {
        return { LibraryPagesPanel: () => React.createElement('div', { 'data-testid': 'library-pages-stub' }) };
      }
      if (id === '../../IngestionSettingsCard') {
        return { IngestionSettingsCard: () => React.createElement('div', { 'data-testid': 'ingestion-stub' }) };
      }
      return undefined;
    }
  });

  const mod = loader.load(KNOWLEDGE_SECTION_PATH) as {
    KnowledgeSection: React.ComponentType<{ active: boolean }>;
  };
  return mod.KnowledgeSection;
}

test('KnowledgeSection 在 bridge 子页渲染 StageABridgePanel 并将 onOpenSettings 接到 settings/integrations [AC:stage-a-web-console-ui#AC-2]', () => {
  const navCalls: Array<readonly [string, string | null | undefined, string | null | undefined]> = [];
  let capturedProps: { onOpenSettings?: () => void } | null = null;

  const KnowledgeSection = loadKnowledgeSection({
    activeSub: 'bridge',
    navigate: (section, sub, pane) => {
      navCalls.push([section, sub, pane]);
    },
    onCaptureBridgeProps: (props) => {
      capturedProps = props;
    }
  });

  const html = renderToStaticMarkup(React.createElement(KnowledgeSection, { active: true }));
  assert.match(html, /id="section-knowledge-bridge"/);
  assert.match(html, /data-active="bridge"/);
  assert.match(html, /data-sub="bridge"/);
  assert.match(html, /data-testid="stage-a-bridge-panel-stub"/);

  assert.ok(capturedProps !== null, 'StageABridgePanel should be rendered');
  assert.equal(typeof capturedProps.onOpenSettings, 'function');
  capturedProps.onOpenSettings!();
  assert.deepEqual(navCalls, [['settings', 'integrations', undefined]]);

  const inactiveHtml = renderToStaticMarkup(React.createElement(KnowledgeSection, { active: false }));
  assert.equal(inactiveHtml, '');
});

test('KnowledgeSection 其余子页分发不受 bridge 接入影响 [AC:stage-a-web-console-ui#AC-2]', () => {
  const cases: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['memory', ['library-dirs-stub', 'memory-panel-stub']],
    ['collections', ['saved-notes-stub']],
    ['pages', ['library-pages-stub']],
    ['ingestion', ['ingestion-stub']]
  ];
  for (const [sub, expectedTestIds] of cases) {
    const KnowledgeSection = loadKnowledgeSection({
      activeSub: sub,
      navigate: () => undefined
    });
    const html = renderToStaticMarkup(React.createElement(KnowledgeSection, { active: true }));
    for (const testId of expectedTestIds) {
      assert.match(html, new RegExp(`data-testid="${testId}"`), `${sub} should render ${testId}`);
    }
  }
});

test('integrationsEntries 注册标准档 eakb 条目并渲染 EakbSettingsCard [AC:stage-a-web-console-ui#AC-1]', () => {
  const EakbSettingsCardStub = () =>
    React.createElement('div', { 'data-testid': 'eakb-settings-card-stub' }, 'eakb-settings');

  const loader = createTsxModuleLoader({
    webRoot: WEB_ROOT,
    stub(id) {
      if (id === '../../../EakbSettingsCard') {
        return { EakbSettingsCard: EakbSettingsCardStub };
      }
      if (id === '../../knowledge/ObsidianSettings') {
        return { ObsidianSettings: () => null };
      }
      if (id === '../../../ExternalAgentConnectionsCard') {
        return { ExternalAgentConnectionsCard: () => null };
      }
      if (id === '../../../EventLogSettingsCard') {
        return { EventLogSettingsCard: () => null };
      }
      if (id === '../../../ExternalAgentSettingsCard') {
        return { ExternalAgentSettingsCard: () => null };
      }
      return undefined;
    }
  });

  const mod = loader.load(INTEGRATIONS_PATH) as {
    integrationsEntries: SettingsEntryShape[];
  };

  const entry = mod.integrationsEntries.find((item) => item.id === 'eakb');
  assert.ok(entry, 'integrationsEntries must include eakb');
  assert.equal(entry.category, 'integrations');
  assert.equal(entry.tier, 'standard');
  assert.equal(entry.advanced, undefined);
  assert.equal(entry.titleKey, 'settingsEntries.eakb.title');
  assert.equal(entry.keywordsKey, 'settingsEntries.eakb.keywords');

  assert.ok(getMessage(zh, entry.titleKey).trim().length > 0);
  assert.ok(getMessage(en, entry.titleKey).trim().length > 0);
  assert.ok(getMessage(zh, entry.keywordsKey!).trim().length > 0);
  assert.ok(getMessage(en, entry.keywordsKey!).trim().length > 0);

  const element = entry.render({});
  assert.equal(React.isValidElement(element), true);
  assert.equal((element as React.ReactElement).type, EakbSettingsCardStub);
  assert.match(renderToStaticMarkup(element as React.ReactElement), /data-testid="eakb-settings-card-stub"/);
});
