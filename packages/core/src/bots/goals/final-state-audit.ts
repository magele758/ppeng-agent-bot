import type { GoalObservation } from './completion-evidence.js';
import type { CriterionReview } from './types.js';

// Match the action vocabulary of needsObservedAction per clause, not across the whole goal.
const actionZh = /修复|修正|修改|更改|更新|实现|开发|重构|部署|运行|执行|保存|创建|写入|发送|删除|提交|发布|上传|下载|安装|重启|交付|读取|查询|调用|验证|核对|检查|测试|构建|编译/;
const actionEn = /\b(?:fix(?:ed)?|repair(?:ed)?|modify|edit|update|implement(?:ed)?|refactor|build|built|deploy(?:ed)?|run|execute|save[ds]?|create[ds]?|send|sent|delete[ds]?|remove|commit|publish|upload|download|install|restart|deliver(?:ed)?|read|query|fetch|inspect|check|verify|verified|validate|tests?|pytest|vitest)\b/i;
const resourceAction = /\b(?:work_evidence|read_file|write_file|edit_file|apply_patch|delete_file|bash)\b|\b(?:write|written)\b.*(?:\b(?:file|disk|database|repo|code)\b|\S+\.\w+)|(?:生成|输出).*(?:文件|产物)/i;
const proseZh = /^(?:请)?(?:如何|怎么|为什么|什么是|解释|说明|回答|总结|汇总|列出|描述|报告(?!已|需|应|必须)|(?:提供|给出|撰写|交付|写)(?:一份)?(?:报告|建议|方案|说明))/;
const proseEn = /^(?:please\s+)?(?:how|why|what|explain|describe|answer|summarize|list|report(?!\s+(?:saved|sent|published|delivered|uploaded|written))|(?:write|deliver|provide|give|create)\s+(?:an? |the )?(?:written |short |brief )?(?:report|summary|answer|explanation|plan|response))\b/i;
const negated = /^(?:请)?(?:不要|无需|禁止|不得|不必|do not\b|don't\b|never\b|without\b)/i;

export function criterionRequiresObservationRef(criterionText: string): boolean {
  const clauses = criterionText.split(/[,，;；。\n]|\.(?=\s)|并且?|然后|同时|\b(?:and|then|but)\b/i);
  return clauses.some(part => {
    const clause = part.trim();
    if (negated.test(clause) || proseZh.test(clause) || proseEn.test(clause)) return false;
    return actionZh.test(clause) || actionEn.test(clause) || resourceAction.test(clause);
  });
}

export function findUnbackedActionCriteria(rows: readonly CriterionReview[], conditions: readonly string[]): number[] {
  const missing: number[] = [];
  for (const { index, status, refs } of rows) {
    if (status === 'fulfilled' && refs.length === 0 && criterionRequiresObservationRef(conditions[index] ?? '')) {
      missing.push(index);
    }
  }
  return missing;
}

type Observation = Pick<GoalObservation, 'ref' | 'name' | 'input' | 'ok' | 'content'>;
type Effect = 'verified' | 'changed';
const fileChange = /^(?:write_file|edit_file|apply_patch|delete_file|notebook_edit)$/;

// Tool inputs are normally serialized objects. Long inputs may be head/tail previews instead.
function toolArgument(input: string, key: string): string {
  if (!input.startsWith('{')) return input;
  try {
    const value = JSON.parse(input)[key];
    return typeof value === 'string' ? value : '';
  } catch {
    return input.replace(/^.*?"(?:command|verify_command)"\s*:\s*"/, '');
  }
}

function temporaryPath(path: string): boolean {
  return /^['"]?\/tmp\/.+/.test(path) && !path.includes('..');
}

function temporaryRemoval(command: string): boolean {
  const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const paths = words.slice(1).filter(word => !word.startsWith('-'));
  return paths.length > 0 && paths.every(temporaryPath);
}

const destructive = /^(?:mv|cp|truncate|tee|update-ref\s+-d|git\s+(?:-C\s+\S+\s+)?(?:reset|restore|clean|checkout\s+--|update-ref\s+-d))(?:\s|$)/;
const verification = /^(?:test|pytest|vitest|jest|build|check|verify|curl|p?npm\s+run)(?:\s|$)|^(?:node|python3?|npx|npm|pnpm|yarn|go|cargo|make|bun|deno)\s+.*\b(?:test|pytest|vitest|jest|build|check|verify|lint|typecheck)\b/;

function shellEffect(segment: string): Effect | undefined {
  const command = segment.trim().replace(/^(?:(?:\w+=\S+|env|sudo)\s+)*(?:\S*\/)?/, '');
  if (/^rm\s/.test(command)) return temporaryRemoval(command) ? undefined : 'changed';
  const unquoted = command.replace(/"[^"]*"|'[^']*'/g, '_');
  if (destructive.test(command) || /(?:^|\s)>{1,2}\s*(?![\s>&]|\/dev\/null\b)\S/.test(unquoted)) return 'changed';
  if (verification.test(command)) return 'verified';
}

function* shellEffects({ name, input, content }: Observation): Generator<Effect> {
  const command = toolArgument(input, name === 'bash' ? 'command' : 'verify_command');
  // Only command positions count: quoted examples and file names are not operations.
  const segments = command.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"';&|\n])+/g) ?? [];
  let classified = false;
  for (const segment of segments) {
    const effect = shellEffect(segment);
    if (effect) {
      classified = true;
      yield effect;
    }
  }
  // work_evidence can run a custom smoke script, or merely collect a Git snapshot.
  if (name !== 'work_evidence' || classified) return;
  if (/^\s*(?:git\s+(?:status|diff|log|show)|rm|ls|cat|echo|pwd)\b/.test(command)) return;
  if (command.trim() || !content.includes('"git_is_repo"') || /"verify"\s*:\s*\{/.test(content)) yield 'verified';
}

function* effects(observation: Observation): Generator<Effect> {
  const { name, input } = observation;
  if (fileChange.test(name)) {
    if (name !== 'delete_file' || !temporaryPath(toolArgument(input, 'path'))) yield 'changed';
  } else if (name === 'bash' || name === 'work_evidence') {
    yield* shellEffects(observation);
  }
}

export function detectStaleCompletionEvidence(observations: readonly Observation[]): {
  stale: boolean; lastVerifiedRef?: string; invalidatedByRef?: string; reason?: string;
} {
  let lastVerifiedRef: string | undefined;
  let invalidatedByRef: string | undefined;
  for (const observation of observations) {
    if (!observation.ok) continue;
    for (const effect of effects(observation)) {
      if (effect === 'verified') {
        lastVerifiedRef = observation.ref;
        invalidatedByRef = undefined;
      } else if (lastVerifiedRef !== undefined) {
        invalidatedByRef ??= observation.ref;
      }
    }
  }
  if (invalidatedByRef === undefined) return { stale: false };
  return { stale: true, lastVerifiedRef, invalidatedByRef,
    reason: `State changed at ${invalidatedByRef} after verification ${lastVerifiedRef}. Verify the final state again.` };
}
