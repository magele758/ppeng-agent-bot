import type { ToolContract } from '@ppeng/agent-core';
import { bearerQuery } from '../util.js';

type PromArgs = {
  query: string;
  /** When set, runs query_range; otherwise instant query. */
  start?: string;
  end?: string;
  step?: string;
  /** Ad-hoc server; SRE_PROM_TOKEN is withheld unless it equals SRE_PROM_URL. */
  base_url?: string;
};

export const promQueryTool: ToolContract<PromArgs> = {
  name: 'prom_query',
  description:
    'Run a PromQL query against the configured Prometheus (env SRE_PROM_URL). Pass `start`+`end`+`step` for query_range; omit them for an instant query at "now". Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'PromQL expression, e.g. sum(rate(http_requests_total[5m])) by (status)' },
      start: { type: 'string', description: 'RFC3339 or unix timestamp (range query only)' },
      end: { type: 'string', description: 'RFC3339 or unix timestamp (range query only)' },
      step: { type: 'string', description: 'Step (e.g. "30s", "1m"); range query only' },
      base_url: { type: 'string', description: 'Query another Prometheus instead of SRE_PROM_URL (SRE_PROM_TOKEN is not sent to it)' },
    },
    required: ['query'],
  },
  approvalMode: 'never',
  sideEffectLevel: 'system',
  ptc: { kind: 'read' },
  async execute(_context, args) {
    const params: Record<string, string> = { query: args.query };
    const isRange = Boolean(args.start && args.end && args.step);
    if (isRange) {
      params.start = String(args.start);
      params.end = String(args.end);
      params.step = String(args.step);
    }
    return bearerQuery({
      baseUrl: args.base_url,
      urlVar: 'SRE_PROM_URL',
      tokenVar: 'SRE_PROM_TOKEN',
      hint: 'Set it to your Prometheus base URL, e.g. http://prometheus:9090',
      path: isRange ? '/api/v1/query_range' : '/api/v1/query',
      params,
    });
  },
};
