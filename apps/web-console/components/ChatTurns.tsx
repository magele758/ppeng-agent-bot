'use client';
import { SidechatWholeReply } from './sidechat/SourceContext';
import { useAssistantName } from './AssistantNameContext';
import { UserMessageActions } from './UserMessageActions';
import {CorrectionCapture} from './LearningWorkbench';

import { Fragment, createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { SystemMessageContent } from './SystemMessageContent';
import { useRealtimeVoiceContext } from './RealtimeVoiceBar';
import { RealtimeVoiceTurnOverlay } from './RealtimeVoiceTurnOverlay';
import { ModelRetryStatus } from './ModelRetryStatus';
import { StreamLiveStatus } from './StreamLiveStatus';
import type { RetryProgress } from '@/lib/model-retry';
import type { StreamSegment } from '@/lib/stream-segments';
import { formatStreamToolArgs } from '@/lib/stream-segments';
import type { ChatMessage, MessagePart } from '@/lib/types';
import {
  isToolResultStub,
  isToolResultTrimmed,
  messageHasStructuredParts,
  msgPartsToText,
  normalizedRole
} from '@/lib/chat-utils';
import { collapseRepeatedLines } from '@/lib/collapse-repeated-lines';
import { stripLeakedMonologue } from '@/lib/leaked-monologue';
import { toolDisplayName } from '@/lib/skill-load-label';
import { briefStreamSegments, showProcessNote, visibleBriefPartEntries } from '@/lib/session-brief';
import { SessionBriefDisclosure } from './SessionBriefDisclosure';
import { parseCronUserPrompt } from '@/lib/cron';
import { isApprovalContinueMessage } from '@/lib/approval-continue';
import { parseBotRelayMessage } from '@/lib/bot-relay-message';
import { CronMessageTurn } from './CronMessageTurn';
import { BotRelayTurn } from './BotRelayStrip';
import { quietRoutineResult } from '@/lib/routine-quiet';
import { presentGoalUpdate, readMessageSessionId } from '@/lib/goal-update-notice';
import { A2uiSurface } from './a2ui/A2uiSurface';
import { ReadableMessage } from './ReadableMessage';
import { MarkdownHtml } from './MarkdownHtml';
import { parseA2uiActionBubble, type A2uiActionBubble } from '@/lib/a2ui-action-display';
import { parseGoalDirectedMessage } from '@/lib/goal-message-display';
import { ChatMarkdownHost } from './ChatMarkdownHost';
import { foldA2uiMessages } from './a2ui/fold';
import { surfacePartKey, useSurfaceContext } from './a2ui/SurfaceContext';
import type { A2uiMessage, SurfaceState } from './a2ui/types';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { api } from '@/lib/api';
import {
  secureFormResultCard,
  secureFormSubmitBody,
  secureFormSubmitBodyMulti,
  secureFormSubmitBodyFromVault,
  vaultEntriesCompatibleWithSecureForm,
  type SecureFormCardMultiFace
} from '@/lib/secure-form-card';
import type { VaultEntry } from '@/lib/user-vault';
import { ConnectorGrantFill } from './ConnectorGrantCard';
import { ComposerMessageContext } from './ComposerContext';
import type { ContextLabel } from '@/lib/composer-context';
import { BotReplyQuoteAction, MessageReplyQuote } from './ReplyQuote';
import {
  replyAuthorName,
  replyMessageId,
  replySourceText,
  readStoredReplyTo,
  type ReplyQuote,
  type ReplyTo
} from '@/lib/reply-quote';
import { SaveToObsidian } from './SaveToObsidian';
import { assistantActionsHeld } from '@/lib/reply-end-actions';
import { osSandboxReasonKey, parseOsSandboxReason } from '@/lib/os-sandbox-reason';
import { parseSpawnBlocked } from '@/lib/spawn-blocked';
import { SpawnBlockedNotice, SpawnBlockedPill } from './SpawnBlockedNotice';
import {
  formatToolInput,
  hasVisibleStructuredParts,
  previewToolInput,
  toolIoPartKey,
  type ToolCallPart
} from '@/lib/tool-io';
import {
  toolResultBodyMode,
  toolResultFoldClass,
  toolResultStatusKind,
  toolResultStatusPillSpec,
  toolResultSummaryPillPaint,
  toolResultSummaryPillSpecs,
  type ToolResultSummaryPillSpec
} from '@/lib/tool-result-fold';
import { reasoningFoldProps } from '@/lib/chat-page-redesign';
import {
  chatImageRef,
  chatImageSrc,
  isToolObservationCaption,
  type ChatImageRef
} from '@/lib/chat-images';
import { MediaPartPlayer, OptimisticMediaStrip, type PendingMediaItem } from './MediaPartPlayer';

function buildModClass(
 _role: string,
  stream?: boolean
): string {
  if (stream) return 'chat-turn--streaming';
  const role = _role;
  if (role === 'user') return 'chat-turn--user';
  if (role === 'tool') return 'chat-turn--tool';
  if (role === 'system') return 'chat-turn--system';
  return 'chat-turn--assistant';
}

/** 同一连续助手发言的后续消息：message index 集合，由 PlayTranscript 提供。 */
export const ContinuedAssistantContext = createContext<ReadonlySet<number>>(new Set());

export const ReplyRunContext = createContext<import('@/lib/reply-hover-run').ReplyRun | undefined>(undefined);
export const ReplyActionHoldContext = createContext<number | null>(null);
function ReplyActions({ index, ...props }: TurnActionsProps & { index: number }) {
  const run = useContext(ReplyRunContext);
  const hold = useContext(ReplyActionHoldContext);
  if (assistantActionsHeld(props.role, hold, index)) return null;
  if (!run) return <TurnActions {...props} />;
  if (index !== run.end) return null;
  return <TurnActions {...props} messageIds={run.messageIds} m={run.last} parts={[{ type: 'text', text: run.text }]} />;
}

function roleLabelText(role: string, t: (key: MessageKey) => string, hidden: boolean, assistantName: string): string {
  return hidden ? '' : roleLabel(role, t, assistantName);
}

function roleLabel(role: string, t: (key: MessageKey) => string, assistantName: string): string {
  switch (role) {
    case 'user':
      return t('play.role.user');
    case 'tool':
      return t('play.role.tool');
    case 'system':
      return t('play.role.system');
    case 'assistant':
      return assistantName;
    default:
      return role;
  }
}

function avatarText(role: string, me: string, stream?: boolean): string {
  if (stream) return 'AI';
  if (role === 'user') return me;
  if (role === 'tool') return 'T';
  if (role === 'system') return 'S';
  return 'AI';
}

function ToolIoBlocks({ input, output }: { input?: string; output?: string }) {
  const { t } = useI18n();
  return (
    <div className="chat-tool-io">
      <details className="chat-tool-io__block chat-tool-io__block--in" open>
        <summary className="chat-tool-io__label" onClick={(e) => e.stopPropagation()}>
          {t('play.ioInput')}
        </summary>
        <pre className="chat-tool-io__body">{input?.trim() ? input : '…'}</pre>
      </details>
      <details className="chat-tool-io__block chat-tool-io__block--out" open>
        <summary className="chat-tool-io__label" onClick={(e) => e.stopPropagation()}>
          {t('play.ioOutput')}
        </summary>
        <pre className="chat-tool-io__body">{output?.trim() ? output : '…'}</pre>
      </details>
    </div>
  );
}

function ToolName({name,input}: {name?: string; input?: unknown}) {
  const {t}=useI18n();
  return <span className="chat-tool-fold__name">{toolDisplayName(name,input,name=>t('play.turns.loadSkillNamed',{name}))}</span>;
}

function ToolCallFold({ p }: { p: Extract<MessagePart, { type: 'tool_call' }> }) {
  const { t } = useI18n();
  const isSubagent = p.name === 'spawn_subagent';
  const isTeammate = p.name === 'spawn_teammate';
  const inputObj = typeof p.input === 'object' && p.input !== null ? (p.input as Record<string, unknown>) : null;
  const subagentRole = inputObj?.role ? String(inputObj.role) : undefined;
  const subagentPrompt = inputObj?.prompt ? String(inputObj.prompt) : undefined;
  const body = formatToolInput(p.input);
  const preview = previewToolInput(p.input);
  return (
    <details className={`chat-tool-fold chat-tool-fold--call chat-tool-fold--compact${isSubagent ? ' chat-tool-fold--subagent' : ''}${isTeammate ? ' chat-tool-fold--team' : ''}`}>
      <summary className="chat-tool-fold__summary">
        {isSubagent ? (
          <span className="chat-tool-fold__pill chat-tool-fold__pill--subagent">{t('play.turns.dispatchSubagent')}</span>
        ) : isTeammate ? (
          <span className="chat-tool-fold__pill chat-tool-fold__pill--team">{t('play.turns.createTeammate')}</span>
        ) : (
          <span className="chat-tool-fold__pill chat-tool-fold__pill--call">{t('play.call')}</span>
        )}
        <ToolName name={p.name} input={p.input} />
        {preview ? <span className="chat-tool-fold__preview">{preview}</span> : null}
        {subagentRole ? (
          <span className="chat-tool-fold__pill chat-tool-fold__pill--subagent-role">
            {t('play.turns.role', { role: subagentRole })}
          </span>
        ) : null}
      </summary>
      {isSubagent && subagentPrompt ? (
        <div className="chat-subagent-card">
          <div className="chat-subagent-card__header">
            <strong>{t('play.turns.subtaskGoal')}</strong>
          </div>
          <div className="chat-subagent-card__prompt">{subagentPrompt}</div>
        </div>
      ) : null}
      <ToolIoBlocks input={body} />
    </details>
  );
}

/** 与 ToolResultFold 同款交互：独立 `<details>`；流式中展开，输出结束后默认折叠 */
function ReasoningFold({ text, streaming }: { text: string; streaming?: boolean }) {
  const { t } = useI18n();
  const body = text.trim();
  if (!body) return null;
  return (
    <details
      className="chat-tool-fold chat-tool-fold--compact chat-tool-fold--reasoning"
      {...reasoningFoldProps(Boolean(streaming))}
    >
      <summary className="chat-tool-fold__summary">
        <span className="chat-tool-fold__pill chat-tool-fold__pill--reasoning">{t('play.thinking')}</span>
        <span className="chat-tool-fold__name">{t('play.reasoningProcess')}</span>
      </summary>
      <pre className="chat-tool-fold__body">{body}</pre>
    </details>
  );
}

function secureFormStatusText(action: 'submit' | 'cancel', failed: boolean, failedText: string): string {
  if (failed) return failedText;
  return action === 'submit' ? 'filled' : 'cancelled';
}

function SecureFormStatus({ status }: { status: string }) {
  return <p className="secure-form-card__status">{status}</p>;
}

function SecureFormField({
  sessionId,
  content,
  value,
  onValue,
  onSubmit,
  onCancel
}: {
  sessionId: string;
  content: string;
  value: string;
  onValue: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const face = secureFormResultCard(content);
  if (!face || !sessionId || 'fields' in face) return null;
  return (
    <div className="secure-form-card">
      <p>{face.prompt}</p>
      <input
        className="secure-form-field"
        type="password"
        autoComplete="off"
        placeholder={t('play.approval.secureFormPlaceholder')}
        aria-label={face.label}
        value={value}
        onChange={(e) => onValue(e.target.value)}
      />
      <button type="button" disabled={!value.trim()} onClick={onSubmit}>
        {t('play.approval.secureFormSubmit')}
      </button>
      <button type="button" onClick={onCancel}>
        {t('play.approval.secureFormCancel')}
      </button>
    </div>
  );
}

function SecureFormMultiField({
  sessionId,
  content,
  values,
  onValues,
  onSubmit,
  onCancel
}: {
  sessionId: string;
  content: string;
  values: Record<string, string>;
  onValues: (values: Record<string, string>) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const face = secureFormResultCard(content);
  if (!face || !sessionId || !('fields' in face)) return null;
  const multiFace = face as SecureFormCardMultiFace;
  const allFilled = multiFace.fields.every((spec) => values[spec.field]?.trim());
  return (
    <div className="secure-form-card">
      {multiFace.fields.map((spec) => (
        <div key={spec.field} className="secure-form-multi-field">
          <label>{spec.label}</label>
          <input
            type="password"
            autoComplete="off"
            placeholder={t('play.approval.secureFormPlaceholder')}
            aria-label={spec.label}
            value={values[spec.field] || ''}
            onChange={(e) =>
              onValues({ ...values, [spec.field]: e.target.value })
            }
          />
        </div>
      ))}
      <button type="button" disabled={!allFilled} onClick={onSubmit}>
        {t('play.approval.secureFormSubmit')}
      </button>
      <button type="button" onClick={onCancel}>
        {t('play.approval.secureFormCancel')}
      </button>
    </div>
  );
}

function SecureFormFill({ sessionId, content }: { sessionId: string; content: string }) {
  const { t } = useI18n();
  const face = secureFormResultCard(content);
  const [value, setValue] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [status, setStatus] = useState('');
  const [vaultEntries, setVaultEntries] = useState<VaultEntry[]>([]);
  const [vaultEntryId, setVaultEntryId] = useState('');
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    void api('/api/user-vault')
      .then((data) => {
        if (cancelled) return;
        const entries = Array.isArray((data as { entries?: VaultEntry[] })?.entries)
          ? ((data as { entries: VaultEntry[] }).entries)
          : [];
        setVaultEntries(entries);
      })
      .catch(() => {
        if (!cancelled) setVaultEntries([]);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  if (!face || !sessionId) return null;

  const isMulti = 'fields' in face;
  const compatible = vaultEntriesCompatibleWithSecureForm(face, vaultEntries);

  const send = (action: 'submit' | 'cancel') => {
    if (action === 'submit' && vaultEntryId) {
      const body = secureFormSubmitBodyFromVault(face, vaultEntryId, action);
      void api(`/api/sessions/${encodeURIComponent(sessionId)}/secure-form`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
        .then(() => {
          setValue('');
          setValues({});
          setVaultEntryId('');
          setStatus(secureFormStatusText(action, false, t('play.approval.secureFormFailed')));
        })
        .catch(() => {
          setStatus(secureFormStatusText(action, true, t('play.approval.secureFormFailed')));
        });
      return;
    }

    if (isMulti) {
      const multiFace = face as SecureFormCardMultiFace;
      if (action === 'submit' && !multiFace.fields.every((spec) => values[spec.field]?.trim())) return;
    } else if (action === 'submit' && !value.trim()) {
      return;
    }

    const body = isMulti
      ? secureFormSubmitBodyMulti(face as SecureFormCardMultiFace, values, action)
      : secureFormSubmitBody(face, value.trim(), action);

    void api(`/api/sessions/${encodeURIComponent(sessionId)}/secure-form`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
      .then(() => {
        setValue('');
        setValues({});
        setStatus(secureFormStatusText(action, false, t('play.approval.secureFormFailed')));
      })
      .catch(() => {
        setValue('');
        setValues({});
        setStatus(secureFormStatusText(action, true, t('play.approval.secureFormFailed')));
      });
  };

  if (status) return <SecureFormStatus status={status} />;

  const vaultPicker =
    compatible.length > 0 ? (
      <div className="secure-form-vault-pick">
        <label>
          Use saved Vault entry
          <select
            aria-label="Use saved Vault entry"
            value={vaultEntryId}
            onChange={(e) => setVaultEntryId(e.target.value)}
          >
            <option value="">— type instead —</option>
            {compatible.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label} ({entry.kind})
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={!vaultEntryId} onClick={() => send('submit')}>
          Fill from Vault
        </button>
      </div>
    ) : null;

  if (isMulti) {
    return (
      <div className="secure-form-card-wrap">
        {vaultPicker}
        {!vaultEntryId ? (
          <SecureFormMultiField
            sessionId={sessionId}
            content={content}
            values={values}
            onValues={setValues}
            onSubmit={() => send('submit')}
            onCancel={() => send('cancel')}
          />
        ) : (
          <button type="button" onClick={() => send('cancel')}>
            {t('play.approval.secureFormCancel')}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="secure-form-card-wrap">
      {vaultPicker}
      {!vaultEntryId ? (
        <SecureFormField
          sessionId={sessionId}
          content={content}
          value={value}
          onValue={setValue}
          onSubmit={() => send('submit')}
          onCancel={() => send('cancel')}
        />
      ) : (
        <button type="button" onClick={() => send('cancel')}>
          {t('play.approval.secureFormCancel')}
        </button>
      )}
    </div>
  );
}



function toolResultConfidence(content: string): string | null {
  const confMatch = content.match(/(?:confidence|置信度)\s*[:=：]?\s*(\d{1,3})\s*%?/i);
  return confMatch ? `${confMatch[1]}%` : null;
}


function ToolResultStatusPill({
  isSteerSkipped,
  spawnBlocked,
  isSubagent,
  isTeammate,
  ok
}: {
  isSteerSkipped: boolean;
  spawnBlocked: boolean;
  isSubagent: boolean;
  isTeammate: boolean;
  ok: boolean;
}) {
  const { t } = useI18n();
  const spec = toolResultStatusPillSpec(
    toolResultStatusKind({ isSteerSkipped, spawnBlocked, isSubagent, isTeammate, ok })
  );
  if (!spec) return null;
  return <span className={spec.className}>{t(spec.i18nKey)}</span>;
}

function ToolResultSummaryPillView({
  pill,
  t
}: {
  pill: ToolResultSummaryPillSpec;
  t: (key: MessageKey, params?: Record<string, string>) => string;
}) {
  const paint = toolResultSummaryPillPaint(pill);
  if (paint.paint === 'spawn-blocked') return <SpawnBlockedPill />;
  return (
    <span className={paint.className} data-testid={paint.testId}>
      {t(paint.textKey as MessageKey, paint.textParams)}
    </span>
  );
}

function ToolResultSummary({
  name,
  input,
  preview,
  confidence,
  isLowConf,
  modelView,
  spawnBlocked,
  sandboxReason,
  stub,
  trimmed,
  status
}: {
  name?: string;
  input?: unknown;
  preview: string;
  confidence: string | null;
  isLowConf: boolean;
  modelView?: boolean;
  spawnBlocked: ReturnType<typeof parseSpawnBlocked>;
  sandboxReason: ReturnType<typeof parseOsSandboxReason>;
  stub: boolean;
  trimmed: boolean;
  status: {
    isSteerSkipped: boolean;
    spawnBlocked: boolean;
    isSubagent: boolean;
    isTeammate: boolean;
    ok: boolean;
  };
}) {
  const { t } = useI18n();
  const pills = toolResultSummaryPillSpecs({
    confidence,
    isLowConf,
    modelView,
    spawnBlocked: Boolean(spawnBlocked),
    sandboxReasonKey: sandboxReason ? osSandboxReasonKey(sandboxReason) : null,
    stub,
    trimmed
  });
  return (
    <summary className="chat-tool-fold__summary">
      <ToolResultStatusPill
        isSteerSkipped={status.isSteerSkipped}
        spawnBlocked={status.spawnBlocked}
        isSubagent={status.isSubagent}
        isTeammate={status.isTeammate}
        ok={status.ok}
      />
      <ToolName name={name} input={input} />
      {preview ? <span className="chat-tool-fold__preview">{preview}</span> : null}
      {pills.map((pill) => (
        <ToolResultSummaryPillView key={pill.id} pill={pill} t={t} />
      ))}
    </summary>
  );
}


function ToolResultBody({
  content,
  inputText,
  isSubagent,
  stub,
  modelView,
  spawnBlocked
}: {
  content: string;
  inputText: string;
  isSubagent: boolean;
  stub: boolean;
  modelView?: boolean;
  spawnBlocked: ReturnType<typeof parseSpawnBlocked>;
}) {
  const mode = toolResultBodyMode({
    isSubagent,
    stub,
    modelView,
    spawnBlocked: Boolean(spawnBlocked)
  });
  return (
    <>
      {spawnBlocked ? <SpawnBlockedNotice blocked={spawnBlocked} /> : null}
      {mode === 'markdown' ? (
        <MarkdownHtml className="chat-subagent-summary chat-bubble__md" text={content} />
      ) : (
        <ToolIoBlocks input={inputText} output={content} />
      )}
    </>
  );
}

function ToolResultFold
({
  p,
  call,
  modelView,
  sessionId
}: {
  p: Extract<MessagePart, { type: 'tool_result' }>;
  call?: ToolCallPart;
  modelView?: boolean;
  sessionId?: string;
}) {
  const ok = p.ok !== false;
  const content = p.content ?? '';
  const stub = Boolean(modelView && isToolResultStub(content));
  const trimmed = Boolean(modelView && isToolResultTrimmed(content));
  const inputText = call ? formatToolInput(call.input) : '';
  const preview = call ? previewToolInput(call.input) : '';
  const isSubagent = p.name === 'spawn_subagent';
  const isTeammate = p.name === 'spawn_teammate';
  const isSteerSkipped = content.startsWith('[skipped by user steer:');
  const confidence = toolResultConfidence(content);
  const isLowConf = content.includes('[low-confidence:');
  const spawnBlocked = parseSpawnBlocked(p.name, content);
  const sandboxReason = parseOsSandboxReason(content);
  const secureForm = !modelView && sessionId ? secureFormResultCard(content) : null;
  return (
    <div className="chat-tool-result-block">
      {secureForm && sessionId ? <SecureFormFill sessionId={sessionId} content={content} /> : null}
      <ConnectorGrantFill content={content} modelView={modelView} />
      <details
        className={toolResultFoldClass({ ok, modelView, stub, isSubagent, isSteerSkipped, spawnBlocked: Boolean(spawnBlocked) })}
        data-model-view={modelView ? (stub ? 'stub' : trimmed ? 'trimmed' : '1') : undefined}
        {...(spawnBlocked ? { open: true } : {})}
      >
        <ToolResultSummary
          name={p.name}
          input={call?.input}
          preview={preview}
          confidence={confidence}
          isLowConf={isLowConf}
          modelView={modelView}
          spawnBlocked={spawnBlocked}
          sandboxReason={sandboxReason}
          stub={stub}
          trimmed={trimmed}
          status={{ isSteerSkipped, spawnBlocked: Boolean(spawnBlocked), isSubagent, isTeammate, ok }}
        />
        <ToolResultBody
          content={content}
          inputText={inputText}
          isSubagent={isSubagent}
          stub={stub}
          modelView={modelView}
          spawnBlocked={spawnBlocked}
        />
      </details>
    </div>
  );
}

function ChatImageThumb({ sessionId, image }: { sessionId: string; image: ChatImageRef }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const src = chatImageSrc(sessionId, image.assetId);
  const alt = image.alt?.trim() || t('play.turns.toolShotAlt');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      return;
    }
    if (dialog.open) dialog.close();
  }, [open]);

  return (
    <>
      <button
        type="button"
        className="chat-image-thumb"
        aria-label={t('play.turns.enlargeImage')}
        onClick={() => setOpen(true)}
      >
        <img src={src} alt={alt} />
      </button>
      <dialog
        ref={dialogRef}
        className="chat-image-lightbox"
        aria-label={alt}
        onClose={() => setOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) setOpen(false);
        }}
      >
        <img src={src} alt={alt} />
        <button type="button" className="chat-image-lightbox__close" onClick={() => setOpen(false)}>
          {t('common.close')}
        </button>
      </dialog>
    </>
  );
}

function SurfaceUpdateBlock({
  p,
  sessionId,
  msgIndex,
  partIndex
}: {
  p: Extract<MessagePart, { type: 'surface_update' }>;
  sessionId: string;
  msgIndex: number;
  partIndex: number;
}) {
  /**
   * The same surface may grow across multiple a2ui_render calls (each landing
   * as its own SurfaceUpdatePart on a different tool message). The accumulator
   * provided by SurfaceContext folds them all and tells us which part is the
   * latest position for each surfaceId — only that one renders the surface,
   * earlier positions render a small breadcrumb so the chat history stays
   * readable.
   */
  const { t } = useI18n();
  const ctx = useSurfaceContext();
  const myKey = surfacePartKey(msgIndex, partIndex);
  const latest = ctx.latestKey.get(p.surfaceId);
  const isLatest = latest === myKey;

  if (!isLatest) {
    return <div className="a2ui-debug">{t('play.a2ui.superseded', { surfaceId: p.surfaceId })}</div>;
  }

  // Prefer the cross-message accumulated state; fall back to a local fold for
  // standalone parts (covers older sessions or pure-test contexts where the
  // provider is not mounted).
  let state: SurfaceState | undefined = ctx.states.get(p.surfaceId);
  if (!state) {
    state = foldA2uiMessages((p.messages ?? []) as A2uiMessage[]).get(p.surfaceId);
  }
  if (!state) return null;
  return <A2uiSurface state={state} sessionId={sessionId} />;
}

function A2uiActionBubbleBody({ bubble }: { bubble: A2uiActionBubble }) {
  const { t } = useI18n();
  return (
    <div className="chat-bubble__body a2ui-action-bubble">
      <div className="a2ui-action-bubble__title">{bubble.label || t('play.a2ui.actionTriggered', { name: bubble.name })}</div>
      <A2uiActionDetails bubble={bubble} />
    </div>
  );
}

function A2uiActionDetails({ bubble }: { bubble: A2uiActionBubble }) {
  const { t } = useI18n();
  const fields = bubble.submittedFields;
  return (
    <details className="a2ui-action-bubble__details" hidden={fields.length === 0}>
      <summary>{t('play.a2ui.actionDetails')}</summary>
      <dl className="a2ui-action-bubble__fields">
        {fields.map((f) => (
          <div key={f.key} className="a2ui-action-bubble__field">
            <dt>{f.key}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
      <p className="a2ui-action-bubble__note" hidden={!bubble.truncated}>
        {t('play.a2ui.actionTruncated')}
      </p>
    </details>
  );
}

function userBubbleKind(role: string, text: string, modelView?: boolean): 'a2ui' | 'goal' | 'plain' {
  if (modelView || role !== 'user') return 'plain';
  if (parseA2uiActionBubble(text)) return 'a2ui';
  if (parseGoalDirectedMessage(text)) return 'goal';
  return 'plain';
}

function A2uiFromText({ text }: { text: string }) {
  const bubble = parseA2uiActionBubble(text);
  if (!bubble) return null;
  return <A2uiActionBubbleBody bubble={bubble} />;
}

function GoalDirectedBody({ text }: { text: string }) {
  const { t } = useI18n();
  const parsed = parseGoalDirectedMessage(text);
  if (!parsed) return <MarkdownHtml className="chat-bubble__body chat-bubble__md" text={text} />;
  return (
    <>
      <span className="chat-tool-fold__pill chat-tool-fold__pill--steer">{t('play.goalDirectedTag')}</span>
      <MarkdownHtml className="chat-bubble__body chat-bubble__md" text={parsed.body} />
    </>
  );
}

function SpecialUserBody({ role, text, modelView }: { role: string; text: string; modelView?: boolean }) {
  const kind = userBubbleKind(role, text, modelView);
  if (kind === 'a2ui') return <A2uiFromText text={text} />;
  if (kind === 'goal') return <GoalDirectedBody text={text} />;
  return null;
}

function ChatBubbleBody({ role, text, modelView }: { role: string; text: string; modelView?: boolean }) {
  const kind = userBubbleKind(role, text, modelView);
  if (kind !== 'plain') return <SpecialUserBody role={role} text={text} modelView={modelView} />;
  return <MarkdownHtml className="chat-bubble__body chat-bubble__md" text={text} />;
}

function PlainTurnBody({
  text,
  rawText,
  role,
  messageKey,
  modelView
}: {
  text: string;
  rawText: string;
  role: string;
  messageKey?: string;
  modelView?: boolean;
}) {
  const kind = userBubbleKind(role, rawText, modelView);
  if (kind !== 'plain') return <SpecialUserBody role={role} text={rawText} modelView={modelView} />;
  return <ReadableMessage text={text} role={role} messageKey={messageKey} />;
}

function sourcePartIndex(partIndices: readonly number[] | undefined, pi: number): number {
  return partIndices ? (partIndices[pi] ?? pi) : pi;
}

function galleryPart(part: MessagePart | undefined): boolean {
  if (!part) return false;
  return part.type === 'image' || part.type === 'audio' || part.type === 'video';
}

function pushGallery(nodes: ReactNode[], node: ReactNode | null) {
  if (!node) return;
  nodes.push(<Fragment key={nodes.length}>{node}</Fragment>);
}

type GalleryTake = { next: number; node: ReactNode | null };

function imageThumbNode(refs: ChatImageRef[], sessionId: string): ReactNode | null {
  if (refs.length === 0) return null;
  return (
    <div className="chat-image-thumbs">
      {refs.map((image, index) => (
        <ChatImageThumb key={`${image.assetId}-${index}`} sessionId={sessionId} image={image} />
      ))}
    </div>
  );
}

function takeImageRun(parts: MessagePart[], start: number, sessionId: string): GalleryTake {
  const refs: ChatImageRef[] = [];
  let cursor = start;
  while (cursor < parts.length && parts[cursor]?.type === 'image') {
    const ref = chatImageRef(parts[cursor]!);
    if (ref) refs.push(ref);
    cursor += 1;
  }
  return { next: cursor, node: imageThumbNode(refs, sessionId) };
}

function mediaNode(part: MessagePart, sessionId: string): ReactNode | null {
  if (part.type !== 'audio' && part.type !== 'video') return null;
  return <MediaPartPlayer sessionId={sessionId} part={part} />;
}

function takeGallery(parts: MessagePart[], start: number, sessionId: string): GalleryTake {
  const part = parts[start];
  if (part?.type === 'image') return takeImageRun(parts, start, sessionId);
  if (!part) return { next: start + 1, node: null };
  return { next: start + 1, node: mediaNode(part, sessionId) };
}

function blocksForTurn(parts: MessagePart[] | undefined): boolean {
  return messageHasStructuredParts(parts) || hasPlayableMedia(parts);
}

function hasPlayableMedia(parts: MessagePart[] | undefined): boolean {
  return Boolean(parts?.some((part) => part.type === 'audio' || part.type === 'video'));
}

function StructuredBubble({
  parts,
  partIndices,
  role,
  sessionId,
  msgIndex,
  modelView,
  toolCallsById,
  resolvedCallIds
}: {
  parts: MessagePart[];
  partIndices?: readonly number[];
  role: string;
  sessionId: string;
  msgIndex: number;
  modelView?: boolean;
  toolCallsById?: ReadonlyMap<string, ToolCallPart>;
  resolvedCallIds?: ReadonlySet<string>;
}) {
  const { t } = useI18n();
  const usePre = role === 'tool' || role === 'system';
  const nodes: ReactNode[] = [];
  const textBuf: string[] = [];
  const flush = () => {
    const joined = textBuf.join('\n').trim();
    textBuf.length = 0;
    if (!joined) return;
    if (role === 'system' && !modelView) {
      nodes.push(<SystemMessageContent key={nodes.length} text={joined} scope={{ conversationId: sessionId }} />);
    } else if (usePre) {
      nodes.push(
        <pre key={nodes.length} className="chat-bubble__pre">
          {joined}
        </pre>
      );
    } else {
      nodes.push(
        <ChatBubbleBody key={nodes.length} role={role} text={joined} modelView={modelView} />
      );
    }
  };
  const partsList = parts ?? [];
  for (let pi = 0; pi < partsList.length; pi += 1) {
    const p = partsList[pi]!;
    if (p.type === 'text') {
      const line = p.text ?? '';
      if (isToolObservationCaption(line)) {
        flush();
        nodes.push(
          <p key={nodes.length} className="chat-tool-observation">
            {t('play.turns.toolObservation')}
          </p>
        );
      } else if (line) {
        textBuf.push(line);
      }
    } else if (p.type === 'reasoning') {
      flush();
      const t = (p.text ?? '').trim();
      if (t) {
        nodes.push(<ReasoningFold key={nodes.length} text={t} />);
      }
    } else if (galleryPart(p)) {
      flush();
      const taken = takeGallery(partsList, pi, sessionId);
      pi = taken.next - 1;
      pushGallery(nodes, taken.node);
    } else if (p.type === 'tool_call') {
      if (resolvedCallIds?.has(p.toolCallId)) continue;
      flush();
      nodes.push(<ToolCallFold key={nodes.length} p={p} />);
    } else if (p.type === 'tool_result') {
      flush();
      nodes.push(
        <ToolResultFold
          key={nodes.length}
          p={p}
          call={
            toolCallsById?.get(p.toolCallId) ?? toolCallsById?.get(toolIoPartKey(msgIndex, sourcePartIndex(partIndices, pi)))
          }
          modelView={modelView}
          sessionId={sessionId}
        />
      );
    } else if (p.type === 'surface_update') {
      flush();
      nodes.push(
        <SurfaceUpdateBlock
          key={nodes.length}
          p={p}
          sessionId={sessionId}
          msgIndex={msgIndex}
          partIndex={sourcePartIndex(partIndices, pi)}
        />
      );
    }
  }
  flush();
  return <>{nodes}</>;
}

/** 省略标题的连续助手消息：标题行脱离文档流、整体收紧间距。 */
function continuedClass(hide: boolean): string {
  return hide ? ' chat-turn--continued' : '';
}
function continuedLabelClass(hide: boolean): string {
  return hide ? ' chat-turn__label--bare' : '';
}

/** 标题行：仅「角色名 + 标签」；无内容时整行不渲染，连续助手消息不留顶部占位。 */
function TurnLabel({ text, bare, steer, cronName, actions }: { text: string; bare: boolean; steer: boolean; cronName: string | null; actions: ReactNode }) {
  if (bare && !steer && cronName === null && !actions) return null;
  return (
    <div className={`chat-turn__label${continuedLabelClass(bare)}`}>
      {text}
      {actions}
      <TurnTags steer={steer} cronName={cronName} />
    </div>
  );
}

function TurnTags({ steer, cronName }: { steer: boolean; cronName: string | null }) {
  const { t } = useI18n();
  if (!steer && cronName === null) return null;
  return (
    <>
      {steer ? (
        <span className="chat-steer-tag" title={t('play.turns.steerTagTitle')}>
          {t('play.turns.steerTag')}
        </span>
      ) : null}
      {cronName === null ? null : (
        <span className="chat-cron-tag" title={t('play.turns.cronTagTitle')}>
          {t('play.turns.cronTag', { name: cronName })}
        </span>
      )}
    </>
  );
}

/** 纠错 / 引用按钮；助手消息放在正文末尾的紧凑行，其它角色仍在标题行。 */
function TurnActionButtons({
  correction,
  quote
}: {
  correction: { sessionId: string; messageId: string } | null;
  quote: { reply: Parameters<typeof BotReplyQuoteAction>[0]['reply']; onQuote: (quote: ReplyQuote) => void } | null;
}) {
  return (
    <>
      {correction ? <CorrectionCapture sessionId={correction.sessionId} messageId={correction.messageId} /> : null}
      {quote ? <BotReplyQuoteAction reply={quote.reply} onQuote={quote.onQuote} /> : null}
    </>
  );
}

function isSteerUserMessage(role: string, m: ChatMessage): boolean {
  if (role !== 'user') return false;
  const key = (m as { key?: unknown }).key;
  return key === 'steer' || (typeof key === 'string' && (key.includes('steer') || key.includes('note')));
}

function cronBubbleOr(cron: { name: string; body?: string } | null, parts: ChatMessage['parts'], fallback: ReactNode): ReactNode {
  if (cron && !(messageHasStructuredParts(parts) && parts)) {
    return <MarkdownHtml className="chat-bubble__body chat-bubble__md" text={cron.body || cron.name} />;
  }
  return fallback;
}

type TurnActionsProps = {
  messageIds?: string[];
  m: ChatMessage;
  role: string;
  sessionId: string;
  quoteBot: { id: string; name: string } | null;
  onQuote?: (quote: ReplyQuote) => void;
  parts: ChatMessage['parts'];
};

function correctionTarget(p: TurnActionsProps) {
  const messageId = replyMessageId(p.m);
  return p.role === 'assistant' && p.sessionId && messageId ? { sessionId: p.sessionId, messageId } : null;
}

function quoteTarget(p: TurnActionsProps) {
  if (!p.onQuote || !p.quoteBot) return null;
  const reply = {
    messageId: replyMessageId(p.m),
    endedAt: p.m.createdAt,
    botId: p.quoteBot.id,
    botName: p.quoteBot.name,
    text: replySourceText(p.parts),
    author: p.role === 'assistant' ? ('bot' as const) : ('user' as const)
  };
  return { reply, onQuote: p.onQuote };
}

function sidechatSourceId(role: string, message: ChatMessage) {
  return role === 'assistant' ? replyMessageId(message) : undefined;
}

function useCompletedSourceId(role: string, message: ChatMessage, index: number) {
  const hold = useContext(ReplyActionHoldContext);
  return assistantActionsHeld(role, hold, index) ? undefined : sidechatSourceId(role, message);
}

function TurnActions(p: TurnActionsProps) {
  const target = correctionTarget(p);
  return <>
    <SidechatWholeReply messageId={sidechatSourceId(p.role, p.m)} text={replySourceText(p.m.parts)} />
    <TurnActionButtons correction={target} quote={quoteTarget(p)} />
    {target && replySourceText(p.parts).trim() ? <SaveToObsidian key={target.sessionId+target.messageId}
      id={target.sessionId} messageIds={p.messageIds ?? [target.messageId]} /> : null}
  </>;
}

function resolveBriefTurn(m: ChatMessage, brief: boolean): { shown: ChatMessage; partIndices?: readonly number[] } {
  if (!brief) return { shown: m };
  const entries = visibleBriefPartEntries(m.parts);
  return {
    shown: { ...m, parts: entries.map((entry) => entry.part) },
    partIndices: entries.map((entry) => entry.sourceIndex)
  };
}

export function ChatTurnFromMessage({
  m,
  sessionId = '',
  msgIndex = 0,
  modelView = false,
  toolCallsById,
  resolvedCallIds,
  quoteBot = null,
  onQuote,
  replyNames,
  brief = false,
  hideRoleLabel = false
}: {
  hideRoleLabel?: boolean;
  m: ChatMessage;
  sessionId?: string;
  msgIndex?: number;
  modelView?: boolean;
  toolCallsById?: ReadonlyMap<string, ToolCallPart>;
  resolvedCallIds?: ReadonlySet<string>;
  quoteBot?: { id: string; name: string } | null;
  onQuote?: (quote: ReplyQuote) => void;
  replyNames?: Readonly<Record<string, string>>;
  brief?: boolean;
}) {
  const { t } = useI18n();
  const assistantName = useAssistantName();
  const { shown, partIndices: shownPartIndices } = resolveBriefTurn(m, brief);
  const r = normalizedRole(m);
  const sidechatId = useCompletedSourceId(r, m, msgIndex);
  const storedReply = r === 'user' ? readStoredReplyTo(m) : null;
  /** 与流式行一致：助手侧（含「调用工具」等结构化气泡）统一不占左侧头像列 */
  const noAvatar = r === 'tool' || r === 'system' || r === 'assistant';
  const presented =
    r === 'system'
      ? presentGoalUpdate(msgPartsToText(shown.parts), {
          messageSessionId: readMessageSessionId(m as { sessionId?: unknown }),
          conversationId: sessionId
        })
      : { kind: 'absent' as const };
  if (presented.kind === 'hidden') return null;
  if (
    blocksForTurn(shown.parts) &&
    resolvedCallIds &&
    !hasVisibleStructuredParts(shown.parts, resolvedCallIds)
  ) {
    return null;
  }
  const bubble =
    (r === 'system' && !modelView && !blocksForTurn(shown.parts) ? (
      <SystemMessageContent text={msgPartsToText(shown.parts)} scope={{ messageSessionId: readMessageSessionId(m as { sessionId?: unknown }), conversationId: sessionId }} />
    ) : null) ??
    (blocksForTurn(shown.parts) && shown.parts ? (
      <div className="chat-bubble--stream-blocks">
        <StructuredBubble
          parts={shown.parts}
          partIndices={shownPartIndices}
          role={r}
          sessionId={sessionId}
          msgIndex={msgIndex}
          modelView={modelView}
          toolCallsById={toolCallsById}
          resolvedCallIds={resolvedCallIds}
        />
      </div>
    ) : r === 'tool' || r === 'system' ? (
      <pre className="chat-bubble__pre">{msgPartsToText(shown.parts)}</pre>
    ) : (
      <PlainTurnBody
        text={msgPartsToText(shown.parts)}
        rawText={msgPartsToText(m.parts)}
        role={r}
        messageKey={(m as { key?: string }).key}
        modelView={modelView}
      />
    ));
  const artifactBubble = r === 'tool' || r === 'system';
  const isSteerMessage = isSteerUserMessage(r, m);
  const cronPrompt = r === 'user' ? parseCronUserPrompt(msgPartsToText(shown.parts)) : null;
  const cronBubble = cronBubbleOr(cronPrompt, shown.parts, bubble);
  const actions = (
    <ReplyActions index={msgIndex} m={m} role={r} sessionId={sessionId} quoteBot={quoteBot} onQuote={onQuote} parts={shown.parts} />
  );
  return (
    <div data-sidechat-message={sidechatId} className={`chat-turn ${buildModClass(r)}${continuedClass(hideRoleLabel)}${noAvatar ? ' chat-turn--no-avatar' : ''}`}>
      {!noAvatar ? <div className="chat-avatar">{avatarText(r, t('play.me'))}</div> : null}
      <div className="chat-turn__content">
        <UserMessageActions message={m} sessionId={sessionId} modelView={modelView} />
        <TurnLabel
          text={roleLabelText(r, t, hideRoleLabel, assistantName.normal)}
          bare={hideRoleLabel}
          steer={isSteerMessage}
          cronName={cronPrompt ? cronPrompt.name : null}
          actions={r === 'assistant' ? null : actions}
        />
        <div className={`chat-bubble${artifactBubble ? ' chat-bubble--artifact' : ''}`}>
          {storedReply ? (
            <MessageReplyQuote replyTo={storedReply} botName={replyAuthorName(storedReply, replyNames)} />
          ) : null}
          {cronBubble}
          <ComposerMessageContext role={r} message={m} />
        </div>
        {r === 'assistant' ? <div className="chat-turn__actions">{actions}</div> : null}
      </div>
    </div>
  );
}

/** Hide a stored no-update receipt without adding branches to the turn renderer. */
function storedMessageKey(message: object): string | undefined {
  if (!('key' in message)) return undefined;
  return typeof message.key === 'string' ? message.key : undefined;
}
function hiddenStoredMessage(message: Parameters<typeof ChatTurnFromMessage>[0]['m']): boolean {
  const role = normalizedRole(message);
  const text = msgPartsToText(message.parts);
  return quietRoutineResult(role, storedMessageKey(message), text) || isApprovalContinueMessage(role, text);
}
function botRelayOf(props: Parameters<typeof ChatTurnFromMessage>[0]) {
  if (props.modelView) return null;
  return parseBotRelayMessage(normalizedRole(props.m), msgPartsToText(props.m.parts));
}
function compactCronPrompt(message: ChatMessage, modelView?: boolean) {
  if (modelView || normalizedRole(message) !== 'user') return null;
  return parseCronUserPrompt(msgPartsToText(message.parts?.filter(part => part.type === 'text')));
}
function CronAttachments(props: Parameters<typeof ChatTurnFromMessage>[0]) {
  return <>
    <StructuredBubble parts={props.m.parts?.filter(part => part.type !== 'text') ?? []}
      role="user" sessionId={props.sessionId ?? ''} msgIndex={props.msgIndex ?? 0}
      toolCallsById={props.toolCallsById} resolvedCallIds={props.resolvedCallIds} />
    <ComposerMessageContext role="user" message={props.m} />
  </>;
}
export function ChatTurnIfVisible(props: Parameters<typeof ChatTurnFromMessage>[0]) {
  const continued = useContext(ContinuedAssistantContext);
  if (hiddenStoredMessage(props.m)) return null;
  const cron = compactCronPrompt(props.m, props.modelView);
  if (cron) return <CronMessageTurn {...cron}><CronAttachments {...props} /></CronMessageTurn>;
  const relay = botRelayOf(props);
  if (relay) return <BotRelayTurn relay={relay} />;
  return <ChatTurnFromMessage {...props} hideRoleLabel={continued.has(props.msgIndex ?? -1)} />;
}

export function ChatTurnPlain({
  role,
  text,
  labelOverride,
  extraClass = '',
  contextLabels,
  replyTo = null,
  replyBotName,
  messageSessionId,
  conversationId,
  media
}: {
  role: 'user' | 'assistant' | 'tool' | 'system' | 'stream';
  text: string;
  labelOverride?: string;
  extraClass?: string;
  contextLabels?: readonly ContextLabel[];
  replyTo?: ReplyTo | null;
  replyBotName?: string;
  messageSessionId?: string;
  conversationId?: string;
  media?: readonly PendingMediaItem[];
}) {
  const { t } = useI18n();
  const assistantName = useAssistantName();
  const presented = role === 'system' ? presentGoalUpdate(text, { messageSessionId, conversationId }) : { kind: 'absent' as const };
  if (presented.kind === 'hidden') return null;
  const stream = role === 'stream';
  const mod = buildModClass(role === 'stream' ? 'assistant' : role, stream);
  const av = avatarText(role === 'stream' ? 'assistant' : role, t('play.me'), stream);
  const label = labelOverride ?? (stream ? assistantName.streaming : roleLabel(role, t, assistantName.normal));
  const usePre = role === 'tool' || role === 'system';
  const noAvatar =
    role === 'tool' || role === 'system' || role === 'assistant' || role === 'stream';
  return (
    <div className={`chat-turn ${mod} ${noAvatar ? 'chat-turn--no-avatar' : ''} ${extraClass}`.trim()}>
      {!noAvatar ? <div className="chat-avatar">{av}</div> : null}
      <div className="chat-turn__content">
        <div className="chat-turn__label">{label}</div>
        <div className="chat-bubble">
          {role === 'user' ? <MessageReplyQuote replyTo={replyTo} botName={replyBotName} /> : null}
          {role === 'system' ? (
            <SystemMessageContent text={text} scope={{ messageSessionId, conversationId }} />
          ) : usePre ? (
            <pre className="chat-bubble__pre">{text}</pre>
          ) : (
            <ChatBubbleBody role={role} text={text} />
          )}
          <OptimisticMediaStrip items={media} />
          <ComposerMessageContext role={role} labels={contextLabels} />
        </div>
      </div>
    </div>
  );
}

function StreamBody({ raw, html, brief }: { raw: string; html: string; brief: boolean }) {
  const { t } = useI18n();
  const text = collapseRepeatedLines(brief ? stripLeakedMonologue(raw) : raw);
  if (!text.trim()) return null;
  if (!brief && text === raw) {
    return <ChatMarkdownHost className="chat-bubble__body chat-bubble__md chat-stream-fold__text" html={html} copyLabel={t('play.markdown.copyCode')} copiedLabel={t('play.markdown.copied')} />;
  }
  return <MarkdownHtml className="chat-bubble__body chat-bubble__md chat-stream-fold__text" text={text} />;
}

export function ChatTurnStreaming({
  segments,
  retry,
  typing,
  sessionId = '',
  resolvedCallIds,
  brief = false
}: {
  segments: StreamSegment[];
  retry?: RetryProgress;
  typing?: boolean;
  sessionId?: string;
  resolvedCallIds?: ReadonlySet<string>;
  brief?: boolean;
}) {
  const { t } = useI18n();
  const assistantName = useAssistantName();
  const shown = brief ? briefStreamSegments(segments) : { segments, hidden: [] as StreamSegment[] };
  const renderSeg = (seg: StreamSegment) => {
    if (seg.kind === 'reasoning') {
      return <ReasoningFold key={seg.id} text={seg.text} streaming />;
    }
    if (seg.kind === 'tool') {
      if (resolvedCallIds?.has(seg.toolCallId)) return null;
      const args = formatStreamToolArgs(seg.args);
      return (
        <details key={seg.id} className="chat-tool-fold chat-tool-fold--call chat-tool-fold--compact">
          <summary className="chat-tool-fold__summary">
            <span className="chat-tool-fold__pill chat-tool-fold__pill--call">{t('play.call')}</span>
            <ToolName name={seg.name} input={seg.args} />
            {args && args !== '…' ? <span className="chat-tool-fold__preview">{args.replace(/\s+/g, ' ')}</span> : null}
          </summary>
          <ToolIoBlocks input={args} />
        </details>
      );
    }
    if (seg.kind === 'a2ui') {
      const map = foldA2uiMessages(seg.envelopes as A2uiMessage[]);
      const state: SurfaceState | undefined = map.get(seg.surfaceId);
      if (!state) return null;
      return <A2uiSurface key={seg.id} state={state} sessionId={sessionId} />;
    }
    return <StreamBody key={seg.id} raw={seg.raw} html={seg.html} brief={brief} />;
  };
  return (
    <div
      className={`chat-turn chat-turn--streaming chat-turn--no-avatar${typing ? ' chat-turn--typing' : ''}`}
    >
      <div className="chat-turn__content">
        <div className="chat-turn__label">{assistantName.streaming}</div>
        <div className="chat-bubble chat-bubble--stream-blocks">
          {retry ? <ModelRetryStatus progress={retry} /> : null}
          {showProcessNote(brief, shown.hidden.length) ? (
            <SessionBriefDisclosure label={t('play.turns.processNote', { count: shown.hidden.length })} title={t('play.turns.processNoteTitle')}>
              {shown.hidden.map(renderSeg)}
            </SessionBriefDisclosure>
          ) : null}
          <StreamLiveStatus segments={segments} visibleCount={shown.segments.length} hiddenCount={shown.hidden.length} />
          {shown.segments.length === 0 ? null : shown.segments.map(renderSeg)}
        </div>
      </div>
    </div>
  );
}

function trimVoiceSessionId(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isVoiceOverlayForeign(activeSessionId: string | null, sessionId?: string | null): boolean {
  const activeId = trimVoiceSessionId(activeSessionId);
  if (!activeId) return false;
  return activeId !== trimVoiceSessionId(sessionId);
}

export function ChatVoiceTurnOverlay({ sessionId }: { sessionId?: string | null }) {
  const voice = useRealtimeVoiceContext();
  if (isVoiceOverlayForeign(voice.activeSessionId, sessionId)) return null;
  return <RealtimeVoiceTurnOverlay sessionId={sessionId} />;
}
