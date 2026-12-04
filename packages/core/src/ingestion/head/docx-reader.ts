import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  DocxHeadingItem,
  ExtractHeadOptions,
  HeadExtract,
  HeadStructure
} from '../head-types.js';
import {
  boundedInt, makeWindow, maxWindowChars, previewSlice, scanExhausted, type SearchPosition, type SearchScan
} from './common.js';
import { xmlEvents } from './xml.js';
import { openZip, type ZipArchive, type ZipEntry } from './zip-random.js';

const HEAD_XML_BYTES = 1024 * 1024;
const MAX_PARAGRAPH_CHARS = 128 * 1024;
const MAX_HEADINGS = 250;
const HEADING_CHARS = 320;

interface Paragraph {
  number: number;
  text: string;
  level?: number;
  truncated: boolean;
}

interface DocumentReadOptions {
  maxBytes: number;
  signal?: AbortSignal;
  onTable?: () => void;
  onBytes?: (length: number) => void;
}

async function findDocument(archive: ZipArchive, signal?: AbortSignal): Promise<ZipEntry> {
  const entry = await archive.find('word/document.xml', signal);
  if (!entry) throw new Error('DOCX 缺少正文 word/document.xml，无法读取。');
  return entry;
}

async function* documentChunks(archive: ZipArchive, entry: ZipEntry, options: DocumentReadOptions) {
  for await (const chunk of archive.stream(entry, options.maxBytes, options.signal)) {
    options.onBytes?.(chunk.length);
    yield chunk;
  }
}

function styleLevel(value: string | undefined): number | undefined {
  const match = /^(?:Heading|标题)\s*([1-9])$/iu.exec(value ?? '');
  return match ? Number(match[1]) : undefined;
}

function appendParagraph(paragraph: Paragraph, value: string): void {
  const room = MAX_PARAGRAPH_CHARS - paragraph.text.length;
  paragraph.text += value.slice(0, room);
  paragraph.truncated ||= value.length > room;
}

async function* documentParagraphs(
  archive: ZipArchive,
  entry: ZipEntry,
  options: DocumentReadOptions
): AsyncGenerator<Paragraph> {
  let depth = 0;
  let bodyDepth = 0;
  let paragraphDepth = 0;
  let textDepth = 0;
  let paragraph: Paragraph | undefined;
  let number = 0;
  for await (const event of xmlEvents(documentChunks(archive, entry, options))) {
    if (event.type === 'text') {
      if (paragraph && textDepth) appendParagraph(paragraph, event.text);
      continue;
    }
    if (event.type === 'start') {
      depth++;
      if (event.name === 'body' && !bodyDepth) bodyDepth = depth;
      if (!bodyDepth) continue;
      if (event.name === 'tbl') options.onTable?.();
      if (event.name === 'p' && !paragraph) {
        paragraphDepth = depth;
        paragraph = { number: ++number, text: '', truncated: false };
        continue;
      }
      if (!paragraph) continue;
      switch (event.name) {
        case 'pStyle':
          paragraph.level ??= styleLevel(event.attrs.val);
          break;
        case 'outlineLvl': {
          const level = event.attrs.val;
          if (level && /^[0-8]$/u.test(level)) paragraph.level = Number(level) + 1;
          break;
        }
        case 't':
          textDepth = depth;
          break;
        case 'tab':
          appendParagraph(paragraph, '\t');
          break;
        case 'br':
        case 'cr':
          appendParagraph(paragraph, '\n');
          break;
      }
      continue;
    }
    if (depth === textDepth) textDepth = 0;
    if (depth === paragraphDepth && paragraph) {
      yield paragraph;
      paragraph = undefined;
      paragraphDepth = 0;
    }
    if (depth === bodyDepth) bodyDepth = 0;
    depth--;
  }
}

function headingFrom(paragraph: Paragraph): DocxHeadingItem | undefined {
  const title = paragraph.text.trim();
  if (!paragraph.level || !title) return undefined;
  return { level: paragraph.level, text: previewSlice(title, HEADING_CHARS), para: paragraph.number };
}

export async function extractDocxHead(
  absPath: string,
  structure: HeadStructure,
  options: ExtractHeadOptions
): Promise<HeadExtract> {
  const archive = await openZip(absPath);
  try {
    const entry = await findDocument(archive);
    const headings: DocxHeadingItem[] = [];
    let outlineTruncated = entry.size > HEAD_XML_BYTES;
    let paragraphs = 0;
    let tables = 0;
    let leadParagraphs = 0;
    let headPreview = '';
    let previewTruncated = false;
    for await (const paragraph of documentParagraphs(archive, entry, {
      maxBytes: HEAD_XML_BYTES,
      onTable: () => { tables++; }
    })) {
      paragraphs++;
      const heading = headingFrom(paragraph);
      if (heading && headings.length < MAX_HEADINGS) headings.push(heading);
      else if (heading) outlineTruncated = true;
      if (!paragraph.text) continue;
      if (leadParagraphs >= options.headSampleLines || headPreview.length >= options.headPreviewChars) {
        previewTruncated = true;
        continue;
      }
      const excerpt = headPreview ? '\n' + paragraph.text : paragraph.text;
      const room = options.headPreviewChars - headPreview.length;
      headPreview += previewSlice(excerpt, room);
      leadParagraphs++;
      previewTruncated ||= excerpt.length > room || paragraph.truncated;
    }
    return {
      headPreview,
      structure: {
        ...structure,
        extractor: 'docx',
        scanState: entry.size <= HEAD_XML_BYTES ? 'complete' : 'head',
        truncated: outlineTruncated || previewTruncated,
        docx: {
          headings,
          leadParagraphs,
          totalParagraphs: entry.size <= HEAD_XML_BYTES ? paragraphs : undefined,
          tables,
          outlineTruncated
        }
      },
      status: 'ready'
    };
  } finally {
    await archive.close();
  }
}

function sectionMatches(section: string | number, title: string, index: number): boolean {
  if (typeof section === 'number') return Math.max(1, section) === index;
  return section.trim().normalize().toLowerCase() === title.normalize().toLowerCase();
}

function nextParagraph(
  args: AttachmentReadWindowArgs,
  startPara: number,
  paraCount: number,
  offset = 0
): Record<string, unknown> {
  return {
    mode: args.section === undefined ? 'lines' : 'section',
    section: args.section,
    startPara,
    paraCount,
    maxChars: args.maxChars === undefined ? undefined : maxWindowChars(args),
    offset
  };
}

export async function readDocxWindow(
  input: AttachmentReadWindowInput,
  args: AttachmentReadWindowArgs,
  structure: HeadStructure
): Promise<AttachmentReadWindowResult> {
  const result = makeWindow('docx', structure.byteSize);
  if (structure.docx?.totalParagraphs !== undefined) result.total.paragraphs = structure.docx.totalParagraphs;
  const windowChars = maxWindowChars(args);
  const startPara = boundedInt(args.startPara, 1, 1, Number.MAX_SAFE_INTEGER);
  const paraCount = boundedInt(args.paraCount, args.section === undefined ? 40 : 100, 1, 500);
  const offset = boundedInt(args.offset, 0, 0, MAX_PARAGRAPH_CHARS);
  let section: DocxHeadingItem | undefined;
  let sectionNumber = 0;
  let included = 0;
  let lastParagraph = 0;
  const archive = await openZip(input.absPath);
  try {
    const entry = await findDocument(archive);
    for await (const paragraph of documentParagraphs(archive, entry, { maxBytes: entry.size })) {
      lastParagraph = paragraph.number;
      const heading = headingFrom(paragraph);
      if (heading) sectionNumber++;
      if (args.section !== undefined) {
        if (!section) {
          if (!heading || !sectionMatches(args.section, paragraph.text.trim(), sectionNumber)) continue;
          section = heading;
          result.range.section = heading.text;
        } else if (heading && heading.level <= section.level) {
          return result;
        }
      }
      if (paragraph.number < startPara) continue;
      const at = included === 0 ? offset : 0;
      const separator = included === 0 ? '' : '\n';
      const room = windowChars - result.content.length - separator.length;
      if (included >= paraCount || (included > 0 && paragraph.text.length > room)) {
        result.next = nextParagraph(args, paragraph.number, paraCount);
        result.truncated = true;
        return result;
      }
      result.range.startPara ??= paragraph.number;
      result.range.endPara = paragraph.number;
      const piece = previewSlice(paragraph.text.slice(at), room);
      result.content += separator + piece;
      included++;
      if (paragraph.text.length - at > room) {
        const consumed = piece.length || (paragraph.text.codePointAt(at)! > 0xffff ? 2 : 1);
        result.next = nextParagraph(args, paragraph.number, paraCount, at + consumed);
        result.truncated = true;
        return result;
      }
      result.truncated ||= paragraph.truncated;
    }
    result.total.paragraphs ??= lastParagraph;
    if (args.section !== undefined && !section) result.reason = '未找到指定的 DOCX 章节。';
    return result;
  } finally {
    await archive.close();
  }
}

export async function searchDocx(
  item: AttachmentSearchItemInput,
  _args: AttachmentSearchArgs,
  position: SearchPosition,
  scan: SearchScan
): Promise<SearchPosition | undefined> {
  let para = position.para ?? 1;
  let section: string | undefined;
  const archive = await openZip(item.absPath);
  try {
    const entry = await findDocument(archive, scan.signal);
    for await (const paragraph of documentParagraphs(archive, entry, {
      maxBytes: entry.size,
      signal: scan.signal,
      onBytes: (length) => { scan.bytes += length; }
    })) {
      if (paragraph.number < para) {
        section = headingFrom(paragraph)?.text ?? section;
        continue;
      }
      if (scanExhausted(scan)) return { para };
      section = headingFrom(paragraph)?.text ?? section;
      para = paragraph.number + 1;
      scan.lines++;
      if (scan.query(paragraph.text)) {
        scan.matches.push({
          id: item.id,
          fileName: item.fileName,
          para: paragraph.number,
          section,
          preview: previewSlice(paragraph.text, 320)
        });
      }
    }
    if (scan.signal.aborted) return { para };
    return undefined;
  } catch (error) {
    if (scan.signal.aborted) return { para };
    throw error;
  } finally {
    await archive.close();
  }
}
