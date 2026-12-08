import type { SqliteStateStore } from '../../storage.js';
import type { SessionRecord, ToolContract } from '../../types.js';
import type { GoalStore } from './types.js';

export const GOAL_STACK_TOOL_NAME = 'goal_stack';

export interface GoalStackToolHost {
  store: SqliteStateStore;
  cancelSession(sessionId: string): void;
}

export function createGoalStackTool(_host: GoalStackToolHost): ToolContract<Record<string, unknown>> {
  return {
    name: GOAL_STACK_TOOL_NAME,
    description:
      'Inspect and manage the current Bot task stack (list, create, amend, replace, cancel, pause, resume, reorder, priority) using stable aliases like g1/g2 or full goal IDs. Canonical Bot chat only.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'amend', 'replace', 'cancel', 'pause', 'resume', 'reorder', 'priority']
        },
        target: { type: 'string' },
        text: { type: 'string' },
        ordered: { type: 'array', items: { type: 'string' } },
        priority: { type: 'number' }
      },
      required: ['action']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute() {
      return { ok: false, content: 'goal_stack contract stub not implemented yet' };
    }
  };
}

export function buildBotGoalStackAppendix(_store: GoalStore, _session: SessionRecord): string {
  return '';
}
