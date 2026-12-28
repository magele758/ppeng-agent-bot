import type { ToolContract } from '@ppeng/agent-core';
import { canonicalBase, httpJson, notConfigured } from '../util.js';

/** The only hosts SRE_PAGERDUTY_TOKEN may be sent to (US and EU service regions). */
const PAGERDUTY_BASES = ['https://api.pagerduty.com', 'https://api.eu.pagerduty.com'];

type PdArgs = {
  status?: 'triggered' | 'acknowledged' | 'resolved';
  service_ids?: string[];
  team_ids?: string[];
  urgencies?: ('high' | 'low')[];
  limit?: number;
  /** Service region; must be one of PAGERDUTY_BASES. */
  base_url?: string;
};

export const pagerDutyListTool: ToolContract<PdArgs> = {
  name: 'pagerduty_list',
  description:
    'List PagerDuty incidents (env SRE_PAGERDUTY_TOKEN). Read-only. Defaults to triggered + acknowledged so you see open work.',
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['triggered', 'acknowledged', 'resolved'] },
      service_ids: { type: 'array', items: { type: 'string' } },
      team_ids: { type: 'array', items: { type: 'string' } },
      urgencies: { type: 'array', items: { type: 'string', enum: ['high', 'low'] } },
      limit: { type: 'number', description: 'Default 25, max 100' },
      base_url: { type: 'string', enum: PAGERDUTY_BASES, description: 'Service region (default https://api.pagerduty.com)' },
    },
  },
  approvalMode: 'never',
  sideEffectLevel: 'system',
  ptc: { kind: 'read' },
  async execute(_context, args) {
    const token = process.env.SRE_PAGERDUTY_TOKEN?.trim();
    if (!token) return notConfigured('SRE_PAGERDUTY_TOKEN', 'Create a REST API key at PagerDuty → Integrations → API Access Keys.');
    const base = canonicalBase(args.base_url?.trim() || PAGERDUTY_BASES[0]!);
    if (!base || !PAGERDUTY_BASES.includes(base)) {
      return { ok: false, content: `base_url must be one of: ${PAGERDUTY_BASES.join(', ')}` };
    }
    const url = new URL(`${base}/incidents`);
    const statuses = args.status ? [args.status] : ['triggered', 'acknowledged'];
    for (const s of statuses) url.searchParams.append('statuses[]', s);
    for (const id of args.service_ids ?? []) url.searchParams.append('service_ids[]', id);
    for (const id of args.team_ids ?? []) url.searchParams.append('team_ids[]', id);
    for (const u of args.urgencies ?? []) url.searchParams.append('urgencies[]', u);
    url.searchParams.set('limit', String(Math.min(Math.max(args.limit ?? 25, 1), 100)));
    return httpJson({
      url: url.toString(),
      headers: {
        // PagerDuty uses Token-style auth, not Bearer.
        authorization: `Token token=${token}`,
        accept: 'application/vnd.pagerduty+json;version=2',
      },
    });
  },
};
