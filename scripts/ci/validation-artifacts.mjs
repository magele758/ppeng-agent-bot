// Coverage transfer is a closed bundle: source/toolchain/run identity + complete
// inventory + per-file digests. Consumers must validate before scoring or reuse.
import {createHash} from 'node:crypto';
import {readdirSync,readFileSync,writeFileSync,mkdirSync,lstatSync,copyFileSync,existsSync} from 'node:fs';
import {resolve,join,dirname,relative,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {sanitizeScriptEnv} from '../spawn-utils.mjs';
import {parseJUnit} from '../acceptance/acceptance-lib.mjs';
import {ROOT,discoverTests} from './test-partition.mjs';
const lanes=['unit','formal','sdk'];
const hash=data=>createHash('sha256').update(data).digest('hex');
function files(directory){
  const result=[];
  function visit(dir){for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
    const path=join(dir,entry.name);if(lstatSync(path).isSymbolicLink())throw new Error('Artifact symlinks are not permitted');
    if(entry.isDirectory())visit(path);else if(entry.isFile())result.push(relative(directory,path));else throw new Error('Unsupported artifact entry');
  }}visit(directory);return result;
}
function git(args){const r=spawnSync('git',args,{cwd:ROOT,encoding:'utf8',env:sanitizeScriptEnv(),maxBuffer:32e6});if(r.error||r.status!==0)throw new Error('Cannot bind candidate inputs');return r.stdout.trim();}
/** Hosted runners float the Node 22 patch. Identity follows .nvmrc; the input digest still binds every source and dist byte. */
export function coverageNode(version=process.version,required=readFileSync(join(ROOT,'.nvmrc'),'utf8').trim()){
  const actual=version.replace(/^v/,'').split('.');
  const want=required.split('.').filter(Boolean);
  if(!want.length||want.some((part,index)=>actual[index]!==part))throw new Error(`Node ${version} does not match .nvmrc ${required}`);
  return want.join('.');
}
export function currentIdentity(){
  if(!process.env.GITHUB_RUN_ID||!process.env.GITHUB_RUN_ATTEMPT)throw new Error('Coverage reuse requires run and attempt identity');
  const names=git(['ls-files','-z','--cached','--others','--exclude-standard']).split('\0').filter(Boolean).sort();
  const digest=createHash('sha256');
  for(const name of new Set(names))digest.update(name).update('\0').update(readFileSync(join(ROOT,name))).update('\0');
  // Score compiled V8 against the very same compiled bytes/maps, not just a git ref.
  for(const group of ['packages','apps'])for(const workspace of readdirSync(join(ROOT,group)).sort()){
    const dist=join(ROOT,group,workspace,'dist');let stat;try{stat=lstatSync(dist);}catch(e){if(e.code==='ENOENT')continue;throw e;}
    if(stat.isDirectory())for(const name of files(dist))digest.update(relative(ROOT,join(dist,name))).update('\0').update(readFileSync(join(dist,name))).update('\0');
  }
  return {candidate:git(['rev-parse','HEAD']),tree:git(['rev-parse','HEAD^{tree}']),runId:process.env.GITHUB_RUN_ID,attempt:process.env.GITHUB_RUN_ATTEMPT,
    inputs:digest.digest('hex'),root:resolve(ROOT),node:coverageNode(),platform:process.platform,arch:process.arch};
}
function validShard(shard){
  return !!shard&&typeof shard==='object'&&Number.isSafeInteger(shard.index)&&Number.isSafeInteger(shard.count)&&shard.index>=1&&shard.index<=shard.count;
}
const shardable=lane=>lane==='unit'||lane==='formal';
function artifactSuffix(lane,shard){return shard?`${lane}-shard-${shard.index}-of-${shard.count}`:lane;}
function validateContents(directory,lane,names,shard){
  const suffix=artifactSuffix(lane,shard);
  const result=`results/${suffix}.xml`;if(!names.includes(result))throw new Error(`Missing ${lane} JUnit evidence`);
  const xml=readFileSync(join(directory,result),'utf8');
  const cases=parseJUnit(xml);
  if(!/<\/testsuites?>\s*$/.test(xml)||!cases.length||cases.some(c=>c.outcome==='failed')
    ||/<testsuites?\b[^>]*\b(?:failures|errors)=["'][1-9]/.test(xml))throw new Error('Invalid or failed JUnit evidence');
  const coverage=lane==='sdk'?names.filter(n=>n==='vitest/coverage-final.json'):names.filter(n=>n.startsWith('node/')&&n.endsWith('.json'));
  if(!coverage.length)throw new Error(`Missing ${lane} coverage evidence`);
  for(const file of coverage){const data=JSON.parse(readFileSync(join(directory,file),'utf8'));
    if(lane==='sdk'?!data||Array.isArray(data)||!Object.keys(data).length:!Array.isArray(data.result)||!data.result.length)throw new Error('Invalid coverage evidence');
  }
  if(lane!=='sdk'){
    const file=`flaky/${suffix}.json`;if(!names.includes(file))throw new Error('Missing first-pass evidence');
    const report=JSON.parse(readFileSync(join(directory,file),'utf8'));
    if(report.pass!==true||report.firstExitCode!==0||report.flaky?.length||report.failed?.length)throw new Error('Failed or flaky first-pass evidence');
  }
}
export function writeBundle({directory,lane,identity,inventory,elapsedSeconds,shard}){
  if(!lanes.includes(lane)||!Array.isArray(inventory)||!inventory.length||new Set(inventory).size!==inventory.length)throw new Error('Invalid lane inventory');
  if(!Number.isFinite(elapsedSeconds)||elapsedSeconds<0)throw new Error('Invalid lane duration');
  if(shard!==undefined&&(!validShard(shard)||!shardable(lane)))throw new Error('Invalid shard identity');
  const names=files(directory).filter(f=>f!=='manifest.json');validateContents(directory,lane,names,shard);
  const bundle={schema:1,lane,identity,inventory:[...inventory].sort(),elapsedSeconds,...(shard?{shard:{index:shard.index,count:shard.count}}:{}),files:Object.fromEntries(names.map(f=>[f,hash(readFileSync(join(directory,f)))]))};
  writeFileSync(join(directory,'manifest.json'),JSON.stringify(bundle,null,2)+'\n');return bundle;
}
/** Verify one closed bundle directory: manifest identity, file set, digests and contents. */
function verifyBundle(dir,lane,identity){
  const b=JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8'));
  if(b.schema!==1||b.lane!==lane||JSON.stringify(b.identity)!==JSON.stringify(identity))throw new Error(`${lane} identity mismatch`);
  if(b.shard!==undefined&&(!validShard(b.shard)||!shardable(lane)))throw new Error(`${lane} shard identity invalid`);
  if(!Array.isArray(b.inventory)||!Number.isFinite(b.elapsedSeconds)||b.elapsedSeconds<0)throw new Error('Invalid duration evidence');
  const actual=files(dir).filter(f=>f!=='manifest.json');
  if(JSON.stringify(actual.sort())!==JSON.stringify(Object.keys(b.files??{}).sort()))throw new Error('Artifact integrity: file set mismatch');
  for(const name of actual)if(hash(readFileSync(join(dir,name)))!==b.files[name])throw new Error(`Artifact digest integrity failure: ${lane}/${name}`);
  validateContents(dir,lane,actual,b.shard);
  return b;
}
/** A lane without its own manifest must be a closed, gap-free set of shard bundles. */
function readShardedLane(dir,lane,identity,expectedFiles){
  const entries=readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name));
  if(!entries.length)throw new Error(`Missing ${lane} shard bundles`);
  const shards=[];
  for(const entry of entries){
    if(!entry.isDirectory())throw new Error(`Unexpected non-shard entry in ${lane}: ${entry.name}`);
    const b=JSON.parse(readFileSync(join(dir,entry.name,'manifest.json'),'utf8'));
    if(b.schema!==1||b.lane!==lane||JSON.stringify(b.identity)!==JSON.stringify(identity))throw new Error(`${lane} identity mismatch`);
    if(!shardable(lane)||!validShard(b.shard)||!Array.isArray(b.inventory))throw new Error(`${lane}/${entry.name} is not a valid shard bundle`);
    shards.push({...b,subdir:entry.name});
  }
  const count=shards.length;
  for(const s of shards)if(s.shard.count!==count)throw new Error(`${lane} shard count mismatch: expected ${count}, shard declares ${s.shard.count}`);
  const indices=shards.map(s=>s.shard.index).sort((a,b)=>a-b);
  for(let i=0;i<count;i++){
    if(indices[i]===indices[i+1])throw new Error(`Duplicate ${lane} shard index ${indices[i]}`);
    if(indices[i]!==i+1)throw new Error(`Missing ${lane} shard ${i+1} of ${count}`);
  }
  for(const s of shards)verifyBundle(join(dir,s.subdir),lane,identity);
  const union=shards.flatMap(s=>s.inventory);
  if(new Set(union).size!==union.length)throw new Error(`Overlapping ${lane} shard inventory`);
  if(JSON.stringify([...union].sort())!==JSON.stringify([...expectedFiles].sort()))throw new Error(`${lane} inventory mismatch`);
  shards.sort((a,b)=>a.shard.index-b.shard.index);
  return {schema:1,lane,identity,inventory:[...expectedFiles].sort(),elapsedSeconds:Math.max(...shards.map(s=>s.elapsedSeconds)),shards};
}
export function readBundles({directory,identity,expected}){
  const bundles={};const owners=new Set();
  for(const lane of lanes){
    if(!Array.isArray(expected[lane])||!expected[lane].length)throw new Error('Missing expected scope');
    for(const file of expected[lane]){if(owners.has(file))throw new Error('Overlapping inventory scope');owners.add(file);}
    const dir=join(directory,lane);
    if(existsSync(join(dir,'manifest.json'))){
      const b=verifyBundle(dir,lane,identity);
      if(b.shard)throw new Error(`${lane} shard bundle is not a closed shard set`);
      if(JSON.stringify(b.inventory)!==JSON.stringify([...expected[lane]].sort()))throw new Error(`${lane} inventory mismatch`);
      bundles[lane]=b;
    }else bundles[lane]=readShardedLane(dir,lane,identity,expected[lane]);
  }
  return bundles;
}
function isNodeCoverage(name){
  return name.startsWith('node/')&&name.endsWith('.json');
}
function isTsxBundleScript(name){
  return name.startsWith('node/tsx-modules/')&&name.endsWith('.cjs');
}
function copyTsxBundleScript(from,name,output){
  const dest=join(output,'node','tsx-modules',basename(name));
  mkdirSync(dirname(dest),{recursive:true});
  copyFileSync(from,dest);
}
function copyLaneCoverage(directory,output,lane,bundle){
  const groups=bundle.shards
    ?bundle.shards.map(s=>({base:join(directory,lane,s.subdir),prefix:`${lane}-s${s.shard.index}-`,files:s.files}))
    :[{base:join(directory,lane),prefix:`${lane}-`,files:bundle.files}];
  for(const group of groups)for(const name of Object.keys(group.files)){
    if(isNodeCoverage(name))copyFileSync(join(group.base,name),join(output,'node',group.prefix+name.slice(5).replaceAll('/','-')));
    else if(isTsxBundleScript(name))copyTsxBundleScript(join(group.base,name),name,output);
  }
}
export function prepareCoverage({directory,output,identity=currentIdentity(),expected=discoverTests()}){
  const bundles=readBundles({directory,identity,expected});
  // Fresh destination only: stale coverage from another invocation must not enter the merge.
  mkdirSync(output,{recursive:false});mkdirSync(join(output,'node'));
  for(const lane of ['unit','formal'])copyLaneCoverage(directory,output,lane,bundles[lane]);
  copyFileSync(join(directory,'sdk','vitest','coverage-final.json'),join(output,'vitest.json'));
  writeFileSync(join(output,'verified-inputs.json'),JSON.stringify(bundles,null,2)+'\n');
  console.log('Verified unit + Formal + SDK coverage; no test re-execution.');
  for(const lane of lanes)console.log(`${lane}: ${bundles[lane].elapsedSeconds.toFixed(2)} seconds; ${bundles[lane].inventory.length} files; ${identity.candidate}; attempt ${identity.attempt}`);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{if(process.argv.length!==4)throw new Error('Usage: validation-artifacts.mjs <bundles-directory> <fresh-output-directory>');prepareCoverage({directory:resolve(process.argv[2]),output:resolve(process.argv[3])});}
  catch(error){console.error(error.stack);process.exitCode=1;}
}
