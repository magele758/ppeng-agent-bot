import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {sanitizeSpawnEnv} from '../../packages/core/dist/sandbox/env-sanitizer.js';
import {runHttpLoad} from '../bot-release/http-load.mjs';
// Covered smoke has been observed near 23s before grace. Both phases may then consume the
// 15s smoke grace, and the daemon still has a 15s shutdown budget plus a 5s forced kill.
const SHUTDOWN_HANG_PARENT_BOUND_MS = 90_000;
test('HTTP load fault daemons stay outside the latency harness [AC:ci-gate-tier2-10x#AC-5]',()=>{
 const harness=readFileSync(new URL('./bot-http-load-harness.test.mjs',import.meta.url),'utf8');
 assert.equal(harness.includes('fixtureFault'),false);
 assert.match(harness,/report\.latency/);
});
test('HTTP load rejects a daemon shutdown failure even after all results were completed [AC:bot-release-readiness#AC-3]',{timeout:120000},async()=>{
 const directory=mkdtempSync(join(tmpdir(),'bot-http-load-exit-test-'));
 try{const report=await runHttpLoad({smoke:true,smokeSeconds:5,fixtureFault:'shutdown',out:join(directory,'report.json')});assert.equal(report.fixturePassed,false);assert.equal(report.daemonExit.code,1);assert.ok(report.errors.some(item=>item.phase==='daemon-exit'));assert.equal(report.acceptedResults.completed,report.acceptedResults.count);assert.match(report.releaseAcceptance,/NOT ACCEPTED/);}finally{rmSync(directory,{recursive:true,force:true});}
});
test('HTTP load persists rejected startup evidence when daemon exits before readiness [AC:bot-release-readiness#AC-3]',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'bot-http-load-start-test-'));
 try{const report=await runHttpLoad({smoke:true,smokeSeconds:5,fixtureFault:'startup',out:join(directory,'report.json')});assert.equal(report.fixturePassed,false);assert.equal(report.daemonExit.code,1);assert.equal(report.errors[0].phase,'startup');assert.match(report.releaseAcceptance,/NOT ACCEPTED/);}finally{rmSync(directory,{recursive:true,force:true});}
});
test('HTTP load fails and kills daemon that hangs after final ledger [AC:bot-release-readiness#AC-3] [AC:ci-http-fixture-timing#AC-2]',{timeout:120000},async()=>{
 const directory=mkdtempSync(join(tmpdir(),'bot-http-load-hang-test-'));let timer;
 try{const report=await Promise.race([runHttpLoad({smoke:true,smokeSeconds:5,fixtureFault:'shutdown-hang',out:join(directory,'report.json')}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Parent failed to bound shutdown after final ledger')),SHUTDOWN_HANG_PARENT_BOUND_MS);})]);
  assert.equal(report.fixturePassed,false);assert.equal(report.daemonExit.signal,'SIGKILL');assert.ok(report.errors.some(item=>item.message.includes('shutdown')&&item.message.includes('budget')));assert.match(report.releaseAcceptance,/NOT ACCEPTED/);
 }finally{clearTimeout(timer);const lines=execFileSync('ps',['-eo','pid,args'],{encoding:'utf8',env:sanitizeSpawnEnv()}).split('\n');for(const line of lines.filter(line=>line.includes('http-load-daemon.mjs')&&line.includes(directory))){try{process.kill(Number(line.trim().split(/\s+/)[0]),'SIGKILL');}catch{}}rmSync(directory,{recursive:true,force:true});}
});
