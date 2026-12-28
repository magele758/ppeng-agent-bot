/** Run the full browser inventory with a fresh daemon/database for each spec file. */
import { readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runWithCleanup } from './e2e-lifecycle.mjs';
import { sanitizeScriptEnv } from './spawn-utils.mjs';

// One inventory for Playwright discovery and per-file isolation. New specs default to real.
const mockedNames = [
  'bot-tasks-ui', 'bot-skills-daydream-ui', 'bot-goals-ui', 'bot-sidebar-groups',
  'bot-notices-auth', 'bot-draft-and-chat-ux', 'group-room-settings-ui',
  'skill-cards-ui', 'transcript-cards-ui', 'readability-typography',
  'chat-stream-ui', 'chat-inline-history', 'chat-approval-inline'
];
export const mockedSpecs = new RegExp(String.raw`(?:^|[/\\])(?:${mockedNames.join('|')})\.spec\.ts$`);

// Playwright accepts repeated --project=name and variadic --project name ... .
export function selectedProject(args) {
  const names = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--project=')) names.add(args[i].slice('--project='.length).toLowerCase());
    if (args[i] === '--project') {
      while (args[i + 1] && !args[i + 1].startsWith('-')) names.add(args[++i].toLowerCase());
    }
  }
  if (names.size !== 1) return undefined;
  const [name] = names;
  return name;
}

export function selectFileShard(files, shard) {
 if (!shard) return files;
 const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
 if (!match || Number(match[1]) > Number(match[2])) throw new Error('Invalid file shard; expected index/count');
 return files.filter((_, index) => index % Number(match[2]) === Number(match[1]) - 1);
}

export async function runIsolatedFiles(inventory, { args = [], env = {}, run, shard }) {
 // Filter before sharding: never start a fresh Lab for a file excluded by --project.
 const project = selectedProject(args);
 const matching = project === 'mocked' || project === 'real'
   ? inventory.filter(file => mockedSpecs.test(file) === (project === 'mocked'))
   : inventory;
 const files = selectFileShard(matching, shard);
 if(!files.length)throw new Error('Cannot validate an empty browser suite');
 if(env.PLAYWRIGHT_BASE_URL)throw new Error('File isolation requires runner-owned temporary services');
 const results=[];
 for(const [index,file] of files.entries()) {
  const id=String(index+1).padStart(3,'0')+'-'+basename(file,'.spec.ts');
  const childEnv={...env};
  if(env.PLAYWRIGHT_JUNIT_OUTPUT_FILE)childEnv.PLAYWRIGHT_JUNIT_OUTPUT_FILE=join(dirname(env.PLAYWRIGHT_JUNIT_OUTPUT_FILE),id+'.xml');
  const code=await run([file,...args,'--output',join('test-results','playwright',id)],childEnv);
  results.push({file,code});
 }
 return {passed:results.every(result=>result.code===0),results};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
 const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
 const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2);
 const shardAt=args.indexOf('--file-shard');
 const shard=shardAt<0?undefined:args.splice(shardAt,2)[1];
 if(shardAt>=0&&!shard)throw new Error('Missing file shard');
 const inventory=readdirSync(join(root,'e2e'),{recursive:true}).filter(file=>file.endsWith('.spec.ts')).sort().map(file=>join('e2e',file));
 process.exitCode=await runWithCleanup(async registry=>{
  const result=await runIsolatedFiles(inventory,{args,shard,env:sanitizeScriptEnv(),run:async(args,env)=>{
   console.log('[e2e isolated file] '+args[0]);
   return registry.spawnTask(process.execPath,['scripts/e2e-run.mjs',...args],{cwd:root,env});
  }});
  mkdirSync(join(root,'test-results'),{recursive:true});
  writeFileSync(join(root,'test-results','e2e-suite.json'),JSON.stringify(result,null,2)+'\n');
  return result.passed?0:1;
 });
}
