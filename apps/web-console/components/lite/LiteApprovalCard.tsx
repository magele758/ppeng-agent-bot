'use client';

import { useI18n } from '@/lib/i18n';
import type { ApprovalItem } from '@/lib/types';
import { LiteIcon } from './LiteIcons';
import { approvalApproveLabel, liteApprovalFace } from './lite-composer-state';

export interface LiteApprovalCardProps {
  approval: ApprovalItem;
  submitting: boolean;
  failed: boolean;
  onDecide: (approvalId: string, decision: 'approve' | 'reject') => void;
}

/** Warm-yellow inline strip: tool name, reason, and a clipped argument summary. */
export function LiteApprovalCard({ approval, submitting, failed, onDecide }: LiteApprovalCardProps) {
  const { t } = useI18n();
  const face = liteApprovalFace(approval);
  const approveLabel = approvalApproveLabel(submitting, t('lite.approvalApprove'), t('lite.approvalSubmitting'));
  return (
    <section className="lite-approval" data-approval-id={face.id} data-tool-name={face.toolName} aria-label={t('lite.approvalTitle')}>
      <ApprovalHeader title={t('lite.approvalTitle')} toolLabel={t('lite.approvalTool', { name: face.toolName })} />
      <ApprovalReason text={face.reason} />
      <ApprovalArgs text={face.argsText} />
      <ApprovalActions
        submitting={submitting}
        approveLabel={approveLabel}
        rejectLabel={t('lite.approvalReject')}
        onApprove={() => onDecide(face.id, 'approve')}
        onReject={() => onDecide(face.id, 'reject')}
      />
      <ApprovalError show={failed} message={t('lite.approvalFailed')} />
    </section>
  );
}

function ApprovalHeader({ title, toolLabel }: { title: string; toolLabel: string }) {
  return (
    <header className="lite-approval__header">
      <span className="lite-approval__heading">
        <LiteIcon name="alert" />
        {title}
      </span>
      <span className="lite-approval__tool">{toolLabel}</span>
    </header>
  );
}

function ApprovalReason({ text }: { text: string }) {
  if (!text) return null;
  return <p className="lite-approval__reason">{text}</p>;
}

function ApprovalArgs({ text }: { text: string }) {
  if (!text) return null;
  return <pre className="lite-approval__args">{text}</pre>;
}

function ApprovalActions({
  submitting,
  approveLabel,
  rejectLabel,
  onApprove,
  onReject,
}: {
  submitting: boolean;
  approveLabel: string;
  rejectLabel: string;
  onApprove: () => void;
  onReject: () => void;
}) {
  return (
    <div className="lite-approval__actions">
      <button type="button" className="lite-btn lite-btn--primary lite-btn--sm" disabled={submitting} onClick={onApprove}>
        {approveLabel}
      </button>
      <button type="button" className="lite-btn lite-btn--ghost lite-btn--sm" disabled={submitting} onClick={onReject}>
        {rejectLabel}
      </button>
    </div>
  );
}

function ApprovalError({ show, message }: { show: boolean; message: string }) {
  if (!show) return null;
  return <p className="lite-approval__error" role="alert">{message}</p>;
}
