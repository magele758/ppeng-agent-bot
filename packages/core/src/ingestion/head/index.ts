import { stat } from 'node:fs/promises';
import type {
  AttachmentReadWindowArgs,
  AttachmentReadWindowInput,
  AttachmentReadWindowResult,
  AttachmentSearchArgs,
  AttachmentSearchItemInput,
  AttachmentSearchResult,
  ExtractHeadOptions,
  HeadExtract
} from '../head-types.js';

export async function extractHead(
  absPath: string,
  _fileName: string,
  _options?: Partial<ExtractHeadOptions>
): Promise<HeadExtract> {
  const info = await stat(absPath);
  return {
    headPreview: '',
    structure: {
      version: 1,
      extractor: 'none',
      byteSize: info.size,
      mtimeMs: info.mtimeMs,
      truncated: false,
      scanState: 'head'
    },
    status: 'ready'
  };
}

export async function readAttachmentWindow(
  input: AttachmentReadWindowInput,
  _args: AttachmentReadWindowArgs
): Promise<AttachmentReadWindowResult> {
  const info = await stat(input.absPath);
  return {
    format: input.structure?.extractor ?? 'none',
    range: {},
    total: { bytes: info.size },
    content: '',
    truncated: false,
    next: null,
    source: 'original',
    integrity: 'ok'
  };
}

export async function searchAttachmentContent(
  _items: AttachmentSearchItemInput[],
  _args: AttachmentSearchArgs
): Promise<AttachmentSearchResult> {
  return {
    matches: [],
    scanned: { bytes: 0, elapsedMs: 0, complete: true }
  };
}
