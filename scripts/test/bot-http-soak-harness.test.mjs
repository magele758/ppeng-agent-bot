import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {COVERED_SMOKE_HARNESS_TIMEOUT_MS} from '../bot-release/http-fixture-timing.mjs';
import {runHttpSoak} from '../bot-release/http-soak.mjs';
test('real HTTP soak fixture preserves planned burst counts, input evidence and refusal of 24h acceptance [AC:bot-release-readiness#AC-3] [AC:composer-drop-retirement-soak-isolation#AC-5]',{timeout:COVERED_SMOKE_HARNESS_TIMEOUT_MS},async()=>{
 const directory=mkdtempSync(join(tmpdir(),'http-soak-test-'));let passed=false;
 try{const report=await runHttpSoak({smoke:true,smokeSeconds:8,out:join(directory,'report.json')});assert.equal(report.fixturePassed,true,JSON.stringify({reportPath:join(directory,'report.json'),errors:report.errors,functionalPassed:report.functionalPassed,inputProtocolPassed:report.inputProtocolPassed,scheduling:report.scheduling,approvalProtocolPassed:report.approvalProtocolPassed,latencyProtocolPassed:report.latencyProtocolPassed,latency:report.latency,operations:report.operations,pendingOperations:report.pendingOperations,readLifecycle:report.readLifecycle}));assert.equal(report.fullProtocol,false);assert.equal(report.referenceHardwareMatched,false);assert.equal(report.counts.offeredReads,320);assert.equal(report.counts.offeredWrites,34);assert.equal(report.counts.hotWrites,10);assert.equal(report.readCount,320);assert.equal(report.activeBotIds.length,report.expectedActiveModelBots);assert.equal(report.notificationRuns,0);assert.equal(report.approvalProbe.completed,true);assert.ok(report.approvalSamples.count>0);assert.ok(report.approvalSamples.minDelayMs>=5000);assert.equal(report.scheduling.passed,true);assert.equal(report.daemonExit.code,0);assert.deepEqual(report.metrics.duplicateSoftwareKeys,[]);assert.match(report.releaseAcceptance,/NOT ACCEPTED/);assert.equal(JSON.parse(readFileSync(join(directory,'report.json'))).status,'completed');passed=true;}finally{if(passed)rmSync(directory,{recursive:true,force:true});else console.error('HTTP soak failure evidence retained: '+directory);}
});
