import {
  LAB_MODULE_IDS,
  resolveEditionProfile,
  writeEditionProfile,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import type { RouteSpec } from '../routing.js';
import { json } from '../http-utils.js';

function editionPayload(runtime: RawAgentRuntime, env: NodeJS.ProcessEnv) {
  return {
    ...resolveEditionProfile(runtime.store, env),
    availableModules: [...LAB_MODULE_IDS]
  };
}

export function editionProfileRoutes(
  runtime: RawAgentRuntime,
  env: NodeJS.ProcessEnv = process.env
): RouteSpec[] {
  return [
    {
      method: 'GET',
      pattern: '/api/edition/profile',
      handler: ({ response }) => {
        json(response, 200, editionPayload(runtime, env));
      }
    },
    {
      method: 'PATCH',
      pattern: '/api/edition/profile',
      handler: async ({ readBody, response }) => {
        const saved = writeEditionProfile(runtime.store, (await readBody()) as Record<string, unknown>, env);
        json(response, 200, { ...saved, availableModules: [...LAB_MODULE_IDS] });
      }
    }
  ];
}
