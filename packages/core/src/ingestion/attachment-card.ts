/**
 * Compact per-turn navigation card for every attachment sent in this session.
 * Built from the database, never from message history, so it survives autoCompact
 * and restarts. Only `listSentAttachments` ids are used: drafts and other sessions
 * never appear.
 */

import { estimateTokensFromText } from '../model/token-estimate.js';
import { fenceExternalContent } from '../safety/external-content.js';
import type { HeadStructure } from './head-types.js';
import type { AttachmentRecord } from './attachment-ingest-service.js';

export const ATTACHMENT_CARD_TITLE = '[Session attachments · navigation card]';
const DEFAULT_CARD_TOKENS = 1_200;

export interface AttachmentCardStore {
  listSentAttachments?(sessionId: string): Array<{ id: string; name?: string; uploadedAt?: string }>;
  getAttachment?(id: string): AttachmentRecord | undefined;
}

export interface BuildAttachmentCardInput {
  store: AttachmentCardStore;
  sessionId: string;
  /** Token budget. Default 1200. */
  maxTokens?: number;
  /** Attachment ids whose full emitText is already part of this request. */
  expandedIds?: ReadonlySet<string>;
}

function formatBytes(n: number): string {
  if (!(n >= 0)) return '?';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

function sanitizeInline(text: string): string {
  return text.replace(/[\x00-\x1f\x7f<>`]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  const clean = sanitizeInline(text);
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean;
}

function listCols(columns: string[] | undefined, max = 8): string {
  const list = (columns ?? []).filter(Boolean);
  if (!list.length) return '';
  const shown = list.slice(0, max).map((c) => clip(c, 24)).join(', ');
  return list.length > max ? `${shown}, +${list.length - max} more` : shown;
}

type XlsxSheetMeta = NonNullable<HeadStructure['xlsx']>['sheets'][number];

function xlsxSheetDims(s: XlsxSheetMeta): string {
  if (s.rows == null) return '';
  const approx = s.rowsApprox ? '~' : '';
  const cols = s.cols != null ? `×${s.cols}c` : '';
  return ` ${s.rows}${approx}r${cols}`;
}

function xlsxSheetLine(s: XlsxSheetMeta): string {
  const cols = listCols(s.columns, 6);
  const colPart = cols ? ` [${cols}]` : '';
  const statePart = s.state === 'hidden' ? ' hidden' : '';
  return `"${clip(s.name, 30)}"${xlsxSheetDims(s)}${colPart}${statePart}`;
}

function xlsxSummary(structure: HeadStructure): string {
  const sheets = structure.xlsx?.sheets ?? [];
  const parts = sheets.slice(0, 12).map(xlsxSheetLine);
  const extra = sheets.length > 12 ? `; +${sheets.length - 12} more sheets` : '';
  return `sheets: ${parts.join('; ')}${extra}`;
}

function docxMetaSummary(docx: NonNullable<HeadStructure['docx']>): string {
  const paras = docx.totalParagraphs != null ? `${docx.totalParagraphs} paragraphs` : '';
  const tables = docx.tables ? `${docx.tables} tables` : '';
  return [paras, tables].filter(Boolean).join(', ');
}

function docxOutlinePart(docx: NonNullable<HeadStructure['docx']>): string {
  if (!docx.headings.length) return '';
  const heads = docx.headings
    .slice(0, 10)
    .map((h) => `${'#'.repeat(Math.max(1, Math.min(h.level, 4)))} ${clip(h.text, 40)} (¶${h.para})`);
  const more = docx.headings.length > 10 || docx.outlineTruncated ? '; …' : '';
  return `outline: ${heads.join(' | ')}${more}`;
}

function docxSummary(structure: HeadStructure): string {
  const docx = structure.docx;
  if (!docx) return '';
  return [docxMetaSummary(docx), docxOutlinePart(docx)].filter(Boolean).join('; ');
}

function pdfSummary(pdf: NonNullable<HeadStructure['pdf']>): string {
  const pages = pdf.pages != null ? `${pdf.pages} pages` : 'pages unknown';
  const layer = pdf.hasTextLayer === false ? ', no text layer' : '';
  const title = pdf.title ? `, title "${clip(pdf.title, 40)}"` : '';
  return `${pages}${layer}${title}`;
}

function csvOrTextSummary(structure: HeadStructure): string {
  if (structure.csv) {
    const prefix = structure.csv.totalLines != null ? `${structure.csv.totalLines} lines; ` : '';
    return `${prefix}header: ${listCols(structure.csv.columns) || '(none)'}`;
  }
  return structure.text?.totalLines != null ? `${structure.text.totalLines} lines` : '';
}

function pickUnextractedReason(structure: HeadStructure, fallbackReason?: string): string {
  return structure.reason ?? fallbackReason ?? '';
}

function noTextSummary(structure: HeadStructure, fallbackReason?: string): string {
  if (structure.scanState !== 'failed' && structure.extractor !== 'none') return '';
  const msg = pickUnextractedReason(structure, fallbackReason);
  return msg ? `no extracted text: ${clip(msg, 80)}` : '';
}

function missingStructureSummary(status?: string, reason?: string): string {
  if (!reason) return '';
  if (status === 'failed') return `unreadable: ${clip(reason, 80)}`;
  if (status === 'degraded') return `degraded: ${clip(reason, 80)}`;
  return '';
}

/** One-line structure digest. Exported for tests. */
export function structureSummary(structure: HeadStructure | undefined, status?: string, reason?: string): string {
  if (!structure) return missingStructureSummary(status, reason);
  const bits = [
    noTextSummary(structure, reason),
    structure.xlsx ? xlsxSummary(structure) : '',
    structure.docx ? docxSummary(structure) : '',
    structure.pdf ? pdfSummary(structure.pdf) : '',
    csvOrTextSummary(structure),
    structure.pptx?.slideCount != null ? `${structure.pptx.slideCount} slides` : '',
    structure.truncated && !structure.xlsx ? 'opening only' : ''
  ];
  return bits.filter(Boolean).join('; ');
}

function versionLabels(rows: AttachmentRecord[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const row of rows) byName.set(row.fileName, [...(byName.get(row.fileName) ?? []), row.id]);
  const labels = new Map<string, string>();
  for (const ids of byName.values()) {
    if (ids.length < 2) continue;
    ids.forEach((id, i) => labels.set(id, `v${i + 1}/${ids.length}${i === ids.length - 1 ? ' latest' : ''}`));
  }
  return labels;
}

function expandedNotice(row: AttachmentRecord, expanded: boolean): string {
  if (!expanded) return '';
  return row.structure?.truncated ? 'opening preview included in this turn' : 'full text included in this turn';
}

function entryKind(row: AttachmentRecord): string {
  if (row.kind === 'audio' || row.kind === 'video') return row.kind;
  return row.imageAssetId ? 'image' : row.kind;
}

function entryLine(
  row: AttachmentRecord,
  index: number,
  version: string | undefined,
  expanded: boolean
): string {
  const kind = entryKind(row);
  const head = `${index + 1}. id=${row.id} "${clip(row.fileName, 60)}" ${kind} ${formatBytes(row.sizeBytes)}${version ? ` ${version}` : ''}`;
  const summary = structureSummary(row.structure, row.status, row.statusReason);
  const tail = [summary, expandedNotice(row, expanded)].filter(Boolean).join(' · ');
  return tail ? `${head} — ${tail}` : head;
}

/**
 * Build the navigation card for already-sent attachments, or undefined when none.
 * Entries are in send order (older first). When over budget the oldest entries are
 * summarised as a count so the most recent versions keep their detail.
 */
export function buildAttachmentCard(input: BuildAttachmentCardInput): string | undefined {
  const { store, sessionId } = input;
  const sent = store.listSentAttachments?.(sessionId) ?? [];
  const rows = sent
    .map((entry) => store.getAttachment?.(entry.id))
    .filter((row): row is AttachmentRecord => row?.sessionId === sessionId);
  if (!rows.length) return undefined;

  const budget = Math.max(100, Math.floor(input.maxTokens ?? DEFAULT_CARD_TOKENS));
  const versions = versionLabels(rows);
  const header = `${ATTACHMENT_CARD_TITLE}\nOriginals sent in this conversation (full files stay on disk). Use read_chat_attachment (id + sheet/startRow/section/pageStart/startLine/byteOffset) to page them and search_chat_attachment (query / where) to find content. Same file name = different versions, pick by id.`;
  const lines = rows.map((row, i) => entryLine(row, i, versions.get(row.id), input.expandedIds?.has(row.id) === true));

  let used = estimateTokensFromText(header);
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let line = lines[i]!;
    let cost = estimateTokensFromText(line);
    if (used + cost > budget && kept.length === 0) {
      line = clip(line, Math.max(80, (budget - used) * 3));
      cost = estimateTokensFromText(line);
    }
    if (used + cost > budget) break;
    kept.unshift(line);
    used += cost;
  }
  const omitted = lines.length - kept.length;
  const omittedNote = omitted > 0 ? [`(+${omitted} earlier attachments omitted; call read_chat_attachment without id to list all)`] : [];
  const untrustedEntries = fenceExternalContent({
    source: 'attachment',
    label: 'session-attachments-card',
    body: [...omittedNote, ...kept].join('\n')
  });
  return `${header}\n${untrustedEntries}`;
}
