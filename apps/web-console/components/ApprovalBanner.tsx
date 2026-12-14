'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { approvalShownLines } from '@/lib/approval-feed';
import {
  approvalApproveDisabled,
  approvalBannerShowsGrant,
  approvalDecisionFlow,
  approvalItemBodyKind,
  approvalPostPlan,
  approvalSendAskReply
} from '@/lib/approval-item-view';
import { formatActionError } from '@/lib/ftue-wave2';
import { secureFormCardFace, type SecureFormCardFace } from '@/lib/secure-form-card';
import { connectorGrantApprovalCard } from '@/lib/connectors-grant-card';
import { attachBeforeAskUserDecision, type LiveStreamArm } from '@/lib/live-stream-attach';
import { useI18n } from '@/lib/i18n';
import type { ApprovalItem } from '@/lib/types';
import { approvalPostInit } from '@/lib/session-tool-grant';
import { ApprovalActionPreview } from './ApprovalActionPreview';
import { SessionAllowButton } from './SessionAllowButton';
import { ConnectorGrantApproval } from './ConnectorGrantCard';
import { ApprovalReasonLine } from './AutoReviewMarks';

function ApprovalBannerTitle({ count }: { count: number }) {
  const { t } = useI18n();
  const text = count > 1 ? t('play.approval.titleCount', { count }) : t('play.approval.title');
  return <div className="approval-banner__title">{text}</div>;
}

export function ApprovalBanner({
  approvals,
  onDone,
  onAttachStream
}: {
  approvals: ApprovalItem[];
  onDone: () => void;
  onAttachStream?: (sessionId: string) => LiveStreamArm;
}) {
  const { t } = useI18n();
  if (!approvals.length) return null;

  return (
    <div className="approval-banner" role="region" aria-label={t('play.approval.aria')}>
      <ApprovalBannerTitle count={approvals.length} />
      {approvals.map((a) => (
        <ApprovalItemRow
          key={a.id}
          approval={a}
          otherPendingCount={approvals.filter((item) => item.id !== a.id && item.sessionId === a.sessionId).length}
          onDone={onDone}
          onAttachStream={onAttachStream}
        />
      ))}
    </div>
  );
}

function ApprovalGrantBody({
  kind,
  args
}: {
  kind: ReturnType<typeof approvalItemBodyKind>;
  args?: Record<string, unknown>;
}) {
  if (!approvalBannerShowsGrant(kind)) return null;
  return <ConnectorGrantApproval toolName="connector_grant" args={args} />;
}

function ApprovalItemBody({
  kind,
  secureForm,
  question,
  args
}: {
  kind: ReturnType<typeof approvalItemBodyKind>;
  secureForm: SecureFormCardFace | null;
  question?: string | null;
  args?: Record<string, unknown>;
}) {
  if (kind === 'secure-form') return <p className="approval-banner__q">{secureForm!.prompt}</p>;
  if (kind === 'ask') return question ? <p className="approval-banner__q">{question}</p> : null;
  if (kind === 'preview') return <ApprovalActionPreview args={args} />;
  return <ApprovalGrantBody kind={kind} args={args} />;
}

function ApprovalErrorAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return <p className="ag-field__error" role="alert">{message}</p>;
}

function approvalPrimaryLabel(submitting: boolean, isAsk: boolean, t: ReturnType<typeof useI18n>['t']): string {
  if (submitting) return t('play.approval.submitting');
  return isAsk ? t('play.approval.replyContinue') : t('play.approval.approveContinue');
}

function ApprovalActionButtons({
  approval,
  isAsk,
  reply,
  submitting,
  onDecision
}: {
  approval: ApprovalItem;
  isAsk: boolean;
  reply: string;
  submitting: boolean;
  onDecision: (decision: 'approve' | 'reject', sessionGrant?: boolean) => void;
}) {
  const { t } = useI18n();
  const approveBlocked = submitting || approvalApproveDisabled(isAsk, reply);
  return (
    <div className="approval-banner__actions">
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={approveBlocked}
        onClick={() => onDecision('approve')}
      >
        {approvalPrimaryLabel(submitting, isAsk, t)}
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={submitting}
        onClick={() => onDecision('reject')}
      >
        {t('play.approval.reject')}
      </button>
      <SessionAllowButton
        approval={approval}
        disabled={approveBlocked}
        onAllow={() => onDecision('approve', true)}
      />
    </div>
  );
}

async function submitApprovalDecision(params: {
  approval: ApprovalItem;
  decision: 'approve' | 'reject';
  sessionGrant: boolean;
  isAsk: boolean;
  reply: string;
  otherPendingCount: number;
  onAttachStream?: (sessionId: string) => LiveStreamArm;
}): Promise<boolean> {
  const { approval: a, decision, sessionGrant, isAsk, reply, otherPendingCount, onAttachStream } = params;
  const plan = approvalPostPlan({ decision, isAsk, reply, hasSession: Boolean(a.sessionId) });
  const flow = approvalDecisionFlow({ plan, hasAttachStream: Boolean(onAttachStream) });
  if (flow === 'stop') return false;
  await approvalSendAskReply({
    plan,
    sessionId: a.sessionId,
    post: (path, body) =>
      api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const path = decision === 'approve' ? 'approve' : 'reject';
  const send = () => api(`/api/approvals/${a.id}/${path}`, approvalPostInit(sessionGrant)).then(() => undefined);
  if (flow === 'attach') {
    await attachBeforeAskUserDecision({
      toolName: a.toolName,
      decision,
      otherPendingCount,
      sessionId: a.sessionId,
      arm: onAttachStream!,
      postDecision: send
    });
  } else {
    await send();
  }
  return true;
}

function ApprovalItemRow({
  approval: a,
  otherPendingCount,
  onDone,
  onAttachStream
}: {
  approval: ApprovalItem;
  otherPendingCount: number;
  onDone: () => void;
  onAttachStream?: (sessionId: string) => LiveStreamArm;
}) {
  const { t } = useI18n();
  const [reply, setReply] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isAsk = a.toolName === 'ask_user';
  const secureForm = secureFormCardFace(a);
  const connectorGrant = connectorGrantApprovalCard(a);
  const shown = approvalShownLines(a, t('play.approval.needInfo'));
  const bodyKind = approvalItemBodyKind({
    hasSecureForm: Boolean(secureForm),
    hasConnectorGrant: Boolean(connectorGrant),
    isAsk,
    hasQuestion: Boolean(shown.question)
  });

  const handleDecision = (decision: 'approve' | 'reject', sessionGrant = false) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    void submitApprovalDecision({
      approval: a,
      decision,
      sessionGrant,
      isAsk,
      reply,
      otherPendingCount,
      onAttachStream
    })
      .then((submitted) => { if (submitted) onDone(); })
      .catch((cause) => setError(t('play.approval.submitFailed', { error: formatActionError(cause) })))
      .finally(() => setSubmitting(false));
  };

  return (
    <div className="approval-banner__item">
      <div className="approval-banner__row">
        <strong>{a.toolName}</strong>
        <ApprovalReasonLine approval={a} fallback={shown.reason} />
      </div>
      <ApprovalItemBody
        kind={bodyKind}
        secureForm={secureForm}
        question={shown.question}
        args={a.args}
      />
      {isAsk ? (
        <textarea
          className="ask-user-reply"
          rows={2}
          placeholder={t('play.approval.replyPlaceholder')}
          value={reply}
          onChange={(e) => setReply(e.target.value)}
        />
      ) : null}
      <ApprovalErrorAlert message={error} />
      <ApprovalActionButtons
        approval={a}
        isAsk={isAsk}
        reply={reply}
        submitting={submitting}
        onDecision={handleDecision}
      />
    </div>
  );
}
