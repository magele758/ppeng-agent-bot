import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BotDaydreamService } from '../dist/daydream/index.js';
function setup(count=1){const db=new DatabaseSync(':memory:');const kv=new Map([['bot_daydream:a',{enabled:true,timezone:'UTC',dailyAt:'03:00',memoryPolicy:'auto',skillPolicy:'propose',collaborationEnabled:true,maxChunks:20,effectiveFrom:'2026-11-01T00:00:00Z'}]]);let now=Date.parse('2026-11-03T04:00:00Z');const saved=[];const evidence=Array.from({length:count},(_,i)=>({sessionId:`s${i}`,messageId:`m${i}`,role:'user',content:'以后项目文档使用中文，部署操作已成功验证',createdAt:'2026-11-02T12:00:00Z'}));const deps={db,settingsStore:{getDaemonControl:k=>kv.get(k),setDaemonControl:(k,v)=>kv.set(k,v)},listBots:()=>[{id:'a',tenantId:'t'}],readEvidence:async()=>evidence,complete:async({})=>'',saveMemory:async(_b,c,key)=>{saved.push(key);return key;},captureSkill:async()=> 'capture1',now:()=>now};deps.complete=async(_b,input)=>JSON.stringify({candidates:JSON.parse(input.user).map(e=>({kind:'memory',content:'项目文档长期使用中文',evidenceIds:[e.messageId],reason:'explicit preference'}))});return {service:new BotDaydreamService(deps),deps,kv,saved,evidence,db};}
test('settings default off and persisted off [AC:bot-daydream-local#AC-1]',()=>{const s=setup();s.kv.clear();assert.equal(s.service.getSettings('a').enabled,false);s.service.patchSettings('a',{enabled:false,dailyAt:'05:30'});assert.equal(new BotDaydreamService(s.deps).getSettings('a').enabled,false);assert.equal(s.service.patchSettings('a',{enabled:true}).dailyAt,'05:30');s.db.close();});
test('daily evidence persisted once [AC:bot-daydream-local#AC-2]',async()=>{const s=setup();const first=await s.service.run('a',{date:'2026-11-02'});assert.equal(first.status,'completed');assert.equal(first.outputs.length,1);await s.service.run('a',{date:'2026-11-02'});assert.equal(s.saved.length,1);s.db.close();});
test('temporary and private instructions excluded [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();s.evidence[0].content='这次使用中文，不要保存';const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(run.outputs.length,0);assert.equal(s.saved.length,0);s.db.close();});
test('review memories can be approved once [AC:bot-daydream-local#AC-2]',async()=>{const s=setup();s.service.patchSettings('a',{memoryPolicy:'review'});const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(run.outputs[0].status,'pending');const saved=await s.service.reviewOutput('a',run.id,0,true);assert.equal(saved.outputs[0].status,'saved');await s.service.reviewOutput('a',run.id,0,true);assert.equal(s.saved.length,1);s.db.close();});
test('failed shared submission retries without local duplicate [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let attempts=0;s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0'],shareable:true}]});s.deps.submitKnowledge=async()=>{if(++attempts===1)throw new Error('offline');};assert.equal((await s.service.run('a',{date:'2026-11-02'})).status,'failed');assert.equal((await s.service.run('a',{date:'2026-11-02'})).status,'completed');assert.equal(s.saved.length,1);assert.equal(attempts,2);s.db.close();});
test('concurrent runner cannot commit after lease expiry [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let now=Date.parse('2026-11-03T04:00:00Z');s.deps.now=()=>now;s.deps.complete=async()=>{now+=360000;return JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0']}]});};await assert.rejects(s.service.run('a',{date:'2026-11-02'}),/lease lost/);assert.equal(s.saved.length,0);s.db.close();});
test('rejected skill is not republished as confirmed [AC:bot-daydream-local#AC-2]',async()=>{const s=setup();s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'skill',name:'deploy-check',content:'Verify the deployment and inspect the successful result',evidenceIds:['m0'],shareable:true}]});let shared=0;s.deps.submitKnowledge=async()=>{shared++;};const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(run.outputs[0].status,'pending');await s.service.reconcileSkill('a',run.id,0,{status:'rejected'});assert.equal(s.service.getRun('a',run.id).outputs[0].status,'rejected');assert.equal(shared,0);s.db.close();});
test('legacy explicit disabled is migrated [AC:bot-daydream-local#AC-1]',()=>{const s=setup();s.kv.clear();s.kv.set('memory_settings',{dreamerEnabled:false});assert.equal(s.service.getSettings('a').enabled,false);assert.equal(s.service.patchSettings('a',{enabled:true}).enabled,true);s.db.close();});
test('skill confirmation installs then publishes once [AC:bot-daydream-local#AC-2]',async()=>{const s=setup();let installs=0;let shares=0;s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'skill',name:'deploy-check',content:'Verify deployment output and inspect a successful health check',evidenceIds:['m0'],shareable:true}]});s.deps.captureSkill=async(_b,_c,_k,install)=>{if(install)installs++;return 'sp_1';};s.deps.submitKnowledge=async()=>{shares++;};const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(shares,0);await s.service.reviewOutput('a',run.id,0,true);await s.service.reviewOutput('a',run.id,0,true);assert.equal(installs,1);assert.equal(shares,1);s.db.close();});
test('shared copies and assistant-only guesses cannot become fresh submissions [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();let shared=0;s.deps.getSharedArtifacts=async()=>[{id:'shared-1',kind:'memory',version:1,content:'项目文档长期使用中文'}];s.deps.submitKnowledge=async()=>{shared++;};s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0'],shareable:true}]});const result=await s.service.run('a',{date:'2026-11-02'});assert.equal(result.outputs[0].candidate.derivedFrom[0].id,'shared-1');assert.equal(shared,0);s.db.close();const guess=setup();guess.evidence[0].role='assistant';assert.equal((await guess.service.run('a',{date:'2026-11-02'})).outputs.length,0);guess.db.close();});
test('short legacy dream does not consume daily claim [AC:bot-daydream-local#AC-4]',async()=>{const {dreamNowForUser}=await import('../dist/memory/memory-dreamer.js');let claims=0;const store={claimDreamRun(){claims++;return null;}};assert.equal(await dreamNowForUser({store,userId:'short',messagesText:'user: hello',settingsStore:{getDaemonControl:()=>({dreamerEnabled:true})}}),'skipped');assert.equal(claims,0);});
test('conflicting memory stays pending until explicit review [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用英文',evidenceIds:['m0'],conflict:true}]});const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(run.outputs[0].status,'pending');assert.equal(s.saved.length,0);await s.service.reviewOutput('a',run.id,0,false);assert.equal(s.saved.length,0);s.db.close();});
test('large evidence is processed in bounded fragments without dropping its tail [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();s.evidence[0].content='a'.repeat(18001);const seen=[];s.deps.complete=async(_b,input)=>{seen.push(JSON.parse(input.user).map(x=>x.content).join(''));return '{"candidates":[]}';};const run=await s.service.run('a',{date:'2026-11-02'});assert.equal(run.status,'completed');assert.equal(seen.join('').length,18001);assert.ok(seen.every(x=>x.length<=12000));s.db.close();});
test('closing waits for analysis and prevents new memory writes [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let finish;const waiting=new Promise(resolve=>{finish=resolve;});s.deps.complete=async()=>waiting;const work=s.service.run('a',{date:'2026-11-02'});await new Promise(resolve=>setImmediate(resolve));const closed=s.service.close();finish(JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0']}]}));await work;await closed;assert.equal(s.saved.length,0);await assert.rejects(s.service.run('a'),/closed/);s.db.close();});
test('invented shared provenance and inherited-only evidence are not shared [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0'],derivedFrom:[{id:'fake',version:1,kind:'memory'}],shareable:true}]});assert.equal((await s.service.run('a',{date:'2026-11-02'})).outputs.length,0);s.db.close();const inherited=setup();inherited.evidence[0].derivedFrom=[{id:'real',version:1,kind:'memory'}];inherited.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'项目文档长期使用中文',evidenceIds:['m0'],shareable:true}]});const run=await inherited.service.run('a',{date:'2026-11-02'});assert.equal(run.outputs[0].candidate.shareable,false);assert.equal(run.outputs[0].candidate.derivedFrom[0].id,'real');inherited.db.close();});
test('manual incremental review sends only new evidence to the model [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let calls=0;const complete=s.deps.complete;s.deps.complete=async(...args)=>{calls++;return complete(...args);};await s.service.run('a',{date:'2026-11-02',manual:true});await s.service.run('a',{date:'2026-11-02',manual:true});assert.equal(calls,1);s.evidence.push({...s.evidence[0],messageId:'new-message'});await s.service.run('a',{date:'2026-11-02',manual:true});assert.equal(calls,2);s.db.close();});
test('failed tool and negated success do not qualify a skill [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();s.evidence[0].content='部署未完成，不成功';s.evidence.push({...s.evidence[0],messageId:'tool',role:'tool',content:'{"error":"failed"}',outcome:'failure'});s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'skill',name:'deployment',content:'Run the deployment and verify the result',evidenceIds:['m0','tool']}]});assert.equal((await s.service.run('a',{date:'2026-11-02'})).outputs.length,0);s.db.close();});
test('manual runs across service instances serialize per Bot before creating skills [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let release;const barrier=new Promise(resolve=>{release=resolve;});let captures=0;s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'skill',name:'deploy-check',content:'Verify deployment output and inspect a successful health check',evidenceIds:['m0']}]});s.deps.captureSkill=async()=>{captures++;await barrier;return 'sp_one';};const first=s.service.run('a',{date:'2026-11-02',manual:true});await new Promise(resolve=>setImmediate(resolve));const second=new BotDaydreamService(s.deps).run('a',{date:'2026-11-02',manual:true}).then(value=>({value}),error=>({error}));await new Promise(resolve=>setImmediate(resolve));release();await first;const result=await second;assert.equal(captures,1);assert.match(String(result.error),/busy/);s.db.close();});
test('conflicting memory cannot be accepted into automatic recall [AC:bot-daydream-local#AC-3]',async()=>{const s=setup();s.deps.complete=async()=>JSON.stringify({candidates:[{kind:'memory',content:'用户偏好英文而非中文',evidenceIds:['m0'],conflict:true}]});const run=await s.service.run('a',{date:'2026-11-02'});await assert.rejects(s.service.reviewOutput('a',run.id,0,true),/Resolve memory conflict/);assert.equal(s.service.getRun('a',run.id).outputs[0].status,'pending');assert.equal(s.saved.length,0);await s.service.reviewOutput('a',run.id,0,false);assert.equal(s.service.getRun('a',run.id).outputs[0].status,'rejected');s.db.close();});
test('busy query exposes a live cross-service lease [AC:bot-daydream-local#AC-4]',async()=>{const s=setup();let finish;const barrier=new Promise(resolve=>{finish=resolve;});s.deps.complete=async()=>barrier;const other=new BotDaydreamService(s.deps);const work=s.service.run('a',{date:'2026-11-02'});await new Promise(resolve=>setImmediate(resolve));assert.equal(other.isBusy('a'),true);finish('{"candidates":[]}');await work;assert.equal(other.isBusy('a'),false);s.db.close();});
test('exhausted legacy quota allows all chunks [AC:daydream-unlimited-resume#AC-1]', async () => {
  const s = setup(631);
  s.db.prepare('INSERT INTO bot_daydream_effects VALUES(?,?)').run('budget:a:2026-11-03', '20');
  const run = await s.service.run('a', { date: '2026-11-02' });
  assert.equal(run.checkpoint, 631);
  assert.equal(run.status, 'completed');
  assert.equal('maxChunks' in s.service.getSettings('a'), false);
  s.db.close();
});
test('scheduler resumes an old manual snapshot at its checkpoint [AC:daydream-unlimited-resume#AC-2] [AC:bot-daydream-local#AC-4]', async () => {
  const s = setup(31);
  const calls = [];
  s.deps.complete = async (_, input) => {
    calls.push(JSON.parse(input.user).map(item => item.messageId));
    if (calls.length === 2) throw new Error('interrupted');
    return '{"candidates":[]}';
  };
  const first = await s.service.run('a', { date: '2026-11-02', manual: true });
  assert.equal(first.checkpoint, 30);
  s.deps.now = () => Date.parse('2026-11-20T05:00:00Z');
  s.deps.readEvidence = async () => [];
  const restarted = new BotDaydreamService(s.deps);
  await restarted.tick();
  assert.equal(restarted.getRun('a', first.id).status, 'completed');
  assert.deepEqual(calls.slice(2), [['m30']]);
  s.db.close();
});

test('settled automatic days cost no leases or history reads, and sharing can catch up [AC:daydream-idle-history#AC-1] [AC:daydream-idle-history#AC-2]', async t => {
 const {service, db, deps} = setup();
 t.after(() => db.close());
 service.patchSettings('a', {collaborationEnabled: false});
 const submitted = [];
 deps.submitKnowledge = async (...args) => { submitted.push(args); };
 deps.complete = async () => JSON.stringify({candidates: [{kind: 'memory', content: '必须核查部署健康状态', shareable: true, evidenceIds: ['m0'], reason: '明确约定'}]});
 await service.tick();
 const runs = service.listRuns('a');
 assert.equal(runs.length, 2);
 assert.equal(submitted.length, 0);
 const total = () => db.prepare('SELECT total_changes() AS n').get().n;
 const before = total();
 const prepare = db.prepare.bind(db);
 const historyReads = [];
 db.prepare = sql => {
  if (/SELECT\s+body\s+FROM\s+bot_daydream_runs/i.test(sql)) historyReads.push(sql);
  return prepare(sql);
 };
 await service.tick();
 assert.deepEqual(historyReads, []);
 assert.equal(total(), before, 'idle polls must not acquire or release Bot leases');
 service.patchSettings('a', {collaborationEnabled: true});
 await service.tick();
 assert.equal(submitted.length, 1, 'the two days refer to the same share receipt');
 const after = total();
 await service.tick();
 assert.equal(total(), after);
 assert.equal(submitted.length, 1);
});

test('an older database backfills its outstanding proposals and tracks transactional edits [AC:daydream-idle-history#AC-2]', async t => {
 const {pendingDaydreamSkills} = await import('../dist/daydream/poll-store.js');
 const template = setup();
 t.after(() => template.db.close());
 const db = new DatabaseSync(':memory:');
 t.after(() => db.close());
 db.exec(template.db.prepare("SELECT sql FROM sqlite_schema WHERE name='bot_daydream_runs'").get().sql);
 const run = {id: 'old', botId: 'a', tenantId:'t', date: '2026-11-02', timezone:'UTC', status:'completed', checkpoint:0, inputs:[], outputs:[
  {status:'pending', artifactId:'proposal', candidate:{kind:'skill', content:'pending', evidenceIds:[], shareable:false}}
 ]};
 const write = db.prepare('INSERT INTO bot_daydream_runs(id,bot_id,tenant_id,date,dedupe,body) VALUES(?,?,?,?,?,?)');
 write.run(run.id, run.botId, run.tenantId, run.date, 'a:' + run.date, JSON.stringify(run));
 const service = new BotDaydreamService({...template.deps, db});
 const pending = () => pendingDaydreamSkills(db).get('a')?.map(item => item.artifactId) ?? [];
 assert.deepEqual(pending(), ['proposal']);
 db.exec('BEGIN');
 run.outputs[0].status='rejected';
 db.prepare('UPDATE bot_daydream_runs SET body=? WHERE id=?').run(JSON.stringify(run), run.id);
 assert.deepEqual(pending(), []);
 db.exec('ROLLBACK');
 assert.deepEqual(pending(), ['proposal']);
 // A legacy writer still using only the canonical table commits a new state.
 db.prepare('UPDATE bot_daydream_runs SET body=? WHERE id=?').run(JSON.stringify(run), run.id);
 assert.deepEqual(pending(), []);
 assert.equal(service.getRun('a', run.id).outputs[0].status, 'rejected');
 const future = {...run, id:'unknown', date:'2026-11-01', status:'newer-status', outputs:[]};
 write.run(future.id, future.botId, future.tenantId, future.date, 'a:' + future.date, JSON.stringify(future));
 const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
 const before = changes();
 await service.tick();
 assert.equal(changes(), before, 'unrecognized persisted states must not be claimed for recovery');
});
