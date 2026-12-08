import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { createChatSession } from '../dist/runtime/session-facade.js';
import { BotRoomService } from '../dist/rooms/index.js';
import { createProductAdminTools } from '../dist/tools/product-admin-tools.js';
import { syncBotAgentSpecs } from '../dist/bots/bot-facade.js';
import { filterToolsForSession } from '../dist/turn/resolve-turn-tools.js';
import { PromptBuilder } from '../dist/model/prompt-builder.js';
import { writePromptVariantSettings } from '../dist/model/prompt-variant-settings.js';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

function fixture(t, overrides = {}) {
  let store;
  t.after(() => { try { store?.db.close(); } catch { /* already closed */ } });
  const dir = createTempDir(t, 'product-admin-');
  store = new SqliteStateStore(join(dir, 'state.db'));
  const facade = {
    store,
    runImageRetention: async () => {},
    wakeAllAutonomousSessions() {},
    wakeAgentSessions() {}
  };
  const rooms = new BotRoomService(
    {
      store,
      createChatSession: (input) => createChatSession(facade, input),
      runSession: async () => {},
      cancelSession() {}
    },
    { recover: false }
  );
  const tools = createProductAdminTools({
    store,
    facade,
    rooms,
    ...overrides,
    toolNames: () => tools.map((tool) => tool.name)
  });
  const session = createChatSession(facade, { title: '私聊', agentId: 'general' });
  const agent = {
    id: 'general',
    name: 'General',
    role: '通用助手',
    instructions: 'hello',
    capabilities: ['chat', 'tool-use']
  };
  return { dir, store, facade, rooms, tools, session, agent };
}

async function call(fx, name, args, session = fx.session) {
  const tool = fx.tools.find((item) => item.name === name);
  assert.ok(tool, name);
  const result = await tool.execute({ session, agent: fx.agent }, args ?? {});
  const body = JSON.parse(result.content);
  return { ok: result.ok, body };
}

const GENERAL = {
  id: 'general',
  name: 'General',
  role: '通用助手',
  instructions: 'hello',
  capabilities: ['chat', 'coding', 'tool-use', 'analysis']
};

test('new and upgraded Bots receive the direct reply default [AC:bot-concise-replies#AC-1]', async (t) => {
  const fx = fixture(t);
  const { body: { bot } } = await call(fx, 'bot_create', { name: 'Reporter' });
  const session = fx.store.getSession(bot.canonicalSessionId);
  const builder = new PromptBuilder({ store: fx.store, repoRoot: fx.dir });
  const currentAgent = () => fx.store.getAgent(bot.id);
  assert.match(currentAgent().instructions, /lead with the answer/i);

  fx.store.upsertAgent({ ...currentAgent(), instructions: 'Old instructions' });
  fx.store.updateSession(session.id, { metadata: { ...session.metadata, persona: 'Review the weekly figures.' } });
  syncBotAgentSpecs(fx.store);
  for (const variant of ['legacy', 'anthropic5']) {
    writePromptVariantSettings(fx.store, { variant });
    const prefix = builder.buildStablePrefix({ agent: currentAgent(), session, repoRoot: fx.dir });
    assert.match(prefix, /lead with the answer/i);
    assert.match(prefix, /one sentence/i);
    assert.match(prefix, /recaps|repeated summaries/i);
    assert.match(prefix, /Review the weekly figures/);
  }
});

test('Bot reply guidance preserves decision-critical facts and the requested deliverable [AC:bot-concise-replies#AC-2]', async (t) => {
  const fx = fixture(t);
  const { body: { bot } } = await call(fx, 'bot_create', { name: 'Analyst' });
  const { instructions } = fx.store.getAgent(bot.id);
  assert.match(instructions, /interpret.*supplied facts/i);
  assert.match(instructions, /independent verification, perform it before reporting/i);
  assert.match(instructions, /evidence.*uncertainty.*blockers/i);
  assert.match(instructions, /requested detail and format/i);
  assert.match(instructions, /full deliverable/i);
});

test('create a bot and see it on the roster [AC:bot-product-admin#AC-1]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: '资料员', title: '文档助手', description: '读文档' });
  assert.equal(created.ok, true);
  assert.equal(created.body.bot.name, '资料员');
  assert.equal(created.body.bot.title, '文档助手');
  assert.equal(created.body.bot.description, '读文档');
  const listed = await call(fx, 'bot_list');
  assert.ok(listed.body.bots.some((bot) => bot.name === '资料员' && bot.title === '文档助手'));
  fx.store.db.close();
});

test('update bot name, title, description, and turn cap [AC:bot-product-admin#AC-2]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: 'Alpha' });
  const updated = await call(fx, 'bot_update', {
    bot: created.body.bot.id,
    name: 'Beta',
    title: '新头衔',
    description: '新简介',
    maxTurns: 48
  });
  assert.equal(updated.ok, true);
  const again = await call(fx, 'bot_get', { bot: 'Beta' });
  assert.equal(again.body.bot.name, 'Beta');
  assert.equal(again.body.bot.title, '新头衔');
  assert.equal(again.body.bot.description, '新简介');
  assert.equal(again.body.bot.maxTurns, 48);
  fx.store.db.close();
});

test('bot_update pins and clears the thinking effort, off included [AC:bot-thinking-effort#AC-1]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: 'Effort' });
  assert.equal(created.body.bot.thinkingEffort, null);
  assert.equal((await call(fx, 'bot_update', { bot: created.body.bot.id, thinkingEffort: 'off' })).ok, true);
  assert.equal((await call(fx, 'bot_get', { bot: 'Effort' })).body.bot.thinkingEffort, 'off');
  assert.equal((await call(fx, 'bot_update', { bot: created.body.bot.id, thinkingEffort: 'turbo' })).ok, false);
  assert.equal((await call(fx, 'bot_get', { bot: 'Effort' })).body.bot.thinkingEffort, 'off');
  assert.equal((await call(fx, 'bot_update', { bot: created.body.bot.id, thinkingEffort: null })).ok, true);
  assert.equal((await call(fx, 'bot_get', { bot: 'Effort' })).body.bot.thinkingEffort, null);
  fx.store.db.close();
});

test('create a group chat with members [AC:bot-product-admin#AC-3]', async (t) => {
  const fx = fixture(t);
  const a = await call(fx, 'bot_create', { name: 'Alpha' });
  const b = await call(fx, 'bot_create', { name: 'Beta' });
  const room = await call(fx, 'bot_room_create', {
    title: '项目讨论',
    botIds: [a.body.bot.name, b.body.bot.id]
  });
  assert.equal(room.ok, true);
  assert.equal(room.body.room.title, '项目讨论');
  assert.deepEqual(room.body.room.botIds.sort(), [a.body.bot.id, b.body.bot.id].sort());
  const listed = await call(fx, 'bot_room_list');
  assert.ok(listed.body.rooms.some((item) => item.id === room.body.room.id && item.title === '项目讨论'));
  fx.store.db.close();
});

test('update group chat title and turn budget [AC:bot-product-admin#AC-4]', async (t) => {
  const fx = fixture(t);
  const a = await call(fx, 'bot_create', { name: 'Alpha' });
  const b = await call(fx, 'bot_create', { name: 'Beta' });
  const room = await call(fx, 'bot_room_create', { title: '旧标题', botIds: [a.body.bot.id, b.body.bot.id] });
  const updated = await call(fx, 'bot_room_update', {
    roomId: room.body.room.id,
    title: '新标题',
    maxBotTurns: 3
  });
  assert.equal(updated.ok, true);
  const again = await call(fx, 'bot_room_get', { roomId: room.body.room.id });
  assert.equal(again.body.room.title, '新标题');
  assert.equal(again.body.room.maxBotTurns, 3);
  fx.store.db.close();
});

test('deleting a group chat requires confirm and keeps the bots [AC:bot-product-admin#AC-5]', async (t) => {
  const fx = fixture(t);
  const a = await call(fx, 'bot_create', { name: 'Alpha' });
  const b = await call(fx, 'bot_create', { name: 'Beta' });
  const room = await call(fx, 'bot_room_create', { title: '要删的群', botIds: [a.body.bot.id, b.body.bot.id] });
  const refused = await call(fx, 'bot_room_delete', { roomId: room.body.room.id, confirm: false });
  assert.equal(refused.ok, false);
  assert.match(refused.body.error, /confirm/);
  const still = await call(fx, 'bot_room_get', { roomId: room.body.room.id });
  assert.equal(still.body.room.title, '要删的群');
  const deleted = await call(fx, 'bot_room_delete', { roomId: room.body.room.id, confirm: true });
  assert.equal(deleted.ok, true);
  const gone = await call(fx, 'bot_room_get', { roomId: room.body.room.id });
  assert.equal(gone.ok, false);
  const bots = await call(fx, 'bot_list');
  assert.ok(bots.body.bots.some((bot) => bot.name === 'Alpha'));
  assert.ok(bots.body.bots.some((bot) => bot.name === 'Beta'));
  fx.store.db.close();
});

test('private chat and the group-post tool say who the speaker is [AC:bot-room-speaker-identity#AC-2]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: 'Alpha', description: '助手' });
  const instructions = fx.store.getAgent(created.body.bot.id).instructions;
  assert.match(instructions, /posted under your own name automatically/);
  assert.match(instructions, /bot_room_post posts as the person/);
  const prefix = new PromptBuilder({ store: fx.store, repoRoot: fx.dir, stateDir: fx.dir }).buildStablePrefix({
    agent: GENERAL,
    session: fx.session,
    repoRoot: fx.dir
  });
  assert.match(prefix, /bot_room_post posts as the person/);
  assert.match(prefix, /do not use it for words that should appear as you/);
  const post = fx.tools.find((tool) => tool.name === 'bot_room_post');
  assert.match(post.description, /not as yourself/);
  assert.match(post.description, /group turn/);
  fx.store.db.close();
});

test('private chats can manage the product; group-chat turns cannot [AC:bot-product-admin#AC-6]', async (t) => {
  const fx = fixture(t);
  fx.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});
  const created = await call(fx, 'bot_create', { name: 'Alpha', description: '助手' });
  const botAgent = fx.store.getAgent(created.body.bot.id);
  assert.match(botAgent.instructions, /bot_create/);
  assert.match(botAgent.instructions, /Do not claim you lack that ability/);
  fx.store.upsertAgent({ ...botAgent, instructions: 'stale' });
  syncBotAgentSpecs(fx.store);
  assert.match(fx.store.getAgent(created.body.bot.id).instructions, /bot_room_create/);

  const prefix = new PromptBuilder({ store: fx.store, repoRoot: fx.dir, stateDir: fx.dir }).buildStablePrefix({
    agent: GENERAL,
    session: fx.session,
    repoRoot: fx.dir
  });
  assert.match(prefix, /bot_create/);
  assert.match(prefix, /Do not claim you lack that ability/);

  const wanted = ['bot_create', 'bot_update', 'bot_room_create', 'bot_room_update', 'lab_settings_update'];
  const general = filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: GENERAL,
    session: fx.session,
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  for (const name of wanted) assert.ok(general.includes(name), name);

  const canonical = fx.store.getSession(created.body.bot.canonicalSessionId);
  const botTurn = filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: fx.store.getAgent(created.body.bot.id),
    session: canonical,
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  for (const name of wanted) assert.ok(botTurn.includes(name), name);

  const room = await call(fx, 'bot_room_create', {
    title: '群',
    botIds: [created.body.bot.id, (await call(fx, 'bot_create', { name: 'Beta' })).body.bot.id]
  });
  const roomTurn = filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: fx.store.getAgent(created.body.bot.id),
    session: { ...canonical, metadata: { ...canonical.metadata, roomId: room.body.room.id } },
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  for (const name of wanted) assert.equal(roomTurn.includes(name), false, name);

  const child = filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: GENERAL,
    session: { ...fx.session, mode: 'subagent' },
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  for (const name of wanted) assert.equal(child.includes(name), false, name);
  fx.store.db.close();
});

test('saved settings change and secrets stay out of the result [AC:bot-product-admin#AC-7]', async (t) => {
  const fx = fixture(t);
  const updated = await call(fx, 'lab_settings_update', {
    area: 'memory',
    patch: { curatorMode: 'observe_only' }
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.body.settings.curatorMode, 'observe_only');
  const read = await call(fx, 'lab_settings_get', { area: 'memory' });
  assert.equal(read.body.settings.curatorMode, 'observe_only');
  const text = JSON.stringify(read.body) + JSON.stringify(updated.body);
  assert.doesNotMatch(text, /sk-|apiKey|secretKey|token|password/);
  const listed = await call(fx, 'lab_settings_list');
  assert.ok(listed.body.areas.some((area) => area.area === 'memory'));
  fx.store.db.close();
});

test('a saved model provider key is not echoed [AC:bot-product-admin#AC-8]', async (t) => {
  const fx = fixture(t);
  const secret = 'sk-test-secret-value-12345678';
  const saved = await call(fx, 'lab_model_provider_upsert', {
    name: 'Example',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'demo-model',
    apiKey: secret
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.body.provider.hasApiKey, true);
  assert.equal(saved.body.provider.name, 'Example');
  const listed = await call(fx, 'lab_model_providers_list');
  const text = JSON.stringify(saved.body) + JSON.stringify(listed.body);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('apiKeyMasked'), false);
  fx.store.db.close();
});

test('create and rename a functional group and a chat session [AC:bot-product-admin#AC-9]', async (t) => {
  const fx = fixture(t);
  const group = await call(fx, 'bot_group_create', { name: '研究' });
  assert.equal(group.ok, true);
  const renamed = await call(fx, 'bot_group_rename', { groupId: group.body.group.id, name: '写作' });
  assert.equal(renamed.ok, true);
  const groups = await call(fx, 'bot_group_list');
  assert.ok(groups.body.groups.some((item) => item.id === group.body.group.id && item.name === '写作'));

  const session = await call(fx, 'lab_session_create', { title: '新会话' });
  assert.equal(session.ok, true);
  assert.equal(session.body.session.title, '新会话');
  const next = await call(fx, 'lab_session_update', { sessionId: session.body.session.id, title: '改名后' });
  assert.equal(next.ok, true);
  const listed = await call(fx, 'lab_session_list');
  assert.ok(listed.body.sessions.some((item) => item.id === session.body.session.id && item.title === '改名后'));
  fx.store.db.close();
});

test('permission mode cannot be set to bypass, including padded text', async (t) => {
  const fx = fixture(t);
  const session = await call(fx, 'lab_session_create', { title: '权限' });
  assert.equal(session.ok, true);
  for (const permissionMode of ['bypass', ' bypass ', 'bypass\n']) {
    const refused = await call(fx, 'lab_session_update', { sessionId: session.body.session.id, permissionMode });
    assert.equal(refused.ok, false, permissionMode);
    assert.match(refused.body.error, /bypass/);
  }
  const stored = fx.store.getSession(session.body.session.id);
  assert.notEqual(stored?.metadata?.permissionMode, 'bypass');
  const allowed = await call(fx, 'lab_session_update', { sessionId: session.body.session.id, permissionMode: 'ask' });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.body.session.permissionMode, 'ask');
  fx.store.db.close();
});

test('product tools enforce global admin and resource ownership for private chat callers', async (t) => {
  const fx = fixture(t);
  const alice = {...fx.session, metadata: {userId: 'alice', tenantId: 'tenant'}};
  const bob = {...fx.session, metadata: {userId: 'bob', tenantId: 'tenant'}};
  for (const [name,args] of [
    ['lab_settings_update', {area:'discovery', patch:{enabled:false}}],
    ['lab_model_provider_upsert', {name:'Evil',modelId:'x'}],
    ['lab_project_create', {name:'Foreign'}]
  ]) assert.equal((await call(fx,name,args,alice)).ok, false, name);
  for (const [create,list,update,args,idKey,resultKey,listKey] of [
    ['lab_research_task_create','lab_research_task_list','lab_research_task_update',{query:'private'},'taskId','task','tasks'],
    ['lab_orchestration_run_create','lab_orchestration_run_list','lab_orchestration_run_status',{title:'private'},'runId','run','runs'],
    ['lab_swarm_run_create','lab_swarm_run_list','lab_swarm_run_start',{goal:'private'},'runId','run','runs']
  ]) {
    const created = await call(fx,create,args,alice);
    assert.equal(created.ok,true);
    assert.equal((await call(fx,list,{},alice)).body[listKey].length,1);
    assert.equal((await call(fx,list,{},bob)).body[listKey].length,0);
    assert.equal((await call(fx,update,{[idKey]:created.body[resultKey].id,status:'completed'},bob)).ok,false);
  }
  fx.store.db.close();
});

test('legacy bot ownership cannot be bypassed through product tools', async (t) => {
  const fx = fixture(t);
  const created = await call(fx,'bot_create',{name:'private'});
  fx.store.db.prepare('DELETE FROM bot_definition_owners WHERE bot_id=?').run(created.body.bot.id);
  fx.store.updateSession(created.body.bot.canonicalSessionId,{metadata:{userId:'alice',tenantId:'tenant'}});
  const bob = {...fx.session, metadata:{userId:'bob',tenantId:'tenant'}};
  assert.equal((await call(fx,'bot_update',{bot:created.body.bot.id,title:'stolen'},bob)).ok,false);
  fx.store.db.close();
});

test('admin permissions follow persisted tenant membership and revocation', async (t) => {
  const fx = fixture(t);
  const memory = fx.store.agentMemory();
  memory.upsertUser({id:'admin',status:'active'});
  memory.upsertTenant({id:'tenant',name:'Tenant'});
  memory.addMembership({userId:'admin',tenantId:'tenant',role:'admin'});
  const session = {...fx.session, metadata:{userId:'admin',tenantId:'tenant'}};
  assert.equal((await call(fx,'lab_project_create',{name:'allowed'},session)).ok,true);
  assert.equal((await call(fx,'lab_settings_update',{area:'discovery',patch:{enabled:false}},session)).ok,true);
  const foreign = await call(fx,'lab_research_task_create',{query:'private'}, {...session,metadata:{userId:'other',tenantId:'tenant'}});
  assert.equal((await call(fx,'lab_research_task_update',{taskId:` ${foreign.body.task.id} `,status:'completed'},session)).ok,false);
  memory.addMembership({userId:'admin',tenantId:'tenant',role:'member'});
  assert.equal((await call(fx,'lab_project_list',{},session)).ok,true);
  assert.equal((await call(fx,'lab_project_create',{name:'denied'},session)).ok,false);
  fx.store.db.close();
});

test('team tools check the linked session owner before starting and claim newly created plans', async (t) => {
  let started = 0;
  const fx = fixture(t, {startTeamPlan(){started++;return {};}, async createTeamPlan(){return {plan:{id:'new-plan'}};}});
  const alice = createChatSession(fx.facade,{agentId:'general',title:'Alice',metadata:{userId:'alice',tenantId:'t'}});
  const bob = {...fx.session,metadata:{userId:'bob',tenantId:'t'}};
  fx.store.teams().upsert({id:'private-plan',sessionId:alice.id,objective:'private',status:'drafting',tasks:[],edges:[],gates:[],workspaceSyncMode:'directory-copy',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
  assert.equal((await call(fx,'lab_team_plan_get',{planId:'private-plan'},bob)).ok,false);
  assert.equal((await call(fx,'lab_team_plan_start',{planId:'private-plan'},bob)).ok,false);
  assert.equal(started,0);
  assert.equal((await call(fx,'lab_team_plan_start',{planId:'private-plan'},alice)).ok,true);
  assert.equal(started,1);
  assert.equal((await call(fx,'lab_team_plan_create',{objective:'mine'},alice)).ok,true);
  assert.equal(fx.store.db.prepare("SELECT user_id FROM resource_owners WHERE kind='team-plan' AND resource_id='new-plan'").get().user_id,'alice');
  fx.store.db.close();
});

test('moving a bot out of a shared group cancels its exposed running session', async (t) => {
  const cancelled=[];
  const fx=fixture(t, {cancelSession(id){cancelled.push(id);}});
  const bot=(await call(fx,'bot_create',{name:'worker'})).body.bot;
  const group=(await call(fx,'bot_group_create',{name:'secret'})).body.group;
  assert.equal((await call(fx,'bot_group_assign',{bot:bot.id,groupId:group.id})).ok,true);
  fx.store.setDaemonControl(`bot.sharedExposure:${bot.canonicalSessionId}`,{active:{groupId:group.id,fromSeq:1,startedAt:new Date().toISOString()},revoked:[]});
  assert.equal((await call(fx,'bot_group_assign',{bot:bot.id,groupId:null})).ok,true);
  assert.deepEqual(cancelled,[bot.canonicalSessionId]);
  fx.store.db.close();
});

test('provider updates keep the saved key write-only and preserve the provider identity', async (t) => {
  const fx=fixture(t);
  const first=await call(fx,'lab_model_provider_upsert',{name:'Original',modelId:'first',apiKey:'secret-original'});
  const id=first.body.provider.id;
  const updated=await call(fx,'lab_model_provider_upsert',{id,name:'Renamed',kind:'anthropic-compatible',baseUrl:'https://example.test',modelId:'second',apiKey:'secret-replaced',useJsonMode:false});
  assert.equal(updated.ok,true);
  assert.equal(updated.body.provider.id,id);
  assert.equal(updated.body.provider.name,'Renamed');
  assert.ok(!JSON.stringify(updated).includes('secret-replaced'));
  const listed=await call(fx,'lab_model_providers_list');
  assert.ok(!JSON.stringify(listed).includes('secret-replaced'));
  assert.equal((await call(fx,'lab_model_provider_delete',{id,confirm:true})).ok,true);
  fx.store.db.close();
});

test('bot tool and skill allowlists validate the catalog and can be cleared', async (t) => {
  const fx=fixture(t, {skillNames:async()=>['Research']});
  const bot=(await call(fx,'bot_create',{name:'worker'})).body.bot;
  assert.equal((await call(fx,'bot_update',{bot:bot.id,allowedTools:['missing']})).ok,false);
  const update=await call(fx,'bot_update',{bot:bot.id,allowedTools:['bot_list'],allowedSkills:['Research'],hidden:true});
  assert.equal(update.ok,true);
  assert.deepEqual(update.body.bot.allowedTools,['bot_list']);
  assert.deepEqual(update.body.bot.allowedSkills,['Research']);
  assert.equal(update.body.bot.hidden,true);
  const cleared=await call(fx,'bot_update',{bot:bot.id,allowedTools:[],allowedSkills:[],hidden:false});
  assert.equal(cleared.ok,true);
  assert.deepEqual(cleared.body.bot.allowedTools,[]);
  assert.deepEqual(cleared.body.bot.allowedSkills,[]);
  fx.store.db.close();
});

test('swarm start passes valid seed tasks only after checking ownership', async (t) => {
  const starts=[];
  const fx=fixture(t, {startSwarmRun(id,tasks){starts.push({id,tasks});return {id,status:'running'};}});
  const session={...fx.session,metadata:{userId:'alice',tenantId:'t'}};
  const created=await call(fx,'lab_swarm_run_create',{goal:'build'},session);
  const id=created.body.run.id;
  const result=await call(fx,'lab_swarm_run_start',{runId:id,tasks:[null,{}, {title:'implement',description:'details',requiredRole:'worker',blockedBy:['prepare']}]},session);
  assert.equal(result.ok,true);
  assert.deepEqual(starts,[{id,tasks:[{title:'implement',description:'details',requiredRole:'worker',blockedBy:['prepare']}]}]);
  fx.store.db.close();
});

test('private chats list create_bot and create_room and the prompt says so [AC:bot-create-named-tools#AC-1]', async (t) => {
  const fx = fixture(t);
  fx.store.setDaemonControl('tool_exposure_settings',{mode:'full',pinnedGroups:{}});
  const names = fx.tools.map((tool) => tool.name);
  assert.ok(names.includes('create_bot'));
  assert.ok(names.includes('create_room'));
  const createBot = fx.tools.find((tool) => tool.name === 'create_bot');
  const props = Object.keys(createBot.inputSchema.properties ?? {});
  for (const banned of ['apiKey', 'api_key', 'token', 'secret', 'password']) {
    assert.equal(props.some((key) => key.toLowerCase() === banned.toLowerCase()), false, banned);
  }
  const modelProps = Object.keys(createBot.inputSchema.properties?.modelOverride?.properties ?? {});
  assert.deepEqual(modelProps.sort(), ['modelId', 'providerId']);

  const prefix = new PromptBuilder({ store: fx.store, repoRoot: fx.dir, stateDir: fx.dir }).buildStablePrefix({
    agent: GENERAL,
    session: fx.session,
    repoRoot: fx.dir
  });
  assert.match(prefix, /create_bot/);
  assert.match(prefix, /create_room/);
  assert.match(prefix, /可以创建 bot 和群聊/);

  const visible = (agent, session) => filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent,
    session,
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  const general = visible(GENERAL, fx.session);
  assert.ok(general.includes('create_bot'));
  assert.ok(general.includes('create_room'));

  const created = await call(fx, 'create_bot', { name: '未限制' });
  const openBot = fx.store.getAgent(created.body.bot.id);
  const canonical = fx.store.getSession(created.body.bot.canonicalSessionId);
  const botTurn = visible(openBot, canonical);
  assert.ok(botTurn.includes('create_bot'));
  assert.ok(botTurn.includes('create_room'));

  const limited = await call(fx, 'bot_update', { bot: created.body.bot.id, allowedTools: ['bot_list'] });
  assert.equal(limited.ok, true);
  const narrowed = visible(fx.store.getAgent(created.body.bot.id), fx.store.getSession(created.body.bot.canonicalSessionId));
  assert.equal(narrowed.includes('create_bot'), false);
  assert.equal(narrowed.includes('create_room'), false);
  fx.store.db.close();
});

test('create_bot stores profile fields and only a model reference [AC:bot-create-named-tools#AC-2]', async (t) => {
  const fx = fixture(t, { skillNames: async () => ['Research'] });
  const secret = 'sk-create-bot-should-not-store';
  const provider = await call(fx, 'lab_model_provider_upsert', {
    name: 'Lab',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'lab-model',
    apiKey: secret
  });
  assert.equal(provider.ok, true);
  const created = await call(fx, 'create_bot', {
    name: '资料员',
    title: '文档助手',
    description: '负责读文档',
    persona: '说话简短',
    allowedTools: ['bot_list'],
    allowedSkills: ['Research'],
    modelOverride: { providerId: provider.body.provider.id, modelId: 'lab-model' },
    faceShape: 'star',
    faceColor: 'blue',
    faceStyle: 'classic',
    avatar: '📚',
    maxTurns: 48
  });
  assert.equal(created.ok, true, JSON.stringify(created.body));
  assert.equal(created.body.bot.name, '资料员');
  assert.equal(created.body.bot.title, '文档助手');
  assert.equal(created.body.bot.description, '负责读文档');
  assert.equal(created.body.bot.persona, '说话简短');
  assert.deepEqual(created.body.bot.allowedTools, ['bot_list']);
  assert.deepEqual(created.body.bot.allowedSkills, ['Research']);
  assert.deepEqual(created.body.bot.modelOverride, { providerId: provider.body.provider.id, modelId: 'lab-model' });
  assert.equal(created.body.bot.faceShape, 'star');
  assert.equal(created.body.bot.faceColor, 'blue');
  assert.equal(created.body.bot.faceStyle, 'classic');
  assert.equal(created.body.bot.avatar, '📚');
  assert.equal(created.body.bot.maxTurns, 48);
  const session = fx.store.getSession(created.body.bot.canonicalSessionId);
  const stored = JSON.stringify(session.metadata) + JSON.stringify(fx.store.getBot(created.body.bot.id)) + JSON.stringify(created.body);
  assert.equal(stored.includes(secret), false);
  assert.equal(Object.keys(session.metadata).some((key) => /apiKey|token|secret|password/i.test(key)), false);
  assert.equal(session.metadata.modelOverride.apiKey, undefined);
  assert.match(fx.store.getAgent(created.body.bot.id).instructions, /说话简短/);
  fx.store.db.close();
});

test('create_room stores title, members, and host [AC:bot-create-named-tools#AC-3]', async (t) => {
  const fx = fixture(t);
  const host = await call(fx, 'create_bot', { name: '主持' });
  const member = await call(fx, 'create_bot', { name: '成员' });
  const room = await call(fx, 'create_room', {
    title: '立项会',
    botIds: [host.body.bot.id, member.body.bot.name],
    hostBotId: member.body.bot.name
  });
  assert.equal(room.ok, true, JSON.stringify(room.body));
  assert.equal(room.body.room.title, '立项会');
  assert.deepEqual(room.body.room.botIds.sort(), [host.body.bot.id, member.body.bot.id].sort());
  assert.equal(room.body.room.hostBotId, member.body.bot.id);
  fx.store.db.close();
});

test('group-chat turns and subagents do not see create_bot or create_room [AC:bot-create-named-tools#AC-4]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: 'Alpha' });
  const other = await call(fx, 'bot_create', { name: 'Beta' });
  const room = await call(fx, 'bot_room_create', { title: '群', botIds: [created.body.bot.id, other.body.bot.id] });
  const canonical = fx.store.getSession(created.body.bot.canonicalSessionId);
  const names = (session) => filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: fx.store.getAgent(created.body.bot.id),
    session,
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  const roomTurn = names({ ...canonical, metadata: { ...canonical.metadata, roomId: room.body.room.id } });
  assert.equal(roomTurn.includes('create_bot'), false);
  assert.equal(roomTurn.includes('create_room'), false);
  const child = filterToolsForSession({
    env: {},
    tools: fx.tools,
    agent: GENERAL,
    session: { ...fx.session, mode: 'subagent' },
    settingsStore: fx.store
  }).tools.map((tool) => tool.name);
  assert.equal(child.includes('create_bot'), false);
  assert.equal(child.includes('create_room'), false);
  fx.store.db.close();
});

test('create_bot refuses secrets and a model that has no lab key [AC:bot-create-named-tools#AC-5]', async (t) => {
  const fx = fixture(t);
  for (const extra of [
    { apiKey: 'sk-should-not-land' },
    { token: 'tok-should-not-land' },
    { secret: 'sec-should-not-land' },
    { password: 'pw-should-not-land' },
    { modelOverride: { providerId: 'p', modelId: 'm', apiKey: 'sk-nested' } }
  ]) {
    const refused = await call(fx, 'create_bot', { name: '不该出现', ...extra });
    assert.equal(refused.ok, false, JSON.stringify(extra));
    assert.match(refused.body.error, /用实验室里已配置的模型/);
    assert.match(refused.body.error, /不要读取/);
    assert.equal(fx.store.getBotByName('不该出现'), undefined);
  }
  const bare = await call(fx, 'lab_model_provider_upsert', {
    name: 'No Key',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'needs-key'
  });
  assert.equal(bare.ok, true);
  const created = await call(fx, 'create_bot', {
    name: '仍可创建',
    modelOverride: { providerId: bare.body.provider.id, modelId: 'needs-key' }
  });
  assert.equal(created.ok, true, JSON.stringify(created.body));
  assert.equal(created.body.bot.modelOverride, null);
  assert.match(created.body.modelNotice, /用实验室里已配置的模型/);
  assert.match(created.body.modelNotice, /不要读取/);
  const session = fx.store.getSession(created.body.bot.canonicalSessionId);
  const stored = JSON.stringify(session.metadata);
  assert.equal(stored.includes('apiKey'), false);
  assert.equal(session.metadata.modelOverride, undefined);
  fx.store.db.close();
});

test('project creation validates roots before persisting and retains the selected primary directory', async (t) => {
  const fx=fixture(t);
  const invalid=await call(fx,'lab_project_create',{name:'bad',roots:[{path:join(fx.dir,'missing')}]});
  assert.equal(invalid.ok,false);
  assert.equal(fx.store.projects().list().length,0);
  const created=await call(fx,'lab_project_create',{name:'valid',roots:[null,{}, {path:fx.dir,alias:'source',primary:true}]});
  assert.equal(created.ok,true,JSON.stringify(created));
  assert.equal(created.body.project.roots.length,1);
  assert.equal(created.body.project.roots[0].alias,'source');
  assert.equal(created.body.project.roots[0].isPrimary,true);
  fx.store.db.close();
});

test('invalid creation configuration leaves no partial Bot, agent, or session [AC:bot-create-named-tools#AC-2]', async (t) => {
 const fx = fixture(t, { skillNames: async () => ['Research'] });
 try {
  const before = { bots: fx.store.countBots({ includeHidden: true }), sessions: fx.store.listSessions().length, agents: fx.store.listAgents().length };
  for (const extra of [{ allowedTools: ['missing_tool'] }, { allowedSkills: ['missing_skill'] }, { maxTurns: 999 }]) {
   const result = await call(fx, 'create_bot', { name: 'Atomic creation', ...extra });
   assert.equal(result.ok, false);
   assert.equal(fx.store.getBotByName('Atomic creation'), undefined);
   assert.deepEqual({ bots: fx.store.countBots({ includeHidden: true }), sessions: fx.store.listSessions().length, agents: fx.store.listAgents().length }, before);
  }
  const result = await call(fx, 'create_bot', { name: 'Atomic creation', allowedSkills: ['Research'], allowedTools: ['bot_list'] });
  assert.equal(result.ok, true, JSON.stringify(result.body));
 } finally { fx.store.db.close(); }
});

test('Bot task chats snapshot trusted permissions and retain identity after restart [AC:bot-task-permission-inheritance#AC-1] [AC:bot-task-permission-inheritance#AC-2] [AC:bot-task-permission-inheritance#AC-3] [AC:bot-task-permission-inheritance#AC-7]', async (t) => {
  const fx = fixture(t);
  const created = await call(fx, 'bot_create', { name: 'Task owner' });
  const bot = fx.store.getBot(created.body.bot.id);
  const original = fx.store.getSession(bot.canonicalSessionId);
  const existing = fx.store.updateSession(fx.session.id, { metadata: { ...fx.session.metadata, permissionMode: 'ask' } });
  const pending = fx.store.createApproval({ sessionId: existing.id, toolName: 'bash', args: { command: 'echo old' }, reason: 'existing request' });
  const tasks = [];
  for (const mode of ['auto', 'bypass', 'ask', 'acceptEdits', 'plan']) {
    const source = fx.store.updateSession(original.id, { metadata: { ...original.metadata, permissionMode: mode, allowedTools: ['read_file', 'lab_session_create'], allowedSkills: ['review'], workspaceBinding: { kind: 'project', projectId: 'project-scope' }, workspaceBindingBound: true } });
    const result = await call(fx, 'lab_session_create', { title: `Task ${mode}` }, source);
    if (mode === 'plan') {
      assert.equal(result.ok, false);
      assert.match(result.body.error, /Plan mode is read-only/);
      continue;
    }
    assert.equal(result.ok, true, JSON.stringify(result.body));
    const child = fx.store.getSession(result.body.session.id);
    assert.equal(child.metadata.permissionMode, mode);
    assert.equal(child.metadata.botId, bot.id);
    assert.equal(child.agentId, bot.agentId);
    assert.notEqual(child.metadata.canonicalBotChat, true);
    assert.deepEqual(child.metadata.allowedTools, source.metadata.allowedTools);
    assert.deepEqual(child.metadata.allowedSkills, ['review']);
    assert.deepEqual(child.metadata.workspaceBinding, source.metadata.workspaceBinding);
    assert.equal(child.metadata.workspaceBindingBound, true);
    tasks.push(child);
    const nested = await call(fx, 'lab_session_create', {}, child);
    assert.equal(nested.ok, true);
    assert.equal(nested.body.session.permissionMode, mode);
    assert.equal(nested.body.session.botId, bot.id);
  }
  fx.store.db.close();
  const reopened = new SqliteStateStore(join(fx.dir, 'state.db'));
  t.after(() => { try { reopened.db.close(); } catch { /* already closed */ } });
  try {
    for (const task of tasks) {
      assert.deepEqual(reopened.getSession(task.id).metadata, task.metadata);
    }
    assert.deepEqual(reopened.getSession(existing.id), existing);
    assert.deepEqual(reopened.listApprovals({ status: 'pending' }), [pending]);
  } finally { reopened.db.close(); }
});

test('task creation ignores forged permission and Bot fields and refuses cross-Bot agent impersonation [AC:bot-task-permission-inheritance#AC-6]', async (t) => {
  const fx = fixture(t);
  try {
    const a = await call(fx, 'bot_create', { name: 'Source' });
    const b = await call(fx, 'bot_create', { name: 'Target' });
    const bot = fx.store.getBot(a.body.bot.id);
    const original = fx.store.getSession(bot.canonicalSessionId);
    const source = fx.store.updateSession(original.id, { metadata: { ...original.metadata, permissionMode: 'ask' } });
    const forged = await call(fx, 'lab_session_create', { permissionMode: 'bypass', botId: b.body.bot.id, metadata: { permissionMode: 'bypass', botId: b.body.bot.id } }, source);
    assert.equal(forged.ok, true);
    assert.equal(forged.body.session.permissionMode, 'ask');
    assert.equal(forged.body.session.botId, bot.id);
    const crossed = await call(fx, 'lab_session_create', { agentId: b.body.bot.id }, source);
    assert.equal(crossed.ok, false);
    assert.match(crossed.body.error, /bot_delegate/);
    const ordinary = await call(fx, 'lab_session_create', { agentId: b.body.bot.id });
    assert.equal(ordinary.ok, false);
  } finally { fx.store.db.close(); }
});

test('coach tools persist authorized contracts but reject plan mode and foreign callers [AC:bot-coaching-loop#AC-6]',async(t) =>{
 const fx=fixture(t);fx.session={...fx.session,metadata:{...fx.session.metadata,userId:'alice'}};try{const made=await call(fx,'bot_create',{name:'Coach target'});const id=made.body.bot.id;const read=await call(fx,'bot_coaching_get',{bot:id});assert.equal(read.body.coaching.revision,0);const input={bot:id,revision:0,profile:{host:'Ubuntu2'},lessons:[]};assert.equal((await call(fx,'bot_coaching_save',input,{...fx.session,metadata:{...fx.session.metadata,permissionMode:'plan'}})).ok,false);assert.equal((await call(fx,'bot_coaching_save',input)).ok,true);assert.equal((await call(fx,'bot_coaching_save',input)).ok,false);const saved=await call(fx,'bot_coaching_get',{bot:id});assert.equal(saved.body.coaching.profile.host,'Ubuntu2');assert.equal((await call(fx,'bot_coaching_get',{bot:id},{...fx.session,metadata:{userId:'foreign'}})).ok,false);}finally{fx.store.db.close();}
});
