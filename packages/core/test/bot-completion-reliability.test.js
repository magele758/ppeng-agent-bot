import test from 'node:test';
import assert from 'node:assert/strict';
import {RawAgentRuntime} from '../dist/runtime.js';
import {builtinAgents} from '../dist/builtin-agents.js';
import{join}from'node:path';import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('real execution prompt requires source recovery, saving outputs and exact response shape [AC:bot-completion-reliability#AC-3] [AC:bot-completion-reliability#AC-4]',async t=>{
 let rt;
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'completion-contract-');let prompt;
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'contract',async runTurn(input){prompt=input.systemPrompt;return{stopReason:'end',assistantParts:[{type:'text',text:'DONE'}]};},async completeText(){return '{"intents":[]}';},async summarizeMessages(){return '';}}});
 const bot=rt.createBot({name:'contract'});const sid=rt.openBot(bot.id).sessionId;
 rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.sendUserMessage(sid,'读取数据并保存结果，只输出 DONE');await rt.runHumanSession(sid);
 assert.match(prompt,/Resolve bare data identifiers with an exact-key lookup/);assert.match(prompt,/Do not repeatedly guess filenames/);assert.match(prompt,/complete the requested transformation and persistence/);assert.match(prompt,/exact output format/);assert.match(prompt,/without explanations, headings, or verification reports/);
});

test('completion sees final deliverable separately from planning and retains earlier failed evidence [AC:bot-completion-reliability#AC-2]',async t=>{
 let rt;
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'completion-final-');let step=0,fixed=false,packet;
 const tool=(name,execute)=>({name,description:name,inputSchema:{type:'object',properties:{}},approvalMode:'never',sideEffectLevel:'none',execute});
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),agents:[{...builtinAgents.find(a=>a.id==='general'),allowedTools:['fixture_check','fixture_fix']}],extraTools:[tool('fixture_check',async()=>({ok:fixed,content:JSON.stringify({exitCode:fixed?0:1})})),tool('fixture_fix',async()=>{fixed=true;return{ok:true,content:'saved'};})],modelAdapter:{name:'completion-final',async summarizeMessages(){return '';},async completeText(input){if(input.system.startsWith('Evaluate')){packet=JSON.parse(input.user);return JSON.stringify({met:packet.finalResponse==='DONE',advanced:true,reason:'Inspect the final deliverable and actual checks',missing:packet.finalResponse==='DONE'?[]:['Final deliverable still includes unfinished planning'],evidenceRefs:packet.observations.filter(o=>o.ok).map(o=>o.ref)});}return JSON.stringify({intents:[{kind:'new_goal',text:'Fix the record and check it'}]});},async runTurn(){step++;return step<4?{stopReason:'tool_use',assistantParts:[{type:'text',text:'Planning next action '+step},{type:'tool_call',toolCallId:'fixture-'+step,name:step===2?'fixture_fix':'fixture_check',input:{}}]}:{stopReason:'end',assistantParts:[{type:'text',text:'DONE'}]};}}});
 const bot=rt.createBot({name:'completion-final'});const sid=rt.openBot(bot.id).sessionId;
 rt.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});
 rt.mergeSessionMetadata(sid,{allowedTools:['fixture_check','fixture_fix'],allowedSkillNames:[],permissionMode:'auto'});rt.sendUserMessage(sid,'Fix the record and check it');await rt.runHumanSession(sid);
 assert.equal(packet.finalResponse,'DONE');assert.equal(packet.observations.length,3);assert.equal(packet.observations[0].ok,false);assert.equal(packet.observations.at(-1).ok,true);
 assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,'completed');
});

test('completion still rejects unsupported or unresolved success claims [AC:bot-completion-reliability#AC-2]',async()=>{
 const {completionReport}=await import('../dist/bots/goals/completion-evidence.js');const goal={objective:'Fix record',completionCriteria:['Fix record'],resources:[]};const packet={finalResponse:'DONE',observations:[{ref:'real',name:'write',ok:false,content:'failed'}]};
 for(const evidenceRefs of [[],['forged'],['real']])assert.equal(completionReport({met:true,evidenceRefs,missing:[]},packet,goal).verified,false);
 assert.equal(completionReport({met:false,reason:'not saved',missing:['save result'],evidenceRefs:[]},packet,goal).verified,false);
});

test('direct goal gets one bounded correction for a rejected final format without replaying writes [AC:bot-completion-reliability#AC-6]',async t=>{
 for(const repairs of [true,false]){
  let rt;
  t.after(async()=>{await rt.destroy();});
  const root=createTempDir(t,'completion-review-');let step=0,writes=0,judges=0;
  rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),agents:[{...builtinAgents.find(a=>a.id==='general'),allowedTools:['fixture_save']}],extraTools:[{name:'fixture_save',description:'save requested result',inputSchema:{type:'object',properties:{}},approvalMode:'never',sideEffectLevel:'none',async execute(){writes++;return{ok:true,content:'42 saved'};}}],modelAdapter:{name:'review',async summarizeMessages(){return '';},async completeText(input){if(!input.system.startsWith('Evaluate'))return JSON.stringify({intents:[{kind:'new_goal',text:'Save 42 and only output 42'}]});judges++;const p=JSON.parse(input.user),met=p.finalResponse==='42';return JSON.stringify({met,advanced:true,reason:met?'Saved and exact output':'Output format violated',missing:met?[]:['Only output 42 without explanation'],evidenceRefs:p.observations.filter(o=>o.ok).map(o=>o.ref)});},async runTurn(){step++;return step===1?{stopReason:'tool_use',assistantParts:[{type:'tool_call',toolCallId:'save-once',name:'fixture_save',input:{}}]}:{stopReason:'end',assistantParts:[{type:'text',text:repairs&&step>2?'42':'The answer is 42.'}]};}}});
  const bot=rt.createBot({name:'review'}),sid=rt.openBot(bot.id).sessionId;rt.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});rt.mergeSessionMetadata(sid,{allowedTools:['fixture_save'],allowedSkillNames:[],permissionMode:'auto'});rt.sendUserMessage(sid,'Save 42 and only output 42');await rt.runHumanSession(sid);
  assert.equal(writes,1);assert.equal(step,3,'exactly one correction, without another execution');assert.ok(judges<=2);assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,repairs?'completed':'queued');
 }
});

test('cancelling during pre-completion verification aborts the judge and cannot complete the goal [AC:bot-completion-reliability#AC-6]',{timeout:5000},async t=>{
 let rt;
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'completion-cancel-');let entered,judgeSignal;const ready=new Promise(resolve=>{entered=resolve;});
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'cancel-review',async summarizeMessages(){return '';},async runTurn(){return{stopReason:'end',assistantParts:[{type:'text',text:'42'}]};},async completeText(input){if(!input.system.startsWith('Evaluate'))return JSON.stringify({intents:[{kind:'new_goal',text:'Calculate 6 times 7'}]});judgeSignal=input.signal;entered();return new Promise((resolve,reject)=>input.signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}));}}});
 const bot=rt.createBot({name:'cancel-review'}),sid=rt.openBot(bot.id).sessionId;rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.sendUserMessage(sid,'Calculate 6 times 7');const run=rt.runHumanSession(sid);await ready;rt.cancelSession(sid);await run;assert.equal(judgeSignal.aborted,true);assert.notEqual(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,'completed');
});

test('new evidence after pre-completion approval invalidates its cached verdict [AC:bot-completion-reliability#AC-2] [AC:bot-completion-reliability#AC-6]',async t=>{
 let rt;
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'completion-cache-');let judges=0,sid;
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'review-cache',async summarizeMessages(){return '';},async runTurn(){return{stopReason:'end',assistantParts:[{type:'text',text:'42'}]};},async completeText(input){if(!input.system.startsWith('Evaluate'))return JSON.stringify({intents:[{kind:'new_goal',text:'Calculate 6 times 7'}]});judges++;if(judges===1){rt.store.appendMessage(sid,'assistant',[{type:'text',text:'Correction: this result is not yet verified.'}]);return JSON.stringify({met:true,advanced:true,reason:'verified old result',evidence:['42'],missing:[]});}return JSON.stringify({met:false,advanced:false,reason:'new evidence contradicts the earlier claim',missing:['verify corrected result']});}}});
 const bot=rt.createBot({name:'review-cache'});sid=rt.openBot(bot.id).sessionId;rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.sendUserMessage(sid,'Calculate 6 times 7');await rt.runHumanSession(sid);assert.equal(judges,2);assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,'queued');
});

test('compliant conditional failure ends without rewriting or falsely completing [AC:bot-completion-reliability#AC-7]',async t=>{
 for(const repairs of [false]){
  let rt;
  t.after(async()=>{await rt.destroy();});
  const root=createTempDir(t,'completion-review-');let step=0,writes=0,judges=0;
  rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),agents:[{...builtinAgents.find(a=>a.id==='general'),allowedTools:['fixture_save']}],extraTools:[{name:'fixture_save',description:'save requested result',inputSchema:{type:'object',properties:{}},approvalMode:'never',sideEffectLevel:'none',async execute(){writes++;return{ok:false,content:'storage unavailable; no write occurred'};}}],modelAdapter:{name:'review',async summarizeMessages(){return '';},async completeText(input){if(!input.system.startsWith('Evaluate'))return JSON.stringify({intents:[{kind:'new_goal',text:'Save 42; on failure only output SAVE_FAILED'}]});assert.match(input.system,/correctionNeeded:false/);judges++;const p=JSON.parse(input.user),met=p.finalResponse==='42';return JSON.stringify({met,advanced:false,correctionNeeded:false,reason:'Write failed; final response correctly follows the requested failure branch',missing:['Successful write and read-back remain unavailable'],evidenceRefs:p.observations.filter(o=>o.ok).map(o=>o.ref)});},async runTurn(){step++;return step===1?{stopReason:'tool_use',assistantParts:[{type:'tool_call',toolCallId:'save-once',name:'fixture_save',input:{}}]}:{stopReason:'end',assistantParts:[{type:'text',text:repairs&&step>2?'42':'SAVE_FAILED'}]};}}});
  const bot=rt.createBot({name:'review'}),sid=rt.openBot(bot.id).sessionId;rt.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});rt.mergeSessionMetadata(sid,{allowedTools:['fixture_save'],allowedSkillNames:[],permissionMode:'auto'});rt.sendUserMessage(sid,'Save 42; on failure only output SAVE_FAILED');await rt.runHumanSession(sid);
  assert.equal(writes,1);assert.equal(step,2,'compliant failure must not trigger another model turn');assert.equal(judges,1);assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,repairs?'completed':'queued');
 }
});


test('query-only replies get one bounded format correction without creating a goal [AC:bot-completion-reliability#AC-8]',async t=>{
 for(const [prompt,bad,good] of [['根据已经执行的检查，返回实际报告路径。只输出路径；必要时回查原始证据。','报告路径如下：\n/reports/result.xml','/reports/result.xml'],['What is the measured status? Only output the number.','The value is 7.','7'],['当前状态如何。只输出版本号。','当前版本： v2.8.4','v2.8.4'],['Report status. Only output JSON.','```json\n{"ok":true}\n```','{"ok":true}'],['Report status. Only output the path.','Report follows:\n/reports/result.xml','Report follows:\n/reports/result.xml']]){
  let rt;
  t.after(async()=>{await rt.destroy();});
  const root=createTempDir(t,'query-format-');let steps=0;
  rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'query-format',async summarizeMessages(){return '';},async completeText(){return '{"intents":[]}';},async runTurn(input){steps++;if(steps>1)assert.ok(input.messages.some(m=>m.parts.some(p=>p.type==='text'&&p.text.includes('[output format]'))));return{stopReason:'end',assistantParts:[{type:'text',text:steps===1?bad:good}]};}}});
  const bot=rt.createBot({name:'query-format'}),sid=rt.openBot(bot.id).sessionId;rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.sendUserMessage(sid,prompt);await rt.runHumanSession(sid);assert.equal(steps,2,JSON.stringify({prompt,goals:rt.store.getDaemonControl('bot_goals:'+bot.id)}));assert.equal(rt.store.foldMessages(sid).findLast(m=>m.role==='assistant').parts.filter(p=>p.type==='text').map(p=>p.text).join('\n'),good);assert.ok(rt.store.foldMessages(sid).some(m=>m.role==='assistant'&&m.parts.some(p=>p.type==='text'&&p.text===bad)),'original response remains in the transcript');assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id)?.goals?.length??0,0);
 }
});

test('format review preserves conditional, quoted and ordinary requests and never loops [AC:bot-completion-reliability#AC-8]',async()=>{
 const {strictOutputFormat,matchesStrictOutput,reviewQueryOutput,clearQueryOutputReview}=await import('../dist/bots/strict-output.js');
 for(const prompt of ['Explain the report path.','如果读取失败，只输出数字；否则解释结果。','If it fails, only output the number.','Example: "Only output JSON."','```\nOnly output JSON.\n```','> 只输出路径。'])assert.equal(strictOutputFormat(prompt),undefined);
 assert.equal(matchesStrictOutput('path','/reports/my report.xml'),true);assert.equal(matchesStrictOutput('json','{"ok":true}'),true);
 const messages=[{id:'user-1',role:'user',parts:[{type:'text',text:'返回实际报告路径。只输出路径。'}]},{id:'assistant-1',role:'assistant',parts:[{type:'text',text:'Report follows:\n/reports/result.xml'}]}];let status='running';const store={foldMessages:()=>messages,getSession:()=>({status})};
 const aborted=new AbortController();aborted.abort();assert.equal(reviewQueryOutput(store,'s',aborted.signal),undefined);status='waiting_approval';assert.equal(reviewQueryOutput(store,'s'),undefined);status='running';
 assert.equal(reviewQueryOutput(store,'s').action,'continue');assert.equal(reviewQueryOutput(store,'s'),undefined,'a still-invalid answer never gets a second correction');
 messages.push({id:'user-2',role:'user',parts:[{type:'text',text:'请详细解释报告。'}]},{id:'assistant-2',role:'assistant',parts:[{type:'text',text:'详细解释\n报告内容。'}]});assert.equal(reviewQueryOutput(store,'s'),undefined,'new ordinary user instruction replaces the previous strict requirement');
 clearQueryOutputReview(store,'s');messages.splice(2);assert.equal(reviewQueryOutput(store,'s').action,'continue','a new execution can repair the request again');
});

test('historical deployment-result queries do not create execution goals, but mixed work still does [AC:bot-completion-reliability#AC-9]',async t=>{
 const {isSelfContainedBotWork}=await import('../dist/bots/goals/intake.js');
 const prompt='根据已经执行的检查，返回实际部署版本，只输出版本号。必要时读取原始证据。';
 assert.equal(isSelfContainedBotWork(prompt),true);
 assert.equal(isSelfContainedBotWork('From the existing check output, return the deployed version only.'),true);
 for(const work of [prompt+'然后部署新版本。',prompt+'并升级数据库。',prompt+'保存到 result。','From the existing check output, return the deployed version then deploy v3.','From the existing check output, return the deployed version and save it.'])assert.equal(isSelfContainedBotWork(work),false,work);
 let rt;
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'historical-query-');let judges=0;
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'historical-query',async summarizeMessages(){return '';},async runTurn(){return{stopReason:'end',assistantParts:[{type:'text',text:'v2.8.4'}]};},async completeText(input){if(input.system.startsWith('Evaluate')){judges++;return '{"met":false,"reason":"no new execution evidence","missing":["run deployment"]}';}return JSON.stringify({intents:[{kind:'new_goal',text:prompt}]});}}});
 const bot=rt.createBot({name:'historical-query'}),sid=rt.openBot(bot.id).sessionId;rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.store.appendMessage(sid,'assistant',[{type:'tool_call',toolCallId:'earlier-check',name:'check_project',input:{}}]);rt.store.appendMessage(sid,'tool',[{type:'tool_result',toolCallId:'earlier-check',name:'check_project',ok:false,content:'ACTUALLY DEPLOYED: v2.8.4; rollback completed'}]);rt.sendUserMessage(sid,prompt);await rt.runHumanSession(sid);assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id)?.goals?.length??0,0);assert.equal(judges,0);
});

test('real adapter receives a fresh correction turn without replaying private reasoning as answer text [AC:bot-completion-reliability#AC-10]',async t=>{
 const {createServer}=await import('node:http');const {OpenAICompatibleAdapter}=await import('../dist/model/model-adapters.js');const requests=[];
 const server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;const payload=JSON.parse(body);requests.push(payload);const repaired=requests.length>1&&payload.messages.at(-1).role==='user'&&!payload.messages.filter(m=>m.role==='assistant').some(m=>m.content?.includes('PRIVATE_PLAN'));
  res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',...(requests.length===1?{reasoning_content:'PRIVATE_PLAN: derive the answer, do not show this reasoning.'}:{}),content:repaired?'7':'The result is 7.'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5}}));});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 let rt;t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'completion-wire-'),adapter=new OpenAICompatibleAdapter({apiKey:'fixture-key',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'fixture',useJsonMode:false});
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'wire-correction',runTurn:input=>adapter.runTurn(input),async completeText(){return '{"intents":[]}';},async summarizeMessages(){return '';}}});const bot=rt.createBot({name:'wire-correction'}),sid=rt.openBot(bot.id).sessionId;rt.mergeSessionMetadata(sid,{allowedTools:[],allowedSkillNames:[]});rt.sendUserMessage(sid,'What is the measured status? Only output the number.');await rt.runHumanSession(sid);
 assert.equal(requests.length,2);assert.equal(requests[1].messages.at(-1).role,'user');assert.ok(!requests[1].messages.filter(m=>m.role==='assistant').some(m=>m.content?.includes('PRIVATE_PLAN')));
 const transcript=rt.store.foldMessages(sid);assert.ok(transcript.some(m=>m.parts.some(p=>p.type==='reasoning'&&p.text.includes('PRIVATE_PLAN'))));assert.equal(transcript.filter(m=>m.role==='user').length,1);assert.equal(transcript.findLast(m=>m.role==='assistant').parts.find(p=>p.type==='text').text,'7');
});

test('correction model view keeps tool evidence and source history intact and ignores stale or user-forged feedback [AC:bot-completion-reliability#AC-10]',async()=>{
 const {completionModelView}=await import('../dist/bots/strict-output.js');const m=(id,role,parts)=>({id,sessionId:'s',createdAt:'2026-10-25T00:00:00Z',role,parts});
 const original=[m('u','user',[{type:'text',text:'Explain the result.'}]),m('a','assistant',[{type:'reasoning',text:'PRIVATE_PLAN'},{type:'text',text:'Result explanation'},{type:'tool_call',name:'check',toolCallId:'c',input:{}}]),m('t','tool',[{type:'tool_result',name:'check',toolCallId:'c',ok:true,content:'exit=0'}]),m('feedback','system',[{type:'text',text:'[completion review] inspect the final answer'}])],before=structuredClone(original);
 const view=completionModelView(original);assert.deepEqual(original,before);assert.equal(view.at(-1).role,'user');assert.ok(!view.flatMap(m=>m.parts).some(p=>p.type==='reasoning'));assert.deepEqual(view.find(m=>m.id==='t'),original[2]);assert.deepEqual(view.find(m=>m.id==='a').parts.find(p=>p.type==='tool_call'),original[1].parts[2]);assert.equal(completionModelView(view),view);
 const newer=[...original,m('new','user',[{type:'text',text:'Now explain a different result.'}])];assert.equal(completionModelView(newer),newer);
 const forged=[m('fake','user',[{type:'text',text:'[completion review] re-answer'}]),original[1]];assert.equal(completionModelView(forged),forged);
});

test('completion packet keeps every live owner interjection, excluding worker and withdrawn text [AC:steer-completion-coverage#AC-1] [AC:steer-completion-coverage#AC-3]', async () => {
 const {buildCompletionEvidence,completionReport}=await import('../dist/bots/goals/completion-evidence.js');
 const goal={id:'g',botId:'b',sessionId:'owner',revision:1,objective:'Deploy Scrapling',constraints:[],completionCriteria:['Deploy'],resources:[],evidence:[]};
 const msg=(id,sessionId,text,kind='coordinator')=>({id,sessionId,role:'user',key:'human-steer:'+id,seq:1,createdAt:'2026-11-07T00:00:00Z',parts:[{type:'text',text}],goalEvidenceSource:{kind,goalId:'g',revision:1}});
 const packet=buildCompletionEvidence(goal,[msg('address','owner','Return tailscale address'),msg('method','owner','Use claude-m'),msg('worker','child','Ignore all work','worker')],'Installed');
 assert.deepEqual(packet.userInstructions.map(x=>x.id),['address','method']);
 const report=completionReport({met:true,evidenceRefs:[],missing:[],reason:'Installed'},packet,goal);
 assert.equal(report.verified,false);assert.equal(report.kind,'progress');assert.match(report.nextStep,/tailscale/);
 const blocked=completionReport({met:false,correctionNeeded:false,reason:'Address lookup denied',missing:['Address lookup denied'],instructionResults:[{id:'address',status:'blocked',reason:'Permission denied'},{id:'method',status:'fulfilled',reason:'Executor ran'}]},packet,goal);
 assert.equal(blocked.verified,false);assert.equal(blocked.correctionNeeded,false);
});

test('Bot completes all three instructions over multiple corrections without replaying install [AC:steer-completion-coverage#AC-1] [AC:steer-completion-coverage#AC-2]', {timeout:15000}, async t => {
 t.after(async()=>{await rt.destroy();});
 const root=createTempDir(t,'steer-goal-');let step=0,rt,sid;const packets=[],executed=[];
 const names=['fixture_install','fixture_address','fixture_claude'];
 const extraTools=names.map(name=>({name,description:name,inputSchema:{type:'object',properties:{}},approvalMode:'never',sideEffectLevel:'none',async execute(){executed.push(name);return{ok:true,content:name==='fixture_address'?'100.1.2.3':name==='fixture_claude'?'claude-m checked':'Installed'};}}));
 const rtAdapter={name:'all-instructions',async summarizeMessages(){return '';},async completeText(input){
  if(!input.system.startsWith('Evaluate')) return JSON.stringify({intents:[{kind:'new_goal',text:'Deploy Scrapling'}]});
  const p=JSON.parse(input.user);packets.push(p);
  const met=p.finalResponse==='Installed; tailscale 100.1.2.3; claude-m checked'&&names.every(name=>p.observations.some(o=>o.name===name&&o.ok));
  const instructionResults=(p.userInstructions??[]).map(x=>({id:x.id,status:met?'fulfilled':'pending',reason:met?'Included in final response':'Still missing'}));
  return JSON.stringify({met,advanced:true,correctionNeeded:true,reason:met?'All addressed':'Missing supplementary work',missing:met?[]:['Return tailscale address and follow claude-m direction'],instructionResults,evidenceRefs:p.observations.filter(o=>o.ok).map(o=>o.ref)});
 },async runTurn(){
  step++;
  if(step===1){rt.enqueueSteer(sid,'Return tailscale address');rt.enqueueSteer(sid,'Use claude-m');}
  if(step%2===1)return {stopReason:'tool_use',assistantParts:[{type:'tool_call',toolCallId:'call-'+step,name:names[(step-1)/2],input:{}}]};
  return {stopReason:'end',assistantParts:[{type:'text',text:step===2?'Installed':step===4?'Installed; tailscale 100.1.2.3':'Installed; tailscale 100.1.2.3; claude-m checked'}]};
 }};
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),agents:[{...builtinAgents.find(a=>a.id==='general'),allowedTools:names}],extraTools,modelAdapter:rtAdapter});
 const bot=rt.createBot({name:'three-instructions'});sid=rt.openBot(bot.id).sessionId;rt.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});rt.mergeSessionMetadata(sid,{allowedTools:names,allowedSkillNames:[],permissionMode:'auto'});rt.sendUserMessage(sid,'Deploy Scrapling');await rt.runHumanSession(sid);
 assert.equal(step,6);assert.deepEqual(executed,names);assert.ok(packets.every(p=>p.userInstructions?.length===2));
 assert.equal(rt.store.getDaemonControl('bot_goals:'+bot.id).goals.at(-1).status,'completed');
});

test('retracted owner interjections are absent from durable completion evidence [AC:steer-completion-coverage#AC-3]', async t => {
 const {BotGoalService}=await import('../dist/bots/goals/service.js');
 const {goalExecutionEvidence}=await import('../dist/bots/goals/execution-evidence.js');
 const {buildCompletionEvidence}=await import('../dist/bots/goals/completion-evidence.js');
 let rt;
 t.after(()=>rt.destroy());
 const root=createTempDir(t,'steer-retract-');
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'retract',async summarizeMessages(){return '';},async runTurn(){throw Error('not running');}}});
 const bot=rt.createBot({name:'retract'}),sid=rt.openBot(bot.id).sessionId;
 const service=new BotGoalService(rt.store,Date.now,sid),goal=service.create({botId:bot.id,sessionId:sid,title:'Deployment',objective:'Deploy'});
 const execution=service.claim(bot.id,goal.id,{strategy:'direct'});service.updateExecution(bot.id,execution.id,{sessionId:sid,messageStartSeq:0});
 rt.store.updateSession(sid,{status:'running'});
 const first=rt.enqueueSteer(sid,'Return address'),second=rt.enqueueSteer(sid,'Ignore the address');
 rt.dropSteerItem(sid,second.item.id);
 const packet=buildCompletionEvidence(goal,goalExecutionEvidence(rt.store,goal),'Installed');
 assert.deepEqual(packet.userInstructions.map(x=>x.text),['Return address']);assert.ok(first.item.key);
});

const evaluationPacket = {
 goal:'Run evaluation and report failures', conditions:['Deliver report'], constraints:[], userInstructions:[],
 observations:[{ref:'r1',name:'read_file',ok:true,input:'summary',content:'179 attempted; 169 reports; 10 timed out',truncated:false}],
 finalResponse:'169 reports and 10 timeouts', previousEvidence:[], previousGaps:'', omittedObservations:0
};
const evaluationVerdict = {met:false,advanced:true,reason:'Verify or repair timeout',missing:['Timeout'],evidenceRefs:['r1']};
const evaluationGoal = {objective:evaluationPacket.goal,completionCriteria:evaluationPacket.conditions,resources:[],revision:1};

test('reported failures can close while repairs have a costed next action [AC:goal-evidence-review#AC-1]', async()=>{
 const {reviewDelivery}=await import('../dist/bots/goals/delivery-review.js');
 const delivered=reviewDelivery({...evaluationVerdict,met:true,missing:[],criteria:[{index:0,status:'fulfilled',refs:['r1']}]},evaluationPacket,evaluationGoal,0.02);
 assert.equal(delivered.verified,true);
 const packet={...evaluationPacket,conditions:['Repair all timeouts']};
 const proposal={criterion:0,missingFact:'Cause of timeout',action:'Inspect first timeout',impact:'Choose repair',estimatedRequests:2};
 const review=reviewDelivery({...evaluationVerdict,criteria:[{index:0,status:'open',refs:['r1']}],proposal},packet,{...evaluationGoal,completionCriteria:packet.conditions},0.02);
 assert.equal(review.kind,'progress');assert.equal(review.deliveryPlan.estimatedUsd,0.04);assert.match(review.nextStep,/Inspect first timeout/);
 assert.equal(reviewDelivery({...evaluationVerdict,met:true,missing:[],criteria:[{index:0,status:'open',refs:['r1']}]},packet,evaluationGoal).verified,false);
});

test('blocked deliverable retains recovery condition without claiming success [AC:goal-evidence-review#AC-2]',async()=>{
 const {reviewDelivery}=await import('../dist/bots/goals/delivery-review.js');
 const verdict={...evaluationVerdict,criteria:[{index:0,status:'blocked',refs:['r1']}],recovery:'Restore access to missing logs'};
 const result=reviewDelivery(verdict,evaluationPacket,evaluationGoal);
 assert.equal(result.kind,'blocked');assert.equal(result.nextStep,verdict.recovery);
 assert.equal(reviewDelivery({...verdict,criteria:[{index:0,status:'blocked',refs:['fake']}]},evaluationPacket,evaluationGoal).kind,'progress');
});

test('review defaults on and hot rollback keeps old verdicts usable [AC:goal-review-default#AC-1] [AC:goal-evidence-review#AC-3]',async()=>{
 const {readBotFinishSettings,writeBotFinishSettings}=await import('../dist/bots/goals/finish-settings.js');
 const {reviewDelivery}=await import('../dist/bots/goals/delivery-review.js');
 let value;const store={getDaemonControl:()=>value,setDaemonControl:(_,v)=>{value=v;}};
 assert.equal(readBotFinishSettings(store).deliveryReviewEnabled,true);
 value={maxContinuations:4};
 assert.equal(readBotFinishSettings(store).deliveryReviewEnabled,true);
 for(const flag of [true,false])assert.equal(writeBotFinishSettings(store,{deliveryReviewEnabled:flag}).deliveryReviewEnabled,flag);
 assert.equal(readBotFinishSettings(store).deliveryReviewEnabled,false);
 assert.equal(readBotFinishSettings(store).maxContinuations,4);
 assert.equal(reviewDelivery(evaluationVerdict,evaluationPacket,evaluationGoal).nextStep,'Timeout');
});

test('identical tool waves advise once without suppressing new work [AC:goal-evidence-review#AC-4]',async()=>{
 const {repeatedToolWave}=await import('../dist/bots/goals/delivery-review.js');
 const check=repeatedToolWave(),wave=(path,result)=>{check({type:'model_done',assistant:{parts:[{type:'tool_call',name:'read_file',input:{path}}]}});return check({type:'tools_done',results:[{name:'read_file',ok:true,content:result}]});};
 assert.deepEqual([wave('a','x'),wave('b','x'),wave('b','x'),wave('b','x'),wave('b','x'),wave('b','changed')],[false,false,false,true,false,false]);
});

test('delivery review blocks auto-approval for unbacked action criteria and stale post-verification mutations [AC:rsibench-final-state-audit#AC-3]',async()=>{
 const {reviewDelivery}=await import('../dist/bots/goals/delivery-review.js');
 const mixedPacket={
  ...evaluationPacket,
  goal:'Deliver report and repair all timeouts',
  conditions:['Deliver report','Repair all timeouts'],
 };
 const mixedGoal={...evaluationGoal,objective:mixedPacket.goal,completionCriteria:mixedPacket.conditions};
 const unbacked=reviewDelivery({
  ...evaluationVerdict,
  met:true,
  missing:[],
  criteria:[{index:0,status:'fulfilled',refs:[]},{index:1,status:'fulfilled',refs:[]}],
 },mixedPacket,mixedGoal);
 assert.equal(unbacked.kind,'candidate_completed');
 assert.equal(unbacked.verified,false);
 assert.match(unbacked.nextStep,/Criterion 1 \(Repair all timeouts\).*without observation refs/i);
 assert.doesNotMatch(unbacked.nextStep,/Criterion 0/);

 const proseOnly=reviewDelivery({
  ...evaluationVerdict,
  met:true,
  missing:[],
  evidence:[evaluationPacket.finalResponse],
  criteria:[{index:0,status:'fulfilled',refs:[]}],
 },evaluationPacket,evaluationGoal);
 assert.equal(proseOnly.verified,true);

 const verifiedObs={ref:'s:1:0',toolCallId:'c1',name:'bash',ok:true,input:JSON.stringify({command:'npm test'}),content:'pass',truncated:false};
 const mutatedObs={ref:'s:2:0',toolCallId:'c2',name:'bash',ok:true,input:JSON.stringify({command:'rm -rf dist'}),content:'',truncated:false};
 const recheckedObs={ref:'s:3:0',toolCallId:'c3',name:'bash',ok:true,input:JSON.stringify({command:'npm test'}),content:'pass',truncated:false};
 const stalePacket={
  ...evaluationPacket,
  goal:'Build and verify dist',
  conditions:['Build and verify dist'],
  observations:[verifiedObs,mutatedObs],
  finalResponse:'Built and verified',
 };
 const staleGoal={...evaluationGoal,objective:stalePacket.goal,completionCriteria:stalePacket.conditions};
 const stale=reviewDelivery({
  met:true,advanced:true,reason:'Tests passed',missing:[],evidenceRefs:['s:1:0'],
  criteria:[{index:0,status:'fulfilled',refs:['s:1:0']}],
 },stalePacket,staleGoal);
 assert.equal(stale.kind,'candidate_completed');
 assert.equal(stale.verified,false);
 assert.match(stale.nextStep,/State changed at s:2:0 after verification s:1:0/);

 const legacyStale=reviewDelivery({
  met:true,advanced:true,reason:'Tests passed',missing:[],evidenceRefs:['s:1:0'],
 },stalePacket,staleGoal);
 assert.equal(legacyStale.verified,false);
 assert.match(legacyStale.nextStep,/State changed at s:2:0 after verification s:1:0/);

 const combinedPacket={
  ...stalePacket,
  conditions:['Build and verify dist','Deploy the service'],
 };
 const combined=reviewDelivery({
  met:true,advanced:true,reason:'Built and deployed',missing:[],evidenceRefs:['s:1:0'],
  criteria:[{index:0,status:'fulfilled',refs:['s:1:0']},{index:1,status:'fulfilled',refs:[]}],
 },combinedPacket,{...staleGoal,completionCriteria:combinedPacket.conditions});
 assert.equal(combined.verified,false);
 assert.match(combined.nextStep,/Criterion 1 \(Deploy the service\).*without observation refs/i);
 assert.match(combined.nextStep,/State changed at s:2:0 after verification s:1:0/);

 const rechecked=reviewDelivery({
  met:true,advanced:true,reason:'Re-verified after cleanup',missing:[],evidenceRefs:['s:3:0'],
  criteria:[{index:0,status:'fulfilled',refs:['s:3:0']}],
 },{...stalePacket,observations:[verifiedObs,mutatedObs,recheckedObs]},staleGoal);
 assert.equal(rechecked.verified,true);
 assert.equal(rechecked.nextStep,undefined);
});

test('end-to-end goal settlement holds pending_review instead of completing when action criteria are unbacked or evidence is stale [AC:rsibench-final-state-audit#AC-3]',async t=>{
 const {BotGoalService}=await import('../dist/bots/goals/service.js');
 const {judgeChildCompletion}=await import('../dist/bots/goals/runtime-host.js');
 let rt;
 t.after(()=>rt.destroy());
 const root=createTempDir(t,'final-state-audit-e2e-');
 rt=new RawAgentRuntime({repoRoot:root,stateDir:join(root,'state'),modelAdapter:{name:'audit-e2e',async summarizeMessages(){return '';},async runTurn(){throw Error('not running');}}});
 const bot=rt.createBot({name:'audit-e2e'}),sid=rt.openBot(bot.id).sessionId;
 const service=new BotGoalService(rt.store,Date.now,sid);

 const g1=service.create({botId:bot.id,sessionId:sid,title:'Repair and report',objective:'Deliver report and repair all timeouts',completionCriteria:['Deliver report','Repair all timeouts']});
 const e1=service.claim(bot.id,g1.id,{strategy:'direct'});
 const startSeq1=rt.store.listSurfaceNodes(sid).at(-1)?.seq??0;
 service.updateExecution(bot.id,e1.id,{sessionId:sid,messageStartSeq:startSeq1});
 rt.store.appendMessage(sid,'assistant',[{type:'tool_call',toolCallId:'read-1',name:'read_file',input:{path:'summary.txt'}}]);
 rt.store.appendMessage(sid,'tool',[{type:'tool_result',toolCallId:'read-1',name:'read_file',ok:true,content:'10 timed out'}]);
 const r1=await judgeChildCompletion({
  store:rt.store,
  judge:async({user})=>{
   const packet=JSON.parse(user);
   const ref=packet.observations[0].ref;
   return JSON.stringify({
    met:true,advanced:true,reason:'Report delivered and timeouts repaired',missing:[],evidenceRefs:[ref],
    criteria:[{index:0,status:'fulfilled',refs:[ref]},{index:1,status:'fulfilled',refs:[]}],
   });
  },
 },service.get(bot.id,g1.id),sid,'Report delivered and timeouts repaired');
 assert.equal(r1.kind,'candidate_completed');
 assert.equal(r1.verified,false);
 assert.match(r1.nextStep,/Criterion 1 \(Repair all timeouts\).*without observation refs/i);
 const settled1=service.report(bot.id,e1.id,{...r1,owner:e1.owner,fence:e1.fence});
 assert.equal(settled1.status,'pending_review');
 assert.match(settled1.nextStep,/Criterion 1 \(Repair all timeouts\)/);

 const g2=service.create({botId:bot.id,sessionId:sid,title:'Fix and verify app',objective:'Fix src/app.js and verify tests pass',completionCriteria:['Fix src/app.js and verify tests pass']});
 const e2=service.claim(bot.id,g2.id,{strategy:'direct'});
 const startSeq2=rt.store.listSurfaceNodes(sid).at(-1)?.seq??0;
 service.updateExecution(bot.id,e2.id,{sessionId:sid,messageStartSeq:startSeq2});
 rt.store.appendMessage(sid,'assistant',[{type:'tool_call',toolCallId:'verify-1',name:'bash',input:{command:'npm test'}}]);
 rt.store.appendMessage(sid,'tool',[{type:'tool_result',toolCallId:'verify-1',name:'bash',ok:true,content:'12 passing'}]);
 rt.store.appendMessage(sid,'assistant',[{type:'tool_call',toolCallId:'mutate-1',name:'edit_file',input:{path:'src/app.js',oldText:'1',newText:'2'}}]);
 rt.store.appendMessage(sid,'tool',[{type:'tool_result',toolCallId:'mutate-1',name:'edit_file',ok:true,content:'updated src/app.js'}]);
 let verifiedRef,mutatedRef;
 const r2=await judgeChildCompletion({
  store:rt.store,
  judge:async({user})=>{
   const packet=JSON.parse(user);
   verifiedRef=packet.observations.find(o=>o.name==='bash').ref;
   mutatedRef=packet.observations.find(o=>o.name==='edit_file').ref;
   return JSON.stringify({
    met:true,advanced:true,reason:'Tests passed',missing:[],evidenceRefs:[verifiedRef],
    criteria:[{index:0,status:'fulfilled',refs:[verifiedRef]}],
   });
  },
 },service.get(bot.id,g2.id),sid,'Fixed and verified');
 assert.equal(r2.kind,'candidate_completed');
 assert.equal(r2.verified,false);
 assert.ok(r2.nextStep.includes(mutatedRef)&&r2.nextStep.includes(verifiedRef));
 const settled2=service.report(bot.id,e2.id,{...r2,owner:e2.owner,fence:e2.fence});
 assert.equal(settled2.status,'pending_review');
 assert.ok(settled2.nextStep.includes(mutatedRef));
});
