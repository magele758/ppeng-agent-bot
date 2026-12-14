export interface WikiScope {
  userId?: string;
  tenantId?: string;
  agentId?: string;
  projectId?: string;
}

export interface WikiPageSummary {
  slug: string;
  title: string;
  summary: string;
  aliases: string[];
  links: string[];
  sourceCount: number;
  chars: number;
  updatedAt: string;
}

export interface WikiPage extends WikiPageSummary {
  content: string;
  sources: string[];
}

export interface WikiConsolidateItem {
  id: string;
  topic: string;
  title?: string;
  content: string;
  aliases?: string[];
  links?: string[];
  sourceChars?: number;
  sourceRef?: string;
}

export interface WikiConsolidateResult {
  wikiRoot: string;
  pagesWritten: string[];
  totalPages: number;
  totalWikiChars: number;
  totalSourceChars: number;
  bloatGuarded: boolean;
  indexPath: string;
}

export interface WikiRepairReport {
  wikiRoot: string;
  repointedLinks: Array<{ page: string; from: string; to: string }>;
  mergedDuplicates: Array<{ kept: string; merged: string }>;
  brokenRemaining: Array<{ page: string; target: string }>;
  pageCount: number;
  indexPath: string;
}

export interface WikiSearchHit {
  slug: string;
  title: string;
  ref: string;
  excerpt: string;
  score: number;
  links: string[];
}
