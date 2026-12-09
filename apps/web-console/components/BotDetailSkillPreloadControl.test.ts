import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { zh } from '../lib/i18n/messages/zh/index.ts';

const localRequire = createRequire(import.meta.url);

function loadModule() {
  const compiled = ts.transpileModule(readFileSync(new URL('./BotDetailSkillPreloadControl.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} as {
    SKILL_PRELOAD_MAX: number;
    normalizeSkillPolicy: (raw: unknown) => { mode: 'all' | 'selected'; ids: string[]; preloadIds: string[] };
    withSkillEnabled: (policy: { mode: 'all' | 'selected'; ids: string[]; preloadIds: string[] }, skillId: string, enabled: boolean) => { mode: 'all' | 'selected'; ids: string[]; preloadIds: string[] };
    withSkillPreload: (policy: { mode: 'all' | 'selected'; ids: string[]; preloadIds: string[] }, skillId: string, enabled: boolean) => { mode: 'all' | 'selected'; ids: string[]; preloadIds: string[] } | 'limit';
    saveResultMessage: (next: { ignoredPreloadIds?: string[] }, submitted: readonly string[], t: (key: string, vars?: Record<string, string | number>) => string) => string;
    BotDetailSkillPreloadControl: React.ComponentType<Record<string, unknown>>;
  } };
  const requireComponent = (id: string) => {
    if (id === '@/lib/i18n') return { useI18n: () => ({ t: (key: string, vars?: Record<string, string | number>) => {
      const text = key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), zh);
      return typeof text === 'string' ? text.replace(/\{([A-Za-z0-9_]+)\}/g, (matched, name: string) => vars && name in vars ? String(vars[name]) : matched) : key;
    } }) };
    if (id.endsWith('.module.css')) return new Proxy({}, { get: (_t, key) => (key === '__esModule' ? false : String(key)) });
    return localRequire(id);
  };
  new Function('require', 'module', 'exports', compiled)(requireComponent, mod, mod.exports);
  return mod.exports;
}

const api = loadModule();

test('default load keeps the skill selected and drops when access is removed [AC:bot-default-skills#AC-5]', () => {
  const saved = api.normalizeSkillPolicy({ mode: 'selected', ids: ['planning'], preloadIds: [] });
  const pinned = api.withSkillPreload(saved, 'bro', true);
  assert.notEqual(pinned, 'limit');
  if (pinned === 'limit') return;
  assert.deepEqual(pinned, { mode: 'selected', ids: ['planning', 'bro'], preloadIds: ['bro'] });
  assert.deepEqual(saved.ids, ['planning']);
  assert.deepEqual(saved.preloadIds, []);
  const allMode = api.withSkillPreload(api.normalizeSkillPolicy({ mode: 'all', ids: [], preloadIds: [] }), 'bro', true);
  assert.notEqual(allMode, 'limit');
  if (allMode === 'limit') return;
  assert.deepEqual(allMode.ids, []);
  assert.deepEqual(allMode.preloadIds, ['bro']);
  assert.deepEqual(api.withSkillEnabled(pinned, 'bro', false), { mode: 'selected', ids: ['planning'], preloadIds: [] });
  assert.deepEqual(api.withSkillPreload(pinned, 'bro', false), { mode: 'selected', ids: ['planning', 'bro'], preloadIds: [] });
});

test('manual-only skills stay visible with a status and a default-load control [AC:bot-default-skills#AC-1]', () => {
  const html = renderToStaticMarkup(React.createElement(api.BotDetailSkillPreloadControl, {
    policy: { mode: 'all', ids: [], preloadIds: ['bro'] },
    skillId: 'bro',
    skillName: 'bro',
    manualOnly: true,
    disabled: false,
    onChange: () => undefined,
  }));
  assert.match(html, /data-testid="skill-preload-bro"/);
  assert.match(html, /data-testid="skill-manual-only"/);
  assert.match(html, /仅手动触发/);
  assert.match(html, /默认加载/);
  assert.match(html, /已设为默认加载/);
  assert.match(html, /checked/);
  const blocked = renderToStaticMarkup(React.createElement(api.BotDetailSkillPreloadControl, {
    policy: { mode: 'selected', ids: [], preloadIds: Array.from({ length: api.SKILL_PRELOAD_MAX }, (_, index) => `skill-${index}`) },
    skillId: 'extra',
    skillName: 'extra',
    manualOnly: false,
    disabled: false,
    onChange: () => undefined,
  }));
  assert.match(blocked, /data-testid="skill-preload-extra"[^]*disabled/);
  assert.doesNotMatch(blocked, /data-testid="skill-manual-only"/);
  assert.equal(renderToStaticMarkup(React.createElement(api.BotDetailSkillPreloadControl, {
    skillId: 'bro', skillName: 'bro', manualOnly: true, disabled: false, onChange: () => undefined,
  })), '');
});

test('preload lists ignore blanks and stop at the cap [AC:bot-default-skills#AC-5]', () => {
  const policy = api.normalizeSkillPolicy({
    mode: 'selected',
    ids: [' bro ', 'bro', '', 3],
    preloadIds: ['a', 'a', ' b ', ...Array.from({ length: 10 }, (_, index) => `n${index}`)],
  });
  assert.deepEqual(policy.ids, ['bro']);
  assert.equal(policy.preloadIds.length, api.SKILL_PRELOAD_MAX);
  assert.equal(policy.preloadIds[0], 'a');
  assert.equal(policy.preloadIds[1], 'b');
  const full = { ...policy, preloadIds: policy.preloadIds };
  assert.equal(api.withSkillPreload(full, 'overflow', true), 'limit');
  const skills = readFileSync(new URL('./BotDetailSkills.tsx', import.meta.url), 'utf8');
  assert.match(skills, /<SkillPanel key=\{botId\}/);
  assert.match(skills, /withSkillEnabled/);
  assert.match(skills, /JSON\.stringify\(\{ policy, revision: data\?\.revision \}\)/);
});

function zhText(key: string, vars?: Record<string, string | number>) {
  const text = key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), zh);
  return typeof text === 'string' ? text.replace(/\{([A-Za-z0-9_]+)\}/g, (_matched, name: string) => vars && name in vars ? String(vars[name]) : _matched) : key;
}

function renderPreload(props: Record<string, unknown>) {
  return renderToStaticMarkup(React.createElement(api.BotDetailSkillPreloadControl, {
    skillId: 'bro',
    skillName: 'bro',
    manualOnly: false,
    disabled: false,
    onChange: () => undefined,
    ...props,
  }));
}

test('unsaved default load stays pending with an inline save until the server accepts it [AC:bot-skill-explicit-and-save-ux#AC-3]', () => {
  const unsaved = renderPreload({
    policy: { mode: 'all', ids: [], preloadIds: ['bro'] },
    savedPreloadIds: [],
    onSave: () => undefined,
  });
  assert.doesNotMatch(unsaved, /已设为默认加载/);
  assert.match(unsaved, /data-testid="skill-preload-unsaved"/);
  assert.match(unsaved, /待保存：默认加载尚未写入/);
  assert.match(unsaved, /data-testid="skill-preload-inline-save"/);
  assert.match(unsaved, /保存/);

  const stored = renderPreload({
    policy: { mode: 'all', ids: [], preloadIds: ['bro'] },
    savedPreloadIds: ['bro'],
    onSave: () => undefined,
    saveError: 'should stay off a saved row',
  });
  assert.match(stored, /已设为默认加载/);
  assert.doesNotMatch(stored, /data-testid="skill-preload-unsaved"/);
  assert.doesNotMatch(stored, /data-testid="skill-preload-inline-save"/);
  assert.doesNotMatch(stored, /data-testid="skill-preload-error"/);

  const removal = renderPreload({
    policy: { mode: 'all', ids: [], preloadIds: [] },
    savedPreloadIds: ['bro'],
    onSave: () => undefined,
    saving: true,
    saveError: 'revision conflict',
  });
  assert.doesNotMatch(removal, /已设为默认加载/);
  assert.match(removal, /data-testid="skill-preload-unsaved"/);
  assert.match(removal, /待保存：已取消默认加载/);
  assert.match(removal, /data-testid="skill-preload-inline-save"[^>]*disabled/);
  assert.match(removal, /data-testid="skill-preload-error"/);
  assert.match(removal, /revision conflict/);

  const warned = api.saveResultMessage({ ignoredPreloadIds: ['other', 'bro'] }, ['planning', 'bro'], zhText);
  assert.equal(warned, zhText('skillProposals.preloadIgnoredWarn', { ids: 'bro' }));
  assert.equal(
    api.saveResultMessage({ ignoredPreloadIds: ['b', 'a'] }, ['a', 'b'], zhText),
    zhText('skillProposals.preloadIgnoredWarn', { ids: 'a, b' }),
  );
  assert.equal(api.saveResultMessage({ ignoredPreloadIds: ['other'] }, ['bro'], zhText), zhText('botSettings.nextStep'));
  assert.equal(api.saveResultMessage({}, ['bro'], zhText), zhText('botSettings.nextStep'));

  const skills = readFileSync(new URL('./BotDetailSkills.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('./BotDetailSkills.module.css', import.meta.url), 'utf8');
  assert.match(skills, /saveResultMessage\(next, submittedPins\(policy\), t\)/);
  assert.match(skills, /savedPreloadIds=\{data\?\.policy\.preloadIds\}/);
  assert.match(skills, /className=\{styles\.stickyBar\}/);
  assert.match(css, /position:\s*sticky/);
  assert.match(css, /top:\s*0/);
  assert.match(css, /z-index:\s*2/);
});
