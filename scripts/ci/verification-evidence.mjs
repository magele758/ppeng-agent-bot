import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, lstatSync, statSync, realpathSync, readlinkSync, appendFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sanitizeScriptEnv } from '../spawn-utils.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const pending = new Map();

const PNPM_MODULES_RE = /(?:^|[\\/])node_modules[\\/]\.modules\.yaml$/;
const PNPM_STATE_RE = /(?:^|[\\/])node_modules[\\/]\.pnpm-workspace-state-v1\.json$/;

function canonicalizeJsonObjectKeys(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJsonObjectKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalizeJsonObjectKeys(value[key])])
    );
  }
  return value;
}

function canonicalizePnpmJson(text, ephemeralKey, placeholder) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (Object.prototype.hasOwnProperty.call(parsed, ephemeralKey)) parsed[ephemeralKey] = placeholder;
      return Buffer.from(JSON.stringify(canonicalizeJsonObjectKeys(parsed)), 'utf8');
    }
  } catch {}
  return null;
}

/** Normalize only pnpm's per-install timestamps and non-deterministic JSON key order; every dependency byte stays strictly bound. */
export function canonicalArtifactBytes(filePath, raw) {
  if (PNPM_MODULES_RE.test(filePath)) {
    const text = raw.toString('utf8');
    const canonical = canonicalizePnpmJson(text, 'prunedAt', '<ephemeral>');
    if (canonical) return canonical;
    return Buffer.from(text.replace(/^(\s*"?prunedAt"?:\s*).+?(,?)\r?$/m, '$1"<ephemeral>"$2'), 'utf8');
  }
  if (PNPM_STATE_RE.test(filePath)) {
    const text = raw.toString('utf8');
    const canonical = canonicalizePnpmJson(text, 'lastValidatedTimestamp', 0);
    if (canonical) return canonical;
    return Buffer.from(text.replace(/^(\s*"lastValidatedTimestamp":\s*)\d+(,?)$/m, '$10$2'), 'utf8');
  }
  return raw;
}

// Content hashes of settled input files, keyed by path and validated by the
// complete stat identity. Not `.json`: evidence records are the only JSON here.
const STAT_CACHE = '.stat-cache-v1.dat';
// Timestamps may be coarser than the write rate; a file is only trusted by stat
// once both its mtime and ctime are older than any plausible timestamp tick.
const SETTLED_NS = 2_000_000_000n;
const statCaches = new Map();

function loadStatCache(directory) {
  const key = resolve(directory);
  if (statCaches.has(key)) return statCaches.get(key);
  const cache = new Map();
  try {
    const record = JSON.parse(readFileSync(join(directory, STAT_CACHE), 'utf8'));
    if (record?.schema === 1 && Array.isArray(record.entries)) for (const entry of record.entries) {
      if (Array.isArray(entry) && entry.length === 3 && entry.every(v => typeof v === 'string') && /^[a-f0-9]{64}$/.test(entry[2])) cache.set(entry[0], { stat: entry[1], sha: entry[2] });
    }
  } catch {}
  statCaches.set(key, cache);
  return cache;
}

function saveStatCache(directory, cache) {
  statCaches.set(resolve(directory), cache);
  const temporary = join(directory, `${STAT_CACHE}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify({ schema: 1, entries: [...cache].map(([path, e]) => [path, e.stat, e.sha]) }), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, join(directory, STAT_CACHE));
  } catch {}
  finally { try { rmSync(temporary, { force: true }); } catch {} }
}

function identityMaterial({ root, kind, environment, runId, directory }) {
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, env: sanitizeScriptEnv(), encoding: 'utf8', maxBuffer: 16e6, timeout: 10000
  });
  if (listed.status !== 0 || listed.error) throw new Error('Cannot establish verification evidence inputs');
  const files = [...new Set(listed.stdout.split('\0').filter(Boolean))].sort();
  const digest = createHash('sha256');
  const cached = loadStatCache(directory), seen = new Map(), nowNs = BigInt(Date.now()) * 1_000_000n;
  let refreshed = false;
  function contentSha(path, stat) {
    const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const settled = nowNs - stat.mtimeNs > SETTLED_NS && nowNs - stat.ctimeNs > SETTLED_NS;
    const entry = cached.get(path);
    if (settled && entry?.stat === key) { seen.set(path, entry); return entry.sha; }
    const value = sha(canonicalArtifactBytes(path, readFileSync(path)));
    // Only a hash read after the file settled may vouch for these stat values later.
    if (settled) { seen.set(path, { stat: key, sha: value }); refreshed = true; }
    return value;
  }
  for (const file of files) {
    digest.update(file).update('\0');
    const path = join(root, file);
    try {
      const stat = statSync(path, { bigint: true });
      digest.update(stat.isFile() ? contentSha(path, stat) : readFileSync(path));
    } catch (error) { if (error.code !== 'ENOENT') throw error; digest.update('<deleted>'); }
    digest.update('\0');
  }
  // Verifiers execute compiled JS and real installed dependencies, not just Git
  // source files. Recheck their bytes (or complete settled stat) on every read; a
  // matching lockfile alone cannot prove an ignored dist or module is unchanged.
  const visited = new Set();
  const workspaceRoots = new Set();
  const artifacts = [join(root,'node_modules'),process.execPath];
  for (const group of ['packages','apps']) {
    let entries=[];
    try { entries=readdirSync(join(root,group),{withFileTypes:true}); } catch(error) { if(error.code!=='ENOENT')throw error; }
    for(const entry of entries.filter(e=>e.isDirectory())) {
      const workspace=join(root,group,entry.name);
      workspaceRoots.add(realpathSync(workspace));
      artifacts.push(join(workspace,'dist'),join(workspace,'node_modules'));
    }
  }
  function bind(path,known) {
    digest.update(path).update('\0');
    let stat;
    try { stat=lstatSync(path,{bigint:true}); } catch(error) { if(error.code!=='ENOENT')throw error; digest.update('<missing>');return; }
    if(stat.isSymbolicLink()) {
      digest.update(readlinkSync(path));
      const target=realpathSync(path);
      // Workspace source, dist and nested dependencies are already bound above;
      // traversing the entire workspace would also include generated reports.
      if(workspaceRoots.has(target))return;
      bind(target,target);return;
    }
    // A non-symlink entry of a resolved directory resolves to the same name inside it.
    const real=known??realpathSync(path);
    if(visited.has(real))return;
    visited.add(real);
    if(stat.isDirectory())for(const name of readdirSync(path).sort())bind(join(path,name),join(real,name));
    else if(stat.isFile())digest.update(contentSha(path,stat));
    digest.update('\0');
  }
  for(const artifact of artifacts)bind(artifact);
  if(refreshed||seen.size!==cached.size)saveStatCache(directory,seen);
  return { schema: 1, root: resolve(root), kind, runId,
    node: process.versions, executable: process.execPath, platform: process.platform, arch: process.arch,
    environment: Object.fromEntries(Object.entries(environment ?? {}).filter(([, v]) => v !== undefined).sort()),
    source: digest.digest('hex') };
}

function inputIdentity(args) {
  return sha(JSON.stringify(identityMaterial(args)));
}

function verificationEventsPath(directory) {
  const requested = process.env.CI_VERIFICATION_EVENTS_FILE?.trim();
  if (!requested) return join(directory, 'events.jsonl');
  if (!/^events(?:-[A-Za-z0-9._-]+)?\.jsonl$/.test(requested)) {
    throw new Error('CI_VERIFICATION_EVENTS_FILE must be a basename like events-shard-1.jsonl');
  }
  return join(directory, requested);
}

function appendEvidenceEvent(directory, payload) {
  appendFileSync(verificationEventsPath(directory), JSON.stringify(payload) + '\n', { mode: 0o600 });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Field names only. Environment values are hashed so a miss summary cannot leak them. */
function diffSnapshot(material) {
  const environment = Object.fromEntries(
    Object.entries(material.environment ?? {}).map(([key, value]) => [key, sha(String(value))])
  );
  return {
    schema: material.schema, root: material.root, kind: material.kind, runId: material.runId,
    node: material.node, executable: material.executable, platform: material.platform, arch: material.arch,
    environment, source: material.source
  };
}

function diffFields(before, after) {
  const fields = [];
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const key of keys) {
    const left = before?.[key];
    const right = after?.[key];
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    if (isPlainObject(left) && isPlainObject(right)) {
      for (const child of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (JSON.stringify(left[child]) !== JSON.stringify(right[child])) fields.push(`${key}.${child}`);
      }
      continue;
    }
    fields.push(key);
  }
  return fields.sort();
}

function newestEvidenceSibling(directory, kind) {
  let names = [];
  try { names = readdirSync(directory); } catch { return null; }
  const candidates = names.filter((name) => name.startsWith(`${kind}-`) && name.endsWith('.json') && !name.includes('.tmp'));
  let best = null;
  let bestMtime = -1n;
  for (const name of candidates) {
    try {
      const mtime = statSync(join(directory, name), { bigint: true }).mtimeNs;
      if (best === null || mtime >= bestMtime) { best = name; bestMtime = mtime; }
    } catch { if (best === null) best = name; }
  }
  return best;
}

function mismatchedFieldsFor(directory, kind, identity, material) {
  const name = newestEvidenceSibling(directory, kind);
  if (!name) return [];
  let record;
  try { record = JSON.parse(readFileSync(join(directory, name), 'utf8')); }
  catch { return ['identity']; }
  if (record?.inputs && typeof record.inputs === 'object') return diffFields(record.inputs, diffSnapshot(material));
  if (record?.identity && record.identity !== identity) return ['identity'];
  return [];
}

function missAnnotation(type, directory, kind, identity, material) {
  if (type !== 'execute') return {};
  const mismatchedFields = mismatchedFieldsFor(directory, kind, identity, material);
  return mismatchedFields.length ? { mismatchedFields } : {};
}

function isPass(report) {
  return report?.status === 'pass' && report.completed !== false && report.restored !== false
    && (!report.scenarios || (report.scenarios.length > 0 && report.scenarios.every(s => s.status === 'pass')))
    && (!report.mutants || (report.mutants.length > 0 && report.mutants.every(m => m.killed && m.loaded !== false && m.sourceUnchanged !== false)));
}

async function acquireEvidenceLock(file) {
  const directory=`${file}.lock`, token=randomUUID(), started=Date.now();
  for (;;) {
    try {
      mkdirSync(directory,{mode:0o700});
      const ownerTemporary=join(directory,`${token}.tmp`);
      writeFileSync(ownerTemporary,JSON.stringify({pid:process.pid,token}),{flag:'wx',mode:0o600});
      renameSync(ownerTemporary,join(directory,'owner.json'));
      return () => {
        const owner=JSON.parse(readFileSync(join(directory,'owner.json'),'utf8'));
        if(owner.pid!==process.pid||owner.token!==token)throw new Error('Verification evidence lock ownership changed');
        rmSync(directory,{recursive:true});
      };
    } catch(error) {
      if(error.code!=='EEXIST')throw error;
      let owner;
      try {owner=JSON.parse(readFileSync(join(directory,'owner.json'),'utf8'));}
      catch(error){if(error.code!=='ENOENT')throw new Error('Verification evidence lock integrity failure');}
      if(owner){
        if(!Number.isInteger(owner.pid)||owner.pid<1||typeof owner.token!=='string')throw new Error('Verification evidence lock integrity failure');
        try{process.kill(owner.pid,0);}catch(error){if(error.code!=='EPERM')throw new Error('Verification evidence producer exited without completing');}
      }
      if(!owner&&Date.now()-started>5000)throw new Error('Verification evidence producer did not establish lock ownership');
      if(Date.now()-started>900000)throw new Error('Verification evidence lock timed out');
      await new Promise(resolve=>setTimeout(resolve,50));
    }
  }
}

/** Only canonical probes are reusable. Explicit subsets/faults/repetitions always execute. */
export async function withVerificationEvidence(context, execute) {
  const { root, kind, directory = process.env.CI_VERIFICATION_EVIDENCE_DIR,
    options = {}, environment = {}, runId = process.env.CI_VERIFICATION_RUN_ID,
    validate = isPass } = context;
  if (!directory || Object.keys(options).length) return execute();
  if (!/^[a-z][a-z0-9-]*$/.test(kind)) throw new Error('Invalid verification evidence kind');
  if (!runId) throw new Error('Verification evidence requires a candidate run identity');
  mkdirSync(directory, { recursive: true });
  const material = identityMaterial({ root, kind, environment, runId, directory });
  const identity = sha(JSON.stringify(material));
  const file = join(directory, `${kind}-${identity}.json`);
  const event = type => appendEvidenceEvent(directory, { type, kind, identity, pid: process.pid, at: Date.now(), ...missAnnotation(type, directory, kind, identity, material) });
  const key = resolve(file);
  if (pending.has(key)) {
    const report=await pending.get(key);
    if(report?.status==='pass'&&!validate(report))throw new Error('Verification evidence consumer rejected shared result');
    return structuredClone(report);
  }
  const operation = (async () => {
    const release=await acquireEvidenceLock(file);
    try {
    let contents;
    try { contents = readFileSync(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (contents !== undefined) {
      let record;
      try { record = JSON.parse(contents); } catch { throw new Error('Verification evidence integrity failure: invalid JSON'); }
      if (record.schema !== 1 || record.identity !== identity || record.kind !== kind || !record.report
        || sha(JSON.stringify(record.report)) !== record.digest || !isPass(record.report) || !validate(record.report)) {
        throw new Error('Verification evidence integrity failure: inputs/report mismatch');
      }
      if(inputIdentity({root,kind,environment,runId,directory})!==identity)throw new Error('Verification evidence inputs changed during read');
      event('reuse');
      return record.report;
    }
    event('execute');
    const report = await execute();
    if (report?.status !== 'pass') return report;
    if (!isPass(report) || !validate(report)) throw new Error('Incomplete verification evidence cannot report pass');
    if (inputIdentity({ root, kind, environment, runId, directory }) !== identity) throw new Error('Verification evidence inputs changed during probe');
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ schema: 1, kind, identity,
        digest: sha(JSON.stringify(report)), inputs: diffSnapshot(material), report }) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
    return report;
    } finally { release(); }
  })();
  pending.set(key, operation);
  try { return structuredClone(await operation); }
  finally { pending.delete(key); }
}

const median = values => { const sorted = [...values].sort((a,b) => a-b); const i = Math.floor(sorted.length/2); return sorted.length%2 ? sorted[i] : (sorted[i-1]+sorted[i])/2; };
export function compareGateRuns(before, after) {
  const samples = [...before, ...after];
  const identity = r => JSON.stringify([r.candidate, r.environment, [...r.scope].sort()]);
  const valid = before.length >= 3 && after.length >= 3 && new Set(samples.map(r => r.id)).size === samples.length
    && samples.every(r => r.complete && r.candidate && r.environment && Array.isArray(r.scope) && r.scope.length
      && ['queueSeconds', 'executionSeconds', 'computeSeconds'].every(k => Number.isFinite(r[k]) && r[k] >= 0))
    && samples.every(r => identity(r) === identity(samples[0]));
  if (!valid) return { pass: false, reason: 'At least three distinct comparable complete runs per schedule are required' };
  const summary = rows => ({ queueSeconds: median(rows.map(r=>r.queueSeconds)), executionSeconds: median(rows.map(r=>r.executionSeconds)),
    computeSeconds: median(rows.map(r=>r.computeSeconds)), firstPassRate: rows.filter(r=>r.firstPass).length/rows.length });
  const baseline = summary(before), candidate = summary(after);
  const improvement = baseline.executionSeconds > 0 ? 1-candidate.executionSeconds/baseline.executionSeconds : 0;
  return { pass: improvement >= 0.3, improvement, baseline, candidate };
}

export function completeGateProtection(current) {
  const required = 'Release gate / Main release gate';
  return { ...current, contexts: [...new Set([...(current.contexts ?? []), required])],
    ...(current.checks ? { checks: [...current.checks.filter(c => c.context !== required), { context: required, app_id: 15368 }] } : {}) };
}
