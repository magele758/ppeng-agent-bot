import { setTimeout as delay } from 'node:timers/promises';

const MAX_FALLBACK_MS = 300_000;
const DEFAULT_RETRY_INTERVAL_MS = 50;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 5_000;

export function parseDeferBackgroundTasks(env: NodeJS.ProcessEnv): boolean {
  const raw = env.RAW_AGENT_DEFER_BACKGROUND_TASKS?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function resolveBackgroundActivationFallbackMs(env: NodeJS.ProcessEnv, drainGraceMs: number): number {
  const raw = env.RAW_AGENT_DEFER_BACKGROUND_FALLBACK_MS?.trim();
  const configured = raw ? Number(raw) : NaN;
  if (Number.isInteger(configured) && configured >= 0 && configured <= MAX_FALLBACK_MS) return configured;
  return Math.max(drainGraceMs + 10_000, 30_000);
}

interface BackgroundTaskCoordinatorOptions {
  defer: boolean;
  fallbackMs: number;
  retryIntervalMs?: number;
  acquireTimeoutMs?: number;
  tryAcquireOwnership: () => boolean;
  onActivate: () => Promise<void> | void;
  onStop?: () => void;
  log?: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
    error(...args: unknown[]): void;
  };
}

/** Starts daemon background work once a warm slot has acquired runtime ownership. */
export class BackgroundTaskCoordinator {
  private readonly options: BackgroundTaskCoordinatorOptions;
  private readonly shutdown = new AbortController();
  private readonly retryIntervalMs: number;
  private readonly acquireTimeoutMs: number;
  private active = false;
  private inFlight?: Promise<boolean>;
  private fallbackTimer?: ReturnType<typeof setTimeout>;

  constructor(options: BackgroundTaskCoordinatorOptions) {
    this.options = options;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  }

  isActive(): boolean {
    return this.active;
  }

  isDeferred(): boolean {
    return this.options.defer && !this.active && !this.isStopped();
  }

  isStopped(): boolean {
    return this.shutdown.signal.aborted;
  }

  async startImmediate(): Promise<void> {
    if (this.options.defer || this.active || this.isStopped()) return;
    await (this.inFlight ?? this.startAttempt(() => this.activate('startup')));
  }

  armStandby(): void {
    this.scheduleFallback(this.options.fallbackMs);
  }

  requestActivation(source: string): Promise<boolean> {
    if (this.isStopped()) return Promise.resolve(false);
    if (this.inFlight) return this.inFlight;
    if (this.active) return Promise.resolve(true);
    return this.startAttempt(() => this.acquireAndActivate(source));
  }

  stop(): void {
    if (this.isStopped()) return;
    this.active = false;
    this.shutdown.abort();
    this.clearFallback();
    this.options.onStop?.();
  }

  private startAttempt(run: () => Promise<boolean>): Promise<boolean> {
    // Publish the shared promise before calling any user-supplied hooks.
    const attempt = Promise.resolve().then(run).finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = attempt;
    return attempt;
  }

  private async acquireAndActivate(source: string): Promise<boolean> {
    try {
      if (!(await this.acquireOwnership())) {
        if (!this.isStopped()) {
          this.options.log?.warn('Background task ownership unavailable', { source });
          this.clearFallback();
          this.scheduleFallbackRetry();
        }
        return false;
      }
      return await this.activate(source);
    } catch (error) {
      if (this.isStopped()) return false;
      this.options.log?.error('Daemon background task activation failed', { source, error });
      // Clear any long initial fallback timer so recovery retries promptly.
      this.clearFallback();
      this.scheduleFallbackRetry();
      return false;
    }
  }

  private async acquireOwnership(): Promise<boolean> {
    const deadline = performance.now() + this.acquireTimeoutMs;
    while (!this.isStopped()) {
      if (this.options.tryAcquireOwnership()) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      await delay(Math.min(this.retryIntervalMs, remaining), undefined, { signal: this.shutdown.signal });
      if (performance.now() >= deadline) return false;
    }
    return false;
  }

  private async activate(source: string): Promise<boolean> {
    if (this.isStopped()) return false;
    this.clearFallback();
    await this.options.onActivate();
    if (this.isStopped()) return false;
    this.active = true;
    this.options.log?.info('Daemon background tasks activated', { source });
    return true;
  }

  private scheduleFallback(ms: number): void {
    if (!this.isDeferred() || this.fallbackTimer) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      // This can join an explicit activation already in flight. Either way,
      // keep retrying after the shared attempt ends if the slot remains on standby.
      void this.requestActivation('fallback_timer').then((activated) => {
        if (!activated) this.scheduleFallbackRetry();
      });
    }, ms).unref();
  }

  private scheduleFallbackRetry(): void {
    this.scheduleFallback(Math.max(this.retryIntervalMs * 10, 500));
  }

  private clearFallback(): void {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }
}
