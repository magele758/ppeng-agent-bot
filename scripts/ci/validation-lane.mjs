// Run one independent lane. A success bundle is sealed only after every required
// command succeeded and source/compiled inputs stayed unchanged.
import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
import {sanitizeScriptEnv} from '../spawn-utils.mjs';
import {ROOT,discoverTests} from './test-partition.mjs';
import {currentIdentity,writeBundle} from './validation-artifacts.mjs';
import {parseShardSpec,shardLaneFiles} from './lpt-shard.mjs';
import {pruneV8CoverageDir} from './prune-v8-coverage.mjs';

export const USAGE='Usage: validation-lane.mjs unit|formal|sdk --out <fresh-directory> [--shard k/N (unit or formal)] [--concurrency N]';

function knownLane(lane){
  return lane==='unit'||lane==='formal'||lane==='sdk';
}
function takeShard(parsed,rest,i){
  if(rest[i]!=='--shard'||parsed.shard!==undefined||rest[i+1]===undefined)return -1;
  parsed.shard=parseShardSpec(rest[i+1]);
  return i+1;
}
function takeConcurrency(parsed,rest,i){
  if(rest[i]!=='--concurrency'||parsed.concurrency!==undefined||rest[i+1]===undefined)return -1;
  if(!/^[1-9]\d*$/.test(rest[i+1]))throw new Error(`Invalid --concurrency "${rest[i+1]}"`);
  parsed.concurrency=rest[i+1];
  return i+1;
}
function applyLaneOption(parsed,rest,i){
  const shardAt=takeShard(parsed,rest,i);
  if(shardAt>=0)return shardAt;
  const concurrencyAt=takeConcurrency(parsed,rest,i);
  if(concurrencyAt>=0)return concurrencyAt;
  throw new Error(USAGE);
}
function rejectSdkExtras(parsed){
  if(parsed.shard&&parsed.lane==='sdk')throw new Error('--shard is only valid for unit or formal lanes');
  if(parsed.concurrency&&parsed.lane==='sdk')throw new Error('--concurrency is not valid for the sdk lane');
}
export function parseValidationLaneArgs(argv){
  const [lane,option,out,...rest]=argv;
  if(!knownLane(lane)||option!=='--out'||!out)throw new Error(USAGE);
  const parsed={lane,out,shard:undefined,concurrency:undefined};
  for(let i=0;i<rest.length;i++)i=applyLaneOption(parsed,rest,i);
  rejectSdkExtras(parsed);
  return parsed;
}
/** Unsharded formal seals verification in-lane. A shard defers it to the merged verify job. */
export function formalVerificationArgs(lane,shard){
  if(lane!=='formal'||shard)return null;
  return ['scripts/formal/run-formal-regression.mjs','--verification-only'];
}
function requireFormalEvidence(env){
  if(!env.CI_VERIFICATION_EVIDENCE_DIR||!env.CI_VERIFICATION_RUN_ID)throw new Error('Formal requires strict per-run evidence identity');
}
function laneSuffix(lane,shard){
  return shard?`${lane}-shard-${shard.index}-of-${shard.count}`:lane;
}
function prepareCoverageEnv(lane,directory,env){
  if(lane==='sdk')return;
  env.NODE_V8_COVERAGE=join(directory,'node');
  mkdirSync(join(directory,'node'));mkdirSync(join(directory,'flaky'));
  if(lane==='formal')requireFormalEvidence(env);
}
function runSdkCoverage(run,directory){
  const require=createRequire(join(ROOT,'packages/agent-loop/package.json'));
  const cli=join(dirname(require.resolve('vitest/package.json')),'vitest.mjs');
  run([cli,'run','--coverage.enabled','--coverage.provider=v8','--coverage.reporter=json',`--coverage.reportsDirectory=${join(directory,'vitest')}`,'--reporter=default','--reporter=junit',`--outputFile.junit=${join(directory,'results/sdk.xml')}`],join(ROOT,'packages/agent-loop'));
}
function retryArgs(lane,directory,suffix,shard,concurrency){
  return ['scripts/ci/retry-failed-tests.mjs','--script','test:unit','--lane',lane,'--label',`${lane}-coverage`,'--report',join(directory,`flaky/${suffix}.json`),'--junit',join(directory,`results/${suffix}.xml`),...(shard?['--shard',`${shard.index}/${shard.count}`]:[]),...(concurrency?['--concurrency',concurrency]:[]),...(lane==='formal'?['--max-retry-files','0']:[])];
}
function runNodeLane(run,lane,directory,suffix,shard,concurrency){
  run(retryArgs(lane,directory,suffix,shard,concurrency));
  const verify=formalVerificationArgs(lane,shard);
  if(verify)run(verify);
}
function pruneLaneCoverage(lane,directory){
  if(lane==='sdk')return;
  const pruned=pruneV8CoverageDir(join(directory,'node'),ROOT);
  if(pruned)console.log(`[validation-lane] pruned V8 coverage: ${pruned.bytesBefore} -> ${pruned.bytesAfter} bytes (${pruned.filesRemoved}/${pruned.filesProcessed} files removed)`);
}
function sealLane(ctx){
  if(JSON.stringify(ctx.identity)!==JSON.stringify(currentIdentity()))throw new Error('Validation inputs changed while executing lane');
  writeFileSync(join(ctx.directory,'timing.json'),JSON.stringify({lane:ctx.lane,identity:ctx.identity,timings:ctx.timings,durationSeconds:(performance.now()-ctx.start)/1000},null,2)+'\n');
  writeBundle({directory:ctx.directory,lane:ctx.lane,identity:ctx.identity,inventory:ctx.inventory,elapsedSeconds:(performance.now()-ctx.start)/1000,shard:ctx.shard});
}
function failLane(ctx,error){
  writeFileSync(join(ctx.directory,'failure.json'),JSON.stringify({lane:ctx.lane,identity:ctx.identity,timings:ctx.timings,durationSeconds:(performance.now()-ctx.start)/1000,error:error.message},null,2)+'\n');
  console.error(error.stack);process.exitCode=1;
}

export function executeValidationLane(argv=process.argv.slice(2)){
  const {lane,out,shard,concurrency}=parseValidationLaneArgs(argv);
  const directory=resolve(out),start=performance.now(),identity=currentIdentity(),plan=discoverTests();
  const inventory=shard?shardLaneFiles(lane,plan[lane],shard):plan[lane];
  const suffix=laneSuffix(lane,shard);
  mkdirSync(directory,{recursive:false});mkdirSync(join(directory,'results'));
  const env=sanitizeScriptEnv();
  const timings=[];
  const ctx={lane,directory,shard,concurrency,suffix,inventory,identity,start,timings};
  function run(args,cwd=ROOT){const at=performance.now();const r=spawnSync(process.execPath,args,{cwd,env,stdio:'inherit'});timings.push({command:args,durationSeconds:(performance.now()-at)/1000,exitCode:r.status,signal:r.signal,error:r.error?.message});if(r.error||r.status!==0)throw new Error(`Lane ${lane} failed (${r.error?.message??r.signal??r.status}): ${args[0]}`);}
  prepareCoverageEnv(lane,directory,env);
  try{
    if(lane==='sdk')runSdkCoverage(run,directory);
    else runNodeLane(run,lane,directory,suffix,shard,concurrency);
    pruneLaneCoverage(lane,directory);
    sealLane(ctx);
  } catch(error){
    failLane(ctx,error);
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  executeValidationLane();
}
