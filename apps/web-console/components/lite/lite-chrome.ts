import type { MessageKey } from '@/lib/i18n';
import type { LiteDateGroupKey } from '@/lib/lite/types';

export const LITE_SIDEBAR_ID = 'lite-sidebar';
export const LITE_PREFS_ID = 'lite-prefs';

export type LiteStatusTone = 'running' | 'waiting' | 'failed' | 'idle' | 'ok';
export type LiteBannerTone = 'danger' | 'warn';

type ClosestTarget = { closest: (selector: string) => unknown };

export function liteStatusTone(status: string | undefined): LiteStatusTone {
  if (status === 'running') return 'running';
  if (status === 'waiting_approval') return 'waiting';
  if (status === 'failed') return 'failed';
  if (status === 'completed') return 'ok';
  return 'idle';
}

export function liteSessionTitle(title: string, fallback: string): string {
  const trimmed = title.trim();
  if (trimmed) return trimmed;
  return fallback;
}

export function liteBotLabel(bot: { name: string; title: string }): string {
  const name = bot.name.trim();
  if (name) return name;
  return bot.title.trim();
}

/** Mobile drawer wins over the desktop collapsed width. */
export function liteSidebarClass(collapsed: boolean, mobileOpen: boolean): string {
  if (mobileOpen) return 'lite-sidebar lite-sidebar--open';
  if (collapsed) return 'lite-sidebar lite-sidebar--collapsed';
  return 'lite-sidebar';
}

export function liteBackdropClass(mobileOpen: boolean): string {
  if (mobileOpen) return 'lite-backdrop lite-backdrop--open';
  return 'lite-backdrop';
}

export function liteOpenAttr(open: boolean): 'true' | 'false' {
  if (open) return 'true';
  return 'false';
}

export function liteSidebarExpanded(collapsed: boolean, mobileOpen: boolean): boolean {
  if (mobileOpen) return true;
  return !collapsed;
}

export function liteSidebarHidden(collapsed: boolean, mobileOpen: boolean): boolean {
  if (mobileOpen) return false;
  return collapsed;
}

export function liteAriaHidden(collapsed: boolean, mobileOpen: boolean): true | undefined {
  if (liteSidebarHidden(collapsed, mobileOpen)) return true;
  return undefined;
}

export function liteSidebarDialog(mobileOpen: boolean): { role?: 'dialog'; 'aria-modal'?: true } {
  if (!mobileOpen) return {};
  return { role: 'dialog', 'aria-modal': true };
}

export function liteGroupLabelKey(key: LiteDateGroupKey): MessageKey {
  if (key === 'today') return 'lite.groupToday';
  if (key === 'week') return 'lite.groupWeek';
  return 'lite.groupEarlier';
}

export function liteSessionsEmptyKey(query: string, count: number): MessageKey | null {
  if (count > 0) return null;
  if (query.trim()) return 'lite.emptySearch';
  return 'lite.emptySessions';
}

export function liteItemClass(base: string, active: boolean): string {
  if (active) return `${base} is-active`;
  return base;
}

export function liteSegmentClass(active: boolean): string {
  if (active) return 'lite-segmented__btn is-active';
  return 'lite-segmented__btn';
}

export function liteBannerClass(tone: LiteBannerTone | null): string {
  if (tone === 'danger') return 'lite-status-banner lite-status-banner--danger';
  if (tone === 'warn') return 'lite-status-banner lite-status-banner--warn';
  return 'lite-status-banner';
}

export function liteCurrentAttr(active: boolean): 'page' | undefined {
  if (active) return 'page';
  return undefined;
}

export function liteBotSessionIds(bots: readonly { canonicalSessionId: string }[]): Set<string> {
  return new Set(bots.map((bot) => bot.canonicalSessionId));
}

export function liteBotIsActive(
  bot: { id: string; canonicalSessionId: string },
  activeBotId: string | null,
  selectedSessionId: string | null,
): boolean {
  if (bot.id === activeBotId) return true;
  return bot.canonicalSessionId === selectedSessionId;
}

export function isNewChatShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  if (event.altKey) return false;
  if (event.shiftKey) return false;
  if (event.key.toLowerCase() !== 'k') return false;
  return event.metaKey || event.ctrlKey;
}

function eventElement(target: EventTarget | null): ClosestTarget | null {
  if (typeof Element === 'undefined') return null;
  if (target instanceof Element) return target;
  return null;
}

/** Ignore dismiss events that start on the popover or its trigger. */
export function liteEventInsidePrefs(target: EventTarget | null): boolean {
  const element = eventElement(target);
  if (!element) return false;
  if (element.closest(`#${LITE_PREFS_ID}`)) return true;
  if (element.closest('.lite-popover-anchor')) return true;
  return false;
}
