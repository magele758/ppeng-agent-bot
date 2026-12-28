// One owner per Node test file. The local test:unit command remains the source of scope.
import {globSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {splitNodeTestCommand} from './flaky-retry-lib.mjs';
export const ROOT=fileURLToPath(new URL('../../',import.meta.url));
export const FORMAL_REGRESSION_TESTS=[
  'packages/core/test/formal-invariants.test.js',
  'packages/core/test/mock-llm-e2e.test.js',
  'packages/core/test/goal-state-machine.test.js',
  'packages/core/test/session-surface.test.js'
];
export const MUTATION_LANE_TESTS=[
  'scripts/test/mutation-schemata.test.mjs'
];
export const SMOKE_LANE_TESTS=[
  'scripts/test/pnpm-dev-start.test.mjs'
];
function importsFormal(file,source){
  if(!source.includes('/formal/'))return false;
  let found=false;
  const parsed=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
  function visit(node){
    const spec=ts.isImportDeclaration(node)?node.moduleSpecifier:
      ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword?node.arguments[0]:undefined;
    if(spec&&ts.isStringLiteral(spec)&&spec.text.includes('/formal/'))found=true;
    ts.forEachChild(node,visit);
  }
  visit(parsed);
  return found;
}
export function partitionTests(files,read=f=>readFileSync(resolve(ROOT,f),'utf8')){
  if(new Set(files).size!==files.length)throw new Error('Duplicate test ownership');
  const plan={unit:[],formal:[],mutation:[],smoke:[]};
  for(const file of [...files].sort()){
    if(MUTATION_LANE_TESTS.includes(file)){plan.mutation.push(file);continue;}
    if(SMOKE_LANE_TESTS.includes(file)){plan.smoke.push(file);continue;}
    // Imports, not arbitrary mentions in workflow-policy test strings. New direct
    // verifier clients are moved automatically, rather than falling off an allowlist.
    const formal=FORMAL_REGRESSION_TESTS.includes(file)||importsFormal(file,read(file));
    plan[formal?'formal':'unit'].push(file);
  }
  return plan;
}
/** Lane resolver adds 120s (unit) or 600s (formal) only when no timeout is present. */
export function laneResolverFlags(flags){
  return flags.filter(flag=>flag!=='--test-timeout'&&!flag.startsWith('--test-timeout='));
}
/** Same two globs as packages/agent-loop/vitest.config.ts include, repo-relative and de-duplicated. */
export function discoverSdkTests(root){
  const files=new Set();
  for(const pattern of ['packages/agent-loop/src/**/*.test.ts','packages/agent-loop/test/**/*.test.ts']){
    for(const match of globSync(pattern,{cwd:root}))files.add(match);
  }
  return [...files].sort();
}
function requireLaneScope(lane,expected,actual){
  for(const file of expected)if(!actual.includes(file))throw new Error(`Missing ${lane} scope: ${file}`);
}
export function discoverTests({root=ROOT,command}={}){
  const script=command??JSON.parse(readFileSync(resolve(root,'package.json'),'utf8')).scripts['test:unit'];
  const {flags,patterns}=splitNodeTestCommand(script);
  const files=[];
  for(const raw of patterns){
    const pattern=raw.replace(/^(['"])(.*)\1$/,'$2');
    if(!/^[\w./*?-]+$/.test(pattern))throw new Error('Unsupported test pattern');
    const matches=globSync(pattern,{cwd:root});
    if(!matches.length)throw new Error(`Empty test scope: ${pattern}`);
    files.push(...matches);
  }
  const plan=partitionTests(files,f=>readFileSync(resolve(root,f),'utf8'));
  requireLaneScope('formal',FORMAL_REGRESSION_TESTS,plan.formal);
  requireLaneScope('mutation',MUTATION_LANE_TESTS,plan.mutation);
  requireLaneScope('smoke',SMOKE_LANE_TESTS,plan.smoke);
  return {...plan,flags:laneResolverFlags(flags),sdk:discoverSdkTests(root)};
}
