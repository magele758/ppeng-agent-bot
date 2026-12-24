import type { ImChannelRecord, ImEventRecord, ImSharedMemoryRecord } from './types.js';

export type ImBotStatusKind = 'thinking' | 'replied' | 'skipped' | 'error';

export interface ImBotStatusEvent {
  channelId: string;
  botId: string;
  botName?: string;
  status: ImBotStatusKind;
  triggerEventId?: string;
  replyEventId?: string;
  reason?: string;
  ts: string;
}

export interface ImKbPrSubmittedEvent {
  channelId: string;
  proposalId: string;
  corpusId: string;
  title: string;
  status: string;
  deduped: boolean;
  ts: string;
}

export type ImStreamNotification =
  | { type: 'im_event'; channelId: string; event: ImEventRecord }
  | { type: 'im_channel_updated'; channelId: string; channel: ImChannelRecord & { contextGraphId?: string } }
  | { type: 'im_memory_updated'; channelId: string; memory: ImSharedMemoryRecord }
  | { type: 'im_kb_pr_submitted'; channelId: string; receipt: ImKbPrSubmittedEvent }
  | { type: 'im_bot_status'; channelId: string; bot: ImBotStatusEvent };

export type ImEventListener = (notification: ImStreamNotification) => void;

/**
 * Lightweight in-process pub/sub bus for real-time IM SSE delivery.
 * Scoped per state store via WeakMap so isolated runtimes never cross-talk.
 */
export class ImEventBus {
  private readonly byChannel = new Map<string, Set<ImEventListener>>();
  private readonly globalListeners = new Set<ImEventListener>();

  subscribeChannel(channelId: string, listener: ImEventListener): () => void {
    let bucket = this.byChannel.get(channelId);
    if (!bucket) {
      bucket = new Set();
      this.byChannel.set(channelId, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.byChannel.get(channelId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.byChannel.delete(channelId);
    };
  }

  subscribeAll(listener: ImEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  emit(notification: ImStreamNotification): void {
    const scoped = this.byChannel.get(notification.channelId);
    if (scoped) {
      for (const listener of [...scoped]) {
        try { listener(notification); } catch { /* listener failure must not break emitters */ }
      }
    }
    for (const listener of [...this.globalListeners]) {
      try { listener(notification); } catch { /* listener failure must not break emitters */ }
    }
  }

  subscriberCount(channelId?: string): number {
    if (!channelId) return this.globalListeners.size;
    return this.byChannel.get(channelId)?.size ?? 0;
  }
}

const busRegistry = new WeakMap<object, ImEventBus>();

export function getImEventBus(scope: object): ImEventBus {
  let bus = busRegistry.get(scope);
  if (!bus) {
    bus = new ImEventBus();
    busRegistry.set(scope, bus);
  }
  return bus;
}
