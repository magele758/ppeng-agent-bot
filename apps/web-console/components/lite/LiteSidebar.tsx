'use client';

import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { LITE_FULL_CONSOLE_LINKS } from '@/lib/lite/types';
import { filterLiteSessions, groupSessionsByDate, visibleLiteBots } from '@/lib/lite/session-list';
import type { BotInfo, SessionSummary } from '@/lib/types';
import { LiteIcon, type LiteIconName } from './LiteIcons';
import {
  LITE_SIDEBAR_ID,
  isNewChatShortcut,
  liteAriaHidden,
  liteBackdropClass,
  liteSidebarHidden,
  liteBotIsActive,
  liteBotLabel,
  liteBotSessionIds,
  liteCurrentAttr,
  liteGroupLabelKey,
  liteItemClass,
  liteOpenAttr,
  liteSessionTitle,
  liteSessionsEmptyKey,
  liteSidebarClass,
  liteSidebarDialog,
  liteStatusTone,
} from './lite-chrome';

export interface LiteSidebarProps {
  bots: readonly BotInfo[];
  sessions: readonly SessionSummary[];
  loaded?: boolean;
  selectedSessionId: string | null;
  activeBotId: string | null;
  searchQuery: string;
  collapsed: boolean;
  mobileOpen: boolean;
  onSearchChange: (query: string) => void;
  onClose: () => void;
  onNewChat: () => void;
  onSelectSession: (sessionId: string) => void;
  onOpenBot: (botId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

export interface LiteSessionRowProps {
  session: SessionSummary;
  active: boolean;
  confirming: boolean;
  onSelect: (sessionId: string) => void;
  onAskDelete: (sessionId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (sessionId: string) => void;
}

export function LiteSidebar(props: LiteSidebarProps) {
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  useNewChatHotkey(props.onNewChat);
  const clearPending = () => setPendingDeleteId(null);
  const confirmPending = (sessionId: string) => {
    setPendingDeleteId(null);
    props.onDeleteSession(sessionId);
  };
  return (
    <>
      <LiteBackdrop mobileOpen={props.mobileOpen} onClose={props.onClose} />
      <SidebarFrame collapsed={props.collapsed} mobileOpen={props.mobileOpen}>
        <SidebarHeader onClose={props.onClose} />
        <div className="lite-sidebar__actions">
          <NewChatButton onNewChat={props.onNewChat} />
          <SearchField query={props.searchQuery} onSearchChange={props.onSearchChange} />
        </div>
        <div className="lite-sidebar__scroll">
          <BotSection
            bots={props.bots}
            loaded={props.loaded ?? true}
            activeBotId={props.activeBotId}
            selectedSessionId={props.selectedSessionId}
            onOpenBot={props.onOpenBot}
          />
          <SessionSection
            sessions={props.sessions}
            bots={props.bots}
            loaded={props.loaded ?? true}
            query={props.searchQuery}
            selectedSessionId={props.selectedSessionId}
            pendingDeleteId={pendingDeleteId}
            onSelectSession={props.onSelectSession}
            onAskDelete={setPendingDeleteId}
            onCancelDelete={clearPending}
            onConfirmDelete={confirmPending}
          />
        </div>
        <SidebarFooter />
      </SidebarFrame>
    </>
  );
}

function useNewChatHotkey(onNewChat: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isNewChatShortcut(event)) return;
      event.preventDefault();
      onNewChat();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onNewChat]);
}

function LiteBackdrop({ mobileOpen, onClose }: { mobileOpen: boolean; onClose: () => void }) {
  return (
    <div
      className={liteBackdropClass(mobileOpen)}
      data-open={liteOpenAttr(mobileOpen)}
      onClick={onClose}
      aria-hidden="true"
    />
  );
}

function SidebarFrame({
  collapsed,
  mobileOpen,
  children,
}: {
  collapsed: boolean;
  mobileOpen: boolean;
  children: ReactNode;
}) {
  return (
    <aside
      id={LITE_SIDEBAR_ID}
      className={liteSidebarClass(collapsed, mobileOpen)}
      data-open={liteOpenAttr(mobileOpen)}
      data-collapsed={liteOpenAttr(collapsed)}
      aria-hidden={liteAriaHidden(collapsed, mobileOpen)}
      inert={liteSidebarHidden(collapsed, mobileOpen) ? true : undefined}
      aria-labelledby="lite-brand-title"
      {...liteSidebarDialog(mobileOpen)}
    >
      {children}
    </aside>
  );
}

function SidebarHeader({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div className="lite-sidebar__header">
      <div className="lite-brand">
        <span id="lite-brand-title" className="lite-brand__title">{t('lite.brandTitle')}</span>
        <span className="lite-brand__badge">{t('lite.brandBadge')}</span>
      </div>
      <button type="button" className="lite-btn lite-btn--icon" aria-label={t('lite.closeSidebar')} onClick={onClose}>
        <LiteIcon name="close" size={16} />
      </button>
    </div>
  );
}

function NewChatButton({ onNewChat }: { onNewChat: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="lite-new-chat" onClick={onNewChat}>
      <span className="lite-new-chat__label">
        <LiteIcon name="plus" size={16} />
        <span>{t('lite.newChat')}</span>
      </span>
      <kbd className="lite-kbd">{t('lite.newChatShortcut')}</kbd>
    </button>
  );
}

function SearchField({ query, onSearchChange }: { query: string; onSearchChange: (query: string) => void }) {
  const { t } = useI18n();
  return (
    <label className="lite-search">
      <LiteIcon name="search" size={14} />
      <input
        className="lite-search__input"
        type="search"
        value={query}
        placeholder={t('lite.searchPlaceholder')}
        aria-label={t('lite.searchPlaceholder')}
        onChange={(event) => onSearchChange(event.currentTarget.value)}
      />
      <SearchClear query={query} onClear={() => onSearchChange('')} />
    </label>
  );
}

function SearchClear({ query, onClear }: { query: string; onClear: () => void }) {
  const { t } = useI18n();
  if (!query) return null;
  return (
    <button type="button" className="lite-search__clear" aria-label={t('lite.clearSearch')} onClick={onClear}>
      <LiteIcon name="close" size={14} />
    </button>
  );
}

function BotSection({
  bots,
  loaded,
  activeBotId,
  selectedSessionId,
  onOpenBot,
}: {
  bots: readonly BotInfo[];
  loaded: boolean;
  activeBotId: string | null;
  selectedSessionId: string | null;
  onOpenBot: (botId: string) => void;
}) {
  const { t } = useI18n();
  const visible = visibleLiteBots(bots);
  return (
    <section className="lite-sidebar__section">
      <div className="lite-sidebar__section-head">
        <h2 className="lite-sidebar__section-title">{t('lite.sectionBots')}</h2>
        <Link prefetch={false} className="lite-sidebar__section-link" href={LITE_FULL_CONSOLE_LINKS.bots}>{t('lite.manageBots')}</Link>
      </div>
      <BotList
        bots={visible}
        loaded={loaded}
        activeBotId={activeBotId}
        selectedSessionId={selectedSessionId}
        onOpenBot={onOpenBot}
      />
    </section>
  );
}

function BotList({
  bots,
  loaded,
  activeBotId,
  selectedSessionId,
  onOpenBot,
}: {
  bots: readonly BotInfo[];
  loaded: boolean;
  activeBotId: string | null;
  selectedSessionId: string | null;
  onOpenBot: (botId: string) => void;
}) {
  const { t } = useI18n();
  if (bots.length === 0) return loaded ? <p className="lite-sidebar__empty">{t('lite.emptyBots')}</p> : null;
  return (
    <ul className="lite-bot-list">
      {bots.map((bot) => (
        <BotRow
          key={bot.id}
          bot={bot}
          active={liteBotIsActive(bot, activeBotId, selectedSessionId)}
          onOpenBot={onOpenBot}
        />
      ))}
    </ul>
  );
}

function BotRow({
  bot,
  active,
  onOpenBot,
}: {
  bot: BotInfo;
  active: boolean;
  onOpenBot: (botId: string) => void;
}) {
  return (
    <li className={liteItemClass('lite-bot-item', active)} data-bot-id={bot.id}>
      <button
        type="button"
        className="lite-bot-item__btn"
        aria-current={liteCurrentAttr(active)}
        onClick={() => onOpenBot(bot.id)}
      >
        <LiteIcon name="bot" size={15} />
        <span className="lite-bot-item__name">{liteBotLabel(bot)}</span>
      </button>
    </li>
  );
}

function SessionSection({
  sessions,
  bots,
  loaded,
  query,
  selectedSessionId,
  pendingDeleteId,
  onSelectSession,
  onAskDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  sessions: readonly SessionSummary[];
  bots: readonly BotInfo[];
  loaded: boolean;
  query: string;
  selectedSessionId: string | null;
  pendingDeleteId: string | null;
  onSelectSession: (sessionId: string) => void;
  onAskDelete: (sessionId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const visible = filterLiteSessions(sessions, query, liteBotSessionIds(bots));
  const groups = groupSessionsByDate(visible);
  return (
    <section className="lite-sidebar__section">
      <div className="lite-sidebar__section-head">
        <h2 className="lite-sidebar__section-title">{t('lite.sectionRecent')}</h2>
      </div>
      <EmptyCopy messageKey={loaded ? liteSessionsEmptyKey(query, visible.length) : null} />
      {groups.map((group) => (
        <SessionGroup
          key={group.key}
          labelKey={liteGroupLabelKey(group.key)}
          sessions={group.sessions}
          selectedSessionId={selectedSessionId}
          pendingDeleteId={pendingDeleteId}
          onSelectSession={onSelectSession}
          onAskDelete={onAskDelete}
          onCancelDelete={onCancelDelete}
          onConfirmDelete={onConfirmDelete}
        />
      ))}
    </section>
  );
}

function EmptyCopy({ messageKey }: { messageKey: ReturnType<typeof liteSessionsEmptyKey> }) {
  const { t } = useI18n();
  if (!messageKey) return null;
  return <p className="lite-sidebar__empty">{t(messageKey)}</p>;
}

function SessionGroup({
  labelKey,
  sessions,
  selectedSessionId,
  pendingDeleteId,
  onSelectSession,
  onAskDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  labelKey: ReturnType<typeof liteGroupLabelKey>;
  sessions: readonly SessionSummary[];
  selectedSessionId: string | null;
  pendingDeleteId: string | null;
  onSelectSession: (sessionId: string) => void;
  onAskDelete: (sessionId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="lite-session-group">
      <div className="lite-session-group__label">{t(labelKey)}</div>
      <ul className="lite-session-list">
        {sessions.map((session) => (
          <LiteSessionRow
            key={session.id}
            session={session}
            active={session.id === selectedSessionId}
            confirming={session.id === pendingDeleteId}
            onSelect={onSelectSession}
            onAskDelete={onAskDelete}
            onCancelDelete={onCancelDelete}
            onConfirmDelete={onConfirmDelete}
          />
        ))}
      </ul>
    </div>
  );
}

export function LiteSessionRow(props: LiteSessionRowProps) {
  if (props.confirming) return <ConfirmingSession {...props} />;
  return <IdleSession {...props} />;
}

function ConfirmingSession({ session, active, onCancelDelete, onConfirmDelete }: LiteSessionRowProps) {
  return (
    <li className={liteItemClass('lite-session-item', active)} data-session-id={session.id}>
      <DeleteConfirm onCancel={onCancelDelete} onConfirm={() => onConfirmDelete(session.id)} />
    </li>
  );
}

function IdleSession({ session, active, onSelect, onAskDelete }: LiteSessionRowProps) {
  const { t } = useI18n();
  return (
    <li className={liteItemClass('lite-session-item', active)} data-session-id={session.id}>
      <button
        type="button"
        className="lite-session-item__btn"
        aria-current={liteCurrentAttr(active)}
        onClick={() => onSelect(session.id)}
      >
        <StatusDot status={session.status} />
        <span className="lite-session-item__title">{liteSessionTitle(session.title, t('lite.untitledSession'))}</span>
      </button>
      <button
        type="button"
        className="lite-session-item__delete"
        aria-label={t('lite.deleteSession')}
        onClick={() => onAskDelete(session.id)}
      >
        <LiteIcon name="trash" size={14} />
      </button>
    </li>
  );
}

function DeleteConfirm({ onCancel, onConfirm }: { onCancel: () => void; onConfirm: () => void }) {
  const { t } = useI18n();
  return (
    <div className="lite-confirm-inline" role="group" aria-label={t('lite.confirmDelete')}>
      <span>{t('lite.confirmDelete')}</span>
      <span className="lite-confirm-inline__actions">
        <button type="button" className="lite-btn lite-btn--ghost lite-btn--sm" onClick={onCancel}>
          {t('lite.cancel')}
        </button>
        <button type="button" className="lite-btn lite-btn--danger lite-btn--sm" onClick={onConfirm}>
          {t('lite.confirm')}
        </button>
      </span>
    </div>
  );
}

function StatusDot({ status }: { status: string }) {
  const tone = liteStatusTone(status);
  return <span className={`lite-status-dot lite-status-dot--${tone}`} data-status={tone} />;
}

function SidebarFooter() {
  const { t } = useI18n();
  return (
    <footer className="lite-sidebar__footer">
      <FooterLink href={LITE_FULL_CONSOLE_LINKS.settings} icon="settings" label={t('lite.fullSettings')} />
      <FooterLink href={LITE_FULL_CONSOLE_LINKS.home} icon="external" label={t('lite.switchToFull')} />
    </footer>
  );
}

function FooterLink({ href, icon, label }: { href: string; icon: LiteIconName; label: string }) {
  return (
    <Link prefetch={false} className="lite-sidebar__footer-link" href={href}>
      <span className="lite-sidebar__footer-label">
        <LiteIcon name={icon} size={15} />
        <span>{label}</span>
      </span>
      <LiteIcon name="arrowRight" size={14} />
    </Link>
  );
}
