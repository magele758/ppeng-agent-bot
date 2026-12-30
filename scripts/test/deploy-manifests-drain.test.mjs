import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse, parseAllDocuments } from 'yaml';

const deploy = new URL('../../deploy/', import.meta.url);
const chart = new URL('helm/ppeng-agent-core/', deploy);

function readManifest(directory, name) {
  return readFileSync(new URL(name, directory), 'utf8');
}

function assertTerminationBudget(terminationGraceSeconds, preStopSleepSeconds, shutdownGraceMs) {
  assert.ok(Number.isInteger(terminationGraceSeconds) && terminationGraceSeconds >= 30,
    'terminationGracePeriodSeconds must be an integer of at least 30 seconds');
  assert.ok(Number.isInteger(preStopSleepSeconds) && preStopSleepSeconds > 0,
    'preStop must allow time for endpoint removal');
  assert.equal(typeof shutdownGraceMs, 'string', 'shutdown grace must be set as an env string');
  assert.match(shutdownGraceMs, /^[1-9]\d*$/, 'shutdown grace must be a positive integer in milliseconds');
  assert.ok(preStopSleepSeconds + Number(shutdownGraceMs) / 1000 < terminationGraceSeconds,
    'preStop sleep and daemon drain must fit within the termination grace period');
}

test('Kubernetes daemon deployment has room to drain and recreates its single RWO writer [AC:daemon-graceful-drain-phase1#AC-5]', () => {
  const documents = parseAllDocuments(readManifest(deploy, 'k8s/compose/daemon.yaml'));
  const manifests = documents.map((document) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
  const deployment = manifests.find((manifest) => manifest?.kind === 'Deployment' && manifest.metadata.name === 'daemon');
  assert.ok(deployment, 'expected a daemon Deployment');
  const pvc = parse(readManifest(deploy, 'k8s/compose/pvc.yaml'));
  assert.equal(pvc.kind, 'PersistentVolumeClaim');
  assert.deepEqual(pvc.spec.accessModes, ['ReadWriteOnce']);
  assert.equal(deployment.spec.replicas, 1);
  assert.equal(deployment.spec.strategy?.type, 'Recreate');

  const pod = deployment.spec.template.spec;
  const daemon = pod.containers.find((container) => container.name === 'daemon');
  assert.ok(daemon, 'expected a daemon container');
  const stateVolume = pod.volumes.find((volume) => volume.persistentVolumeClaim?.claimName === pvc.metadata.name);
  assert.ok(stateVolume, 'the pod must attach the RWO claim');
  assert.ok(daemon.volumeMounts.some((mount) => mount.name === stateVolume.name), 'the daemon must mount the RWO volume');

  const command = daemon.lifecycle?.preStop?.exec?.command;
  assert.deepEqual(command?.slice(0, 2), ['/bin/sh', '-c']);
  const preStopSleep = /^sleep\s+(\d+)$/.exec(command[2]);
  assert.ok(preStopSleep, 'expected preStop to sleep before SIGTERM');
  const shutdownGraceMs = daemon.env.find((entry) => entry.name === 'RAW_AGENT_SHUTDOWN_GRACE_MS')?.value;
  assertTerminationBudget(pod.terminationGracePeriodSeconds, Number(preStopSleep[1]), shutdownGraceMs);
  assert.deepEqual(daemon.readinessProbe?.httpGet, { path: '/api/readiness', port: 'http' });
  assert.deepEqual(daemon.livenessProbe?.httpGet, { path: '/api/health', port: 'http' });
  assert.ok(daemon.ports.some((port) => port.name === 'http'), 'the daemon must expose the named probe port');
});

test('Helm selects Recreate for default RWO persistence and wires daemon drain and probes [AC:daemon-graceful-drain-phase1#AC-5]', () => {
  const defaults = parse(readManifest(chart, 'values.yaml'));
  const production = parse(readManifest(chart, 'values-production-example.yaml'));
  const template = readManifest(chart, 'templates/daemon-deployment.yaml');

  assert.equal(defaults.persistence.enabled, true);
  assert.equal(defaults.persistence.accessMode, 'ReadWriteOnce');
  assert.equal(defaults.daemon.replicaCount, 1);
  assert.deepEqual(defaults.daemon.strategy, {}, 'default strategy must select the persistence-based branch');
  const strategy = /{{-?\s*if \.Values\.daemon\.strategy\s*-?}}([\s\S]*?){{-?\s*end\s*-?}}/.exec(template);
  assert.ok(strategy, 'expected the daemon strategy conditional');
  assert.match(strategy[1], /{{-?\s*else if and \.Values\.persistence\.enabled \(eq \.Values\.persistence\.accessMode "ReadWriteOnce"\)\s*-?}}\s*strategy:\s*type:\s*Recreate\s*{{-?\s*else\s*-?}}/);
  assert.equal(production.persistence.enabled, false, 'production example uses per-pod storage');

  const defaultGraceMs = defaults.daemon.env.RAW_AGENT_SHUTDOWN_GRACE_MS;
  assertTerminationBudget(defaults.daemon.terminationGracePeriodSeconds, defaults.daemon.preStopSleepSeconds, defaultGraceMs);
  assertTerminationBudget(production.daemon.terminationGracePeriodSeconds, production.daemon.preStopSleepSeconds,
    production.daemon.env?.RAW_AGENT_SHUTDOWN_GRACE_MS ?? defaultGraceMs);
  assert.match(template, /terminationGracePeriodSeconds:\s*{{[^}]*\.Values\.daemon\.terminationGracePeriodSeconds\b[^}]*}}/);
  assert.match(template, /{{-?\s*if hasKey \.Values\.daemon "preStopSleepSeconds"\s*-?}}[\s\S]*?\$preStopSleep = int \.Values\.daemon\.preStopSleepSeconds\s*-?}}/);
  const preStop = /{{-?\s*if gt \$preStopSleep 0\s*-?}}([\s\S]*?){{-?\s*end\s*-?}}/.exec(template);
  assert.ok(preStop, 'expected a hook triggered by a positive configured sleep while allowing 0 to disable');
  assert.match(preStop[1], /lifecycle:\s*preStop:\s*exec:\s*command:\s*\["\/bin\/sh",\s*"-c",\s*"sleep {{\s*\$preStopSleep\s*}}"\]/);
  assert.match(template, /{{-?\s*range \$k, \$v := \.Values\.daemon\.env\s*-?}}\s*- name:\s*{{\s*\$k\s*}}\s*value:\s*{{\s*\$v\s*\|\s*quote\s*}}/);

  assert.match(template, /readinessProbe:\s*httpGet:\s*path:\s*\/api\/readiness\s*port:\s*http\b/);
  assert.match(template, /livenessProbe:\s*httpGet:\s*path:\s*\/api\/health\s*port:\s*http\b/);
  assert.match(template, /\$ready := \.Values\.daemon\.readinessProbe\b/);
  assert.match(template, /\$live := \.Values\.daemon\.livenessProbe\b/);
  assert.ok(defaults.daemon.readinessProbe.periodSeconds > 0);
  assert.ok(defaults.daemon.livenessProbe.periodSeconds > 0);
});
