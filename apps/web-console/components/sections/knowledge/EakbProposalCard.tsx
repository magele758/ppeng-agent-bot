'use client';

import { useRef, useState } from 'react';
import { useI18n, type I18nContextValue } from '../../../lib/i18n';
import { reviewEakbProposalApi } from '../../../lib/stage-a-bridge';
import type {
  EakbDocumentRef,
  EakbKnowledgeProposal,
  EakbProposalEvidenceRef,
  EakbReviewDecision,
  EakbReviewResult
} from '../../../lib/stage-a-bridge-types';
import styles from './stage-a-bridge.module.css';

type CardProps = { proposal: EakbKnowledgeProposal; onReviewed: () => void };
type Translate = I18nContextValue['t'];

function statusLabel(status: string, t: Translate) {
  if (status === 'pending' || status === 'approved' || status === 'merged' || status === 'rejected') {
    return t(`stageABridge.eakb.statuses.${status}`);
  }
  return status;
}

function tierLabel(tier: string, t: Translate) {
  if (tier === 'l0_authoritative' || tier === 'l1_verified_agent' || tier === 'l2_agent_draft') {
    return t(`stageABridge.eakb.tiers.${tier}`);
  }
  return tier;
}

function documentPath(ref: EakbDocumentRef) {
  return `${ref.corpus_id}/${ref.doc_id}@${ref.version_id}`;
}

function ProposalMeta({ proposal }: { proposal: EakbKnowledgeProposal }) {
  const { t } = useI18n();
  return (
    <div className={styles.itemMeta}>
      <code>{proposal.corpus_id}/{proposal.proposal_id}</code>
      {proposal.target_doc_id && <span>{t('stageABridge.eakb.targetDoc', { id: proposal.target_doc_id })}</span>}
      {proposal.source_graph_id && <span>{t('stageABridge.eakb.sourceGraph', { id: proposal.source_graph_id })}</span>}
      {proposal.source_channel_id && <code>#{proposal.source_channel_id}</code>}
      <ProposalDetails proposal={proposal} />
    </div>
  );
}

function ProposalDetails({ proposal }: { proposal: EakbKnowledgeProposal }) {
  const { t } = useI18n();
  return (
    <>
      {proposal.doc_type && <span>{proposal.doc_type}</span>}
      {proposal.department && <span>{proposal.department}</span>}
      {proposal.tags?.map(tag => <span key={tag} className={styles.badge}>{tag}</span>)}
      {proposal.updated_at ? (
        <time dateTime={proposal.updated_at}>{t('knowledge.pages.updatedAt', { time: proposal.updated_at })}</time>
      ) : proposal.created_at}
    </>
  );
}

function ReviewMeta({ proposal }: { proposal: EakbKnowledgeProposal }) {
  return (
    <div className={styles.itemMeta}>
      {proposal.reviewer_id && <span>@{proposal.reviewer_id}</span>}
      {proposal.decided_at && <time dateTime={proposal.decided_at}>{proposal.decided_at}</time>}
      {proposal.merged_doc_ref && <code>{documentPath(proposal.merged_doc_ref)}</code>}
      {proposal.review_note && <span>{proposal.review_note}</span>}
    </div>
  );
}

function EvidenceChain({ refs = [] }: { refs?: EakbProposalEvidenceRef[] }) {
  const { t } = useI18n();
  return (
    <div className={styles.formStack}>
      <strong className={styles.panelDesc}>{t('stageABridge.eakb.evidenceCount', { count: refs.length })}</strong>
      {refs.length > 0 && (
        <ol className={styles.itemList}>
          {refs.map((entry, index) => (
            <li key={`${entry.ref}:${index}`}>
              <div className={styles.itemMeta}>
                <span className={styles.badge}>{entry.kind}</span>
                <code>{entry.ref}</code>
                {entry.doc_ref && <code>{documentPath(entry.doc_ref)}</code>}
                {entry.digest && <code>{entry.digest}</code>}
              </div>
              {entry.excerpt && <p className={styles.panelDesc}>{entry.excerpt}</p>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

type ReviewState = 'ready' | 'submitting' | 'done' | 'conflict' | 'confirmed' | { error: string };

type ReviewAction = EakbReviewDecision | 'override';

function reviewInput(action: ReviewAction, note: string): Parameters<typeof reviewEakbProposalApi>[1] {
  const input: Parameters<typeof reviewEakbProposalApi>[1] = action === 'override'
    ? { decision: 'approve', allow_override_l0: true }
    : { decision: action };
  if (note.trim()) input.review_note = note.trim();
  return input;
}

async function requestReview(id: string, action: ReviewAction, note: string): Promise<EakbReviewResult> {
  try {
    return await reviewEakbProposalApi(id, reviewInput(action, note));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function reviewFailure(result: EakbReviewResult, action: ReviewAction, t: Translate): ReviewState {
  if (action !== 'reject' && result.conflict409 && result.error !== 'admin_required') return 'conflict';
  return { error: result.error || t('common.error') };
}

function ReviewFeedback({ state }: { state: ReviewState }) {
  const { t } = useI18n();
  if (state === 'submitting') return <span role="status" className={styles.statusNote}>{t('stageABridge.common.loading')}</span>;
  if (typeof state === 'object') return <p role="alert">{t('stageABridge.common.errorPrefix', state)}</p>;
  return null;
}

function ReviewActions({ proposal, onReviewed }: CardProps) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  const [state, setState] = useState<ReviewState>('ready');
  const locked = useRef(false);
  const disabled = state === 'submitting' || state === 'done';
  const conflict = state === 'conflict' || state === 'confirmed';

  async function submit(action: ReviewAction) {
    if (locked.current || (action === 'override' && state !== 'confirmed')) return;
    locked.current = true;
    setState('submitting');
    const result = await requestReview(proposal.proposal_id, action, note);
    if (!result.ok) {
      locked.current = false;
      setState(reviewFailure(result, action, t));
      return;
    }
    setState('done');
    onReviewed();
  }

  return (
    <div className={styles.formStack} role="group" aria-label={proposal.title}>
      <label className={styles.formStack}>
        <span className={styles.panelDesc}>{t('stageABridge.eakb.reviewNotePlaceholder')}</span>
        <textarea
          className={styles.textarea}
          name="review_note"
          rows={2}
          value={note}
          disabled={disabled}
          onChange={event => {
            setNote(event.target.value);
            setState(conflict ? 'conflict' : 'ready');
          }}
        />
      </label>
      <div className={styles.formRow}>
        <button type="button" className="btn btn-primary btn-sm" disabled={disabled} onClick={() => void submit('approve')}>
          {t('stageABridge.eakb.approveButton')}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={disabled} onClick={() => void submit('reject')}>
          {t('stageABridge.eakb.rejectButton')}
        </button>
      </div>
      <ReviewFeedback state={state} />
      {conflict && (
        <div className={styles.alertBox} role="alert">
          <strong>{t('stageABridge.eakb.l0ConflictTitle')}</strong>
          <span>{t('stageABridge.eakb.l0ConflictDesc')}</span>
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              name="allow_override_l0"
              checked={state === 'confirmed'}
              onChange={event => setState(event.target.checked ? 'confirmed' : 'conflict')}
            />
            {t('stageABridge.eakb.l0OverrideConfirm')}
          </label>
          <div className={styles.formRow}>
            <button
              type="button"
              className="btn btn-secondary btn-danger btn-sm"
              disabled={state !== 'confirmed'}
              onClick={() => void submit('override')}
            >
              {t('stageABridge.eakb.l0OverrideSubmit')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function canReview(proposal: EakbKnowledgeProposal) {
  return proposal.status === 'pending' &&
    (proposal.authority_tier === 'l1_verified_agent' || proposal.authority_tier === 'l2_agent_draft');
}

export function EakbProposalCard({ proposal, onReviewed }: CardProps) {
  const { t } = useI18n();
  return (
    <article className={styles.panelCard} style={{ overflowWrap: 'anywhere' }}>
      <header className={styles.panelHead}>
        <h4 className={styles.panelTitle}>{proposal.title}</h4>
        <div className={styles.itemMeta}>
          <span className={styles.badge}>{statusLabel(proposal.status, t)}</span>
          <span className={styles.badge}>{tierLabel(proposal.authority_tier, t)}</span>
        </div>
      </header>
      <ProposalMeta proposal={proposal} />
      <pre className={styles.preBlock}>{proposal.content}</pre>
      <EvidenceChain refs={proposal.evidence_refs} />
      {canReview(proposal) ? (
        <ReviewActions key={proposal.proposal_id} proposal={proposal} onReviewed={onReviewed} />
      ) : (
        <ReviewMeta proposal={proposal} />
      )}
    </article>
  );
}
