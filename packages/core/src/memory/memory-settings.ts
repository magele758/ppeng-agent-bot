/**
 * Memory + Context Compiler Lab settings.
 * Persisted in daemon_control KV. No new RAW_AGENT_* feature switches.
 */

import { parseMemoryEmbeddingMode, type MemoryEmbeddingMode } from '../config/effective-config.js';
import { nowIso } from '../id.js';

export const MEMORY_SETTINGS_KEY = 'memory_settings';

export type MemoryCuratorMode = 'inline' | 'observe_only' | 'off';
export type MemoryCompilerMode = 'full' | 'index';
export type MemorySteeringMode = 'auto' | 'light' | 'strict';

export interface MemorySettings {
  /** inline = async curate; observe_only = record only; off = skip curator. */
  curatorMode: MemoryCuratorMode;
  /** Extract semantic facts at turn end. */
  dialogueExtract: boolean;
  /** Distill facts + journal after curator accept (throttled). */
  dreamerEnabled: boolean;
  /** Compile four-slot appendix by query in prepareTurnInput. */
  compilerEnabled: boolean;
  /**
   * Context compiler top-layer mode:
   * - `full`: classic four-slot prose pack (default for backward compatibility).
   * - `index`: compact dashboard + on-demand index pointers with tier promotion/demotion.
   */
  compilerMode: MemoryCompilerMode;
  /**
   * Model-aware memory steering:
   * - `auto`: adaptive balance.
   * - `light`: frontier models judge salience freely (safety guardrails still enforced).
   * - `strict`: explicit check-memory-before-answering nudge + strict depth gates.
   */
  steeringMode: MemorySteeringMode;
  /** Maintain incremental Markdown memory wiki pages + link repair. */
  wikiEnabled: boolean;
  /** Optional external Markdown/Obsidian root directory for memory wiki mount. */
  wikiDir?: string;
  /**
   * Embedding recall mode (RRF with FTS). `auto` follows config: on when a dedicated
   * `RAW_AGENT_EMBEDDING_*` upstream is configured, otherwise lexical FTS. `on` / `off` are explicit.
   */
  embeddingRecallMode: MemoryEmbeddingMode;
  /** Derived: `embeddingRecallMode === 'on'`. Kept for older clients; PATCH still accepts it (true→on, false→off). */
  embeddingRecall: boolean;
  /** Min distinct tools before a task memory is worth writing. */
  minTaskTools: number;
  updatedAt: string;
}

export interface MemorySettingsPatch {
  curatorMode?: MemoryCuratorMode;
  dialogueExtract?: boolean;
  dreamerEnabled?: boolean;
  compilerEnabled?: boolean;
  compilerMode?: MemoryCompilerMode;
  steeringMode?: MemorySteeringMode;
  wikiEnabled?: boolean;
  wikiDir?: string | null;
  embeddingRecall?: boolean;
  embeddingRecallMode?: MemoryEmbeddingMode;
  minTaskTools?: number;
}

export interface MemorySettingsStore {
  getDaemonControl(key: string): unknown;
  setDaemonControl?(key: string, value: unknown): void;
}

const CURATOR_MODES: readonly MemoryCuratorMode[] = ['inline', 'observe_only', 'off'];
const COMPILER_MODES: readonly MemoryCompilerMode[] = ['full', 'index'];
const STEERING_MODES: readonly MemorySteeringMode[] = ['auto', 'light', 'strict'];

export function parseCuratorMode(raw: unknown): MemoryCuratorMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return (CURATOR_MODES as readonly string[]).includes(v) ? (v as MemoryCuratorMode) : undefined;
}

export function parseCompilerMode(raw: unknown): MemoryCompilerMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return (COMPILER_MODES as readonly string[]).includes(v) ? (v as MemoryCompilerMode) : undefined;
}

export function parseSteeringMode(raw: unknown): MemorySteeringMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return (STEERING_MODES as readonly string[]).includes(v) ? (v as MemorySteeringMode) : undefined;
}

export function parseWikiDir(raw: unknown): string | undefined {
  if (raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function parseMinTaskTools(raw: unknown): number | undefined {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > 20) return undefined;
  return n;
}

export function defaultMemorySettings(): MemorySettings {
  return {
    curatorMode: 'inline',
    dialogueExtract: true,
    dreamerEnabled: false,
    compilerEnabled: true,
    compilerMode: 'full',
    steeringMode: 'auto',
    wikiEnabled: true,
    wikiDir: undefined,
    embeddingRecallMode: 'auto',
    embeddingRecall: false,
    minTaskTools: 3,
    updatedAt: nowIso()
  };
}

/**
 * 旧数据只有布尔 `embeddingRecall`：true→on；false 视为用户明确关过→off（向后兼容，显式值优先）。
 * 想回到「跟随配置」需在 Lab 里选 auto。
 */
function resolveEmbeddingRecallMode(raw: Partial<MemorySettings>): MemoryEmbeddingMode {
  const parsed = parseMemoryEmbeddingMode(raw.embeddingRecallMode);
  if (parsed) return parsed;
  if (raw.embeddingRecall === true) return 'on';
  if (raw.embeddingRecall === false) return 'off';
  return 'auto';
}

export function normalizeMemorySettings(raw: Partial<MemorySettings> | null | undefined): MemorySettings {
  const base = defaultMemorySettings();
  if (!raw || typeof raw !== 'object') return base;
  const embeddingRecallMode = resolveEmbeddingRecallMode(raw);
  return {
    curatorMode: parseCuratorMode(raw.curatorMode) ?? base.curatorMode,
    dialogueExtract: raw.dialogueExtract !== undefined ? Boolean(raw.dialogueExtract) : base.dialogueExtract,
    dreamerEnabled: raw.dreamerEnabled !== undefined ? Boolean(raw.dreamerEnabled) : base.dreamerEnabled,
    compilerEnabled: raw.compilerEnabled !== undefined ? Boolean(raw.compilerEnabled) : base.compilerEnabled,
    compilerMode: parseCompilerMode(raw.compilerMode) ?? base.compilerMode,
    steeringMode: parseSteeringMode(raw.steeringMode) ?? base.steeringMode,
    wikiEnabled: raw.wikiEnabled !== undefined ? Boolean(raw.wikiEnabled) : base.wikiEnabled,
    wikiDir: raw.wikiDir === undefined ? base.wikiDir : parseWikiDir(raw.wikiDir),
    embeddingRecallMode,
    embeddingRecall: embeddingRecallMode === 'on',
    minTaskTools: parseMinTaskTools(raw.minTaskTools) ?? base.minTaskTools,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt
  };
}

function isReadStore(store: unknown): store is MemorySettingsStore {
  return !!store && typeof (store as MemorySettingsStore).getDaemonControl === 'function';
}

export function hasPersistedMemorySettings(
  store: { getDaemonControl?(key: string): unknown } | undefined
): boolean {
  if (!isReadStore(store)) return false;
  return store.getDaemonControl(MEMORY_SETTINGS_KEY) != null;
}

export function readMemorySettings(store: MemorySettingsStore): MemorySettings {
  const saved = store.getDaemonControl(MEMORY_SETTINGS_KEY);
  if (!saved) return defaultMemorySettings();
  return normalizeMemorySettings(saved as Partial<MemorySettings>);
}

export function writeMemorySettings(store: MemorySettingsStore, patch: MemorySettingsPatch): MemorySettings {
  if (typeof store.setDaemonControl !== 'function') {
    throw new Error('memory settings store cannot persist');
  }
  const current = readMemorySettings(store);
  const { embeddingRecall: legacyEmbedding, embeddingRecallMode: patchMode, wikiDir: patchWikiDir, ...rest } = patch;
  const embeddingRecallMode: MemoryEmbeddingMode =
    patchMode ?? (legacyEmbedding === undefined ? current.embeddingRecallMode : legacyEmbedding ? 'on' : 'off');
  const next = normalizeMemorySettings({
    ...current,
    ...rest,
    wikiDir: patchWikiDir === undefined ? current.wikiDir : parseWikiDir(patchWikiDir),
    embeddingRecallMode,
    updatedAt: nowIso()
  });
  store.setDaemonControl(MEMORY_SETTINGS_KEY, next);
  return next;
}

export function resolveMemorySettings(store?: { getDaemonControl?(key: string): unknown }): MemorySettings {
  if (!isReadStore(store)) return defaultMemorySettings();
  return readMemorySettings(store);
}
