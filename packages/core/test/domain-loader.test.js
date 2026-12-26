/**
 * Test the daemon's domain loader contract via the env-driven entry point.
 * Lives in core/test so it runs with the rest of the unit suite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { availableDomainIds, loadDomainBundles } from '../../../apps/daemon/dist/domain-loader.js';

test('availableDomainIds includes sre + stock + homeiot + erp', () => {
  const ids = availableDomainIds().sort();
  assert.deepEqual(ids, ['erp', 'homeiot', 'sre', 'stock']);
});

test('loadDomainBundles: blank RAW_AGENT_DOMAINS yields empty merged result', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: '' });
  assert.deepEqual(r.ids, []);
  assert.equal(r.source, 'explicit-env');
  assert.deepEqual(r.detected, {});
  assert.deepEqual(r.merged.agents, []);
  assert.deepEqual(r.merged.tools, []);
});

test('loadDomainBundles: unset RAW_AGENT_DOMAINS does NOT auto-mount even with SRE_* / STOCK_* env vars', () => {
  for (const env of [
    {},
    { SRE_PROM_URL: 'http://p', SRE_LOKI_URL: 'http://l', SRE_PAGERDUTY_TOKEN: 't', SRE_KUBECONFIG: '/k' },
    { STOCK_API_KEY: 'k', STOCK_NEWS_URL: 'http://n' },
    { SRE_PROM_URL: 'http://p', STOCK_API_KEY: 'k' }
  ]) {
    const r = loadDomainBundles(env);
    assert.deepEqual(r.ids, []);
    assert.equal(r.source, 'local-fallback');
    assert.deepEqual(r.detected, {});
    assert.deepEqual(r.merged.agents, []);
    assert.deepEqual(r.merged.tools, []);
  }
});

test('loadDomainBundles: RAW_AGENT_DOMAINS=sre mounts sre bundle', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: 'sre' });
  assert.deepEqual(r.ids, ['sre']);
  assert.equal(r.source, 'explicit-env');
  assert.ok(r.merged.agents.find((a) => a.id === 'sre-oncall'));
  assert.ok(r.merged.tools.find((t) => t.name === 'prom_query'));
});

test('loadDomainBundles: csv with whitespace + dedupe', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: ' sre , stock , sre ' });
  assert.deepEqual(r.ids, ['sre', 'stock']);
  assert.equal(r.source, 'explicit-env');
  // sre + stock together → 4 personas (2 + 2)
  assert.equal(r.merged.agents.length, 4);
});

test('loadDomainBundles: unknown ids are reported but not fatal', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: 'sre,nope,stock' });
  assert.deepEqual(r.ids, ['sre', 'stock']);
  assert.deepEqual(r.unknown, ['nope']);
});

test('loadDomainBundles: stamps domainId on agents', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: 'sre,stock' });
  assert.equal(r.merged.agents.find((a) => a.id === 'sre-oncall').domainId, 'sre');
  assert.equal(r.merged.agents.find((a) => a.id === 'stock-analyst').domainId, 'stock');
});

test('loadDomainBundles: RAW_AGENT_DOMAINS=erp,homeiot mounts both bundles cleanly', () => {
  const r = loadDomainBundles({ RAW_AGENT_DOMAINS: 'erp,homeiot' });
  assert.deepEqual(r.ids, ['erp', 'homeiot']);
  assert.equal(r.source, 'explicit-env');
  assert.ok(r.merged.agents.find((a) => a.id === 'erp-clerk'));
  assert.ok(r.merged.tools.find((t) => t.name === 'erp_post'));
  assert.equal(r.merged.agents.find((a) => a.id === 'erp-clerk').domainId, 'erp');
  assert.ok(r.merged.agents.find((a) => a.id === 'ha-operator'));
  assert.ok(r.merged.tools.find((t) => t.name === 'ha_get_state'));
  assert.equal(r.merged.agents.find((a) => a.id === 'ha-operator').domainId, 'homeiot');
});
