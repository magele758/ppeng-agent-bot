/**
 * Shared contracts for bounded head/outline extraction and multi-turn streaming
 * window reads / searches against original session attachments on disk.
 */

export type HeadExtractorKind =
  | 'text'
  | 'csv'
  | 'jsonl'
  | 'xlsx'
  | 'docx'
  | 'pptx'
  | 'pdf'
  | 'ole'
  | 'none';

export interface XlsxColumnSummary {
  name: string;
  nonNullCount: number;
  numericCount: number;
  min?: number;
  max?: number;
  sum?: number;
}

export interface XlsxSheetStructure {
  index: number;
  name: string;
  state?: 'visible' | 'hidden';
  ref?: string;
  rows?: number;
  cols?: number;
  rowsApprox?: boolean;
  columns: string[];
  previewRows: number;
  previewTruncated?: boolean;
  columnStats?: XlsxColumnSummary[];
}

export interface DocxHeadingItem {
  level: number;
  text: string;
  para: number;
}

export interface PdfOutlineItem {
  title: string;
  page?: number;
}

export interface HeadStructure {
  version: 1;
  extractor: HeadExtractorKind;
  encoding?: 'utf-8' | 'gbk';
  byteSize: number;
  mtimeMs?: number;
  sha256?: string;
  truncated: boolean;
  scanState: 'complete' | 'head' | 'failed';
  reason?: string;
  text?: {
    sampleLines: number;
    totalLines?: number | null;
    tailIncluded?: boolean;
  };
  csv?: {
    delimiter: 'tab' | 'comma' | 'semicolon';
    columns: string[];
    sampleRowCount: number;
    totalLines?: number | null;
    sampleTruncated?: boolean;
  };
  xlsx?: {
    sheets: XlsxSheetStructure[];
    sharedStringsTruncated?: boolean;
  };
  docx?: {
    headings: DocxHeadingItem[];
    leadParagraphs: number;
    totalParagraphs?: number;
    tables?: number;
    outlineTruncated?: boolean;
  };
  pptx?: {
    slideCount?: number;
    previewSlides: number;
  };
  pdf?: {
    version?: string;
    linearized?: boolean;
    title?: string;
    pages?: number;
    hasTextLayer?: boolean;
    outline?: PdfOutlineItem[];
  };
  ole?: {
    kind: 'xls' | 'doc' | 'unknown';
    streams: string[];
  };
}

export interface HeadExtract {
  headPreview: string;
  structure: HeadStructure;
  encoding?: 'utf-8' | 'gbk';
  status: 'ready' | 'degraded';
  statusReason?: string;
}

export interface ExtractHeadOptions {
  gbkFallback: boolean;
  headPreviewChars: number;
  headSampleLines: number;
  mimeType?: string;
}

export type AttachmentReadMode =
  | 'auto'
  | 'outline'
  | 'lines'
  | 'bytes'
  | 'sheet'
  | 'section'
  | 'pages';

export interface AttachmentReadWindowArgs {
  id?: string;
  mode?: AttachmentReadMode;
  offset?: number;
  maxChars?: number;
  startLine?: number;
  lineCount?: number;
  byteOffset?: number;
  sheet?: string | number;
  startRow?: number;
  endRow?: number;
  rowOffset?: number;
  maxRows?: number;
  columns?: string | string[];
  headerRow?: number;
  section?: string | number;
  startPara?: number;
  paraCount?: number;
  pageStart?: number;
  pageEnd?: number;
}

export interface AttachmentReadWindowInput {
  absPath: string;
  fileName: string;
  derivedDir?: string;
  sessionAttachmentsDir?: string;
  encoding?: 'utf-8' | 'gbk';
  structure?: HeadStructure;
  maxDerivedBytes?: number;
}

export interface AttachmentReadWindowResult {
  format: HeadExtractorKind;
  range: {
    sheet?: string;
    startRow?: number;
    endRow?: number;
    startLine?: number;
    endLine?: number;
    byteOffset?: number;
    nextByteOffset?: number;
    section?: string;
    startPara?: number;
    endPara?: number;
    pageStart?: number;
    pageEnd?: number;
  };
  total: {
    bytes?: number;
    rows?: number;
    lines?: number;
    paragraphs?: number;
    pages?: number;
    approx?: boolean;
  };
  content: string;
  truncated: boolean;
  next: Record<string, unknown> | null;
  source: 'original' | 'derived';
  integrity?: 'ok' | 'original_modified';
  reason?: string;
}

export type AttachmentWhereOp =
  | 'eq'
  | 'ne'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'regex';

export interface AttachmentWhereFilter {
  column: string;
  op: AttachmentWhereOp;
  value: string | number | [number, number];
}

export interface AttachmentSearchItemInput {
  id: string;
  fileName: string;
  absPath: string;
  derivedDir?: string;
  sessionAttachmentsDir?: string;
  encoding?: 'utf-8' | 'gbk';
  structure?: HeadStructure;
  maxDerivedBytes?: number;
}

export interface AttachmentSearchArgs {
  id?: string;
  query?: string;
  mode?: 'substring' | 'regex';
  caseSensitive?: boolean;
  sheet?: string | number;
  columns?: string | string[];
  where?: AttachmentWhereFilter[];
  contextLines?: number;
  maxResults?: number;
  cursor?: string;
  budgetMs?: number;
}

export interface AttachmentSearchMatch {
  id: string;
  fileName: string;
  sheet?: string;
  row?: number;
  cell?: string;
  line?: number;
  para?: number;
  section?: string;
  page?: number;
  byteOffset?: number;
  preview: string;
}

export interface AttachmentSearchResult {
  matches: AttachmentSearchMatch[];
  nextCursor?: string;
  scanned: {
    bytes: number;
    rows?: number;
    lines?: number;
    pages?: number;
    elapsedMs: number;
    complete: boolean;
  };
}
