import type { SqliteStateStore } from '../storage.js';
import type { ToolContract } from '../types.js';
import { fenceExternalContent } from '../safety/external-content.js';
import { searchAttachmentContent } from '../ingestion/head/index.js';
import type { AttachmentSearchArgs, AttachmentSearchItemInput } from '../ingestion/head-types.js';
import { resolveIngestionSettings } from '../ingestion/settings.js';
import { attachmentOriginalPath, attachmentWindowInput } from './chat-attachment-tool.js';

const columnsSchema = { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };

function searchItems(
  store: SqliteStateStore,
  sessionId: string,
  stateDir: string,
  id: string | undefined,
  maxDerivedBytes: number
): AttachmentSearchItemInput[] | string {
  const sent = store.listSentAttachments(sessionId);
  if (id && !sent.some((entry) => entry.id === id)) return 'Attachment unavailable in this conversation.';
  const items: AttachmentSearchItemInput[] = [];
  for (const entry of sent) {
    if (id && entry.id !== id) continue;
    const row = store.getAttachment(entry.id);
    const abs = row && !row.imageAssetId ? attachmentOriginalPath(stateDir, row) : undefined;
    if (!row || !abs) continue;
    const input = attachmentWindowInput(row, abs, stateDir, sessionId, { attachmentDerivedMaxBytesPerSession: maxDerivedBytes });
    items.push({ id: row.id, ...input });
  }
  return items.length ? items : 'No searchable originals in this conversation.';
}

export function searchChatAttachmentTool(store: SqliteStateStore): ToolContract<AttachmentSearchArgs & Record<string, unknown>> {
  return {
    name: 'search_chat_attachment',
    description:
      'Search files sent in this conversation (all non-image originals, or one id) by keyword or regex, or filter spreadsheet rows with where conditions on column names (eq/ne/contains/gt/gte/lt/lte/between/regex). Matches carry sheet+row, line, paragraph/section, page or byte offset to pass to read_chat_attachment. A scan stops at the time budget and returns nextCursor: call again with the same arguments and cursor to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        query: { type: 'string' },
        mode: { type: 'string', enum: ['substring', 'regex'] },
        caseSensitive: { type: 'boolean' },
        sheet: { oneOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] },
        columns: columnsSchema,
        where: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              column: { type: 'string' },
              op: { type: 'string', enum: ['eq', 'ne', 'contains', 'gt', 'gte', 'lt', 'lte', 'between', 'regex'] },
              value: {}
            },
            required: ['column', 'op', 'value'],
            additionalProperties: false
          }
        },
        contextLines: { type: 'integer', minimum: 0, maximum: 10 },
        maxResults: { type: 'integer', minimum: 1, maximum: 200 },
        cursor: { type: 'string' }
      },
      additionalProperties: false
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const hasQuery = typeof args.query === 'string' && args.query.length > 0;
      const hasWhere = Array.isArray(args.where) && args.where.length > 0;
      if (!hasQuery && !hasWhere) return { ok: false, content: 'query or where is required.' };
      const settings = resolveIngestionSettings(store);
      const items = searchItems(
        store,
        context.session.id,
        context.stateDir,
        args.id,
        settings.attachmentDerivedMaxBytesPerSession
      );
      if (typeof items === 'string') return { ok: false, content: items };
      const result = await searchAttachmentContent(items, { ...args, budgetMs: settings.attachmentScanBudgetMs });
      return {
        ok: true,
        content: JSON.stringify({
          total: result.matches.length,
          nextCursor: result.nextCursor,
          scanned: result.scanned,
          results: fenceExternalContent({
            source: 'attachment',
            label: args.id ?? 'chat attachments',
            body: JSON.stringify(result.matches)
          })
        })
      };
    }
  };
}
