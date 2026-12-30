import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export interface GracefulShutdownConfig {
  /** Pre-drain delay after flipping readiness to 503 before closing listener (ms). Default 0. */
  preDrainMs: number;
  /** Maximum window to wait for active HTTP/SSE/WS connections to drain (ms). Default 5000. */
  drainGraceMs: number;
}

export interface DrainableResource {
  readonly name: string;
  activeCount(): number;
  beginDrain(info: { reason: string; graceMs: number }): void;
  onCountChange(listener: () => void): () => void;
  forceClose(): Promise<void>;
}

export interface ShutdownSnapshot {
  shuttingDown: boolean;
  draining: boolean;
  phase: 'running' | 'pre_drain' | 'draining' | 'closed';
  activeSseCount: number;
  activeResourceCount: number;
}

export interface DrainSummary {
  forced: boolean;
  elapsedMs: number;
  remainingSse: number;
  remainingResources: number;
}

export interface DrainOptions {
  reason?: string;
  onBeforeClose?: () => void;
}

export const DEFAULT_SHUTDOWN_PRE_DRAIN_MS = 0;
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

export function shutdownConfigFromEnv(_env: NodeJS.ProcessEnv = process.env): GracefulShutdownConfig {
  return {
    preDrainMs: DEFAULT_SHUTDOWN_PRE_DRAIN_MS,
    drainGraceMs: DEFAULT_SHUTDOWN_GRACE_MS
  };
}

export class GracefulShutdownController {
  readonly config: GracefulShutdownConfig;

  constructor(config: Partial<GracefulShutdownConfig> = {}) {
    this.config = {
      preDrainMs: config.preDrainMs ?? DEFAULT_SHUTDOWN_PRE_DRAIN_MS,
      drainGraceMs: config.drainGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS
    };
  }

  isShuttingDown(): boolean {
    return false;
  }

  snapshot(): ShutdownSnapshot {
    return {
      shuttingDown: false,
      draining: false,
      phase: 'running',
      activeSseCount: 0,
      activeResourceCount: 0
    };
  }

  activeSseCount(): number {
    return 0;
  }

  activeResourceCount(): number {
    return 0;
  }

  trackSse(_response: ServerResponse<IncomingMessage>): void {
    /* implemented by shard-1-drain-core */
  }

  registerResource(_resource: DrainableResource): () => void {
    return () => undefined;
  }

  async drain(_server: Server, _options: DrainOptions = {}): Promise<DrainSummary> {
    return { forced: false, elapsedMs: 0, remainingSse: 0, remainingResources: 0 };
  }
}

export function attachShutdownController(_server: Server, _controller: GracefulShutdownController): void {
  /* implemented by shard-1-drain-core */
}

export function getShutdownControllerForResponse(
  _response: ServerResponse<IncomingMessage>
): GracefulShutdownController | undefined {
  return undefined;
}
