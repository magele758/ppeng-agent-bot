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
export function partitionTests(files,read=f=>readFileSync(resolve(ROOT,f),'utf8')){
  if(new Set(files).size!==files.length)throw new Error('Duplicate test ownership');
  const plan={unit:[],formal:[]};
  for(const file of [...files].sort()){
    // Imports, not arbitrary mentions in workflow-policy test strings. New direct
    // verifier clients are moved automatically, rather than falling off an allowlist.
    let formal=FORMAL_REGRESSION_TESTS.includes(file);
    if(!formal){
      const source=read(file);
      if(source.includes('/formal/')){
        const parsed=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true);
        function visit(node){
          const spec=ts.isImportDeclaration(node)?node.moduleSpecifier:
            ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword?node.arguments[0]:undefined;
          if(spec&&ts.isStringLiteral(spec)&&spec.text.includes('/formal/'))formal=true;
          ts.forEachChild(node,visit);
        }
        visit(parsed);
      }
    }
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
  for(const file of FORMAL_REGRESSION_TESTS)if(!plan.formal.includes(file))throw new Error(`Missing formal scope: ${file}`);
  return {...plan,flags:laneResolverFlags(flags),sdk:discoverSdkTests(root)};
}
