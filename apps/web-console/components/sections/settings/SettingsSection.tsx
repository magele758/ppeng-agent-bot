'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConsoleMode } from '@/lib/console-mode';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { SUB_PAGES, visibleSettingsCategories } from '@/lib/nav';
import { filterSettingsEntries, isLabTierEntry } from '@/lib/settings-search';
import { AdvancedToggle, EmptyState, Section, SettingsGroup, useAdvancedMode, useConsoleMode } from '../../ui';
import { useLab } from '../../shell/LabProvider';
import { useSectionNav } from '../../shell/useSectionNav';
import { EditionModeSwitchButton } from '../../EditionModeCard';
import { ModelOnboardingBanner } from '../../ModelOnboardingBanner';
import { OpsWorkspace } from '../ops/OpsSection';
import { SETTINGS_ENTRIES, type SettingsCategoryId, type SettingsEntry } from './registry';
import './settings.css';
import '../console-sections.css';

type Translate = ReturnType<typeof useI18n>['t'];

function categoryLabel(id: SettingsCategoryId, t: Translate): string {
  return t(`settings.categories.${id}` as MessageKey);
}

function searchableEntry(entry: SettingsEntry, t: Translate) {
  const title = t(entry.titleKey);
  const keywords = entry.keywordsKey ? t(entry.keywordsKey) : '';
  return {
    entry,
    id: entry.id,
    advanced: entry.advanced,
    tier: entry.tier,
    title,
    haystack: [title, keywords, categoryLabel(entry.category, t), entry.id].join(' ')
  };
}

type SearchableEntry = ReturnType<typeof searchableEntry>;

function SettingsResultTag({ entry, labPreview }: { entry: SettingsEntry; labPreview: boolean }) {
  const { t } = useI18n();
  return (
    <span className="settings-entry__tag">
      {categoryLabel(entry.category, t)}
      {entry.advanced ? ` · ${t('shell.ui.advanced')}` : ''}
      {labPreview ? ` · ${t('consoleMode.searchLabBadge')}` : ''}
    </span>
  );
}

function LabSearchPreview({ title }: { title: string }) {
  const { t } = useI18n();
  return (
    <SettingsGroup title={title} description={t('consoleMode.searchLabEntryHint')}>
      <div className="settings-lab-preview">
        <EditionModeSwitchButton next="lab" label={t('consoleMode.searchSwitchToLab')} />
      </div>
    </SettingsGroup>
  );
}

function SettingsEntryView({
  result: { entry, title },
  searching,
  consoleMode,
  sessionId
}: {
  result: SearchableEntry;
  searching: boolean;
  consoleMode: ConsoleMode;
  sessionId?: string;
}) {
  const labPreview = searching && consoleMode === 'standard' && isLabTierEntry(entry);
  return (
    <div id={`setting-${entry.id}`} className="settings-entry">
      {searching ? <SettingsResultTag entry={entry} labPreview={labPreview} /> : null}
      {labPreview ? <LabSearchPreview title={title} /> : entry.render({ sessionId })}
    </div>
  );
}

function HiddenCategoryNotice({ category }: { category: SettingsCategoryId }) {
  const { t } = useI18n();
  return (
    <EmptyState
      title={categoryLabel(category, t)}
      description={t('consoleMode.hiddenCategoryHint')}
      action={<EditionModeSwitchButton next="lab" />}
    />
  );
}

function SettingsEmptyState({ searching, query }: { searching: boolean; query: string }) {
  const { t } = useI18n();
  return (
    <EmptyState
      title={searching ? t('settings.noResultsTitle') : t('settings.emptyCategoryTitle')}
      description={searching ? t('settings.noResultsDesc', { query: query.trim() }) : t('settings.emptyCategoryDesc')}
    />
  );
}

function SettingsContent({
  category,
  categoryHidden,
  consoleMode,
  entries,
  searching,
  query
}: {
  category: SettingsCategoryId;
  categoryHidden: boolean;
  consoleMode: ConsoleMode;
  entries: SearchableEntry[];
  searching: boolean;
  query: string;
}) {
  const { selectedSessionId, location, navigate } = useLab();
  if (!searching) {
    if (categoryHidden) return <HiddenCategoryNotice category={category} />;
    if (category === 'ops') {
      return <OpsWorkspace pane={location.pane} onSelectPane={(pane) => navigate('settings', 'ops', pane)} />;
    }
  }
  if (entries.length === 0) return <SettingsEmptyState searching={searching} query={query} />;

  return entries.map((result) => (
    <SettingsEntryView
      key={result.id}
      result={result}
      searching={searching}
      consoleMode={consoleMode}
      sessionId={selectedSessionId ?? undefined}
    />
  ));
}

export function SettingsSection({ active }: { active: boolean }) {
  const { t } = useI18n();
  const { sub, select } = useSectionNav('settings');
  const [advanced] = useAdvancedMode();
  const [consoleMode] = useConsoleMode();
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (!searchRef.current || searchRef.current.offsetParent === null) return;
      e.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const searchable = useMemo(() => SETTINGS_ENTRIES.map((entry) => searchableEntry(entry, t)), [t]);

  const searching = query.trim().length > 0;
  const category = (sub ?? SUB_PAGES.settings[0]) as SettingsCategoryId;
  const activePane = searching ? 'search' : category;
  const categories = visibleSettingsCategories(consoleMode);

  const visible = useMemo(() => {
    const matched = filterSettingsEntries(searchable, query, advanced, consoleMode);
    return searching ? matched : matched.filter((m) => m.entry.category === category);
  }, [searchable, query, advanced, consoleMode, searching, category]);

  if (!active) return null;

  return (
    <div className="lab-page console-section">
      <Section
        id="section-settings"
        title={t('shell.nav.settings')}
        description={t('shell.desc.settings')}
        actions={<AdvancedToggle />}
      >
        <ModelOnboardingBanner hideCta={activePane === 'models'} />
        <div className="settings-search">
          <input
            ref={searchRef}
            type="search"
            id="settingsSearch"
            value={query}
            placeholder={t('settings.searchPlaceholder')}
            aria-label={t('settings.searchPlaceholder')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                setQuery('');
              }
            }}
          />
          {searching ? (
            <>
              <span className="settings-search__count" data-testid="settings-search-count" aria-live="polite">
                {t('settings.searchCount', { count: visible.length })}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label={t('settings.searchClear')}
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                ×
              </button>
            </>
          ) : (
            <kbd className="settings-search__hint" aria-hidden="true">/</kbd>
          )}
        </div>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label={t('settings.categoriesLabel')}>
            {categories.map((id) => {
              const isCurrent = id === activePane;
              return (
                <button
                  key={id}
                  type="button"
                  id={`settings-cat-${id}`}
                  className={`settings-nav__item${isCurrent ? ' is-active' : ''}`}
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => {
                    setQuery('');
                    if (id === 'ops' && category === 'ops') return;
                    select(id);
                  }}
                >
                  {categoryLabel(id, t)}
                </button>
              );
            })}
          </nav>
          <div className="settings-entries" id={`section-settings-${activePane}`}>
            <SettingsContent
              category={category}
              categoryHidden={!categories.includes(category)}
              consoleMode={consoleMode}
              entries={visible}
              searching={searching}
              query={query}
            />
          </div>
        </div>
      </Section>
    </div>
  );
}
