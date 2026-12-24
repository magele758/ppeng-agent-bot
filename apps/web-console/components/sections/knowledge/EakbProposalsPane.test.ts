import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import React from 'react';
import { jsx, jsxs } from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_EAKB_SETTINGS } from '../../../lib/eakb.ts';
import { en } from '../../../lib/i18n/messages/en/index.ts';
import { translate } from '../../../lib/i18n/t.ts';
import type * as bridge from '../../../lib/stage-a-bridge.ts';
import type {
  EakbKnowledgeProposal,
  EakbReviewResult,
  EakbSettings,
  EakbWritableAuthorityTier,
} from '../../../lib/stage-a-bridge-types.ts';
import { createTsxModuleLoader } from '../../../test-utils/tsx-module-loader.ts';

type Bridge = typeof bridge;
type Control = React.ReactElement<Record<string, any>>;
const copy = en.stageABridge.eakb;
const proposal: EakbKnowledgeProposal = {
  proposal_id: 'pr-7', corpus_id: 'ops', target_doc_id: 'release', title: 'Release policy',
  content: 'Review before deployment', authority_tier: 'l2_agent_draft', status: 'pending',
};

// Keep state across server renders, capturing the real controls to dispatch the next event.
function mount(name: string, api: Partial<Bridge>, props = {}) {
  const controls: Control[] = [];
  const slots: Record<string, unknown> = {};
  function useState(initial: unknown) {
    const index = React.useId();
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    return [slots[index], (next: unknown) => {
      slots[index] = typeof next === 'function' ? next(slots[index]) : next;
    }];
  }
  function useEffect(effect: () => () => void, deps: unknown[]) {
    const index = React.useId();
    const prev = slots[index] as { deps: unknown[]; cleanup: () => void } | undefined;
    if (prev && deps.every((value, i) => Object.is(value, prev.deps[i]))) return;
    prev?.cleanup();
    slots[index] = { deps, cleanup: effect() };
  }
  const track = (factory: typeof jsx) => (...args: Parameters<typeof jsx>) => {
    const element = factory(...args);
    if (typeof element.type === 'string') controls.push(element as Control);
    return element;
  };
  const i18n = { useI18n: () => ({ t: translate.bind(null, en) }) };
  const bridgeApi: Partial<Bridge> = {
    fetchEakbSettings: async () => ({ ...DEFAULT_EAKB_SETTINGS }),
    ...api,
  };
  const loader = createTsxModuleLoader({
    webRoot: path.resolve(import.meta.dirname, '../../..'),
    react: { ...React, useState, useEffect, useRef: (current: unknown) => useState({ current })[0] },
    jsxRuntime: { jsx: track(jsx), jsxs: track(jsxs), Fragment: React.Fragment },
    stub(id) {
      if (id.endsWith('/stage-a-bridge')) return bridgeApi;
      if (id.endsWith('/i18n')) return i18n;
    },
  });
  const Component = loader.load(path.join(import.meta.dirname, `${name}.tsx`))[name] as React.ComponentType;
  function render() {
    controls.length = 0;
    return renderToStaticMarkup(React.createElement(Component, props));
  }
  function get(type: string, match: (props: Control['props']) => boolean = () => true) {
    const element = controls.find(control => control.type === type && match(control.props));
    assert.ok(element, `Missing ${type} in ${name}`);
    return element.props;
  }
  function change(field: Control['props'], value: string | boolean) {
    const target = { value, checked: value };
    field.onChange({ target, currentTarget: target });
    render();
  }
  const button = (label: string) => get('button', p => React.Children.toArray(p.children).includes(label));
  async function click(label: string) {
    const control = button(label);
    assert.ok(!control.disabled, `${label} is disabled`);
    control.onClick();
    await setImmediate();
    return render();
  }
  async function submit(label: string = copy.searchButton) {
    const form = get('form', p => renderToStaticMarkup(p.children).includes(label));
    form.onSubmit({ preventDefault() {} });
    await setImmediate();
    return render();
  }
  render();
  return { render, get, change, button, click, submit };
}

function review(...responses: EakbReviewResult[]) {
  const calls: Parameters<Bridge['reviewEakbProposalApi']>[] = [];
  let refreshed = 0;
  const ui = mount('EakbProposalCard', {
    async reviewEakbProposalApi(...args) {
      calls.push(args);
      return responses.shift()!;
    },
  }, { proposal, onReviewed: () => refreshed++ });
  return { ...ui, calls, refreshed: () => refreshed };
}

const conflict = { ok: false, conflict409: true, error: 'Protected target' };

test('L0 conflict needs separate consent and explicit resubmission before refresh', async () => {
  const ui = review(conflict, { ok: true });
  assert.doesNotMatch(ui.render(), /type="checkbox"/);
  ui.change(ui.get('textarea'), 'Checked policy');
  const html = await ui.click(copy.approveButton);
  assert.ok(html.includes(copy.l0ConflictTitle));
  assert.equal(ui.refreshed(), 0);
  assert.equal(ui.calls.length, 1);
  assert.equal(ui.calls[0][0], proposal.proposal_id);
  assert.equal(ui.calls[0][1].decision, 'approve');
  assert.ok(!ui.calls[0][1].allow_override_l0);
  assert.equal(ui.calls[0][1].review_note, 'Checked policy');
  assert.equal(ui.button(copy.l0OverrideSubmit).disabled, true);
  ui.change(ui.get('input', p => p.type === 'checkbox'), true);
  assert.equal(ui.calls.length, 1);
  await ui.click(copy.l0OverrideSubmit);
  assert.equal(ui.calls.length, 2);
  assert.deepEqual(ui.calls[1], [proposal.proposal_id, {
    decision: 'approve', review_note: 'Checked policy', allow_override_l0: true,
  }]);
  assert.equal(ui.refreshed(), 1);
});

test('editing the note or receiving a second conflict invalidates prior L0 consent', async () => {
  const ui = review(conflict, conflict, { ok: true });
  await ui.click(copy.approveButton);
  ui.change(ui.get('input', p => p.type === 'checkbox'), true);
  ui.change(ui.get('textarea'), 'New evidence');
  assert.equal(ui.button(copy.l0OverrideSubmit).disabled, true);
  ui.change(ui.get('input', p => p.type === 'checkbox'), true);
  await ui.click(copy.l0OverrideSubmit);
  assert.equal(ui.button(copy.l0OverrideSubmit).disabled, true);
  await ui.click(copy.rejectButton);
  assert.deepEqual(ui.calls[2][1], { decision: 'reject', review_note: 'New evidence' });
});

for (const decision of ['approve', 'reject'] as const) {
  test(`${decision} sends the note without L0 override and refreshes after success`, async () => {
    const ui = review({ ok: true });
    ui.change(ui.get('textarea'), 'Audit trail');
    await ui.click(copy[`${decision}Button`]);
    assert.equal(ui.calls.length, 1);
    const [id, input] = ui.calls[0];
    assert.equal(id, proposal.proposal_id);
    assert.equal(input.decision, decision);
    assert.equal(input.review_note, 'Audit trail');
    assert.ok(!input.allow_override_l0);
    assert.equal(ui.refreshed(), 1);
  });
}

test('review permission denial does not offer an override or refresh [AC:stage-a-im-context-kb-bridge#AC-8]', async () => {
  const ui = review({ ok: false, error: 'Review permission denied' });
  const html = await ui.click(copy.approveButton);
  assert.match(html, /Review permission denied/);
  assert.doesNotMatch(html, /type="checkbox"/);
  assert.equal(ui.refreshed(), 0);
});

test('unrelated 409 conflict displays error alert without L0 override controls', async () => {
  const error = 'EAKB request failed: http_409: [conflict] Already reviewed';
  const ui = review({ ok: false, conflict409: false, error });
  const html = await ui.click(copy.approveButton);
  assert.match(html, /role="alert"/);
  assert.ok(html.includes(error));
  assert.ok(!html.includes(copy.l0ConflictTitle));
  assert.ok(!html.includes(copy.l0OverrideSubmit));
  assert.doesNotMatch(html, /allow_override_l0|type="checkbox"/);
  assert.equal(ui.refreshed(), 0);
});

test('decided proposals show content without review actions', () => {
  for (const status of ['approved', 'merged', 'rejected'] as const) {
    const html = mount('EakbProposalCard', {}, { proposal: { ...proposal, status }, onReviewed: assert.fail }).render();
    assert.ok(html.includes(proposal.title));
    assert.ok(html.includes(proposal.content));
    assert.ok(html.includes(copy.statuses[status]));
    assert.doesNotMatch(html, /<button|<textarea|type="checkbox"/);
  }
});

test('L0 and unknown tiers never expose approval controls even if pending', () => {
  for (const tier of ['l0_authoritative', 'other']) {
    const html = mount('EakbProposalCard', {}, { proposal: { ...proposal, authority_tier: tier } }).render();
    assert.doesNotMatch(html, /<button|<textarea|type="checkbox"/);
  }
});

test('hybrid search replaces previous spans when a new query has no hits', async () => {
  const ui = mount('EakbSearchBox', {
    async searchEakbApi(query) {
      return { hits: query === 'deploy' ? [{ title: 'Runbook', snippet: 'Check the canary', score: 0 }] : [] };
    },
  });
  ui.change(ui.get('input'), '  ');
  assert.equal(ui.button(copy.searchButton).disabled, true);
  ui.change(ui.get('input'), '  deploy  ');
  const html = await ui.submit();
  assert.match(html, /Runbook/);
  assert.match(html, /Check the canary/);
  assert.match(html, /Score 0/);
  ui.change(ui.get('input'), 'unknown');
  const empty = await ui.submit();
  assert.ok(empty.includes(copy.searchEmpty));
  assert.doesNotMatch(empty, /Check the canary/);
});

test('pane requests each status and hides out-of-filter proposals [AC:stage-a-im-context-kb-bridge#AC-5]', async () => {
  const loads: (string | undefined)[] = [];
  const ui = mount('EakbProposalsPane', {
    async fetchEakbProposals(status) {
      loads.push(status);
      return [proposal, { ...proposal, proposal_id: 'pr-2', title: 'Older policy', status: 'merged' }];
    },
    filterProposalsByStatus: (rows, status) => rows.filter(row => row.status === status),
  });
  await setImmediate();
  const pending = ui.render();
  assert.match(pending, /Release policy/);
  assert.doesNotMatch(pending, /Older policy/);
  await ui.click(copy.statuses.merged);
  await setImmediate();
  const merged = ui.render();
  assert.match(merged, /Older policy/);
  assert.doesNotMatch(merged, /Release policy/);
  assert.deepEqual(loads, ['pending', 'merged']);
});

test('a slow pending response cannot replace a newer all-statuses result', async () => {
  const pending = Promise.withResolvers<EakbKnowledgeProposal[]>();
  const ui = mount('EakbProposalsPane', {
    async fetchEakbProposals(status) {
      if (status === 'pending') return pending.promise;
      assert.equal(status, undefined);
      return [{ ...proposal, title: 'Current list', status: 'merged' }];
    },
    filterProposalsByStatus: rows => [...rows],
  });
  await ui.click(copy.statuses.all);
  await setImmediate();
  pending.resolve([proposal]);
  await setImmediate();
  const html = ui.render();
  assert.match(html, /Current list/);
  assert.doesNotMatch(html, /Release policy/);
});

function fillProposalDraft(ui: ReturnType<typeof mount>) {
  for (const name of ['corpus_id', 'title', 'target_doc_id', 'content'] as const) {
    ui.change(ui.get(name === 'content' ? 'textarea' : 'input', p => p.name === name), proposal[name]!);
  }
}

function mountManualCreatePane(fetchEakbSettings: () => Promise<EakbSettings>) {
  const submitted: Parameters<Bridge['createEakbProposalApi']>[0][] = [];
  const ui = mount('EakbProposalsPane', {
    fetchEakbSettings,
    async fetchEakbProposals() { return []; },
    filterProposalsByStatus: rows => [...rows],
    async createEakbProposalApi(input) {
      submitted.push(input);
      return { proposal, deduped: false };
    },
  });
  return { ui, submitted };
}

for (const savedTier of ['l1_verified_agent', 'l2_agent_draft'] as const satisfies readonly EakbWritableAuthorityTier[]) {
  test(`manual submission preselects and submits saved defaultAuthorityTier (${savedTier})`, async () => {
    const { ui, submitted } = mountManualCreatePane(async () => ({
      ...DEFAULT_EAKB_SETTINGS,
      defaultAuthorityTier: savedTier,
    }));
    await setImmediate();
    const html = ui.render();
    assert.equal(ui.get('select', p => p.name === 'authority_tier').value, savedTier);
    assert.ok(html.includes(`value="${savedTier}" selected=""`));
    fillProposalDraft(ui);
    await ui.submit(copy.createButton);
    assert.deepEqual(submitted, [{
      corpus_id: 'ops', title: 'Release policy', target_doc_id: 'release',
      content: 'Review before deployment', authority_tier: savedTier,
    }]);
  });
}

test('explicit tier selection overrides saved default and resets back to saved default after submit', async () => {
  const { ui, submitted } = mountManualCreatePane(async () => ({
    ...DEFAULT_EAKB_SETTINGS,
    defaultAuthorityTier: 'l1_verified_agent',
  }));
  await setImmediate();
  ui.render();
  assert.equal(ui.get('select', p => p.name === 'authority_tier').value, 'l1_verified_agent');
  ui.change(ui.get('select', p => p.name === 'authority_tier'), 'l2_agent_draft');
  assert.equal(ui.get('select', p => p.name === 'authority_tier').value, 'l2_agent_draft');
  fillProposalDraft(ui);
  await ui.submit(copy.createButton);
  assert.deepEqual(submitted, [{
    corpus_id: 'ops', title: 'Release policy', target_doc_id: 'release',
    content: 'Review before deployment', authority_tier: 'l2_agent_draft',
  }]);
  assert.equal(ui.get('select', p => p.name === 'authority_tier').value, 'l1_verified_agent');
});

test('when fetchEakbSettings rejects and user does not pick a tier, submission omits authority_tier', async () => {
  const { ui, submitted } = mountManualCreatePane(async () => {
    throw new Error('EAKB settings unavailable');
  });
  await setImmediate();
  ui.render();
  fillProposalDraft(ui);
  await ui.submit(copy.createButton);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]!.authority_tier, undefined);
  assert.equal('authority_tier' in submitted[0]!, false);
  assert.deepEqual(submitted, [{
    corpus_id: 'ops', title: 'Release policy', target_doc_id: 'release',
    content: 'Review before deployment',
  }]);
});
