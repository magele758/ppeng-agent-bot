import { channel } from 'node:diagnostics_channel';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { registerSseServerTracker, sseSend } from './http-utils.js';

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
export const MAX_SHUTDOWN_DELAY_MS = 86_400_000;

function sanitizeDelayMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number') return fallback;
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_SHUTDOWN_DELAY_MS ? value : fallback;
}

function parseDelayMs(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  return sanitizeDelayMs(Number(raw), fallback);
}

export function shutdownConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GracefulShutdownConfig {
  return {
    preDrainMs: parseDelayMs(env.RAW_AGENT_SHUTDOWN_PRE_DRAIN_MS, DEFAULT_SHUTDOWN_PRE_DRAIN_MS),
    drainGraceMs: parseDelayMs(env.RAW_AGENT_SHUTDOWN_GRACE_MS, DEFAULT_SHUTDOWN_GRACE_MS)
  };
}

type DrainInfo = Parameters<DrainableResource['beginDrain']>[0];
interface ResourceRegistration {
  unregister: () => void;
  unsubscribe?: () => void;
}

const shutdownControllers = new WeakMap<Server, GracefulShutdownController>();
const httpResponseFinish = channel('http.server.response.finish');
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function scheduleTimeout(callback: () => void, delayMs: number): () => void {
  let remainingMs = delayMs;
  let timer: NodeJS.Timeout;
  function schedule(): void {
    // Node rounds larger timer delays down to 1 ms.
    const chunkMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    timer = setTimeout(() => {
      remainingMs -= chunkMs;
      if (remainingMs > 0) schedule();
      else callback();
    }, chunkMs);
  }
  schedule();
  return () => clearTimeout(timer);
}

function reapIdleHttpConnections(server: Server): () => void {
  const onResponseFinish = (message: unknown): void => {
    if ((message as { server?: Server } | null)?.server !== server) return;
    // Keep-alive sockets can become idle after close() has swept the server.
    // Node publishes this event before finishing its response bookkeeping.
    queueMicrotask(() => server.closeIdleConnections?.());
  };
  httpResponseFinish.subscribe(onResponseFinish);
  return () => { httpResponseFinish.unsubscribe(onResponseFinish); };
}

export class GracefulShutdownController {
  readonly config: GracefulShutdownConfig;
  private phase: ShutdownSnapshot['phase'] = 'running';
  private readonly activeSse = new Set<ServerResponse>();
  private readonly resources = new Set<DrainableResource>();
  private readonly resourceRegistrations = new Map<DrainableResource, ResourceRegistration>();
  private activeDrainPromise?: Promise<DrainSummary>;
  private activeServer?: Server;
  private drainInfo?: DrainInfo;
  private onDrainProgress?: () => void;

  constructor(config: Partial<GracefulShutdownConfig> = {}) {
    this.config = {
      preDrainMs: sanitizeDelayMs(config.preDrainMs, DEFAULT_SHUTDOWN_PRE_DRAIN_MS),
      drainGraceMs: sanitizeDelayMs(config.drainGraceMs, DEFAULT_SHUTDOWN_GRACE_MS)
    };
  }

  isShuttingDown(): boolean {
    return this.phase !== 'running';
  }

  snapshot(): ShutdownSnapshot {
    return {
      shuttingDown: this.isShuttingDown(),
      draining: this.phase === 'draining',
      phase: this.phase,
      activeSseCount: this.activeSseCount(),
      activeResourceCount: this.activeResourceCount()
    };
  }

  activeSseCount(): number {
    return this.activeSse.size;
  }

  activeResourceCount(): number {
    let count = 0;
    for (const resource of this.resources) count += resource.activeCount();
    return count;
  }

  trackSse(response: ServerResponse<IncomingMessage>): void {
    if (response.destroyed || response.writableEnded || this.activeSse.has(response)) return;
    this.activeSse.add(response);
    const onDone = (): void => {
      response.off('close', onDone);
      response.off('finish', onDone);
      response.off('error', onDone);
      if (this.activeSse.delete(response)) this.sseFinished();
    };
    response.once('close', onDone);
    response.once('finish', onDone);
    response.once('error', onDone);
    if (this.drainInfo) sseSend(response, 'draining', this.drainInfo);
  }

  private sseFinished(): void {
    if (this.phase === 'draining') this.activeServer?.closeIdleConnections?.();
    this.onDrainProgress?.();
  }

  registerResource(resource: DrainableResource): () => void {
    const existing = this.resourceRegistrations.get(resource);
    if (existing) return existing.unregister;
    const registration: ResourceRegistration = {
      unregister: () => {
        if (this.resourceRegistrations.get(resource) !== registration) return;
        this.resources.delete(resource);
        this.resourceRegistrations.delete(resource);
        registration.unsubscribe?.();
        this.onDrainProgress?.();
      }
    };
    this.resources.add(resource);
    this.resourceRegistrations.set(resource, registration);
    if (this.drainInfo) this.beginResourceDrain(resource, this.drainInfo);
    return registration.unregister;
  }

  drain(server: Server, options: DrainOptions = {}): Promise<DrainSummary> {
    if (this.activeDrainPromise) return this.activeDrainPromise;
    const startedAt = Date.now();
    this.phase = 'pre_drain';
    this.activeServer = server;
    // Publish the promise before running the hook, which can re-enter drain().
    let start!: () => void;
    this.activeDrainPromise = new Promise<DrainSummary>((resolve, reject) => {
      start = () => { this.runDrain(server, options, startedAt).then(resolve, reject); };
    });
    start();
    return this.activeDrainPromise;
  }

  private async runDrain(server: Server, options: DrainOptions, startedAt: number): Promise<DrainSummary> {
    try {
      options.onBeforeClose?.();
      if (this.config.preDrainMs > 0) {
        await new Promise<void>((resolve) => { scheduleTimeout(resolve, this.config.preDrainMs); });
      }
      this.beginDrain(options.reason ?? 'server_shutdown');
      const forced = await this.waitForDrain(server);
      const remainingSse = this.activeSseCount();
      const remainingResources = this.activeResourceCount();
      if (forced) this.forceCloseHttp(server);
      await this.forceCloseResources();
      return {
        forced,
        elapsedMs: Date.now() - startedAt,
        remainingSse,
        remainingResources
      };
    } finally {
      this.finishDrain();
    }
  }

  private beginDrain(reason: string): void {
    this.phase = 'draining';
    const info = { reason, graceMs: this.config.drainGraceMs };
    this.drainInfo = info;
    for (const response of this.activeSse) sseSend(response, 'draining', info);
    for (const resource of this.resources) this.beginResourceDrain(resource, info);
  }

  private beginResourceDrain(resource: DrainableResource, info: DrainInfo): void {
    const registration = this.resourceRegistrations.get(resource);
    if (!registration || registration.unsubscribe) return;
    resource.beginDrain(info);
    if (this.resourceRegistrations.get(resource) !== registration) return;
    registration.unsubscribe = resource.onCountChange(() => this.onDrainProgress?.());
  }

  private waitForDrain(server: Server): Promise<boolean> {
    let cleanup = (): void => {};
    const wait = new Promise<boolean>((resolve, reject) => {
      let serverClosed = false;
      this.onDrainProgress = () => {
        if (serverClosed && this.activeSse.size === 0 && this.activeResourceCount() === 0) resolve(false);
      };
      const cancelDeadline = scheduleTimeout(() => resolve(true), this.config.drainGraceMs);
      const stopReaping = reapIdleHttpConnections(server);
      cleanup = () => {
        this.onDrainProgress = undefined;
        cancelDeadline();
        stopReaping();
      };
      server.close((error?: NodeJS.ErrnoException) => {
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(error);
          return;
        }
        serverClosed = true;
        this.onDrainProgress?.();
      });
      server.closeIdleConnections?.();
    });
    return wait.finally(cleanup);
  }

  private forceCloseHttp(server: Server): void {
    for (const response of this.activeSse) {
      response.end();
      response.destroy();
      this.activeSse.delete(response);
    }
    server.closeAllConnections?.();
  }

  private async forceCloseResources(): Promise<void> {
    const results = await Promise.allSettled(Array.from(this.resources, async (resource) => resource.forceClose()));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(failures.map((failure) => failure.reason), 'Failed to close drainable resources');
    }
  }

  private finishDrain(): void {
    this.phase = 'closed';
    this.activeServer = undefined;
    this.drainInfo = undefined;
    const failures: unknown[] = [];
    for (const registration of this.resourceRegistrations.values()) {
      const unsubscribe = registration.unsubscribe;
      registration.unsubscribe = undefined;
      try {
        unsubscribe?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Failed to unsubscribe drainable resources');
  }
}

export function attachShutdownController(server: Server, controller: GracefulShutdownController): void {
  shutdownControllers.set(server, controller);
  registerSseServerTracker(server, (response) => controller.trackSse(response));
}

export function getShutdownControllerForResponse(
  response: ServerResponse<IncomingMessage>
): GracefulShutdownController | undefined {
  const server = (response.socket as { server?: Server } | null)?.server;
  return server ? shutdownControllers.get(server) : undefined;
}
