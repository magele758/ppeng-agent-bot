'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { Locale } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { LITE_FULL_CONSOLE_LINKS } from '@/lib/lite/types';
import type { ThemePreference } from '@/lib/theme';
import { LiteIcon } from './LiteIcons';
import { LitePrefsPopover } from './LitePrefsPopover';
import {
  LITE_PREFS_ID,
  LITE_SIDEBAR_ID,
  type LiteBannerTone,
  liteBannerClass,
  liteSessionTitle,
  liteSidebarExpanded,
} from './lite-chrome';

export interface LiteHeaderProps {
  title: string;
  sidebarCollapsed: boolean;
  mobileOpen: boolean;
  themePref: ThemePreference;
  locale: Locale;
  banner: string | null;
  bannerTone: LiteBannerTone | null;
  onToggleSidebar: () => void;
  onThemePref: (pref: ThemePreference) => void;
  onLocale: (locale: Locale) => void;
  onDismissBanner: () => void;
}

/** Sticky bar (`.lite-header`) plus the optional status line under it. */
export function LiteHeader(props: LiteHeaderProps) {
  const [prefsOpen, setPrefsOpen] = useState(false);
  const togglePrefs = () => setPrefsOpen((open) => !open);
  const closePrefs = () => setPrefsOpen(false);
  return (
    <>
      <header className="lite-header">
        <div className="lite-header__left">
          <SidebarToggle
            expanded={liteSidebarExpanded(props.sidebarCollapsed, props.mobileOpen)}
            onToggle={props.onToggleSidebar}
          />
          <HeaderTitle title={props.title} />
        </div>
        <div className="lite-header__right">
          <ConsoleSwitch />
          <div className="lite-popover-anchor">
            <PrefsTrigger open={prefsOpen} onToggle={togglePrefs} />
            <LitePrefsPopover
              open={prefsOpen}
              themePref={props.themePref}
              locale={props.locale}
              onThemePref={props.onThemePref}
              onLocale={props.onLocale}
              onClose={closePrefs}
            />
          </div>
        </div>
      </header>
      <LiteStatusBanner message={props.banner} tone={props.bannerTone} onDismiss={props.onDismissBanner} />
    </>
  );
}

export function LiteStatusBanner({
  message,
  tone,
  onDismiss,
}: {
  message: string | null;
  tone: LiteBannerTone | null;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (!message) return null;
  return (
    <div className={liteBannerClass(tone)} role="status">
      <span>{message}</span>
      <button type="button" className="lite-btn lite-btn--ghost lite-btn--sm" onClick={onDismiss}>
        {t('lite.dismiss')}
      </button>
    </div>
  );
}

function HeaderTitle({ title }: { title: string }) {
  const { t } = useI18n();
  return <h1 className="lite-header__title">{liteSessionTitle(title, t('lite.newChat'))}</h1>;
}

function SidebarToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="lite-btn lite-btn--icon"
      aria-label={t('lite.toggleSidebar')}
      aria-expanded={expanded}
      aria-controls={LITE_SIDEBAR_ID}
      onClick={onToggle}
    >
      <LiteIcon name="sidebar" size={16} />
    </button>
  );
}

function ConsoleSwitch() {
  const { t } = useI18n();
  return (
    <Link
      title={t('lite.switchToFullHint')}
      prefetch={false}
      data-testid="switch-to-full"
      className="lite-console-switch"
      href={LITE_FULL_CONSOLE_LINKS.home}
    >
      <span>{t('lite.switchToFull')}</span>
      <LiteIcon name="external" size={14} />
    </Link>
  );
}

function PrefsTrigger({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="lite-btn lite-btn--icon"
      aria-label={t('lite.prefsTitle')}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-controls={LITE_PREFS_ID}
      onClick={onToggle}
    >
      <LiteIcon name="sliders" size={16} />
    </button>
  );
}
