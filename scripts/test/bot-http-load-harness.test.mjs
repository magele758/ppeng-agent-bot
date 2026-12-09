import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runHttpLoad, untrackedFingerprintInput} from '../bot-release/http-load.mjs';
import {completionGraceMs} from '../bot-release/http-fixture-timing.mjs';
// Covered smoke has been observed near 23s before grace. Both phases may then consume the
// 15s smoke grace, and the daemon still has a 15s shutdown budget plus a 5s forced kill.
const SHUTDOWN_HANG_PARENT_BOUND_MS = 90_000;
import {controlledOperation,preferUnansweredCron} from '../bot-release/http-controlled-operation.mjs';
test('dirty fingerprint records vanished files but preserves non-ENOENT errors', () => {
 const missing = Object.assign(new Error('deleted by concurrent test'), { code: 'ENOENT' });
 const input = untrackedFingerprintInput(['temporary-output'], () => { throw missing; });
 assert.match(input, /temporary-output:missing-during-snapshot/);
 assert.notEqual(input, untrackedFingerprintInput([]));
 const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
 assert.throws(() => untrackedFingerprintInput(['source'], () => { throw denied; }), error => error === denied);
});
test('controlled Room oracle selects current trigger despite old and later referenced operations',()=>{
 const text=content=>({type:'text',text:content});
 const messages=[{role:'user',parts:[text('http_op_1 prior')]},{role:'assistant',parts:[text('http_op_999 result')]},{role:'user',parts:[text('Room\nTrigger: '+JSON.stringify({text:'http_op_2 current'})+'\nHistory: '+JSON.stringify([{text:'http_op_1 old'},{text:'http_op_999 other referenced operation'}]))]},{role:'tool',parts:[{type:'tool_result',content:'http_op_555'}]}];
 assert.equal(controlledOperation(messages),'http_op_2');assert.equal(controlledOperation([{role:'user',parts:[text('Message from Worker: Task t completed: http_op_9 original result')]}],'result'),undefined);assert.equal(controlledOperation([{role:'user',parts:[text('http_op_3 current')]},{role:'assistant',parts:[text('http_op_999 quoted')]}]),'http_op_3');assert.equal(controlledOperation([{role:'user',parts:[text('Trigger: '+JSON.stringify({text:'No operation'})+'\nHistory http_op_123')]}]),undefined);
 const sessionId='session_a',done={type:'tool_result',toolCallId:'controlled_http_op_3:'+sessionId,ok:true,content:'ok'};
 const shared=[{role:'user',parts:[text('[cron:http_op_4] http_op_4 iii')]},{role:'user',parts:[text('http_op_3 current')]},{role:'assistant',parts:[done]}];
 assert.equal(preferUnansweredCron(shared,sessionId,'http_op_3'),'http_op_4');
 assert.equal(preferUnansweredCron([{role:'user',parts:[text('http_op_3 current')]},{role:'user',parts:[text('[cron:http_op_4] http_op_4 iii')]}],sessionId,'http_op_4'),'http_op_4');
 assert.equal(preferUnansweredCron([{role:'user',parts:[text('[cron:http_op_4] http_op_4 iii')]},{role:'user',parts:[text('http_op_3 current')]}],sessionId,'http_op_3'),'http_op_3');
});
test('smoke completion grace covers a coverage-slow write while the full protocol keeps the search budget [AC:ci-http-fixture-timing#AC-1]',()=>{
 assert.equal(completionGraceMs(true,1000),15000);
 assert.equal(completionGraceMs(false,1000),1000);
});
test('parent shutdown bound outlasts covered smoke, completion grace and the daemon shutdown budget [AC:ci-http-fixture-timing#AC-2]',()=>{
 assert.ok(SHUTDOWN_HANG_PARENT_BOUND_MS>=23000+15000+15000+15000+5000);
 assert.equal(SHUTDOWN_HANG_PARENT_BOUND_MS,90000);
});
test('real authenticated HTTP load fixture observes fixed read/write mix and refuses release acceptance [AC:bot-release-readiness#AC-3] [AC:ci-http-fixture-timing#AC-1]',{timeout:120000},async()=>{
 const directory=mkdtempSync(join(tmpdir(),'bot-http-load-test-'));
 try{const report=await runHttpLoad({smoke:true,smokeSeconds:5,out:join(directory,'report.json')});
  assert.equal(report.fixturePassed,true,JSON.stringify(report.errors));assert.equal(report.fullProtocol,false);assert.equal(report.referenceHardwareMatched,false);
  assert.deepEqual(report.readCounts,{warmup:80,measurement:200});assert.deepEqual(report.readMix,{page:100,search:60,status:40});
  assert.deepEqual(report.writeMix,{human:4,routine:2,dispatch:2,room:2});assert.equal(report.clientCount,20);assert.ok(report.maxReadInFlight<=20);
  assert.equal(report.idleSchedulingProbe.observedDistinctSessions,3);assert.equal(report.idleSchedulingProbe.withinTwoCycles,true);
  assert.ok(report.approvals.length>=2);assert.ok(report.approvals.every(item=>item.approvedAt-Date.parse(item.createdAt)>=5000&&item.waitedMs>=5000));
  assert.equal(report.latency.receive.count,10);assert.equal(report.latency.clientQueue.count,200);assert.equal(report.latency.readSocket.count,200);
  assert.equal(report.browserFirstScreen.status,'unverified');assert.match(report.releaseAcceptance,/NOT ACCEPTED/);
  assert.deepEqual(report.daemon.errors,[]);assert.deepEqual(report.daemon.duplicateSoftwareKeys,[]);assert.equal(report.daemon.notificationRuns,0);assert.ok(report.daemon.modelTurns>0);assert.ok(report.daemon.toolCalls>0);
  for(const rows of Object.values(report.daemon.pending))assert.ok(rows.every(row=>!['queued','running','waiting_approval'].includes(row.status)),JSON.stringify(rows));
 }finally{rmSync(directory,{recursive:true,force:true});}
});
