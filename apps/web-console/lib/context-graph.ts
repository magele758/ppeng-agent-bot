export interface ContextGraphSettings {
  enabled: boolean;
  botPruneIngest: boolean;
  botTurnRecall: boolean;
  botRoomSync: boolean;
  botForkSync: boolean;
  turnRecallMaxChars: number;
  timeoutMs: number;
}

export interface ContextGraphConnectionInfo {
  configured: boolean;
  endpointHost: string | null;
}

export interface ContextGraphHealthStatus {
  configured: boolean;
  reachable: boolean;
  endpointHost: string | null;
  service: string | null;
  version: string | null;
  latencyMs: number | null;
  error?: string;
}

/** Extra fields the settings route may return next to `settings` (read as `effective`). */
export interface ContextGraphMeta {
  connection?: ContextGraphConnectionInfo | null;
}

export const DEFAULT_CONTEXT_GRAPH_SETTINGS: ContextGraphSettings = {
  enabled: true,
  botPruneIngest: true,
  botTurnRecall: true,
  botRoomSync: true,
  botForkSync: true,
  turnRecallMaxChars: 600,
  timeoutMs: 1500,
};

export type ContextGraphToggleKey = 'enabled' | 'botPruneIngest' | 'botTurnRecall' | 'botRoomSync' | 'botForkSync';
export type ContextGraphSelectKey = 'turnRecallMaxChars' | 'timeoutMs';
export type ContextGraphConnectionState = 'unknown' | 'notConfigured' | 'configured' | 'configuredWithHost';
export type ContextGraphHealthState = 'notConfigured' | 'reachable' | 'unreachable';

/** Values offered in the Lab. The API clamps any whole number into its own range. */
export const CONTEXT_GRAPH_RECALL_CHAR_CHOICES = [300, 600, 900, 1200, 1600] as const;
export const CONTEXT_GRAPH_TIMEOUT_CHOICES = [500, 1000, 1500, 3000, 5000] as const;

type Option = { value: string; label: string };

function numberOptions(choices: readonly number[], current: number): Option[] {
  const values = new Set<number>([...choices, current]);
  return [...values].sort((a, b) => a - b).map((value) => ({ value: String(value), label: String(value) }));
}

/** Offered values plus the saved one, so a value set through the API still shows as selected. */
export function contextGraphRecallCharOptions(current: number): Option[] {
  return numberOptions(CONTEXT_GRAPH_RECALL_CHAR_CHOICES, current);
}

/** Offered values plus the saved one, so a value set through the API still shows as selected. */
export function contextGraphTimeoutOptions(current: number): Option[] {
  return numberOptions(CONTEXT_GRAPH_TIMEOUT_CHOICES, current);
}

export function contextGraphConnectionOf(meta: ContextGraphMeta | null | undefined): ContextGraphConnectionInfo | null {
  return meta?.connection ?? null;
}

export function contextGraphConnectionFromHealth(health: ContextGraphHealthStatus): ContextGraphConnectionInfo {
  return { configured: health.configured, endpointHost: health.endpointHost };
}

export function contextGraphConnectionState(connection: ContextGraphConnectionInfo | null): ContextGraphConnectionState {
  if (!connection) return 'unknown';
  if (!connection.configured) return 'notConfigured';
  return connection.endpointHost ? 'configuredWithHost' : 'configured';
}

export function contextGraphHealthState(health: ContextGraphHealthStatus): ContextGraphHealthState {
  if (!health.configured) return 'notConfigured';
  return health.reachable ? 'reachable' : 'unreachable';
}

export function contextGraphHealthVars(health: ContextGraphHealthStatus): Record<string, string> {
  return {
    latency: String(health.latencyMs ?? '-'),
    error: health.error ?? '-',
  };
}
