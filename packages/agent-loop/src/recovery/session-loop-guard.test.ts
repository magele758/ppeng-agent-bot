import { describe, it, expect } from 'vitest';
import { SessionLoopGuard } from './session-loop-guard.js';
import { formatToolArchivePreview } from '../tools/tool-result-guardian.js';
import type { MessagePart } from '../types.js';

describe('recovery/session-loop-guard', () => {
  const textPart = (text: string): MessagePart => ({ type: 'text', text });

  describe('checkAssistantRepetition', () => {
    it('returns abort:false for first response', () => {
      const guard = new SessionLoopGuard({});
      const result = guard.checkAssistantRepetition([textPart('First response')]);
      expect(result.abort).toBe(false);
    });

    it('returns abort:false for varied responses', () => {
      const guard = new SessionLoopGuard({});
      guard.checkAssistantRepetition([textPart('response one')]);
      guard.checkAssistantRepetition([textPart('response two')]);
      guard.checkAssistantRepetition([textPart('response three')]);
      guard.checkAssistantRepetition([textPart('response four')]);
      const result = guard.checkAssistantRepetition([textPart('response five')]);
      expect(result.abort).toBe(false);
    });

    it('detects near-identical assistant messages past the window', () => {
      // default repeatRatio fires at >= threshold identical fingerprints in last N turns
      // use 8 identical in a row to force it
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_REPEAT_WINDOW: '8' });
      const sameParts = [textPart('I will now proceed to read the file and analyze it carefully.')];
      for (let i = 0; i < 8; i++) {
        guard.checkAssistantRepetition(sameParts);
      }
      const result = guard.checkAssistantRepetition(sameParts);
      expect(result.abort).toBe(true);
      if (result.abort) {
        expect(result.reason).toBeTruthy();
      }
    });
  });

  describe('afterToolRound', () => {
    it('returns abort:false for single successful tool call', () => {
      const guard = new SessionLoopGuard({});
      const result = guard.afterToolRound(
        [{ name: 'read', input: { path: 'file.ts' } }],
        [{ name: 'read', ok: true }]
      );
      expect(result.abort).toBe(false);
    });

    it('returns abort:false for varied tool calls', () => {
      const guard = new SessionLoopGuard({});
      guard.afterToolRound([{ name: 'read', input: { path: 'a.ts' } }], [{ name: 'read', ok: true }]);
      guard.afterToolRound([{ name: 'read', input: { path: 'b.ts' } }], [{ name: 'read', ok: true }]);
      const result = guard.afterToolRound(
        [{ name: 'read', input: { path: 'c.ts' } }],
        [{ name: 'read', ok: true }]
      );
      expect(result.abort).toBe(false);
    });

    it('detects tool fail streak for same tool', () => {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3' });
      const call = [{ name: 'bash', input: { cmd: 'ls' } }];
      const fail = [{ name: 'bash', ok: false }];
      guard.afterToolRound(call, fail);
      guard.afterToolRound(call, fail);
      const result = guard.afterToolRound(call, fail);
      expect(result.abort).toBe(true);
    });

    it('does not fuse different arguments of the same tool [AC:tool-loop-same-call#AC-1]', () => {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3', RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '99' });
      const commands = ['ls', 'cat', 'grep'];
      const decisions = commands.map((command) => guard.afterToolRound(
        [{ name: 'bash', input: { command } }],
        [{ name: 'bash', ok: false, content: command }],
      ));
      expect(decisions.every((decision) => decision.abort === false)).toBe(true);
    });

    it('detects same call content streak', () => {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
      const sameCall = [{ name: 'bash', input: { cmd: 'git status' } }];
      const ok = [{ name: 'bash', ok: true }];
      guard.afterToolRound(sameCall, ok);
      guard.afterToolRound(sameCall, ok);
      const result = guard.afterToolRound(sameCall, ok);
      expect(result.abort).toBe(true);
      if (result.abort) expect(result.reason).toMatch(/^repeat detection: same tool-call content/);
    });
  });
});

describe('tool result progress', () => {
  const call = [{ name: 'status', input: { task: 'a' } }];
  it('allows new evidence and identical narration [AC:tool-progress-guard#AC-1]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    for (let i = 0; i < 10; i++) {
      expect(guard.checkAssistantRepetition([{ type: 'tool_call', toolCallId: String(i), ...call[0]! }]).abort).toBe(false);
      expect(guard.afterToolRound(call, [{ name: 'status', ok: true, content: JSON.stringify({ completed: i }) }]).abort).toBe(false);
    }
    expect(guard.sameToolStreak).toBe(1);
  });
  it('ignores observation noise and repeated old states [AC:tool-progress-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    for (let i = 0; i < 3; i++) {
      const decision = guard.afterToolRound(call, [{ name: 'status', ok: true, content: JSON.stringify({ status: 'pending', timestamp: i, requestId: String(i), durationMs: i }) }]);
      expect(decision.abort).toBe(i === 2);
    }
    const cycling = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    const decisions = ['A', 'B', 'A', 'B'].map(content => cycling.afterToolRound(call, [{ name: 'status', ok: true, content }]));
    expect(decisions[3]!.abort).toBe(true);
  });
  it('does not count changed errors or missing results as progress [AC:tool-progress-guard#AC-3]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3' });
    for (let i = 0; i < 3; i++) {
      expect(guard.afterToolRound(call, [{ name: 'status', ok: false, content: `failure ${i}` }]).abort).toBe(i === 2);
    }
    const missing = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    missing.afterToolRound(call, []);
    missing.afterToolRound(call, []);
    expect(missing.afterToolRound(call, []).abort).toBe(true);
  });
});

describe('progress evidence boundaries', () => {
  it('preserves business timestamps and plain text evidence [AC:tool-progress-guard#AC-1]', () => {
    for (const json of [true, false]) {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
      for (let i = 0; i < 8; i++) {
        const content = `2026-10-23T12:00:0${i}Z`;
        expect(guard.afterToolRound([{ name: 'read' }], [{ name: 'read', ok: true, content: json ? JSON.stringify({ deployedAt: content }) : content }]).abort).toBe(false);
      }
    }
  });
  it('tracks alternating calls without mistaking new evidence elsewhere for a stall [AC:tool-progress-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    let decision: { abort: boolean } = { abort: false };
    for (let i = 0; i < 6; i++) {
      const name = i % 2 ? 'read_a' : 'read_b';
      decision = guard.afterToolRound([{ name }], [{ name, ok: true, content: 'unchanged' }]);
    }
    expect(decision.abort).toBe(true);
    expect(guard.afterToolRound([{ name: 'read_a' }], [{ name: 'read_a', ok: true, content: 'new evidence' }]).abort).toBe(false);
    expect(guard.afterToolRound([{ name: 'read_b' }], [{ name: 'read_b', ok: true, content: 'unchanged' }]).abort).toBe(false);
  });
  it('pairs concurrent results by id and conservatively handles partial results [AC:tool-progress-guard#AC-3]', () => {
    const calls = [{ name: 'read', toolCallId: 'a' }, { name: 'read', toolCallId: 'b' }];
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    for (let i = 0; i < 6; i++) {
      expect(guard.afterToolRound(calls, [
        { name: 'read', toolCallId: 'b', ok: true, content: 'fixed' },
        { name: 'read', toolCallId: 'a', ok: true, content: String(i) },
      ]).abort).toBe(false);
    }
    expect(guard.afterToolRound(calls, [{ name: 'read', toolCallId: 'a', ok: true, content: 'new but incomplete' }]).abort).toBe(true);
  });
});

describe('semantic tool repeat guard', () => {
  const read = { name: 'read_file', input: { path: 'report.txt' } };
  const missing = { name: read.name, ok: false, content: 'ENOENT' };
  const readOk = { name: read.name, ok: true, content: 'report ready' };
  const isolatedFailures = {
    RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '2',
    RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '99',
  };

  it('checks only current failures and clears failed reads on a successful same-domain write [AC:semantic-tool-repeat-guard#AC-1]', () => {
    const guard = new SessionLoopGuard(isolatedFailures);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(true);
    expect(guard.afterToolRound([{ name: 'memory_get' }], [{ name: 'memory_get', ok: true }]).abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(true);
    expect(guard.afterToolRound([{ name: 'write_file' }], [{ name: 'write_file', ok: true }]).abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(false);
  });

  it('retains only recent failure signatures and prunes a successful call [AC:semantic-tool-repeat-guard#AC-1]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '3' });
    const readPage = (page: number) => ({ name: 'read_file', input: { page } });
    for (let page = 0; page < 256; page++) guard.afterToolRound([readPage(page)], [missing]);
    guard.afterToolRound([readPage(0)], [missing]);
    guard.afterToolRound([readPage(256)], [missing]);
    expect(guard.totalFailureCount).toBe(257);
    expect(guard.afterToolRound([readPage(0)], [missing]).abort).toBe(true);
    expect(guard.afterToolRound([readPage(1)], [missing]).abort).toBe(false);
    guard.afterToolRound([readPage(0)], [readOk]);
    expect(guard.exportSnapshot().toolFailStreak).toHaveLength(255);
    expect(guard.totalFailureCount).toBe(255);
  });

  it('recognizes filesystem shell commands and honors explicit mutation metadata [AC:semantic-tool-repeat-guard#AC-1]', () => {
    const guard = new SessionLoopGuard(isolatedFailures);
    const shell = (command: string) => guard.afterToolRound(
      [{ name: 'bash', input: { command }, sideEffectLevel: 'workspace' }],
      [{ name: 'bash', ok: true }],
    );
    guard.afterToolRound([read], [missing]);
    for (const command of ['git diff -- report.txt', "rg 'alpha|beta' report.txt", "echo 'a > b'"]) {
      expect(shell(command).abort).toBe(false);
    }
    expect(guard.afterToolRound([read], [missing]).abort).toBe(true);
    expect(shell("echo 'updated' > report.txt").abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(false);
    expect(shell('touch report.txt').abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(false);
    const repair = { name: 'repair_report', domain: 'fs', isMutating: true };
    expect(guard.afterToolRound([repair], [{ name: repair.name, ok: true }]).abort).toBe(false);
    expect(guard.afterToolRound([read], [missing]).abort).toBe(false);
  });

  it('invalidates browser and memory failures after known mutations [AC:semantic-tool-repeat-guard#AC-1]', () => {
    const guard = new SessionLoopGuard(isolatedFailures);
    for (const [lookup, write, sideEffectLevel] of [
      ['browser_snapshot', 'browser_click', 'system'],
      ['memory_get', 'memory_set', 'none'],
    ] as const) {
      guard.afterToolRound([{ name: lookup }], []);
      expect(guard.afterToolRound([{ name: lookup }], []).abort).toBe(true);
      guard.afterToolRound([{ name: write, sideEffectLevel }], [{ name: write, ok: true }]);
      expect(guard.afterToolRound([{ name: lookup }], []).abort).toBe(false);
    }
  });

  it('normalizes volatile archive handle copies and preserves changes in the preview [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const wrappers: ((handle: string, preview: string) => string)[] = [
      (handle, preview) => [
        '【工具结果 · 已归档为分页 artifact】',
        `Artifact Handle: \`${handle}\`（共 2 页 / 2000 字符）`,
        `  • search_artifact_content(handle="${handle}", query="...")`,
        `  • read_artifact_page(handle="${handle}", page=1)`,
        '',
        '预览：',
        preview,
      ].join('\n'),
      (handle, preview) => formatToolArchivePreview({
        handle,
        sourceTool: read.name,
        totalPages: 2,
        totalChars: 2000,
        sessionId: 'session',
        createdAt: '2026-10-23T12:00:00Z',
      }, preview),
      (handle, preview) => `Handle: ${handle}\n\nPreview:\n${preview}`,
      (handle, preview) => `[Tool output archived as ${handle}]\n\nPreview:\n${preview}`,
    ];
    for (const wrapper of wrappers) {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
      const archivedRead = (handle: string, preview: string) => guard.afterToolRound([read], [
        { ...readOk, content: wrapper(handle, preview) },
      ]);
      expect(archivedRead('art-first_1', 'deployed at 2026-10-23T12:00:00Z').abort).toBe(false);
      expect(archivedRead('art-second-2', 'deployed at 2026-10-23T12:00:00Z').abort).toBe(true);
      expect(archivedRead('art-third_3', 'deployed at 2026-10-23T12:00:01Z').abort).toBe(false);
    }
    const underscoreHandle = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    expect(underscoreHandle.afterToolRound([read], [{ ...readOk, content: '[Tool output archived as art_first]' }]).abort).toBe(false);
    expect(underscoreHandle.afterToolRound([read], [{ ...readOk, content: '[Tool output archived as art_second]' }]).abort).toBe(true);
  });

  it('keeps ordinary artifact identifiers in business evidence [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    for (const content of ['Build references art-release_1', 'Build references art-release_2']) {
      expect(guard.afterToolRound([read], [{ ...readOk, content }]).abort).toBe(false);
    }
  });

  it('treats ordinary Handle lines as distinct business evidence [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    expect(guard.afterToolRound([read], [{ ...readOk, content: 'Status: ok\nHandle: art-1' }]).abort).toBe(false);
    expect(guard.afterToolRound([read], [{ ...readOk, content: 'Status: ok\nHandle: art-2' }]).abort).toBe(false);
    const order = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    expect(order.afterToolRound([read], [{ ...readOk, content: 'Handle: art-order-1' }]).abort).toBe(false);
    expect(order.afterToolRound([read], [{ ...readOk, content: 'Handle: art-order-2' }]).abort).toBe(false);
  });

  it('recognizes genuine archive wrappers with different handles as the same preview [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const wrappers = [
      (handle: string) => `【工具结果 · 已归档为分页 artifact】\nArtifact Handle: \`${handle}\`（共 2 页 / 2000 字符）\n预览：\nsame preview`,
      (handle: string) => `[Tool output archived as ${handle}]\n\nPreview:\nsame preview`,
    ];
    for (const wrapper of wrappers) {
      const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
      expect(guard.afterToolRound([read], [{ ...readOk, content: wrapper('art-1') }]).abort).toBe(false);
      expect(guard.afterToolRound([read], [{ ...readOk, content: wrapper('art-2') }]).abort).toBe(true);
    }
  });

  it('keeps independent evidence histories and refreshes reads after mutation [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' });
    expect(guard.afterToolRound([read], [readOk]).abort).toBe(false);
    expect(guard.afterToolRound([read], [readOk]).abort).toBe(false);
    for (const [name, sideEffectLevel] of [['memory_get', 'none'], ['web_search', 'system']] as const) {
      expect(guard.afterToolRound([{ name, sideEffectLevel }], [{ name, ok: true, content: 'new evidence' }]).abort).toBe(false);
    }
    expect(guard.afterToolRound([read], [readOk]).abort).toBe(true);
    expect(guard.afterToolRound([{ name: 'edit_file' }], [{ name: 'edit_file', ok: true }]).abort).toBe(false);
    expect(guard.afterToolRound([read], [readOk]).abort).toBe(false);
    expect(guard.sameToolStreak).toBe(1);
  });

  it('records advancing evidence alongside a silent successful sibling [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    const calls = [read, { name: 'notify' }];
    const wave = (content: string) => guard.afterToolRound(calls, [{ ...readOk, content }, { name: 'notify', ok: true, content: '' }]);
    expect(wave('draft').abort).toBe(false);
    expect(wave('review').abort).toBe(false);
    expect(wave('review').abort).toBe(true);
  });

  it('keeps distinct deep, cyclic, BigInt and own __proto__ arguments as separate signatures [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const nested = (leaf: string) => {
      let value: unknown = leaf;
      for (let depth = 0; depth < 6000; depth++) value = [value];
      return value;
    };
    const cycle = (id: string) => {
      const value = { id, self: {} };
      value.self = value;
      return value;
    };
    const cases = [
      [nested('v1'), nested('v2')],
      [cycle('v1'), cycle('v2')],
      [{ offset: 1n }, { offset: 2n }],
      [JSON.parse('{"__proto__":{"revision":1}}'), JSON.parse('{"__proto__":{"revision":2}}')],
    ];
    for (const [first, second] of cases) {
      const guard = new SessionLoopGuard(isolatedFailures);
      const fail = (input: unknown) => guard.afterToolRound([{ ...read, input }], [missing]);
      expect(fail(first).abort).toBe(false);
      expect(fail(second).abort).toBe(false);
      expect(fail(first).abort).toBe(true);
    }
  });

  it('fingerprints 6000 nested arrays in tool evidence and preserves own __proto__ keys [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = new SessionLoopGuard({ RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '2' });
    const wave = (revision: number, leaf: number) => guard.afterToolRound([read], [{
      ...readOk,
      content: `{"__proto__":{"revision":${revision}},"deep":${'['.repeat(6000)}${leaf}${']'.repeat(6000)}}`,
    }]);
    expect(wave(1, 0).abort).toBe(false);
    expect(wave(1, 1).abort).toBe(false);
    expect(wave(2, 1).abort).toBe(false);
    expect(wave(2, 1).abort).toBe(true);
  });

  const lookup = (guard: SessionLoopGuard, task: string, requestId: string, status = 'running') => guard.afterToolRound(
    [{ name: 'bot_get', input: { task } }],
    [{ name: 'bot_get', ok: true, content: JSON.stringify({ task, status, requestId }) }],
  );
  const createLookupGuard = () => new SessionLoopGuard(isolatedFailures, ['bot_get']);

  it('detects unchanged one-step and alternating lookups despite observation noise [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const consecutive = createLookupGuard();
    expect(lookup(consecutive, 'A', '1').abort).toBe(false);
    expect(lookup(consecutive, 'A', '2').abort).toBe(false);
    expect(lookup(consecutive, 'A', '3')).toMatchObject({ abort: true, reason: expect.stringMatching(/^unchanged lookup:/) });
    const alternating = createLookupGuard();
    expect(lookup(alternating, 'A', '1').abort).toBe(false);
    expect(lookup(alternating, 'B', '2').abort).toBe(false);
    expect(lookup(alternating, 'A', '3').abort).toBe(false);
    const resumed = createLookupGuard();
    resumed.restoreSnapshot(alternating.exportSnapshot());
    expect(lookup(resumed, 'B', '4')).toMatchObject({ abort: true, reason: expect.stringMatching(/^unchanged lookup:/) });
  });

  it('allows alternating lookups when one observes real progress [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = createLookupGuard();
    expect(lookup(guard, 'A', '1').abort).toBe(false);
    expect(lookup(guard, 'B', '2').abort).toBe(false);
    expect(lookup(guard, 'A', '3', 'done').abort).toBe(false);
    expect(lookup(guard, 'B', '4').abort).toBe(false);
  });

  it('matches homogeneous lookup waves by call ID [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = createLookupGuard();
    for (let round = 0; round < 3; round++) {
      const calls = ['A', 'B'].map(task => ({ name: 'bot_get', input: { task }, toolCallId: `${task}-${round}` }));
      const results = calls.map(call => ({
        name: call.name,
        toolCallId: call.toolCallId,
        ok: true,
        content: JSON.stringify({ task: call.input.task, status: 'running', requestId: call.toolCallId }),
      }));
      expect(guard.afterToolRound(calls, results.reverse()).abort).toBe(round === 2);
    }
  });

  it('evicts old lookup signatures after 16 slots [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const guard = createLookupGuard();
    lookup(guard, 'A', '1');
    lookup(guard, 'A', '2');
    for (let index = 0; index < 16; index++) lookup(guard, String(index), '1');
    expect(lookup(guard, 'A', '3').abort).toBe(false);
    expect(lookup(guard, 'A', '4').abort).toBe(false);
    expect(lookup(guard, 'A', '5').abort).toBe(true);
  });

  it('restores counters, epochs and the full history from a JSON checkpoint [AC:semantic-tool-repeat-guard#AC-2]', () => {
    const env = { RAW_AGENT_RECOVERY_TOOL_FAIL_STREAK: '2', RAW_AGENT_RECOVERY_SAME_TOOL_STREAK: '3' };
    const original = new SessionLoopGuard(env, ['bot_get']);
    original.afterToolRound([read], [readOk]);
    original.afterToolRound([{ name: 'edit_file' }], [{ name: 'edit_file', ok: true }]);
    original.afterToolRound([read], [readOk]);
    original.afterToolRound([read], [readOk]);
    const failed = { name: 'browser_get', ok: false };
    original.afterToolRound([{ name: failed.name }], [failed]);
    lookup(original, 'A', '1');
    lookup(original, 'A', '2');
    const narration: MessagePart[] = [{ type: 'text', text: 'Working on your report' }];
    for (let i = 0; i < 3; i++) original.checkAssistantRepetition(narration);
    const snapshot = original.exportSnapshot();
    original.afterToolRound([read], [{ ...readOk, content: 'updated after checkpoint' }]);

    const resumed = new SessionLoopGuard(env, ['bot_get']);
    resumed.restoreSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(resumed.exportSnapshot()).toEqual(snapshot);
    expect(resumed.totalFailureCount).toBe(1);
    expect(resumed.checkAssistantRepetition(narration).abort).toBe(true);
    expect(lookup(resumed, 'A', '3')).toMatchObject({ abort: true, reason: expect.stringMatching(/^unchanged lookup:/) });
    expect(resumed.afterToolRound([read], [readOk])).toMatchObject({ abort: true, reason: expect.stringMatching(/^repeat detection:/) });
    expect(resumed.afterToolRound([{ name: failed.name }], [failed])).toMatchObject({ abort: true, reason: expect.stringMatching(/failed 2 times/) });
    resumed.restoreCounters({ sameToolStreak: 7 });
    expect(resumed.sameToolStreak).toBe(7);
  });
});
