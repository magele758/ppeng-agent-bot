import { readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { expect, it } from 'vitest';

const here = import.meta.dirname;

function resolveRelative(fromFile: string, spec: string): string {
  const rel = spec.endsWith('.js') ? `${spec.slice(0, -3)}.ts` : spec.endsWith('.ts') ? spec : `${spec}.ts`;
  return join(dirname(fromFile), rel);
}

function staticEdges(src: string): Array<{ spec: string; follow: boolean }> {
  const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const edges: Array<{ spec: string; follow: boolean }> = [];
  const fromRe = /(^|[\n;])(\s*(?:import|export)\s+[\s\S]*?\sfrom\s+['"][^'"]+['"])/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(cleaned))) {
    const statement = match[2] ?? '';
    const spec = statement.match(/from\s+['"]([^'"]+)['"]/)?.[1];
    if (!spec) continue;
    edges.push({ spec, follow: !/^\s*(?:import|export)\s+type\b/.test(statement) });
  }
  const sideRe = /(^|[\n;])\s*import\s+['"]([^'"]+)['"]/g;
  while ((match = sideRe.exec(cleaned))) edges.push({ spec: match[2]!, follow: true });
  return edges;
}

function collectStaticImports(entryFile: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entryFile) || entryFile.split(sep).includes('node_modules')) return seen;
  seen.add(entryFile);
  const src = readFileSync(entryFile, 'utf8');
  for (const edge of staticEdges(src)) {
    if (!edge.spec.startsWith('.')) {
      seen.add(edge.spec);
      continue;
    }
    if (!edge.follow) continue;
    const resolved = resolveRelative(entryFile, edge.spec);
    if (resolved.split(sep).includes('node_modules')) continue;
    collectStaticImports(resolved, seen);
  }
  return seen;
}

function nodeSpecifiers(graph: Set<string>): string[] {
  return [...graph].filter((item) => item.startsWith('node:'));
}

it('keeps the gemini adapter static graph off node builtins [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', () => {
  expect(nodeSpecifiers(collectStaticImports(join(here, 'gemini-adapter.ts')))).toEqual([]);
});

it('keeps mini off node builtins and the gemini adapter [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', () => {
  const graph = collectStaticImports(join(here, '../mini.ts'));
  expect(nodeSpecifiers(graph)).toEqual([]);
  expect([...graph].join('\n')).not.toContain('gemini-adapter.ts');
});

it('keeps media budgeting sources free of node imports [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', () => {
  for (const file of ['media-content.ts', 'token-estimate.ts', '../turn/media-budget.ts']) {
    const src = readFileSync(join(here, file), 'utf8');
    expect(src.includes("from 'node:") || src.includes('from "node:')).toBe(false);
  }
});
