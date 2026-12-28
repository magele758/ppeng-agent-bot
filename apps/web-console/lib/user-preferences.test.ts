import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePreferences, isUserPreferenceKey } from './user-preference-schema.ts';
test('patch and explicit resets survive migration [AC:user-preference-sync#AC-1] [AC:user-preference-sync#AC-2]', () => {
 const old = {'theme':'dark','lab.locale':'zh'};
 const saved = mergePreferences(old,{'theme':null},false);
 assert.deepEqual(mergePreferences(saved,{'theme':'light','lab.fontSize':'18'},true),{'theme':null,'lab.locale':'zh','lab.fontSize':'18'});
});
test('only durable user preferences migrate [AC:user-preference-sync#AC-3]', () => {
 for(const key of ['theme','lab.locale','lab.skin','lab.fontSize','lab.settings.advanced','agentLab.sendAckSound','lab.sessionBrief','lab.botFirstTaskSent','lab.skillCaptureDismissed.session']) assert.equal(isUserPreferenceKey(key),true,key);
 for(const key of ['token','lab.selectedBot','lab.botFirstTaskDraft','lab.sessionBriefOpen','lab.railCollapsed']) assert.equal(isUserPreferenceKey(key),false,key);
});
import { readFileSync } from 'node:fs';
import { preferenceStorage, pendingPreferences, acknowledgePreferences, preferenceReadRevision, receivePreferenceSnapshot, scopedLegacyPreferences } from './user-preference-storage.ts';
import { createPreferenceSync } from './user-preference-sync.ts';
test('client and server allowlists stay identical',()=>{
 assert.equal(readFileSync(new URL('./user-preference-schema.ts',import.meta.url),'utf8'),readFileSync(new URL('../../daemon/src/user-preferences.ts',import.meta.url),'utf8'));
});
test('failed writes retry and late replies preserve newer edits [AC:user-preference-sync#AC-3]',async()=>{
 const previous=globalThis.window;
 const data=new Map<string,string>();
 const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);},removeItem:(k:string)=>{data.delete(k);},key:(i:number)=>[...data.keys()][i]??null,get length(){return data.size;}};
 Object.defineProperty(globalThis,'window',{configurable:true,value:{localStorage:storage}});
 try {
  preferenceStorage.setItem('theme','dark');
  const sent=pendingPreferences();
  const sync=createPreferenceSync(async()=>{throw new Error('offline');});
  await assert.rejects(sync.save(sent));
  assert.equal(pendingPreferences().theme,'dark');
  preferenceStorage.removeItem('theme');
  acknowledgePreferences(sent);
  assert.equal(pendingPreferences().theme,null);
  scopedLegacyPreferences(storage as Storage,'user-a');
  const readRevision = preferenceReadRevision();
  preferenceStorage.setItem('lab.fontSize','18');
  acknowledgePreferences({'lab.fontSize':'18'});
  preferenceStorage.setItem('lab.locale','zh');
  assert.deepEqual(scopedLegacyPreferences(storage as Storage,'user-b'),{});
  assert.equal(storage.getItem('lab.locale'),null);
  assert.equal(storage.getItem('lab.fontSize'),null);
  receivePreferenceSnapshot({'lab.fontSize':'13'},{},readRevision);
  assert.equal(storage.getItem('lab.fontSize'),'13');
  assert.deepEqual(pendingPreferences(),{});
 } finally {Object.defineProperty(globalThis,'window',{configurable:true,value:previous});}
});

test('a delayed poll write cannot overwrite a newer direct save [AC:user-preference-sync#AC-1]', async () => {
  const pollStarted = Promise.withResolvers<void>();
  const releasePoll = Promise.withResolvers<void>();
  let persisted = '14';
  const request = async (_path: string, init?: RequestInit) => {
    const { values } = JSON.parse(String(init?.body)) as { values: Record<string, string> };
    const fontSize = values['lab.fontSize'];
    if (fontSize === '16') {
      pollStarted.resolve();
      await releasePoll.promise;
    }
    persisted = fontSize;
    return { values: { 'lab.fontSize': persisted } };
  };

  const pollSave = createPreferenceSync(request).save({ 'lab.fontSize': '16' });
  await pollStarted.promise;
  const directSave = createPreferenceSync(request).save({ 'lab.fontSize': '18' });
  await Promise.resolve();
  releasePoll.resolve();

  assert.deepEqual(await Promise.all([pollSave, directSave]), [{ 'lab.fontSize': '16' }, { 'lab.fontSize': '18' }]);
  assert.equal(persisted, '18');
});

test('a failed preference write rejects its caller and leaves the next save runnable', async () => {
  let calls = 0;
  const request = async () => {
    calls += 1;
    if (calls === 1) throw new Error('offline');
    return { values: { 'lab.fontSize': '18' } };
  };

  const failed = createPreferenceSync(request).save({ 'lab.fontSize': '16' });
  const next = createPreferenceSync(request).save({ 'lab.fontSize': '18' });
  await assert.rejects(failed, /offline/);
  assert.deepEqual(await next, { 'lab.fontSize': '18' });
  assert.equal(calls, 2);
});
