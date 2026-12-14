import { describe, expect, it } from 'vitest';
import {
  checkShellPolicy,
  countCodeSearchRuns,
  countDirectoryBrowseRuns,
  countSimilarSearchRuns,
  isCodeSearchCommand,
  isDirectoryBrowseCommand,
  isGuiLaunchCommand,
  isUnboundedFsWalk,
  searchKeywords,
  searchesAreSimilar,
  shellHistoryFromFold,
  shellPolicyBlock,
  toolCallSignature,
  type HistoryEntry,
} from './shell-policy.js';

const bash = (command: string, ok = true): HistoryEntry => ({ name: 'bash', args: { command }, ok });

describe('shell-policy static checks', () => {
  it('blocks GUI launchers but not ordinary open-ended commands', () => {
    expect(isGuiLaunchCommand('open ~/Downloads')).toBe(true);
    expect(isGuiLaunchCommand('open -a Safari')).toBe(true);
    expect(isGuiLaunchCommand('xdg-open report.pdf')).toBe(true);
    expect(isGuiLaunchCommand('git open-pr')).toBe(false);
    expect(isGuiLaunchCommand('echo open')).toBe(false);
    expect(shellPolicyBlock('open /Applications').blocked).toBe(true);
  });

  it('flags unbounded filesystem walks only on system-wide roots without a depth cap', () => {
    expect(isUnboundedFsWalk('find / -name "*.log"')).toBe(false);
    expect(isUnboundedFsWalk('find /usr -name "*.so"')).toBe(true);
    expect(isUnboundedFsWalk('find /usr -maxdepth 2 -name "*.so"')).toBe(false);
    expect(isUnboundedFsWalk('du -sh ~/')).toBe(true);
    expect(isUnboundedFsWalk('du --max-depth=1 ~/')).toBe(false);
    expect(isUnboundedFsWalk('ls src')).toBe(false);
    expect(shellPolicyBlock('find /home -type f').reason).toMatch(/maxdepth/);
  });

  it('classifies browse vs search commands', () => {
    expect(isDirectoryBrowseCommand('ls -la src')).toBe(true);
    expect(isDirectoryBrowseCommand('tree -L 2')).toBe(true);
    expect(isDirectoryBrowseCommand('cat README.md')).toBe(false);
    expect(isCodeSearchCommand('rg foo src')).toBe(true);
    expect(isCodeSearchCommand('git grep TODO')).toBe(true);
    expect(isCodeSearchCommand('pnpm run build')).toBe(false);
  });
});

describe('shell-policy history gating', () => {
  it('lets a fresh command through', () => {
    expect(checkShellPolicy('rg createId src', [])).toEqual({ blocked: false });
  });

  it('blocks a directory browse loop after dirBrowseLimit', () => {
    const history = Array.from({ length: 8 }, (_, i) => bash(`ls src/dir${i}`));
    const decision = checkShellPolicy('ls src/another', history);
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toMatch(/Directory browse limit/);
    expect(checkShellPolicy('ls src/another', history.slice(0, 7)).blocked).toBe(false);
  });

  it('blocks repeated similar searches before the global search cap', () => {
    const history = [bash('rg "foldSurface" src'), bash('grep foldSurface -r src')];
    expect(countSimilarSearchRuns(history, 'rg foldSurface packages')).toBe(2);
    const decision = checkShellPolicy('rg foldSurface packages', history);
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toMatch(/Similar search repeated/);
    // A genuinely different query is still allowed under the cap.
    expect(checkShellPolicy('rg RiskEngine packages', history).blocked).toBe(false);
  });

  it('blocks once the total search budget is exhausted regardless of similarity', () => {
    const history = [bash('rg a'), bash('rg b'), bash('rg c'), bash('rg d')];
    const decision = checkShellPolicy('rg zzz', history);
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toMatch(/Code search limit/);
  });

  it('skips browse and search caps when history limits are off, and still blocks GUI and unbounded walks [AC:loop-guard-model-switch#AC-2] [AC:loop-guard-model-switch#AC-4]', () => {
    const browse = Array.from({ length: 8 }, (_, i) => bash(`ls src/dir${i}`));
    expect(checkShellPolicy('ls src/another', browse, undefined, { historyLimits: false })).toEqual({
      blocked: false,
    });
    const searches = [bash('rg a'), bash('rg b'), bash('rg c'), bash('rg d')];
    expect(checkShellPolicy('rg zzz', searches, undefined, { historyLimits: false }).blocked).toBe(false);
    expect(checkShellPolicy('open /Applications', browse, undefined, { historyLimits: false }).reason).toMatch(
      /GUI launch/
    );
    expect(checkShellPolicy('find /usr -name "*.so"', [], undefined, { historyLimits: false }).reason).toMatch(
      /maxdepth/
    );
  });

  it('does not treat ssh payloads as local browsing [AC:bypass-remote-shell#AC-3]', () => {
    const heredoc = "ssh -o BatchMode=yes Win4090 \"wsl -d Ubuntu -e bash --norc --noprofile\" <<'EOF'\nfind /home/user -type d\nEOF";
    const quoted = 'ssh -o BatchMode=yes Win4090 "find /home/user -iname agent"';
    const history = Array.from({ length: 12 }, () => bash(heredoc));
    expect(isUnboundedFsWalk(heredoc)).toBe(false);
    expect(isDirectoryBrowseCommand(heredoc)).toBe(false);
    expect(isUnboundedFsWalk(quoted)).toBe(false);
    expect(checkShellPolicy(heredoc, history)).toEqual({ blocked: false });
    expect(checkShellPolicy(quoted, history)).toEqual({ blocked: false });
    expect(checkShellPolicy("ssh host 'ls /usr && du ~/'", history).blocked).toBe(false);
  });

  it('still blocks local directory browsing and unbounded walks [AC:bypass-remote-shell#AC-4]', () => {
    const history = Array.from({ length: 8 }, (_, i) => bash(`ls src/dir${i}`));
    const decision = checkShellPolicy('ls src/another', history);
    expect(decision.blocked).toBe(true);
    expect(decision.reason).toMatch(/Directory browse limit/);
    expect(isUnboundedFsWalk('find /home -type d')).toBe(true);
    expect(shellPolicyBlock('find /usr -type f').reason).toMatch(/maxdepth/);
    expect(isUnboundedFsWalk("find /home -type d && ssh host 'echo ok'")).toBe(true);
    expect(checkShellPolicy('ls src/ok', history.slice(0, 7)).blocked).toBe(false);
  });

  it('respects a custom config', () => {
    const history = [bash('ls a'), bash('ls b')];
    expect(checkShellPolicy('ls c', history, {
      repeatToolLimit: 2,
      dirBrowseLimit: 2,
      blockedShellStreak: 3,
      searchShellLimit: 4,
      archiveSearchStreak: 2,
      similarSearchLimit: 2,
    }).blocked).toBe(true);
  });

  it('failed or unpaired browse and search history does not trip dirBrowseLimit or searchShellLimit [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const failedBrowse = Array.from({ length: 8 }, (_, i) => bash(`ls src/dir${i}`, false));
    expect(countDirectoryBrowseRuns(failedBrowse)).toBe(0);
    expect(checkShellPolicy('ls src/another', failedBrowse).blocked).toBe(false);

    const unpairedBrowse = shellHistoryFromFold(
      Array.from({ length: 8 }, (_, i) => ({
        parts: [{ type: 'tool_call', name: 'bash', toolCallId: `b${i}`, input: { command: `ls src/dir${i}` } }],
      }))
    );
    expect(unpairedBrowse.every((h) => h.ok === false)).toBe(true);
    expect(countDirectoryBrowseRuns(unpairedBrowse)).toBe(0);
    expect(checkShellPolicy('ls src/another', unpairedBrowse).blocked).toBe(false);

    const failedSearch = [bash('rg a', false), bash('rg b', false), bash('rg c', false), bash('rg d', false)];
    expect(countCodeSearchRuns(failedSearch)).toBe(0);
    expect(countSimilarSearchRuns(failedSearch, 'rg a')).toBe(0);
    expect(checkShellPolicy('rg zzz', failedSearch).blocked).toBe(false);

    const unpairedSearch = shellHistoryFromFold(
      ['rg a', 'rg b', 'rg c', 'rg d'].map((command, i) => ({
        parts: [{ type: 'tool_call', name: 'bash', toolCallId: `s${i}`, input: { command } }],
      }))
    );
    expect(countCodeSearchRuns(unpairedSearch)).toBe(0);
    expect(checkShellPolicy('rg zzz', unpairedSearch).blocked).toBe(false);
  });
});

describe('shell-policy helpers', () => {
  it('searchesAreSimilar matches by quoted or bare keyword containment', () => {
    expect(searchesAreSimilar('rg "foo"', 'grep foobar src')).toBe(true);
    expect(searchesAreSimilar('rg foo', 'rg bar')).toBe(false);
    expect(searchesAreSimilar('ls', 'rg foo')).toBe(false);
  });

  it('searchKeywords skips CLI flags so rg -n alpha and rg -n beta stay distinct [AC:semantic-tool-repeat-guard#AC-5]', () => {
    expect(searchKeywords('rg -n alpha src')).toEqual(['alpha']);
    expect(searchKeywords('rg -n beta test')).toEqual(['beta']);
    expect(searchesAreSimilar('rg -n alpha src', 'rg -n beta test')).toBe(false);
    expect(searchKeywords('rg -n "alpha beta" src')).toEqual(['alpha beta']);
    expect(searchKeywords('rg --glob "*.ts" alpha src')).toEqual(['alpha']);
    expect(searchKeywords('rg -g "*.js" beta test')).toEqual(['beta']);
    expect(searchKeywords('rg -C 3 gamma src')).toEqual(['gamma']);
    expect(searchKeywords('rg -- -n src')).toEqual(['-n']);
    expect(searchKeywords('rg --glob=*.ts delta src')).toEqual(['delta']);
    expect(searchKeywords('rg -rn -i -E -F -w -l --line-number --ignore-case -t ts -A 1 -B 2 epsilon src')).toEqual([
      'epsilon',
    ]);
    expect(searchesAreSimilar('rg --glob "*.ts" alpha src', 'rg -g "*.js" beta test')).toBe(false);
    expect(searchesAreSimilar('rg -C 3 gamma src', 'rg -- delta')).toBe(false);
  });

  it('searchKeywords skips rg value flags so distinct --type searches are not similar repeats', () => {
    expect(searchKeywords('rg --type ts alpha src')).toEqual(['alpha']);
    expect(searchKeywords('rg --type-not json beta')).toEqual(['beta']);
    expect(searchKeywords("rg --iglob '*.ts' gamma")).toEqual(['gamma']);
    expect(searchKeywords('rg --max-depth 3 delta')).toEqual(['delta']);
    expect(searchKeywords('rg --context 2 eps')).toEqual(['eps']);
    expect(searchKeywords('rg --after-context 2 zeta')).toEqual(['zeta']);
    expect(searchKeywords('rg --before-context 2 eta')).toEqual(['eta']);
    expect(searchKeywords('rg --max-count 5 theta')).toEqual(['theta']);
    expect(searchKeywords('rg --color never iota')).toEqual(['iota']);
    expect(searchKeywords('rg --encoding utf-8 kappa')).toEqual(['kappa']);
    expect(searchKeywords('rg -T py lambda')).toEqual(['lambda']);
    expect(searchKeywords('rg -m 5 mu')).toEqual(['mu']);

    const first = 'rg --type ts pat1 src';
    const second = 'rg --type ts pat2 src';
    const third = 'rg --type ts pat3 src';
    expect(searchKeywords(first)).toEqual(['pat1']);
    expect(searchKeywords(second)).toEqual(['pat2']);
    expect(searchKeywords(third)).toEqual(['pat3']);
    expect(searchesAreSimilar(first, second)).toBe(false);
    expect(searchesAreSimilar(first, third)).toBe(false);
    expect(searchesAreSimilar(second, third)).toBe(false);

    const history = [bash(first), bash(second)];
    expect(checkShellPolicy(third, history)).toEqual({ blocked: false });

    expect(searchKeywords('rg -e PATTERN src')).toEqual(['pattern']);
    expect(searchKeywords('rg --regexp PATTERN src')).toEqual(['pattern']);
    expect(searchKeywords('grep -e PATTERN src')).toEqual(['pattern']);
  });

  it('toolCallSignature is key-order independent', () => {
    expect(toolCallSignature('bash', { b: 1, a: 2 })).toBe(toolCallSignature('bash', { a: 2, b: 1 }));
    expect(toolCallSignature('bash', { a: 1 })).not.toBe(toolCallSignature('exec', { a: 1 }));
  });

  it('toolCallSignature is nested key-order independent and cyclic objects do not throw [AC:semantic-tool-repeat-guard#AC-5]', () => {
    expect(toolCallSignature('bash', { a: { z: 1, y: 2 }, b: 1 })).toBe(
      toolCallSignature('bash', { b: 1, a: { y: 2, z: 1 } })
    );
    const cyclic: Record<string, unknown> = { command: 'ls' };
    cyclic.self = cyclic;
    expect(() => toolCallSignature('bash', cyclic)).not.toThrow();
    expect(toolCallSignature('bash', cyclic)).toContain('bash:');
    const withBigInt = { n: 1n } as unknown as Record<string, unknown>;
    expect(() => toolCallSignature('bash', withBigInt)).not.toThrow();
  });

  it('shellHistoryFromFold only picks bash/exec tool_call parts [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const history = shellHistoryFromFold([
      { parts: [{ type: 'text' }] },
      { parts: [{ type: 'tool_call', name: 'bash', input: { command: 'ls' } }] },
      { parts: [{ type: 'tool_call', name: 'read_file', input: { path: 'x' } }] },
      { parts: [{ type: 'tool_call', name: 'exec', input: { command: 'rg x' } }] },
    ]);
    expect(history.map((h) => h.args.command)).toEqual(['ls', 'rg x']);
    expect(history.every((h) => h.ok === false)).toBe(true);
  });

  it('shellHistoryFromFold pairs results, skips excluded ids, and marks unpaired or failed calls ok false [AC:semantic-tool-repeat-guard#AC-5]', () => {
    const history = shellHistoryFromFold(
      [
        { parts: [{ type: 'tool_call', name: 'bash', toolCallId: 'ok-1', input: { command: 'ls src' } }] },
        { parts: [{ type: 'tool_result', toolCallId: 'ok-1', ok: true }] },
        { parts: [{ type: 'tool_call', name: 'bash', toolCallId: 'fail-1', input: { command: 'rg x' } }] },
        { parts: [{ type: 'tool_result', toolCallId: 'fail-1', ok: false }] },
        { parts: [{ type: 'tool_call', name: 'exec', toolCallId: 'blocked-1', input: { command: 'ls /tmp' } }] },
        { parts: [{ type: 'tool_result', toolCallId: 'blocked-1', ok: false }] },
        { parts: [{ type: 'tool_call', name: 'bash', toolCallId: 'pending-1', input: { command: 'pwd' } }] },
        { parts: [{ type: 'tool_call', name: 'bash', toolCallId: 'wave-1', input: { command: 'ls now' } }] },
      ],
      new Set(['wave-1'])
    );
    expect(history.map((h) => h.args.command)).toEqual(['ls src', 'rg x', 'ls /tmp', 'pwd']);
    expect(history.map((h) => h.ok)).toEqual([true, false, false, false]);
  });
});
