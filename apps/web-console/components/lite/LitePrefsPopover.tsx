'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import type { Locale } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import type { ThemePreference } from '@/lib/theme';
import { LITE_FULL_CONSOLE_LINKS } from '@/lib/lite/types';
import { LiteIcon, type LiteIconName } from './LiteIcons';
import {
  LITE_PREFS_ID,
  liteEventInsidePrefs,
  liteSegmentClass,
} from './lite-chrome';

const THEME_OPTIONS = [
  { pref: 'light', labelKey: 'lite.themeLight', icon: 'sun' },
  { pref: 'dark', labelKey: 'lite.themeDark', icon: 'moon' },
  { pref: 'system', labelKey: 'lite.themeSystem', icon: 'monitor' },
] as const satisfies readonly { pref: ThemePreference; labelKey: MessageKey; icon: LiteIconName }[];

const LOCALE_OPTIONS = [
  { locale: 'zh', labelKey: 'lite.langZh' },
  { locale: 'en', labelKey: 'lite.langEn' },
] as const satisfies readonly { locale: Locale; labelKey: MessageKey }[];

export interface LitePrefsPopoverProps {
  open: boolean;
  themePref: ThemePreference;
  locale: Locale;
  onThemePref: (pref: ThemePreference) => void;
  onLocale: (locale: Locale) => void;
  onClose: () => void;
}

export function LitePrefsPopover(props: LitePrefsPopoverProps) {
  if (!props.open) return null;
  return <PrefsDialog {...props} />;
}

function useDismissPrefs(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      onClose();
    };
    const onPointer = (event: PointerEvent) => {
      if (liteEventInsidePrefs(event.target)) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [onClose]);
}

function PrefsDialog(props: LitePrefsPopoverProps) {
  const { t } = useI18n();
  useDismissPrefs(props.onClose);
  return (
    <div
      id={LITE_PREFS_ID}
      className="lite-popover"
      role="dialog"
      aria-label={t('lite.prefsTitle')}
      data-theme-pref={props.themePref}
      data-locale={props.locale}
    >
      <header className="lite-popover__header">
        <h2 className="lite-popover__title">{t('lite.prefsTitle')}</h2>
        <p className="lite-popover__hint">{t('lite.prefsHint')}</p>
      </header>
      <LocaleGroup locale={props.locale} onLocale={props.onLocale} />
      <ThemeGroup themePref={props.themePref} onThemePref={props.onThemePref} />
      <div className="lite-prefs-group">
        <PrefsLink href={LITE_FULL_CONSOLE_LINKS.models} label={t('lite.modelUnconfiguredAction')} />
      </div>
      <div className="lite-prefs-group">
        <PrefsLink href={LITE_FULL_CONSOLE_LINKS.settings} label={t('lite.fullSettings')} />
      </div>
    </div>
  );
}

function LocaleGroup({ locale, onLocale }: { locale: Locale; onLocale: (locale: Locale) => void }) {
  const { t } = useI18n();
  return (
    <div className="lite-prefs-group">
      <span className="lite-prefs-group__label" id="lite-pref-language">{t('lite.prefsLanguage')}</span>
      <div className="lite-segmented" role="group" aria-labelledby="lite-pref-language">
        {LOCALE_OPTIONS.map((option) => (
          <SegmentButton
            key={option.locale}
            active={locale === option.locale}
            label={t(option.labelKey)}
            onSelect={() => onLocale(option.locale)}
          />
        ))}
      </div>
    </div>
  );
}

function ThemeGroup({
  themePref,
  onThemePref,
}: {
  themePref: ThemePreference;
  onThemePref: (pref: ThemePreference) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="lite-prefs-group">
      <span className="lite-prefs-group__label" id="lite-pref-theme">{t('lite.prefsTheme')}</span>
      <div className="lite-segmented" role="group" aria-labelledby="lite-pref-theme">
        {THEME_OPTIONS.map((option) => (
          <SegmentButton
            key={option.pref}
            active={themePref === option.pref}
            label={t(option.labelKey)}
            icon={option.icon}
            onSelect={() => onThemePref(option.pref)}
          />
        ))}
      </div>
    </div>
  );
}

function SegmentButton({
  active,
  label,
  icon,
  onSelect,
}: {
  active: boolean;
  label: string;
  icon?: LiteIconName;
  onSelect: () => void;
}) {
  return (
    <button type="button" className={liteSegmentClass(active)} aria-pressed={active} onClick={onSelect}>
      <SegmentIcon icon={icon} />
      <span>{label}</span>
    </button>
  );
}

function SegmentIcon({ icon }: { icon?: LiteIconName }) {
  if (!icon) return null;
  return <LiteIcon name={icon} size={14} />;
}

function PrefsLink({ href, label }: { href: string; label: string }) {
  return (
    <Link prefetch={false} className="lite-popover__link" href={href}>
      <span>{label}</span>
      <LiteIcon name="external" size={14} />
    </Link>
  );
}
