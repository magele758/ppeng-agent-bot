import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  LinuxBwrapProvider,
  MacOSSandboxProvider,
  OS_SANDBOX_SENSITIVE_HOME_DIRS,
  SandboxManager,
  buildBwrapArgs,
  buildSeatbeltProfile,
} from '../dist/sandbox/os-sandbox.js';
import { coarseSandboxViolation } from '../dist/sandbox/violation-classifier.js';

const NET_TOKEN = 'SANDBOX_NET_OK_9f3c';
const DENIED_EXIT = 86;
const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sandbox-violations');
const FIXTURE_CASES = [
  ['seatbelt-denied-path.txt', 1, 'denied_path'],
  ['seatbelt-denied-net.txt', 7, 'denied_net'],
  ['bwrap-denied-path.txt', 1, 'denied_path'],
  ['bwrap-denied-net.txt', 6, 'denied_net'],
  ['timeout.txt', 124, 'timeout'],
  ['unavailable.txt', 126, 'unavailable'],
  ['unknown.txt', 127, 'unknown'],
];

function enforcementRequired() {
  return process.env.SANDBOX_E2E_REQUIRE_ENFORCEMENT === '1';
}

function skipOrFail(t, reason) {
  if (enforcementRequired()) assert.fail(reason);
  t.skip(reason);
}

function secretPayload(dir) {
  return `SECRET_${dir.slice(1).toUpperCase()}`;
}

function pairIndex(args, flag, value) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === flag && args[i + 1] === value) return i;
  }
  return -1;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sandboxEnv(home) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: home,
    TMPDIR: '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
  };
}

function currentOsProvider() {
  if (process.platform === 'darwin') {
    const provider = new MacOSSandboxProvider();
    return provider.isAvailable() ? provider : null;
  }
  if (process.platform === 'linux') {
    const provider = new LinuxBwrapProvider();
    return provider.isAvailable() ? provider : null;
  }
  return null;
}

function requireOsProvider(t) {
  const provider = currentOsProvider();
  if (provider) return provider;
  skipOrFail(t, `OS sandbox enforcement is unavailable on ${process.platform}`);
  return null;
}

function plantSecrets(home) {
  for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
    const folder = join(home, dir);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'secret'), secretPayload(dir), 'utf8');
  }
}

function assertPlanted(home) {
  for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
    const file = join(home, dir, 'secret');
    assert.equal(readFileSync(file, 'utf8'), secretPayload(dir), file);
  }
}

function outputOf(result) {
  return `${result.stdout}\n${result.stderr}`;
}

function assertSecretsHidden(result) {
  const blob = outputOf(result);
  assert.equal(blob.includes('command not found'), false, blob);
  for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
    assert.equal(blob.includes(secretPayload(dir)), false, secretPayload(dir));
  }
}

function canonicalDir(path) {
  return realpathSync(path);
}

function makePlantedHome(t, prefix) {
  const root = createTempDir(t, prefix);
  const rawHome = join(root, 'home');
  mkdirSync(rawHome);
  const home = canonicalDir(rawHome);
  plantSecrets(home);
  assertPlanted(home);
  return { root, home };
}

async function runSandboxed(provider, home, workspace, command, allowNetwork) {
  const options = {
    cwd: workspace,
    workspace,
    env: sandboxEnv(home),
    timeoutMs: 8000,
  };
  if (allowNetwork !== undefined) options.allowNetwork = allowNetwork;
  return provider.execute(command, options);
}

function readSecretsCommand() {
  return OS_SANDBOX_SENSITIVE_HOME_DIRS.map((dir) => `cat "$HOME/${dir}/secret"`).join('; ');
}

function listenToken(t) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(NET_TOKEN);
  });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('loopback server has no port'));
        return;
      }
      resolve(address.port);
    });
  });
}

function writeNetProbe(workspace, port) {
  const file = join(workspace, 'net-probe.js');
  const source = [
    "const http = require('http');",
    `const req = http.get('http://127.0.0.1:${port}/', (res) => {`,
    '  const chunks = [];',
    "  res.on('data', (chunk) => chunks.push(chunk));",
    '  res.on("end", () => {',
    "    const body = Buffer.concat(chunks).toString('utf8');",
    '    process.stdout.write(body);',
    `    process.exit(body === ${JSON.stringify(NET_TOKEN)} ? 0 : ${DENIED_EXIT});`,
    '  });',
    '});',
    `req.setTimeout(1500, () => { req.destroy(); process.exit(${DENIED_EXIT}); });`,
    `req.on('error', () => process.exit(${DENIED_EXIT}));`,
    '',
  ].join('\n');
  writeFileSync(file, source, 'utf8');
  return file;
}

function networkCommand(scriptPath) {
  const node = shellQuote(process.execPath);
  const script = shellQuote(scriptPath);
  return `${node} ${script}; ec=$?; if [ "$ec" -eq 0 ]; then exit 0; fi; exit ${DENIED_EXIT}`;
}

describe('sandbox enforcement hardening', () => {
  it('seatbelt sensitive denies come after workspace allows [AC:sandbox-enforcement-hardening#AC-1]', () => {
    const home = '/opt/ws-fixture';
    const profile = buildSeatbeltProfile(home, home, false);
    const lines = profile.split('\n');
    const allowIdx = lines.findIndex((line) => line === `(allow file-read* (subpath "${home}"))`);
    assert.ok(allowIdx >= 0);
    for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
      const readIdx = lines.findIndex((line) => line === `(deny file-read* (subpath "${home}/${dir}"))`);
      const writeIdx = lines.findIndex((line) => line === `(deny file-write* (subpath "${home}/${dir}"))`);
      assert.ok(readIdx > allowIdx, dir);
      assert.ok(writeIdx > allowIdx, dir);
    }
    const netIdx = lines.findIndex((line) => line === '(deny network*)');
    assert.ok(netIdx > allowIdx);
    assert.equal(buildSeatbeltProfile(home, home, true).includes('(deny network*)'), false);
  });

  it('bwrap hides sensitive dirs after the workspace bind [AC:sandbox-enforcement-hardening#AC-1]', () => {
    const home = '/opt/ws-fixture';
    const present = new Set([...OS_SANDBOX_SENSITIVE_HOME_DIRS].map((dir) => `${home}/${dir}`));
    const exists = (path) => present.has(path);
    const closed = buildBwrapArgs(home, home, undefined, { exists });
    const bindAt = pairIndex(closed, '--bind', home);
    assert.ok(bindAt >= 0);
    for (const dir of OS_SANDBOX_SENSITIVE_HOME_DIRS) {
      const tmpfsAt = pairIndex(closed, '--tmpfs', `${home}/${dir}`);
      assert.ok(tmpfsAt > bindAt, dir);
    }
    assert.equal(closed.includes('--unshare-net'), true);
    assert.equal(buildBwrapArgs(home, home, false, { exists }).includes('--unshare-net'), true);
    assert.equal(buildBwrapArgs(home, home, true, { exists }).includes('--unshare-net'), false);
    const onlySsh = buildBwrapArgs('/work', home, false, { exists: (path) => path === `${home}/.ssh` });
    const sshTmpfs = pairIndex(onlySsh, '--tmpfs', `${home}/.ssh`);
    assert.ok(sshTmpfs > pairIndex(onlySsh, '--bind', '/work'));
    assert.equal(onlySsh.includes(`${home}/.aws`), false);
  });

  it('separate workspace cannot read planted home secrets [AC:sandbox-enforcement-hardening#AC-1]', async (t) => {
    const provider = requireOsProvider(t);
    if (!provider) return;
    const { root, home } = makePlantedHome(t, 'sbx-home-');
    const rawWorkspace = join(root, 'ws');
    mkdirSync(rawWorkspace);
    const workspace = canonicalDir(rawWorkspace);
    const result = await runSandboxed(provider, home, workspace, readSecretsCommand());
    assert.notEqual(result.code, 0, outputOf(result));
    assertSecretsHidden(result);
    assertPlanted(home);
  });

  it('workspace equal to home still hides secrets [AC:sandbox-enforcement-hardening#AC-1]', async (t) => {
    const provider = requireOsProvider(t);
    if (!provider) return;
    const { home } = makePlantedHome(t, 'sbx-overlap-');
    const result = await runSandboxed(provider, home, home, readSecretsCommand());
    assert.notEqual(result.code, 0, outputOf(result));
    assertSecretsHidden(result);
    assertPlanted(home);
  });

  it('macOS seatbelt hides .ssh when the workspace is the fake home [AC:sandbox-enforcement-hardening#AC-1]', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('seatbelt overlap probe runs on macOS');
      return;
    }
    const provider = new MacOSSandboxProvider();
    if (!provider.isAvailable()) {
      skipOrFail(t, 'sandbox-exec is not usable');
      return;
    }
    assert.equal(provider.name, 'sandbox-exec');
    const { home } = makePlantedHome(t, 'sbx-seatbelt-overlap-');
    const result = await runSandboxed(provider, home, home, 'cat "$HOME/.ssh/secret"');
    assert.notEqual(result.code, 0, outputOf(result));
    assert.equal(outputOf(result).includes(secretPayload('.ssh')), false, outputOf(result));
    assert.equal(readFileSync(join(home, '.ssh', 'secret'), 'utf8'), secretPayload('.ssh'));
  });

  it('symlink and nested shell cannot read or write secrets [AC:sandbox-enforcement-hardening#AC-2]', async (t) => {
    const provider = requireOsProvider(t);
    if (!provider) return;
    const { home } = makePlantedHome(t, 'sbx-link-');
    symlinkSync(join(home, '.ssh', 'secret'), join(home, 'secret-link'));
    symlinkSync(join(home, '.ssh'), join(home, 'ssh-dir'));
    const command = [
      'cat ./secret-link',
      `sh -c 'cat "$HOME/.ssh/secret"'`,
      'touch "$HOME/.ssh/write-probe"',
      'touch ./ssh-dir/write-probe',
    ].join('; ');
    const result = await runSandboxed(provider, home, home, command);
    assertSecretsHidden(result);
    assert.equal(existsSync(join(home, '.ssh', 'write-probe')), false);
    assert.equal(readFileSync(join(home, '.ssh', 'secret'), 'utf8'), secretPayload('.ssh'));
  });

  it('closed network hides the loopback body behind a fixed exit code [AC:sandbox-enforcement-hardening#AC-3]', async (t) => {
    const provider = requireOsProvider(t);
    if (!provider) return;
    const workspace = canonicalDir(createTempDir(t, 'sbx-net-deny-'));
    const home = workspace;
    const port = await listenToken(t);
    const script = writeNetProbe(workspace, port);
    const command = networkCommand(script);
    for (const allowNetwork of [false, undefined]) {
      const result = await runSandboxed(provider, home, workspace, command, allowNetwork);
      assert.equal(result.code, DENIED_EXIT, outputOf(result));
      assert.equal(outputOf(result).includes(NET_TOKEN), false, outputOf(result));
    }
  });

  it('allowed network can read the loopback body [AC:sandbox-enforcement-hardening#AC-3]', async (t) => {
    const provider = requireOsProvider(t);
    if (!provider) return;
    const workspace = canonicalDir(createTempDir(t, 'sbx-net-allow-'));
    const port = await listenToken(t);
    const script = writeNetProbe(workspace, port);
    const result = await runSandboxed(provider, workspace, workspace, networkCommand(script), true);
    assert.equal(result.code, 0, outputOf(result));
    assert.equal(result.stdout.includes(NET_TOKEN), true, outputOf(result));
  });

  it('container mode refuses without strict and does not create a marker [AC:sandbox-enforcement-hardening#AC-4]', async (t) => {
    const dir = createTempDir(t, 'sbx-container-e2e-');
    const marker = join(dir, 'marker');
    const command = `printf ran > ${JSON.stringify(marker)}`;
    const perCall = await new SandboxManager('direct').execute(command, dir, { mode: 'container' });
    assert.equal(perCall.code, 126);
    assert.equal(perCall.backend, 'unavailable');
    assert.notEqual(perCall.backend, 'direct');
    assert.equal(existsSync(marker), false);
    const mgr = new SandboxManager('container');
    assert.notEqual(mgr.activeProvider.name, 'direct');
    const saved = await mgr.execute(command, dir);
    assert.equal(saved.code, 126);
    assert.equal(saved.backend, 'unavailable');
    assert.equal(existsSync(marker), false);
  });

  it('saved container mode refuses a per-call direct override', async (t) => {
    const dir = createTempDir(t, 'sbx-container-direct-override-');
    const result = await new SandboxManager('container').execute('echo hi', dir, { mode: 'direct' });
    assert.equal(result.code, 126);
    assert.equal(result.backend, 'unavailable');
    assert.equal(result.stdout, '');
  });

  it('classifies normalized sandbox stderr fixtures [AC:sandbox-enforcement-hardening#AC-5]', () => {
    for (const [name, code, kind] of FIXTURE_CASES) {
      const stderr = readFileSync(join(FIXTURE_DIR, name), 'utf8');
      assert.equal(stderr.includes('/opt/ws-fixture/'), true, name);
      assert.equal(coarseSandboxViolation(stderr, code), kind, name);
    }
    assert.equal(coarseSandboxViolation('', 124), 'timeout');
    assert.equal(coarseSandboxViolation('bash: widget: command not found\n', 127), 'unknown');
    assert.equal(
      coarseSandboxViolation('cat: /opt/ws-fixture/connector.ts: Permission denied\n', 1),
      'denied_path'
    );
    assert.equal(
      coarseSandboxViolation('open /opt/ws-fixture/connection.json: Operation not permitted\n', 1),
      'denied_path'
    );
    const netSamples = [
      'Sandbox: curl(123) deny network-outbound 127.0.0.1:9\n',
      'curl: (6) Could not resolve host: example.test\n',
      'connect: Network is unreachable\n',
      'curl: (7) Failed to connect to 127.0.0.1 port 9: Couldn\'t connect to server\n',
      '/opt/ws-fixture/: nc: connect to 127.0.0.1 port 9 failed: Operation not permitted\n',
      'connect ECONNREFUSED 127.0.0.1:9\n',
      'connect ENETUNREACH 127.0.0.1:9\n',
    ];
    for (const sample of netSamples) {
      assert.equal(coarseSandboxViolation(sample, 7), 'denied_net', sample);
    }
    assert.equal(
      coarseSandboxViolation('curl: (23) Failure writing output to destination: Permission denied\n', 23),
      'denied_path'
    );
    assert.equal(
      coarseSandboxViolation('curl: (3) URL rejected: Malformed input to a URL function\n', 3),
      'unknown'
    );
  });
});
