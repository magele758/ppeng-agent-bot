'use client';

import { useId, useState, type FormEvent } from 'react';
import { useI18n } from '../../../lib/i18n';
import { searchEakbApi } from '../../../lib/stage-a-bridge';
import type { EakbSearchHit } from '../../../lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

type SearchState = 'idle' | 'loading' | { error: string } | { hits: EakbSearchHit[] };

function SearchResults({ state }: { state: SearchState }) {
  const { t } = useI18n();
  if (state === 'idle') return null;
  if (state === 'loading') return <p role="status" className={styles.statusNote}>{t('stageABridge.common.loading')}</p>;
  if ('error' in state) return <div role="alert" className={styles.alertBox}>{t('stageABridge.common.errorPrefix', { error: state.error })}</div>;
  if (!state.hits.length) return <p role="status" className={styles.statusNote}>{t('stageABridge.eakb.searchEmpty')}</p>;

  return <ol className={styles.itemList} style={{ overflowWrap: 'anywhere' }}>
    {state.hits.map((hit, index) => <li key={index} className={styles.formStack}>
      <div className={styles.panelHead}>
        {hit.title && <strong className={styles.itemTitle}>{hit.title}</strong>}
        {hit.score != null && <span className={styles.badge}>{t('stageABridge.eakb.searchScore', { score: hit.score })}</span>}
      </div>
      {hit.section_path && <code className={styles.codeText}>{hit.section_path}</code>}
      {hit.snippet && <p className={styles.preBlock}>{hit.snippet}</p>}
    </li>)}
  </ol>;
}

export function EakbSearchBox() {
  const { t } = useI18n();
  const inputId = useId();
  const [query, setQuery] = useState('');
  const [state, setState] = useState<SearchState>('idle');
  const loading = state === 'loading';
  const term = query.trim();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!term || loading) return;
    setState('loading');
    try {
      setState(await searchEakbApi(term));
    } catch (error) {
      setState({ error: error instanceof Error ? error.message : String(error) });
    }
  }

  return <section className={styles.panelCard}>
    <search aria-labelledby={`${inputId}-title`}>
      <form className={styles.formStack} aria-labelledby={`${inputId}-title`} onSubmit={submit}>
        <h3 className={styles.panelTitle} id={`${inputId}-title`}>
          <label htmlFor={inputId}>{t('stageABridge.eakb.searchTitle')}</label>
        </h3>
        <div className={styles.formRow}>
          <input id={inputId} type="search" name="query" required readOnly={loading} className={styles.inputGrow}
            autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
            placeholder={t('stageABridge.eakb.searchPlaceholder')} value={query}
            onChange={event => { setQuery(event.target.value); setState('idle'); }} />
          <button type="submit" className="btn btn-primary btn-sm" disabled={!term || loading}>
            {t('stageABridge.eakb.searchButton')}
          </button>
        </div>
      </form>
    </search>
    <SearchResults state={state} />
  </section>;
}
