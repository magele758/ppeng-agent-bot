'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  A2UI_ACTION_SUBMITTED_EVENT,
  a2uiActionTargetsSession,
  readEventSessionId,
} from '@/lib/goal-message-display';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { decideLiteApproval, deleteLiteSession, openLiteBot, updateLiteSessionModel } from '@/lib/lite/api';
import { deriveModelCatalogState, filterSessionPendingApprovals } from '@/lib/lite/session-list';
import { optimisticVisibleForSelection, streamVisibleForSelection } from '@/lib/lite/stream-reducer';
import type { LiteSubmitPayload, LiteWorkspaceController } from '@/lib/lite/types';
import type { ModelRef } from '@/lib/model-providers';
import { startPollTimer } from '@/lib/poll-timer';
import { statusIsBusy } from '@/lib/session-activity';
import type { SessionSummary } from '@/lib/types';
import { useLiteChrome } from './use-lite-chrome';
import { useLiteOverview } from './use-lite-overview';
import { useLiteTranscript } from './use-lite-transcript';
import {
  acceptFailedDraft,
  activeLiteTarget,
  liteTargetKey,
  withDraftTarget,
  type LiteDraftToken,
} from './lite-media-draft';
import {
  createLiteDraftStore,
  liteDraftKey,
  migrateNewChatDraft,
  releaseUnstashedDraftToken,
  type LiteDraftStore,
} from './lite-unsent-drafts';
import { liteRetrySubmit } from './lite-transcript';
import { useLiteTurn } from './use-lite-turn';

const POLL_INTERVAL_MS = 3_000;
type WorkspaceController = LiteWorkspaceController & {
  overviewLoaded: boolean;
  selectionKey: number;
  openingBot: boolean;
  streamVisible: boolean;
  modelChanging: boolean;
  closeSidebar: () => void;
  adoptVoiceSession: (sessionId: string) => void;
  refreshActiveTranscript: () => void;
  draftToken: LiteDraftToken | null;
  activeTargetKey: string;
  draftKey: string;
  draftStore: LiteDraftStore;
};

function useLiteDraftStore(): LiteDraftStore {
  const [store] = useState(createLiteDraftStore);
  useEffect(() => () => store.releaseAll(), [store]);
  return store;
}

function refreshSelectedSession(selection: { sessionRef: { current: string | null }; refreshSession: (id: string) => Promise<void> }): void {
  const id = selection.sessionRef.current;
  if (id) void selection.refreshSession(id);
}

export function useLiteWorkspace(): WorkspaceController {
  const { t, locale, setLocale } = useI18n();
  const [notice, setNotice] = useState<{ key: MessageKey; detail?: string } | null>(null);
  const [draftToken, setDraftToken] = useState<LiteDraftToken | null>(null);
  const draftStore = useLiteDraftStore();
  const surfaceBotRef = useRef<string | null>(null);
  const onError = useCallback((key: MessageKey, detail?: string) => setNotice({ key, detail }), []);
  const chrome = useLiteChrome();
  const selection = useLiteSelection(onError);
  const sessionRef = selection.sessionRef;
  const onCreatedSession = (session: SessionSummary) => {
    migrateNewChatDraft(draftStore, sessionRef.current, session.id);
    selection.adoptSession(session);
  };
  const adoptVoiceSession = (sessionId: string) => {
    migrateNewChatDraft(draftStore, sessionRef.current, sessionId);
    selection.adoptSessionById(sessionId);
  };
  const onDraftFailed = useCallback((payload: LiteSubmitPayload) => {
    const activeKey = activeLiteTarget(surfaceBotRef.current, sessionRef.current);
    setDraftToken((prev) => acceptFailedDraft(prev, payload, activeKey));
  }, [sessionRef]);
  const { overview, transcript, activeSession, selectedSessionId } = selection;
  const model = useLiteModel(selection, onError);
  const turn = useLiteTurn({
    selectedSessionId,
    selectionRef: selection.sessionRef,
    getActiveTarget: () => activeLiteTarget(surfaceBotRef.current, selection.sessionRef.current),
    sessionBusy: statusIsBusy(activeSession?.status),
    modelRef: model.draft,
    beforePost: model.waitForSave,
    untitledSessionTitle: t('lite.untitledSession'),
    onCreatedSession,
    onSettled: selection.settleSession,
    onActivity: selection.refreshOverview,
    onError,
    onDraftFailed,
  });
  const streamVisible = streamVisibleForSelection(turn.liveStream, selectedSessionId);
  useWorkspacePolling(selection, turn, onError);
  useA2uiActionRefresh(selection);
  const pendingApprovals = filterSessionPendingApprovals(overview.approvals, selectedSessionId);

  const activeTargetKey = activeLiteTarget(surfaceBotRef.current, selectedSessionId);
  const draftKey = liteDraftKey(selectedSessionId, surfaceBotRef.current, overview.bots);
  const navigate = (sessionId: string | null, openingBot = false) => {
    if (!openingBot) surfaceBotRef.current = null;
    releaseUnstashedDraftToken(draftToken, draftStore);
    setDraftToken(null);
    turn.detach(sessionId);
    setNotice(null);
    chrome.setMobileDrawerOpen(false);
    return selection.navigate(sessionId, openingBot);
  };
  const selectSession = async (sessionId: string) => {
    if (selection.sessionRef.current === sessionId) {
      chrome.setMobileDrawerOpen(false);
      return;
    }
    navigate(sessionId);
    await selection.refreshSession(sessionId);
  };
  const openBot = async (botId: string) => {
    if (selectedBotAlreadyOpen(overview.bots, selectedSessionId, botId)) {
      chrome.setMobileDrawerOpen(false);
      return;
    }
    surfaceBotRef.current = botId;
    const epoch = navigate(null, true);
    await selection.openBot(botId, epoch);
    clearBotIfIdle(selection.sessionRef.current, surfaceBotRef);
  };
  const deleteSession = (sessionId: string) => selection.deleteSession(
    sessionId,
    () => navigate(null),
    () => draftStore.clear(liteTargetKey('session', sessionId), true),
  );
  const decideApproval = async (approvalId: string, decision: 'approve' | 'reject') => {
    if (!pendingApprovals.some(({ id }) => id === approvalId)) return;
    if (selection.sessionRef.current !== selectedSessionId) return;
    await decideLiteApproval(approvalId, decision);
    overview.removeApproval(approvalId);
    await selection.refreshOverview();
    await refreshOpenSession(selection, selectedSessionId);
  };
  const sendPrompt = (payload: LiteSubmitPayload) => {
    if (!turn.isBusy) transcript.invalidateRead();
    setNotice(null);
    return turn.sendPrompt(withDraftTarget(payload, activeLiteTarget(surfaceBotRef.current, selection.sessionRef.current)));
  };

  const refreshActiveTranscript = () => refreshSelectedSession(selection);

  return {
    ...chrome,
    locale,
    setLocale,
    sessions: overview.sessions,
    bots: overview.bots,
    overviewLoaded: overview.loaded,
    selectedSessionId,
    selectionKey: selection.epoch,
    openingBot: selection.openingBot,
    activeSession,
    activeBot: overview.bots.find((bot) => bot.canonicalSessionId === selectedSessionId) ?? null,
    ...transcriptView(transcript, streamVisible),
    pendingApprovals,
    modelState: model.state,
    modelChanging: model.changing,
    liveStream: turn.liveStream,
    optimisticUser: optimisticVisibleForSelection(turn.optimisticUser, selectedSessionId),
    streamVisible,
    isBusy: turn.isBusy,
    statusBanner: translateNotice(notice, t),
    dismissBanner: () => setNotice(null),
    startNewChat: () => { navigate(null); },
    selectSession,
    adoptVoiceSession,
    refreshActiveTranscript,
    draftToken,
    activeTargetKey,
    draftKey,
    draftStore,
    openBot,
    deleteSession,
    loadOlderMessages: () => transcript.loadOlder().catch(() => onError('lite.errorLoadFailed')),
    sendPrompt,
    stopGeneration: turn.stopGeneration,
    retryLastPrompt: (text, sourceMessageId) => sendPrompt(liteRetrySubmit(selection.transcript.detail?.messages ?? [], text, sourceMessageId)),
    selectModel: model.select,
    decideApproval,
  };
}

type ShowError = (key: MessageKey, detail?: string) => void;

function clearBotIfIdle(sessionId: string | null, botRef: { current: string | null }): void {
  if (sessionId) return;
  botRef.current = null;
}

function selectedBotAlreadyOpen(
  bots: readonly { id: string; canonicalSessionId?: string | null }[],
  sessionId: string | null,
  botId: string,
): boolean {
  const match = bots.find((bot) => bot.id === botId);
  if (!match?.canonicalSessionId) return false;
  return match.canonicalSessionId === sessionId;
}

function refreshOpenSession(selection: Selection, sessionId: string | null): Promise<void> {
  if (!sessionId) return Promise.resolve();
  return selection.refreshSession(sessionId);
}

function reportModelSaveError(
  current: string | null,
  sessionId: string,
  onError: ShowError,
  error: unknown,
): void {
  if (current !== sessionId) return;
  onError('lite.errorModelUpdateFailed', errorText(error));
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function useLiteSelection(onError: ShowError) {
  const [view, setView] = useState({ sessionId: null as string | null, openingBot: false, epoch: 0 });
  const sessionRef = useRef<string | null>(null);
  const epoch = useRef(0);
  const overview = useLiteOverview();
  const { refresh, recordSession } = overview;
  const transcript = useLiteTranscript(recordSession);
  const { refresh: refreshTranscript, reset } = transcript;

  const refreshOverview = useCallback(() => refresh().catch(() => onError('lite.errorLoadFailed')), [refresh, onError]);
  const refreshSession = useCallback(async (sessionId: string) => {
    if (sessionRef.current !== sessionId) return;
    await refreshTranscript(sessionId).catch(() => onError('lite.errorLoadFailed'));
  }, [onError, refreshTranscript]);
  const settleSession = useCallback(async (sessionId: string) => {
    if (sessionRef.current !== sessionId) return;
    await refreshTranscript(sessionId);
    void refreshOverview();
  }, [refreshOverview, refreshTranscript]);

  const navigate = (sessionId: string | null, openingBot: boolean) => {
    epoch.current += 1;
    sessionRef.current = sessionId;
    reset(Boolean(sessionId) || openingBot);
    setView({ sessionId, openingBot, epoch: epoch.current });
    return epoch.current;
  };
  const adoptSession = (session: SessionSummary) => {
    sessionRef.current = session.id;
    overview.commitSession(session);
    setView({ sessionId: session.id, openingBot: false, epoch: epoch.current });
  };
  const adoptSessionById = (sessionId: string) => {
    sessionRef.current = sessionId;
    setView({ sessionId, openingBot: false, epoch: epoch.current });
    void refreshOverview();
    void refreshSession(sessionId);
  };
  const openBot = async (botId: string, openingEpoch: number) => {
    try {
      const { session } = await openLiteBot(botId);
      if (epoch.current !== openingEpoch) return;
      adoptSession(session);
      await refreshSession(session.id);
    } catch {
      if (epoch.current !== openingEpoch) return;
      navigate(null, false);
      onError('lite.errorOpenBotFailed');
    }
  };
  const deleteSession = async (sessionId: string, clearSelection: () => void, onDeleted?: () => void) => {
    try {
      await deleteLiteSession(sessionId);
      onDeleted?.();
      if (sessionRef.current === sessionId) clearSelection();
      overview.removeSession(sessionId);
    } catch {
      onError('lite.errorDeleteFailed');
    }
  };

  return {
    ...view,
    selectionEpoch: epoch,
    selectedSessionId: view.sessionId,
    activeSession: summaryForSelection(overview.sessions, view.sessionId, transcript.detail?.session),
    sessionRef,
    overview,
    transcript,
    navigate,
    adoptSession,
    adoptSessionById,
    openBot,
    deleteSession,
    refreshOverview,
    refreshSession,
    settleSession,
  };
}

function summaryForSelection(sessions: SessionSummary[], id: string | null, detail?: SessionSummary) {
  const fallback = detail?.id === id ? detail : null;
  return sessions.find((session) => session.id === id) ?? fallback ?? null;
}

type Selection = ReturnType<typeof useLiteSelection>;

function transcriptView(transcript: ReturnType<typeof useLiteTranscript>, streamVisible: boolean) {
  const { detail, loading, loadingMore } = transcript;
  return {
    messages: detail?.messages ?? [],
    loadedSessionId: detail?.session.id ?? null,
    hasMoreMessages: detail?.hasMore ?? false,
    loadingMore,
    loadingTranscript: loading && !streamVisible,
  };
}

function useWorkspacePolling(selection: Selection, turn: ReturnType<typeof useLiteTurn>, onError: ShowError) {
  const { sessionRef, transcript, overview } = selection;
  const { refresh: refreshTranscript } = transcript;
  const { refresh } = overview;
  const initialRead = useRef(true);
  const turnRef = useRef(turn);
  turnRef.current = turn;

  useEffect(() => startPollTimer({
    run: async () => {
      await refresh(true).catch(() => {
        if (initialRead.current) onError('lite.errorLoadFailed');
      });
      initialRead.current = false;
      const sessionId = sessionRef.current;
      if (!sessionId || turnRef.current.hasLiveTurn()) return;
      try {
        const refreshed = await refreshTranscript(sessionId);
        if (refreshed) turnRef.current.reconcilePolledTurn(sessionId);
      } catch { /* Keep the last loaded transcript and retry on the next tick. */ }
    },
    delayMs: () => POLL_INTERVAL_MS,
  }), [refresh, onError, refreshTranscript, sessionRef]);
}

function useA2uiActionRefresh(selection: Selection) {
  const { sessionRef, refreshSession, refreshOverview } = selection;
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAction = (event: Event) => {
      const current = sessionRef.current;
      const target = readEventSessionId(event as CustomEvent<{ sessionId?: unknown }>);
      if (!current || !a2uiActionTargetsSession(target, current)) return;
      void refreshSession(current);
      void refreshOverview();
    };
    window.addEventListener(A2UI_ACTION_SUBMITTED_EVENT, onAction);
    return () => window.removeEventListener(A2UI_ACTION_SUBMITTED_EVENT, onAction);
  }, [sessionRef, refreshSession, refreshOverview]);
}

function useLiteModel(selection: Selection, onError: ShowError) {
  const [draftRef, setDraftRef] = useState<{ epoch: number; ref: ModelRef } | null>(null);
  const pending = useRef(new Map<string, Promise<void>>());
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  const { activeSession, overview, selectionEpoch, sessionRef } = selection;
  const draft = draftRef?.epoch === selection.epoch && !selection.selectedSessionId ? draftRef.ref : null;
  const state = deriveModelCatalogState(overview.modelProviders, activeSession?.metadata);

  const saveModel = async (sessionId: string, ref: ModelRef) => {
    const updated = await updateLiteSessionModel(sessionId, ref);
    if (sessionRef.current === sessionId && !selection.transcript.loading) selection.transcript.invalidateRead();
    overview.commitSession(updated);
  };
  const select = async (ref: ModelRef) => {
    const sessionId = sessionRef.current;
    if (!sessionId) {
      setDraftRef({ epoch: selectionEpoch.current, ref });
      return;
    }
    if (pending.current.has(sessionId)) return;
    const write = saveModel(sessionId, ref);
    pending.current.set(sessionId, write);
    setSaving(new Set(pending.current.keys()));
    try {
      await write;
    } catch (error) {
      reportModelSaveError(sessionRef.current, sessionId, onError, error);
    } finally {
      pending.current.delete(sessionId);
      setSaving(new Set(pending.current.keys()));
    }
  };
  const waitForSave = async (sessionId: string) => { await pending.current.get(sessionId); };
  return {
    state: { ...state, selectedRef: draft ?? state.selectedRef },
    draft,
    changing: saving.has(selection.selectedSessionId ?? ''),
    select,
    waitForSave,
  };
}

function translateNotice(notice: { key: MessageKey; detail?: string } | null, t: ReturnType<typeof useI18n>['t']) {
  if (!notice) return null;
  const detail = notice.detail ?? '';
  return t(notice.key, { detail, error: detail });
}
