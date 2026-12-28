import type { ToolContract } from '@ppeng/agent-core';
import { bearerQuery } from '../util.js';

type LokiArgs = {
  query: string;
  start?: string;
  end?: string;
  limit?: number;
  direction?: 'forward' | 'backward';
  /** Ad-hoc server; SRE_LOKI_TOKEN is withheld unless it equals SRE_LOKI_URL. */
  base_url?: string;
};

export const lokiQueryTool: ToolContract<LokiArgs> = {
  name: 'loki_query',
  description:
    'Run a LogQL query against the configured Loki (env SRE_LOKI_URL). When start/end are omitted, queries the last 15 minutes. Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'LogQL expression, e.g. {job="api"} |= "error"' },
      start: { type: 'string', description: 'RFC3339 or nanosecond unix' },
      end: { type: 'string', description: 'RFC3339 or nanosecond unix' },
      limit: { type: 'number', description: 'Default 100, max 5000' },
      direction: { type: 'string', enum: ['forward', 'backward'] },
      base_url: { type: 'string', description: 'Query another Loki instead of SRE_LOKI_URL (SRE_LOKI_TOKEN is not sent to it)' },
    },
    required: ['query'],
  },
  approvalMode: 'never',
  sideEffectLevel: 'system',
  ptc: { kind: 'read' },
  async execute(_context, args) {
    const params: Record<string, string> = { query: args.query };
    if (args.start) params.start = args.start;
    if (args.end) params.end = args.end;
    params.limit = String(Math.min(Math.max(args.limit ?? 100, 1), 5000));
    params.direction = args.direction ?? 'backward';
    return bearerQuery({
      baseUrl: args.base_url,
      urlVar: 'SRE_LOKI_URL',
      tokenVar: 'SRE_LOKI_TOKEN',
      hint: 'Set it to your Loki base URL, e.g. http://loki:3100',
      path: '/loki/api/v1/query_range',
      params,
    });
  },
};
