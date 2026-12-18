import type { VoiceAnnouncementItem, VoiceAnnouncementPriority } from '@ppeng/agent-core';

export type { VoiceAnnouncementItem } from '@ppeng/agent-core';

const PRIORITY: Record<VoiceAnnouncementPriority, number> = {
  approval: 4,
  terminal: 3,
  pending_review: 2,
  milestone: 1,
};

const ANNOUNCEMENT_PROMPT = '[后台任务更新，请用自然口语简短向用户播报以下事实]';

export interface VoiceFloorOptions {
  now?: () => number;
  silenceGuardMs?: number;
  toolCooldownMs?: number;
}

export interface VoiceFloorAcquisition {
  item: VoiceAnnouncementItem;
  floorEpoch: number;
  wireMessages: [
    {
      type: 'conversation.item.create';
      item: { type: 'message'; role: 'user'; content: [{ type: 'input_text'; text: string }] };
    },
    { type: 'response.create' },
  ];
}

export interface VoiceAnnouncementTransition {
  item: VoiceAnnouncementItem;
  responseId?: string;
  status: 'playing' | 'played' | 'interrupted' | 'dropped';
}

interface QueuedAnnouncement {
  item: VoiceAnnouncementItem;
  replayed: boolean;
}

interface ActiveAnnouncement extends QueuedAnnouncement {
  responseId?: string;
}

interface ResponseState {
  done: boolean;
  playoutDrained: boolean;
}

export class VoiceFloorArbiter {
  private readonly now: () => number;
  private readonly silenceGuardMs: number;
  private readonly toolCooldownMs: number;
  private readonly seenEventIds = new Set<string>();
  private readonly responses = new Map<string, ResponseState>();
  private queue: QueuedAnnouncement[] = [];
  private activeAnnouncement?: ActiveAnnouncement;
  private epoch = 0;
  private userSpeaking = false;
  private pendingToolBatches = 0;
  private lastTurnEndedAtMs = -Infinity;
  private lastToolOutputAtMs = -Infinity;

  constructor({ now = Date.now, silenceGuardMs = 400, toolCooldownMs = 5200 }: VoiceFloorOptions = {}) {
    this.now = now;
    this.silenceGuardMs = silenceGuardMs;
    this.toolCooldownMs = toolCooldownMs;
  }

  get floorEpoch(): number {
    return this.epoch;
  }

  enqueue(item: VoiceAnnouncementItem): void {
    if (this.seenEventIds.has(item.eventId)) return;
    this.seenEventIds.add(item.eventId);
    const now = this.now();
    this.discardExpired(now);
    if (item.expiresAtMs > now) this.enqueueEntry({ item, replayed: false });
  }

  onSpeechStarted(): VoiceAnnouncementTransition | undefined {
    this.epoch += 1;
    this.userSpeaking = true;
    return this.interruptAnnouncement();
  }

  onSpeechStopped(): void {
    this.userSpeaking = false;
    this.lastTurnEndedAtMs = this.now();
  }

  /** Set isAnnouncement for a response to the current acquired announcement. */
  onResponseCreated(responseId: string, isAnnouncement = false): VoiceAnnouncementTransition | undefined {
    if (this.responses.has(responseId)) return undefined;
    this.responses.set(responseId, { done: false, playoutDrained: false });
    const active = this.activeAnnouncement;
    if (!active || active.responseId !== undefined) return undefined;
    if (!isAnnouncement) return this.interruptAnnouncement();
    active.responseId = responseId;
    return { item: active.item, status: 'playing', responseId };
  }

  onResponseDone(responseId: string): VoiceAnnouncementTransition | undefined {
    const response = this.responses.get(responseId);
    if (!response || response.done) return undefined;
    response.done = true;
    this.lastTurnEndedAtMs = this.now();
    return this.finishResponse(responseId, response);
  }

  onToolBatchStart(): void {
    this.pendingToolBatches += 1;
  }

  /** Pair each pending batch with a sent output, including tool errors. */
  onToolOutputSent(): void {
    this.pendingToolBatches = Math.max(0, this.pendingToolBatches - 1);
    this.lastToolOutputAtMs = this.now();
  }

  /** Report final playout drain, including responses with no audio. */
  onPlayoutDrained(responseId: string): VoiceAnnouncementTransition | undefined {
    const response = this.responses.get(responseId);
    if (!response) return undefined;
    response.playoutDrained = true;
    return this.finishResponse(responseId, response);
  }

  /** Clear a failed or timed-out announcement so it cannot deadlock the floor. */
  onAnnouncementFailed(responseId?: string): VoiceAnnouncementTransition | undefined {
    if (responseId !== undefined) this.responses.delete(responseId);
    const active = this.activeAnnouncement;
    if (!active || isUnrelatedAnnouncement(active, responseId)) return undefined;
    return this.dropAnnouncement(active);
  }

  tryAcquireNext(): VoiceFloorAcquisition | undefined {
    if (this.retryDelayAt(this.now()) !== 0) return undefined;
    this.queue.sort((a, b) => PRIORITY[b.item.priority] - PRIORITY[a.item.priority]);
    const next = this.queue.shift();
    if (!next) return undefined;
    this.activeAnnouncement = { ...next };
    return {
      item: next.item,
      floorEpoch: this.floorEpoch,
      wireMessages: [
        {
          type: 'conversation.item.create',
          item: {
            type: 'message', role: 'user',
            content: [{ type: 'input_text', text: `${ANNOUNCEMENT_PROMPT}\n${next.item.summary}` }],
          },
        },
        { type: 'response.create' },
      ],
    };
  }

  /** Undefined means no timer is useful until an event changes the state. */
  nextRetryDelayMs(): number | undefined {
    return this.retryDelayAt(this.now());
  }

  private retryDelayAt(now: number): number | undefined {
    this.discardExpired(now);
    if (this.isFloorOccupied()) return undefined;
    const readyAt = Math.max(now, this.lastTurnEndedAtMs + this.silenceGuardMs, this.lastToolOutputAtMs + this.toolCooldownMs);
    return this.queue.some(({ item }) => item.expiresAtMs > readyAt) ? readyAt - now : undefined;
  }

  private isFloorOccupied(): boolean {
    return this.userSpeaking || this.activeAnnouncement !== undefined
      || this.responses.size > 0 || this.pendingToolBatches > 0;
  }

  private discardExpired(now: number): void {
    this.queue = this.queue.filter(({ item }) => item.expiresAtMs > now);
  }

  private enqueueEntry(entry: QueuedAnnouncement): void {
    const match = this.queue.findIndex(({ item }) => sameMilestone(item, entry.item));
    const existing = this.queue[match];
    if (existing) {
      const timeDifference = entry.item.createdAtMs - existing.item.createdAtMs;
      if (timeDifference < 0 || (timeDifference === 0 && entry.replayed)) return;
      this.queue.splice(match, 1);
    }
    this.queue.push(entry);
  }

  private interruptAnnouncement(): VoiceAnnouncementTransition | undefined {
    const active = this.activeAnnouncement;
    if (!active) return undefined;
    this.activeAnnouncement = undefined;
    const now = this.now();
    this.discardExpired(now);
    if (!active.replayed && active.item.expiresAtMs > now) {
      this.enqueueEntry({ item: active.item, replayed: true });
    }
    return { item: active.item, status: 'interrupted', ...(active.responseId === undefined ? {} : { responseId: active.responseId }) };
  }

  private dropAnnouncement(active: ActiveAnnouncement): VoiceAnnouncementTransition {
    if (active.responseId !== undefined) this.responses.delete(active.responseId);
    this.activeAnnouncement = undefined;
    return announcementTransition(active, 'dropped');
  }

  private finishResponse(responseId: string, response: ResponseState): VoiceAnnouncementTransition | undefined {
    if (!response.done || !response.playoutDrained) return undefined;
    this.responses.delete(responseId);
    const active = this.activeAnnouncement;
    if (!active || active.responseId !== responseId) return undefined;
    this.activeAnnouncement = undefined;
    return { item: active.item, status: 'played', responseId };
  }
}

function isUnrelatedAnnouncement(active: ActiveAnnouncement, responseId?: string): boolean {
  return responseId !== undefined && active.responseId !== undefined && active.responseId !== responseId;
}

function announcementTransition(
  active: ActiveAnnouncement,
  status: VoiceAnnouncementTransition['status'],
): VoiceAnnouncementTransition {
  return active.responseId === undefined
    ? { item: active.item, status }
    : { item: active.item, status, responseId: active.responseId };
}

function sameMilestone(a: VoiceAnnouncementItem, b: VoiceAnnouncementItem): boolean {
  return a.priority === b.priority && hasMilestoneIdentity(a)
    && a.goalId === b.goalId && a.revision === b.revision;
}

function hasMilestoneIdentity(item: VoiceAnnouncementItem): boolean {
  return item.priority === 'milestone' && item.goalId !== undefined && item.revision !== undefined;
}
