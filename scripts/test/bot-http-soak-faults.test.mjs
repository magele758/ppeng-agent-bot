import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createTempDir} from './helpers/create-temp-dir.mjs';
import {COVERED_SMOKE_HARNESS_TIMEOUT_MS} from '../bot-release/http-fixture-timing.mjs';
import {runHttpSoak} from '../bot-release/http-soak.mjs';
test('HTTP soak fault daemons stay outside the latency harness [AC:ci-gate-tier2-10x#AC-5]',()=>{
 const harness=readFileSync(new URL('./bot-http-soak-harness.test.mjs',import.meta.url),'utf8');
 assert.equal(harness.includes('fixtureFault'),false);
 assert.match(harness,/latencyProtocolPassed/);
});
test('HTTP soak shutdown timeout covers smoke and daemon shutdown budget [AC:ci-http-fixture-timing#AC-2]', () => {
 assert.ok(COVERED_SMOKE_HARNESS_TIMEOUT_MS > 90_000 + 10_000);
});
test('HTTP soak validates shutdownTimeoutMs and keeps custom timeouts smoke-only', async () => {
 await assert.rejects(() => runHttpSoak({smoke:true,smokeSeconds:8,shutdownTimeoutMs:0}), /positive finite/);
 await assert.rejects(() => runHttpSoak({smoke:true,smokeSeconds:8,shutdownTimeoutMs:Number.NaN}), /positive finite/);
 await assert.rejects(() => runHttpSoak({smoke:false,smokeSeconds:8,shutdownTimeoutMs:1500}), /smoke-only/);
});
for(const fixtureFault of ['startup','mid-run-signal','shutdown-hang'])test('HTTP soak fails closed for '+fixtureFault+' [AC:bot-release-readiness#AC-3] [AC:composer-drop-retirement-soak-isolation#AC-5]',{timeout:COVERED_SMOKE_HARNESS_TIMEOUT_MS},async(t)=>{
 const directory=createTempDir(t,'http-soak-failure-');
 const report=await runHttpSoak({smoke:true,smokeSeconds:8,fixtureFault,shutdownTimeoutMs:1500,out:join(directory,'report.json')});assert.equal(report.fixturePassed,false);assert.equal(report.fullProtocol,false);assert.match(report.releaseAcceptance,/NOT ACCEPTED/);assert.ok(report.daemonExit);assert.ok(report.errors.length>0||report.daemonExit.code!==0);if(fixtureFault==='mid-run-signal')assert.ok(report.errors.some(row=>row.phase==='signal'));if(fixtureFault==='shutdown-hang')assert.equal(report.daemonExit.signal,'SIGKILL');assert.equal(JSON.parse(readFileSync(join(directory,'report.json'))).status,'failed');
});
