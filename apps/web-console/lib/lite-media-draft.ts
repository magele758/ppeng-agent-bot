/**
 * Pure draft helpers for Lite composer text/log attachments and voice context sync.
 * Every helper keeps low cyclomatic complexity for the web-console CRAP gate.
 */

export const LITE_TEXT_FILE_EXTENSIONS = ['.log', '.txt', '.md', '.json'] as const;

export const LITE_TEXT_FILE_ACCEPT = '.log,.txt,.md,.json,text/plain,text/markdown,application/json';

export const LITE_MAX_TEXT_FILE_BYTES = 256 * 1024;

export const LITE_MAX_TEXT_FILES_PER_MESSAGE = 4;

export const LITE_MAX_TEXT_FILE_CHARS = 8_000;

const ALLOWED_TEXT_MIMES = new Set<string>(['text/plain', 'text/markdown', 'application/json']);
export const VOICE_SYNC_PREFIX = '[chat-sync]';
const VOICE_SYNC_MAX_CHARS = 500;
const VOICE_FILE_EXCERPT_MAX_CHARS = 80;
const EMBEDDED_FILE_RE = /\[file:\s*([^\]]+)\]/g;
const EMBEDDED_FENCED_FILE_RE = /\[file:\s*([^\]]+)\]\r?\n(```|~~~~)[^\r\n]*\r?\n(?:([\s\S]*?)\r?\n)?\2[ \t]*(?=\r?\n|$)/g;

const VOICE_SYNC_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED_KEY]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@?#]*:)(?!\[REDACTED\]@)([^/\s@?#]+)@/gi, '$1[REDACTED]@'],
  [
    /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|access[_-]?key|token|secret|password|passwd|pwd|key|signature|sig|auth)=)(?!\[REDACTED\])([^&#\s"'`<>)]+)/gi,
    '$1[REDACTED]',
  ],
  [/\b(Bearer|Basic)[ \t]+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [REDACTED]'],
  [
    /(?<![\w-])([\w-]*(?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|private[_-]?key|secret|token|password|passwd|pwd)["']?[ \t]*[:=][ \t]*)(?!\[REDACTED(?:_KEY)?\])(?:"(?:\\.|[^"\r\n])*"|'(?:\\.|[^'\r\n])*'|[^\s,;"'}`)\]]+)/gi,
    '$1[REDACTED]',
  ],
  [/(?<![A-Za-z0-9])(?:sk|rk|pk)[-_](?:(?:proj|live|test|ant-api[0-9]*)[-_])?[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g, '[REDACTED]'],
  [/(?<![A-Za-z0-9])(?:github_pat_[A-Za-z0-9_]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{8,}|xox[baprs]-[A-Za-z0-9-]{6,}|AKIA[0-9A-Z]{8,})(?![A-Za-z0-9_-])/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
];

export interface LitePendingTextFile {
  id: string;
  name: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface LiteTextIngestBatch {
  files: LitePendingTextFile[];
  tooLarge: boolean;
  limitReached: boolean;
  readFailed: boolean;
}

export interface LiteClipboardItemLike {
  kind?: string;
  getAsFile?: () => File | null;
}

export interface LiteClipboardLike {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<LiteClipboardItemLike> | null;
}

type TextFileReject = 'too-large' | 'limit-reached' | 'read-failed';
type TextFileDraft = LitePendingTextFile | TextFileReject;

const TEXT_REJECT_FLAGS: Record<TextFileReject, keyof Omit<LiteTextIngestBatch, 'files'>> = {
  'too-large': 'tooLarge',
  'limit-reached': 'limitReached',
  'read-failed': 'readFailed',
};

function normalizeMime(type: string | undefined): string {
  return (type ?? '').toLowerCase().split(';')[0].trim();
}

function hasTextLogExtension(name: string | undefined): boolean {
  const lower = (name ?? '').trim().toLowerCase();
  return LITE_TEXT_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isLiteTextLogFile(file: { name?: string; type?: string }): boolean {
  if (hasTextLogExtension(file.name)) return true;
  return ALLOWED_TEXT_MIMES.has(normalizeMime(file.type));
}

export function splitLiteIncomingFiles(files: readonly File[]): { images: File[]; textFiles: File[] } {
  const images: File[] = [];
  const textFiles: File[] = [];
  for (const file of files) {
    if (isLiteTextLogFile(file)) textFiles.push(file);
    else images.push(file);
  }
  return { images, textFiles };
}

function isSupportedPasteFile(file: File): boolean {
  if (normalizeMime(file.type).startsWith('image/')) return true;
  return isLiteTextLogFile(file);
}

function extractClipboardItemFile(item: LiteClipboardItemLike): File | null {
  if (item.kind !== 'file') return null;
  if (typeof item.getAsFile !== 'function') return null;
  return item.getAsFile();
}

function rawClipboardFiles(clipboard: LiteClipboardLike | null | undefined): File[] {
  const direct = Array.from(clipboard?.files ?? []);
  if (direct.length > 0) return direct;
  const items = Array.from(clipboard?.items ?? []);
  return items.map(extractClipboardItemFile).filter((file): file is File => file !== null);
}

export function pastedLiteFiles(clipboard: LiteClipboardLike | null | undefined): File[] {
  return rawClipboardFiles(clipboard).filter(isSupportedPasteFile);
}

export function remainingTextFileSlots(existingCount: number): number {
  return Math.max(0, LITE_MAX_TEXT_FILES_PER_MESSAGE - existingCount);
}

export function mergePendingTextFiles(
  existing: readonly LitePendingTextFile[],
  incoming: readonly LitePendingTextFile[],
): { files: LitePendingTextFile[]; limitReached: boolean } {
  const combined = [...existing, ...incoming];
  if (combined.length <= LITE_MAX_TEXT_FILES_PER_MESSAGE) {
    return { files: combined, limitReached: false };
  }
  return {
    files: combined.slice(0, LITE_MAX_TEXT_FILES_PER_MESSAGE),
    limitReached: true,
  };
}

export function withoutTextFile(files: readonly LitePendingTextFile[], id: string): LitePendingTextFile[] {
  return files.filter((file) => file.id !== id);
}

function textFileName(name: string): string {
  const trimmed = name.trim();
  return trimmed || 'attachment.txt';
}

function classifyTextFile(
  sizeBytes: number,
  remainingSlots: number,
): Exclude<TextFileReject, 'read-failed'> | null {
  if (sizeBytes < 0 || sizeBytes > LITE_MAX_TEXT_FILE_BYTES) return 'too-large';
  if (remainingSlots <= 0) return 'limit-reached';
  return null;
}

function buildPendingTextFile(id: string, name: string, sizeBytes: number, raw: string): LitePendingTextFile {
  const truncated = raw.length > LITE_MAX_TEXT_FILE_CHARS;
  const content = truncated ? raw.slice(0, LITE_MAX_TEXT_FILE_CHARS) : raw;
  return { id, name: textFileName(name), content, sizeBytes, truncated };
}

async function ingestSingleTextFile(
  file: File,
  remainingSlots: number,
  readText: (file: File) => Promise<string>,
  nextId: () => string,
): Promise<TextFileDraft> {
  const rejected = classifyTextFile(file.size, remainingSlots);
  if (rejected) return rejected;
  try {
    const raw = await readText(file);
    return buildPendingTextFile(nextId(), file.name, file.size, raw);
  } catch {
    return 'read-failed';
  }
}

function recordTextDraft(batch: LiteTextIngestBatch, draft: TextFileDraft): void {
  if (typeof draft === 'string') {
    batch[TEXT_REJECT_FLAGS[draft]] = true;
    return;
  }
  batch.files.push(draft);
}

export async function ingestLiteTextFiles(
  files: readonly File[],
  remainingSlots: number,
  readText: (file: File) => Promise<string>,
  nextId: () => string,
): Promise<LiteTextIngestBatch> {
  const batch: LiteTextIngestBatch = { files: [], tooLarge: false, limitReached: false, readFailed: false };
  let remaining = Math.max(0, remainingSlots);
  for (const file of files) {
    const draft = await ingestSingleTextFile(file, remaining, readText, nextId);
    if (typeof draft !== 'string') remaining = Math.max(0, remaining - 1);
    recordTextDraft(batch, draft);
  }
  return batch;
}

function textFileFence(content: string): string {
  return content.includes('```') ? '~~~~' : '```';
}

function formatTextFileBlock(file: LitePendingTextFile): string {
  const fence = textFileFence(file.content);
  return `[file: ${file.name}]\n${fence}\n${file.content}\n${fence}`;
}

export function formatLiteSubmitWithTextFiles(
  text: string,
  textFiles: readonly LitePendingTextFile[],
): string {
  if (textFiles.length === 0) return text;
  const blocks = textFiles.map(formatTextFileBlock);
  const trimmed = text.trim();
  if (!trimmed) return blocks.join('\n\n');
  return [trimmed, ...blocks].join('\n\n');
}

interface VoiceFileSummaryInput {
  name: string;
  content?: string;
}

export function redactVoiceSyncText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of VOICE_SYNC_REDACTION_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeVoiceLabel(text: string): string {
  return normalizeVoiceText(redactVoiceSyncText(text));
}

function namedList(items: readonly { name: string }[]): string {
  return items.map((item) => sanitizeVoiceLabel(item.name)).filter(Boolean).join(', ');
}

function voiceFileExcerpt(content?: string): string {
  return clipSummaryText(sanitizeVoiceLabel(content ?? ''), VOICE_FILE_EXCERPT_MAX_CHARS);
}

function formatVoiceFileEntry(file: VoiceFileSummaryInput): string {
  const name = sanitizeVoiceLabel(file.name);
  const excerpt = voiceFileExcerpt(file.content);
  if (!name) return excerpt;
  return excerpt ? `${name}: ${excerpt}` : name;
}

function formatVoiceFileList(items: readonly VoiceFileSummaryInput[]): string {
  return items.map(formatVoiceFileEntry).filter(Boolean).join('; ');
}

function formatTaggedMeta(kind: 'images' | 'files', count: number, detail: string): string {
  if (count === 0) return '';
  if (!detail) return `[${kind} (${count})]`;
  return `[${kind} (${count}): ${detail}]`;
}

function extractFencedFiles(text: string): VoiceFileSummaryInput[] {
  return Array.from(text.matchAll(EMBEDDED_FENCED_FILE_RE), (match) => ({
    name: match[1] ?? '',
    content: match[3] ?? '',
  }));
}

function stripFencedFiles(text: string): string {
  return text.replace(EMBEDDED_FENCED_FILE_RE, ' ');
}

function embeddedFileNames(text: string): VoiceFileSummaryInput[] {
  return Array.from(text.matchAll(EMBEDDED_FILE_RE), (match) => ({ name: match[1] ?? '' }));
}

function resolvedVoiceTextFiles(
  strippedProse: string,
  fencedFiles: readonly VoiceFileSummaryInput[],
  textFiles?: readonly LitePendingTextFile[],
): readonly VoiceFileSummaryInput[] {
  if (textFiles !== undefined) return textFiles;
  return [...fencedFiles, ...embeddedFileNames(strippedProse)];
}

function clipSummaryText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

function normalizeVoiceText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

export function formatVoiceSyncSummary(text: string, maxChars = VOICE_SYNC_MAX_CHARS): string {
  const cleaned = sanitizeVoiceLabel(text);
  if (!cleaned) return '';
  return clipSummaryText(`${VOICE_SYNC_PREFIX} ${cleaned}`, maxChars);
}

function joinVoiceBodyAndMeta(body: string, meta: string, budget: number): string {
  if (!body) return clipSummaryText(meta, budget);
  if (!meta) return clipSummaryText(body, budget);
  const clippedMeta = clipSummaryText(meta, Math.floor(budget / 2));
  const bodyBudget = Math.max(0, budget - clippedMeta.length - 1);
  return `${clipSummaryText(body, bodyBudget)} ${clippedMeta}`;
}

function prefixVoiceSummary(content: string, maxChars: number): string {
  if (!content) return '';
  return clipSummaryText(`${VOICE_SYNC_PREFIX} ${content}`, maxChars);
}

export function summarizeLitePayloadForVoice(payload: {
  text: string;
  images: readonly { name: string }[];
  textFiles?: readonly LitePendingTextFile[];
}): string {
  const fencedFiles = extractFencedFiles(payload.text);
  const prose = stripFencedFiles(payload.text);
  const textFiles = resolvedVoiceTextFiles(prose, fencedFiles, payload.textFiles);
  const meta = [
    formatTaggedMeta('images', payload.images.length, namedList(payload.images)),
    formatTaggedMeta('files', textFiles.length, formatVoiceFileList(textFiles)),
  ].filter(Boolean).join(' ');
  const body = sanitizeVoiceLabel(prose);
  const budget = VOICE_SYNC_MAX_CHARS - VOICE_SYNC_PREFIX.length - 1;
  return prefixVoiceSummary(joinVoiceBodyAndMeta(body, meta, budget), VOICE_SYNC_MAX_CHARS);
}
