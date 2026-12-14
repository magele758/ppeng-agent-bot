/**
 * max assembly: full + PTC/vm (dynamic), shell-policy, guardian,
 * vault / otel / cbom / case-governance orchestration via io.
 */

import type { AssembledLoop, CreateAssembledLoopInput } from './io.js';
import { createFullAssembledLoop } from './full-host.js';
import {
  classifyModelTier,
  modelIdentity,
  repeatLimitsActive,
  resolveRepeatGuardMode,
} from '../recovery/repeat-guard.js';
import { DEFAULT_SHELL_POLICY_CONFIG, checkShellPolicy, shellHistoryFromFold } from '../tools/shell-policy.js';
import { interceptToolOutput } from '../tools/tool-result-guardian.js';
import type { ToolExecResult } from '../turn/host.js';

function isAlreadyArchivedToolResult(content: string): boolean {
  const trimmed = content.trimStart();
  if (
    trimmed.startsWith('[Tool output archived') ||
    trimmed.startsWith('[Tool result archived') ||
    trimmed.startsWith('Artifact Handle:') ||
    trimmed.startsWith('Handle: art') ||
    trimmed.startsWith('Handle: `art') ||
    trimmed.startsWith('【工具结果 · 已归档') ||
    trimmed.startsWith('【文件分析结果 · 已归档】')
  ) {
    return true;
  }
  const head = trimmed.slice(0, 400);
  if (
    head.includes('[Tool output archived') ||
    head.includes('[Tool result archived') ||
    head.includes('Artifact Handle:')
  ) {
    return true;
  }
  for (const line of head.split('\n')) {
    const start = line.trimStart();
    if (start.startsWith('Handle: art') || start.startsWith('Handle: `art')) return true;
  }
  return false;
}

function mergeWaveResults(
  toolCalls: ReadonlyArray<{ toolCallId: string }>,
  executed: ToolExecResult[],
  blocked: ToolExecResult[],
  blockedAt: ReadonlySet<number>
): ToolExecResult[] {
  const usedExecuted = executed.map(() => false);
  const usedBlocked = blocked.map(() => false);
  const takeById = (
    list: ToolExecResult[],
    used: boolean[],
    id: string | undefined
  ): ToolExecResult | undefined => {
    if (!id) return undefined;
    const index = list.findIndex((result, i) => !used[i] && result.toolCallId === id);
    if (index < 0) return undefined;
    used[index] = true;
    return list[index];
  };
  const takeNext = (list: ToolExecResult[], used: boolean[]): ToolExecResult | undefined => {
    const index = used.findIndex((flag) => !flag);
    if (index < 0) return undefined;
    used[index] = true;
    return list[index];
  };

  const out: ToolExecResult[] = [];
  for (let i = 0; i < toolCalls.length; i += 1) {
    const id = toolCalls[i]?.toolCallId;
    const hit = blockedAt.has(i)
      ? takeById(blocked, usedBlocked, id) ?? takeNext(blocked, usedBlocked)
      : takeById(executed, usedExecuted, id) ?? takeNext(executed, usedExecuted);
    if (hit) out.push(hit);
  }
  for (let i = 0; i < executed.length; i += 1) {
    if (!usedExecuted[i]) out.push(executed[i]!);
  }
  for (let i = 0; i < blocked.length; i += 1) {
    if (!usedBlocked[i]) out.push(blocked[i]!);
  }
  return out;
}

export async function createMaxAssembledLoop(
  input: CreateAssembledLoopInput = {}
): Promise<AssembledLoop> {
  const assembled = await createFullAssembledLoop({ ...input, preset: 'full' });
  const io = input.io ?? {};
  const loaded = new Set(assembled.loadedModules);
  loaded.add('shell-policy');
  if (io.archiveToolResult) loaded.add('guardian');

  const innerExecute = assembled.host.executeToolCalls.bind(assembled.host);
  assembled.host.executeToolCalls = async (
    toolCalls,
    context,
    allowExternal,
    sessionId,
    turnTools
  ) => {
    const gated: typeof toolCalls = [];
    const blockedResults: ToolExecResult[] = [];
    const blockedAt = new Set<number>();
    const excludeIds = new Set(toolCalls.map((tc) => tc.toolCallId).filter(Boolean));
    const session = assembled.host.store.getSession(context.session.id) ?? context.session;
    const adapter = assembled.host.resolveModelAdapter?.(session) ?? assembled.host.modelAdapter;
    const history = shellHistoryFromFold(
      assembled.host.store.foldMessages(context.session.id),
      excludeIds
    );
    const historyLimits = repeatLimitsActive(
      resolveRepeatGuardMode(assembled.host.store),
      classifyModelTier(
        modelIdentity({
          modelName: adapter.modelName ?? input.config?.modelName,
          adapterName: adapter.name,
          metadata: session.metadata,
        })
      )
    );
    for (let i = 0; i < toolCalls.length; i += 1) {
      const tc = toolCalls[i]!;
      if (tc.name === 'bash' || tc.name === 'exec') {
        const cmd = typeof tc.input.command === 'string' ? tc.input.command : '';
        const decision = checkShellPolicy(cmd, history, DEFAULT_SHELL_POLICY_CONFIG, { historyLimits });
        if (decision.blocked) {
          blockedAt.add(i);
          blockedResults.push({
            toolCallId: tc.toolCallId,
            name: tc.name,
            ok: false,
            content: decision.reason ?? 'blocked by shell-policy',
          });
          continue;
        }
      }
      gated.push(tc);
    }

    const run = () => innerExecute(gated, context, allowExternal, sessionId, turnTools);
    const raw = io.withSecretRefs
      ? await io.withSecretRefs(run)
      : io.vault?.runWithSecretRefs
        ? await io.vault.runWithSecretRefs(
            io.vault.resolveNamed(io.parseSecretRefs?.(context.session.metadata) ?? {}),
            run
          )
        : await run();

    // Executed tools export their span inside executeSingleTool (normal-host
    // wires io.otel there); only policy-blocked calls need one here.
    for (const r of blockedResults) {
      io.otel?.exportSpan?.(sessionId, `tool.${r.name}`, { ok: 'false', blocked: 'shell-policy' });
    }
    const results = mergeWaveResults(toolCalls, raw, blockedResults, blockedAt);
    for (const r of results) {
      if (io.archiveToolResult && r.content.length > 1800 && !isAlreadyArchivedToolResult(r.content)) {
        const intercepted = await interceptToolOutput({
          sessionId,
          toolName: r.name,
          content: r.content,
          artifactStore: {
            async save(req) {
              const handle = io.archiveToolResult!(req);
              return {
                handle,
                sourceTool: req.toolName,
                totalChars: req.content.length,
                totalPages: 1,
                sessionId: req.sessionId,
                createdAt: new Date().toISOString(),
              };
            },
          },
        });
        r.content = intercepted.content;
      }
    }
    return results;
  };

  if (io.createPtcExecTool) {
    try {
      const extra = await io.createPtcExecTool(assembled.host.tools);
      if (extra && !assembled.host.tools.some((t) => t.name === extra.name)) {
        assembled.host.tools = [...assembled.host.tools, extra];
      }
      if (extra) loaded.add('ptc');
    } catch {
      /* ptc optional */
    }
  }

  if (io.vault || io.withSecretRefs) loaded.add('vault');
  if (io.otel) loaded.add('otel');
  if (io.cbom) loaded.add('cbom');
  if (io.onCaseGovernance) loaded.add('case-governance');
  if (io.resolveTurnTools) loaded.add('dyn-tools');

  if (io.onCaseGovernance) {
    const prev = assembled.host.onSessionOutcome;
    assembled.host.onSessionOutcome = (outcome) => {
      try {
        io.onCaseGovernance?.();
      } catch {
        /* fail-soft */
      }
      prev?.(outcome);
    };
  }

  return {
    ...assembled,
    preset: 'max',
    loadedModules: [...loaded],
  };
}
