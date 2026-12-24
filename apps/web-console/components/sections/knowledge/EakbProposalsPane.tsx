'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
import { useI18n } from '../../../lib/i18n';
import { createEakbProposalApi, fetchEakbProposals, filterProposalsByStatus } from '../../../lib/stage-a-bridge';
import type { EakbKnowledgeProposal, EakbProposalStatus } from '../../../lib/stage-a-bridge-types';
import { EakbProposalCard } from './EakbProposalCard';
import { EakbSearchBox } from './EakbSearchBox';
import styles from './stage-a-bridge.module.css';

const statuses = ['pending', 'approved', 'merged', 'rejected', 'all'] as const;
type Filter = EakbProposalStatus | 'all';
type Created = { proposal: EakbKnowledgeProposal; deduped: boolean };
const emptyDraft = { corpus_id: '', title: '', content: '', target_doc_id: '', authority_tier: 'l2_agent_draft' };

function CreationNotice({ result }: { result: Created | string }) {
  const { t } = useI18n();
  if (typeof result === 'string') {
    return <p role="alert" className={styles.alertBox}>{t('stageABridge.common.errorPrefix', { error: result })}</p>;
  }
  const { proposal_id: id, status } = result.proposal;
  const known = statuses.find(value => value === status);
  return <p role="status" className={styles.statusNote}>
    {result.deduped ? t('stageABridge.cg.distillDeduped', { id }) : t('stageABridge.cg.distillSuccess', {
      id, status: known ? t(`stageABridge.eakb.statuses.${known}`) : status
    })}
  </p>;
}

function CreateProposal({ onCreated }: { onCreated: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Created | string | null>(null);
  const valid = Boolean(draft.corpus_id.trim() && draft.title.trim() && draft.content.trim());
  const disabled = !valid || busy;

  function field(name: keyof typeof draft) {
    return {
      id: `${id}-${name}`, name, value: draft[name], disabled: busy,
      onChange(event: FormEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) {
        setDraft({ ...draft, [name]: event.currentTarget.value });
        setResult(null);
      }
    };
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setBusy(true);
    setResult(null);
    try {
      const created = await createEakbProposalApi({
        corpus_id: draft.corpus_id.trim(), title: draft.title.trim(), content: draft.content.trim(),
        target_doc_id: draft.target_doc_id.trim() || undefined,
        authority_tier: draft.authority_tier === 'l1_verified_agent' ? 'l1_verified_agent' : 'l2_agent_draft'
      });
      setResult(created);
      setDraft(emptyDraft);
      onCreated();
    } catch (error) {
      setResult(String(error));
    } finally {
      setBusy(false);
    }
  }

  return <details className={styles.panelCard}>
    <summary id={id} className={styles.panelTitle}>{t('stageABridge.eakb.createTitle')}</summary>
    <form className={styles.formStack} aria-labelledby={id} onSubmit={submit}>
      <div className={styles.sectionGrid}>
        <div className={styles.formStack}>
          <label htmlFor={`${id}-corpus_id`}>{t('stageABridge.eakb.corpusPlaceholder')}</label>
          <input {...field('corpus_id')} required />
        </div>
        <div className={styles.formStack}>
          <label htmlFor={`${id}-authority_tier`}>{t('stageABridge.eakb.tierLabel')}</label>
          <select {...field('authority_tier')}>
            <option value="l2_agent_draft">{t('stageABridge.eakb.tiers.l2_agent_draft')}</option>
            <option value="l1_verified_agent">{t('stageABridge.eakb.tiers.l1_verified_agent')}</option>
          </select>
        </div>
      </div>
      <label htmlFor={`${id}-title`}>{t('stageABridge.eakb.titlePlaceholder')}</label>
      <input {...field('title')} required />
      <label htmlFor={`${id}-target_doc_id`}>{t('stageABridge.eakb.targetDocPlaceholder')}</label>
      <input {...field('target_doc_id')} />
      <label htmlFor={`${id}-content`}>{t('stageABridge.eakb.contentPlaceholder')}</label>
      <textarea {...field('content')} className={styles.textarea} required />
      <div className={styles.formRow}>
        <button type="submit" className="btn btn-primary btn-sm" disabled={disabled}>
          {t('stageABridge.eakb.createButton')}
        </button>
        {result !== null && <CreationNotice result={result} />}
      </div>
    </form>
  </details>;
}

type Queue = { proposals: EakbKnowledgeProposal[] } | { error: string } | null;

function ProposalList({ queue, onReviewed }: { queue: Queue; onReviewed: () => void }) {
  const { t } = useI18n();
  if (!queue) return <p className={styles.statusNote}>{t('stageABridge.common.loading')}</p>;
  if ('error' in queue) return <p role="alert" className={styles.alertBox}>{t('stageABridge.common.errorPrefix', { error: queue.error })}</p>;
  if (!queue.proposals.length) return <div className={styles.formStack} role="status">
    <strong>{t('stageABridge.eakb.emptyProposals')}</strong>
    <p className={styles.panelDesc}>{t('stageABridge.eakb.emptyProposalsDesc')}</p>
  </div>;
  return <ul className={styles.itemList}>
    {queue.proposals.map(proposal => <li key={proposal.proposal_id}>
      <EakbProposalCard key={`${proposal.status}:${proposal.updated_at}:${proposal.target_doc_id}`} proposal={proposal} onReviewed={onReviewed} />
    </li>)}
  </ul>;
}

export function EakbProposalsPane({ refreshKey }: { refreshKey?: number } = {}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<Filter>('pending');
  const [revision, setRevision] = useState(0);
  const [queue, setQueue] = useState<Queue>(null);
  const [loading, setLoading] = useState(true);
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    let active = true;
    setLoading(true);
    // Filter upstream before pagination. Ignore late responses after switching filters.
    fetchEakbProposals(status === 'all' ? undefined : status).then(proposals => {
      if (active) setQueue({ proposals: filterProposalsByStatus(proposals, status) });
    }).catch(error => {
      if (active) setQueue({ error: String(error) });
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [status, revision, refreshKey]);

  return <div className={styles.workbench}>
    <div className={styles.formStack}>
      <h3 className={styles.panelTitle}>{t('stageABridge.eakb.title')}</h3>
      <p className={styles.panelDesc}>{t('stageABridge.eakb.desc')}</p>
    </div>
    <EakbSearchBox />
    <div className={styles.panelHead}>
      <div role="group" aria-label={t('stageABridge.eakb.filterLabel')} className={styles.filterRow}>
        {statuses.map(value => <button key={value} type="button" aria-pressed={status === value}
          className={status === value ? `${styles.pill} ${styles.pillActive}` : styles.pill}
          onClick={() => {
            if (value !== status) { setQueue(null); setStatus(value); }
          }}>{t(`stageABridge.eakb.statuses.${value}`)}</button>)}
      </div>
      <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={refresh}>
        {t('stageABridge.eakb.refreshButton')}
      </button>
    </div>
    <ProposalList queue={queue} onReviewed={refresh} />
    <CreateProposal onCreated={() => { setStatus('pending'); refresh(); }} />
  </div>;
}
