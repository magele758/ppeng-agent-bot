import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { translate } from '../../../lib/i18n/t.ts';
import type { Messages } from '../../../lib/i18n/messages/types.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { zh } from '../../../lib/i18n/messages/zh/index.ts';

const localRequire = createRequire(import.meta.url);

function loadTsxModule<T extends Record<string, unknown>>(
  relativePath: string,
  messages: Messages
): T {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true
    },
    fileName: relativePath
  }).outputText;

  const mod: { exports: Record<string, unknown> } = { exports: {} };
  const fakeRequire = (specifier: string) => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return localRequire('react/jsx-runtime');
    if (specifier === '@/lib/i18n') {
      return {
        useI18n: () => ({
          t: (key: string, params?: Record<string, string | number>) => translate(messages, key as never, params)
        })
      };
    }
    if (specifier.endsWith('.module.css')) {
      return new Proxy({}, { get: (_target, prop) => String(prop) });
    }
    return localRequire(specifier);
  };

  new Function('require', 'module', 'exports', compiled)(fakeRequire, mod, mod.exports);
  return mod.exports as T;
}

interface MemoryControlsExports extends Record<string, unknown> {
  resolveCompilerMode: (mode?: string) => 'full' | 'index';
  resolveSteeringMode: (mode?: string) => 'auto' | 'light' | 'strict';
  normalizeWikiDirDraft: (wikiDir?: string) => string;
  isWikiDirDirty: (draft: string, saved?: string) => boolean;
  hasWikiDirValue: (draft: string, saved?: string) => boolean;
  buildCompilerModePatch: (value: string) => Record<string, unknown>;
  buildSteeringModePatch: (value: string) => Record<string, unknown>;
  buildWikiEnabledPatch: (enabled: boolean) => Record<string, unknown>;
  buildWikiDirPatch: (raw: string) => Record<string, unknown>;
  MemoryAdvancedSettingsControls: React.FC<{
    settings: {
      compilerMode?: 'full' | 'index';
      steeringMode?: 'auto' | 'light' | 'strict';
      wikiEnabled?: boolean;
      wikiDir?: string;
    };
    busy: boolean;
    onSave: (patch: Record<string, unknown>) => void;
  }>;
}

interface DaydreamFieldsExports extends Record<string, unknown> {
  parseVerbatimLines: (raw: string) => string[];
  formatVerbatimLines: (rules?: string[]) => string;
  syncVerbatimDraft: (currentDraft: string, canonicalNext: string) => string;
  buildFocusGoalPatch: (raw: string) => Record<string, unknown>;
  buildVerbatimRulesPatch: (raw: string) => Record<string, unknown>;
  DaydreamAdvancedFields: React.FC<{
    settings: {
      enabled: boolean;
      dailyAt: string;
      timezone: string;
      memoryPolicy: 'auto' | 'review';
      skillPolicy: 'propose' | 'autoPrivate';
      collaborationEnabled: boolean;
      focusGoal?: string;
      verbatimRules?: string[];
      auditEnabled?: boolean;
      wikiEnabled?: boolean;
    };
    onChange: (patch: Record<string, unknown>) => void;
  }>;
}

const NEW_MEMORY_I18N_KEYS = [
  'compilerMode',
  'compilerModeFull',
  'compilerModeIndex',
  'compilerModeHint',
  'steeringMode',
  'steeringModeAuto',
  'steeringModeLight',
  'steeringModeStrict',
  'steeringModeHint',
  'wikiEnabled',
  'wikiEnabledDesc',
  'wikiDir',
  'wikiDirPh',
  'wikiDirHint',
  'wikiDirSave',
  'wikiDirClear'
] as const;

const NEW_DAYDREAM_I18N_KEYS = [
  'focusGoal',
  'focusGoalPh',
  'focusGoalHint',
  'verbatimRules',
  'verbatimRulesPh',
  'verbatimRulesHint',
  'auditEnabled',
  'auditEnabledHint',
  'wikiEnabled',
  'wikiEnabledHint'
] as const;

test('memory settings patch builders and resolvers normalize values cleanly [AC:memory-components-upgrade#AC-8]', () => {
  const mod = loadTsxModule<MemoryControlsExports>('./memory-settings-controls.tsx', en);

  assert.equal(mod.resolveCompilerMode(undefined), 'full');
  assert.equal(mod.resolveCompilerMode('index'), 'index');
  assert.equal(mod.resolveCompilerMode('other'), 'full');

  assert.equal(mod.resolveSteeringMode(undefined), 'auto');
  assert.equal(mod.resolveSteeringMode('light'), 'light');
  assert.equal(mod.resolveSteeringMode('strict'), 'strict');
  assert.equal(mod.resolveSteeringMode('unknown'), 'auto');

  assert.deepEqual(mod.buildCompilerModePatch('index'), { compilerMode: 'index' });
  assert.deepEqual(mod.buildCompilerModePatch('full'), { compilerMode: 'full' });
  assert.deepEqual(mod.buildSteeringModePatch('light'), { steeringMode: 'light' });
  assert.deepEqual(mod.buildSteeringModePatch('strict'), { steeringMode: 'strict' });
  assert.deepEqual(mod.buildSteeringModePatch('anything'), { steeringMode: 'auto' });
  assert.deepEqual(mod.buildWikiEnabledPatch(true), { wikiEnabled: true });
  assert.deepEqual(mod.buildWikiEnabledPatch(false), { wikiEnabled: false });
  assert.deepEqual(mod.buildWikiDirPatch('  /Users/me/wiki  '), { wikiDir: '/Users/me/wiki' });
  assert.deepEqual(mod.buildWikiDirPatch('   '), { wikiDir: null });
  assert.deepEqual(mod.buildWikiDirPatch(''), { wikiDir: null });

  assert.equal(mod.normalizeWikiDirDraft(undefined), '');
  assert.equal(mod.normalizeWikiDirDraft('/a/b'), '/a/b');
  assert.equal(mod.isWikiDirDirty('/a/b', '/a/b'), false);
  assert.equal(mod.isWikiDirDirty(' /a/b ', '/a/b'), false);
  assert.equal(mod.isWikiDirDirty('/a/c', '/a/b'), true);
  assert.equal(mod.hasWikiDirValue('', undefined), false);
  assert.equal(mod.hasWikiDirValue('  ', '/a/b'), true);
  assert.equal(mod.hasWikiDirValue('/x', undefined), true);
});

test('daydream verbatim line helpers parse, format, cap, and preserve editing drafts [AC:memory-components-upgrade#AC-8]', () => {
  const mod = loadTsxModule<DaydreamFieldsExports>('../../daydream/DaydreamAdvancedFields.tsx', en);

  assert.deepEqual(mod.parseVerbatimLines('  Exact ports  \n\nCLI flags\r\n  '), [
    'Exact ports',
    'CLI flags'
  ]);
  assert.deepEqual(mod.parseVerbatimLines('   \n\n '), []);

  const many = Array.from({ length: 25 }, (_, i) => `Rule ${i + 1}`).join('\n');
  assert.equal(mod.parseVerbatimLines(many).length, 20);
  assert.equal(mod.parseVerbatimLines(many)[19], 'Rule 20');

  assert.equal(mod.formatVerbatimLines(undefined), '');
  assert.equal(mod.formatVerbatimLines([]), '');
  assert.equal(mod.formatVerbatimLines(['Rule 1', 'Rule 2']), 'Rule 1\nRule 2');

  // Preserves trailing newline while user is typing a new rule
  assert.equal(mod.syncVerbatimDraft('Rule 1\n', 'Rule 1'), 'Rule 1\n');
  // Syncs when external server state changes
  assert.equal(mod.syncVerbatimDraft('Rule 1', 'Rule 1\nRule 2'), 'Rule 1\nRule 2');

  assert.deepEqual(mod.buildFocusGoalPatch('Track outages'), { focusGoal: 'Track outages' });
  assert.deepEqual(mod.buildVerbatimRulesPatch('A\nB'), { verbatimRules: ['A', 'B'] });
});

test('zh and en i18n keys for memory and daydream match identically without empty strings [AC:memory-components-upgrade#AC-8]', () => {
  const zhMemory = zh.memory as Record<string, unknown>;
  const enMemory = en.memory as Record<string, unknown>;
  assert.deepEqual(Object.keys(enMemory).sort(), Object.keys(zhMemory).sort());

  for (const key of NEW_MEMORY_I18N_KEYS) {
    assert.equal(typeof zhMemory[key], 'string', `zh.memory.${key} must be string`);
    assert.equal(typeof enMemory[key], 'string', `en.memory.${key} must be string`);
    assert.ok((zhMemory[key] as string).trim().length > 0, `zh.memory.${key} must be non-empty`);
    assert.ok((enMemory[key] as string).trim().length > 0, `en.memory.${key} must be non-empty`);
  }

  const zhDaydream = zh.daydream as Record<string, unknown>;
  const enDaydream = en.daydream as Record<string, unknown>;
  assert.deepEqual(Object.keys(enDaydream).sort(), Object.keys(zhDaydream).sort());

  for (const key of NEW_DAYDREAM_I18N_KEYS) {
    assert.equal(typeof zhDaydream[key], 'string', `zh.daydream.${key} must be string`);
    assert.equal(typeof enDaydream[key], 'string', `en.daydream.${key} must be string`);
    assert.ok((zhDaydream[key] as string).trim().length > 0, `zh.daydream.${key} must be non-empty`);
    assert.ok((enDaydream[key] as string).trim().length > 0, `en.daydream.${key} must be non-empty`);
  }
});

test('MemoryAdvancedSettingsControls and DaydreamAdvancedFields render localized controls in zh and en [AC:memory-components-upgrade#AC-8]', () => {
  for (const [localeName, messages] of [
    ['zh', zh],
    ['en', en]
  ] as const) {
    const memMod = loadTsxModule<MemoryControlsExports>('./memory-settings-controls.tsx', messages);
    const memHtml = renderToStaticMarkup(
      React.createElement(memMod.MemoryAdvancedSettingsControls, {
        settings: {
          compilerMode: 'index',
          steeringMode: 'strict',
          wikiEnabled: true,
          wikiDir: '/notes/wiki'
        },
        busy: false,
        onSave: () => {}
      })
    );
    assert.ok(memHtml.includes('id="memoryCompilerMode"'), `${localeName} compilerMode`);
    assert.ok(memHtml.includes('id="memorySteeringMode"'), `${localeName} steeringMode`);
    assert.ok(memHtml.includes('id="memoryWikiEnabled"'), `${localeName} wikiEnabled`);
    assert.ok(memHtml.includes('id="memoryWikiDir"'), `${localeName} wikiDir`);
    assert.ok(memHtml.includes(messages.memory.compilerMode), `${localeName} compilerMode label`);
    assert.ok(memHtml.includes(messages.memory.steeringMode), `${localeName} steeringMode label`);
    assert.ok(memHtml.includes(messages.memory.wikiEnabled), `${localeName} wikiEnabled label`);
    assert.ok(memHtml.includes(messages.memory.wikiDirSave), `${localeName} wikiDirSave label`);
    assert.ok(memHtml.includes(messages.memory.wikiDirClear), `${localeName} wikiDirClear label`);

    const ddMod = loadTsxModule<DaydreamFieldsExports>('../../daydream/DaydreamAdvancedFields.tsx', messages);
    const ddHtml = renderToStaticMarkup(
      React.createElement(ddMod.DaydreamAdvancedFields, {
        settings: {
          enabled: true,
          dailyAt: '03:00',
          timezone: 'UTC',
          memoryPolicy: 'auto',
          skillPolicy: 'propose',
          collaborationEnabled: true,
          focusGoal: 'Focus on deploy issues',
          verbatimRules: ['Exact ports'],
          auditEnabled: true,
          wikiEnabled: false
        },
        onChange: () => {}
      })
    );
    assert.ok(ddHtml.includes('id="daydreamFocusGoal"'), `${localeName} focusGoal`);
    assert.ok(ddHtml.includes('id="daydreamVerbatimRules"'), `${localeName} verbatimRules`);
    assert.ok(ddHtml.includes('id="daydreamAuditEnabled"'), `${localeName} auditEnabled`);
    assert.ok(ddHtml.includes('id="daydreamWikiEnabled"'), `${localeName} wikiEnabled`);
    assert.ok(ddHtml.includes(messages.daydream.focusGoal), `${localeName} focusGoal label`);
    assert.ok(ddHtml.includes(messages.daydream.verbatimRules), `${localeName} verbatimRules label`);
    assert.ok(ddHtml.includes(messages.daydream.auditEnabled), `${localeName} auditEnabled label`);
    assert.ok(ddHtml.includes(messages.daydream.wikiEnabled), `${localeName} wikiEnabled label`);
  }
});
