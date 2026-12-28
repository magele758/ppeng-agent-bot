'use client';

import './chat.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { filterSessionsByQuery } from '@ppeng/api-types';
import { filterFavoriteSessions, sessionIsFavorited, withSessionFavorite } from '@/lib/session-favorite';
import { api } from '@/lib/api';
import { pickDefaultAgentId } from '@/lib/default-agent';
import { useI18n } from '@/lib/i18n';
import { leaveCancelsRun } from '@/lib/run-leave';
import { createDefaultBotLoadGuard, defaultBotLoadMaySelect, startDefaultBotLoadEffect } from '@/lib/bot-console-selection';
import { formatActionError, type DefaultBotLoadState } from '@/lib/ftue-wave2';
import {
  visibleBotForSession,
  sessionsForPlaySurface,
  writeStoredPlaySurface,
  type OpenBotResponse,
  type PlaySurface
} from '@/lib/bots';
import type { AgentInfo, BotInfo, SessionSummary } from '@/lib/types';
import { PlayPanel } from '../../PlayPanel';
import { usePlayChat } from '../../usePlayChat';
import { useLab } from '../../shell/LabProvider';

function readOpeningBot(surface: PlaySurface, sessionId: string | null) {
  if (surface !== 'bot' || sessionId) return '';
  try { return localStorage.getItem('lab.selectedBot') ?? ''; }
  catch { return ''; }
}

function openedDefault(data: OpenBotResponse) {
  return data.sessionId || data.session?.id ? data : undefined;
}

async function tryOpenSavedBot(
  openingBotId: string,
  maySelect: () => boolean,
  selectInitialBot: (id: string, opened?: OpenBotResponse) => Promise<void>
): Promise<boolean> {
  if (!openingBotId) return false;
  try {
    const opened = await api(`/api/bots/${encodeURIComponent(openingBotId)}/open`, { method: 'POST' }) as OpenBotResponse;
    if (!maySelect()) return true;
    await selectInitialBot(openingBotId, opened);
    return true;
  } catch {
    return !maySelect();
  }
}

async function openOpeningOrDefaultBot(openingBotId: string, maySelect: () => boolean, selectInitialBot: (id: string, opened?: OpenBotResponse) => Promise<void>) {
  if (await tryOpenSavedBot(openingBotId, maySelect, selectInitialBot)) return;
  const data = (await api('/api/bot-work/default')) as OpenBotResponse & { bot: BotInfo };
  if (!maySelect()) return;
  await selectInitialBot(data.bot.id, openedDefault(data));
}

function cancelSessionWithReceipt(params: {
  selectedSessionId: string | null;
  stopLiveTurn: () => void;
  tick: () => Promise<void>;
  onFailed: (error: string) => void;
}): void {
  if (!leaveCancelsRun('stop')) return;
  params.stopLiveTurn();
  if (!params.selectedSessionId) return;
  void api(`/api/sessions/${params.selectedSessionId}/cancel`, { method: 'POST' })
    .then(() => params.tick())
    .catch((cause) => params.onFailed(formatActionError(cause)));
}

/**
 * 对话页。常驻挂载（隐藏时仍保持流式连接与草稿），
 * 通过 ChatBridge 向 LabProvider 暴露刷新 / 选择会话能力。
 */
export function ChatSection({ active }: { active: boolean }) {
  const { t } = useI18n();
  const lab = useLab();
  const {
    sessions,
    agents,
    bots,
    approvals,
    selectedSessionId,
    selectedSessionRef,
    setSelectedSessionId,
    sessionListStickTopRef,
    upsertBot,
    tick,
    loadOverview,
    patchSessionSummary,
    location,
    navigate,
    setModelSetupOpen,
    registerChatBridge
  } = lab;

  const [sessionSidebarFilter, setSessionSidebarFilter] = useState('');
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [playSurface, setPlaySurfaceState] = useState<PlaySurface>('chat');
  const [defaultBotLoadState, setDefaultBotLoadState] = useState<DefaultBotLoadState>('idle');
  const [defaultBotError, setDefaultBotError] = useState('');
  const [defaultBotRetryNonce, setDefaultBotRetryNonce] = useState(0);
  const lastChatSessionRef = useRef<string | null>(null);
  const lastBotSessionRef = useRef<string | null>(null);
  const playSurfaceRef = useRef<PlaySurface>(playSurface);
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  const agentsRef = useRef<AgentInfo[]>(agents);
  const botsRef = useRef<BotInfo[]>(bots);
  playSurfaceRef.current = playSurface;
  sessionsRef.current = sessions;
  agentsRef.current = agents;
  botsRef.current = bots;

  const sidebarSessions = useMemo(
    () => filterFavoriteSessions(filterSessionsByQuery(sessions, sessionSidebarFilter), favoritesOnly),
    [sessions, sessionSidebarFilter, favoritesOnly]
  );

  /** 筛选时若当前选中会话被筛掉，仍置顶展示以便高亮可见 */
  const playOpsSidebarSessions = useMemo(() => {
    const q = sessionSidebarFilter.trim();
    if (!q || !selectedSessionId) return sidebarSessions;
    if (sidebarSessions.some((s) => s.id === selectedSessionId)) return sidebarSessions;
    const cur = sessions.find((s) => s.id === selectedSessionId);
    if (!cur) return sidebarSessions;
    return [cur, ...sidebarSessions];
  }, [sessions, sidebarSessions, selectedSessionId, sessionSidebarFilter]);

  const playSidebarSessions = useMemo(
    () => filterFavoriteSessions(
      sessionsForPlaySurface(playOpsSidebarSessions, bots, playSurface, selectedSessionId),
      favoritesOnly
    ),
    [playOpsSidebarSessions, bots, playSurface, selectedSessionId, favoritesOnly]
  );

  const setPlaySurface = useCallback((next: PlaySurface) => {
    playSurfaceRef.current = next;
    setPlaySurfaceState(next);
    writeStoredPlaySurface(next);
  }, []);

  const openingBotId = useMemo(() => readOpeningBot(playSurface, selectedSessionId), [playSurface, selectedSessionId]);
  const sharedSessionStatus = sessions.find((session) => session.id === selectedSessionId)?.status;
  const chat = usePlayChat({
    selectedSessionId,
    setSelectedSessionId,
    selectedSessionRef,
    sessionListStickTopRef,
    agents,
    bots,
    upsertBot,
    playSurface,
    openingBotId,
    onPlaySurfaceChange: setPlaySurface,
    tick,
    sharedSessionStatus,
    defaultBotLoadState
  });

  const defaultBotGuardRef = useRef<ReturnType<typeof createDefaultBotLoadGuard> | null>(null);
  if (defaultBotGuardRef.current === null) defaultBotGuardRef.current = createDefaultBotLoadGuard();
  const defaultBotGuard = defaultBotGuardRef.current;
  useEffect(() => {
    return startDefaultBotLoadEffect(
      defaultBotGuard,
      { playSurface, botId: chat.botId, selectedSessionId },
      async (isCancelled) => {
        const selectionAtStart = selectedSessionRef.current;
        const intentAtStart = chat.getBotSelectionVersion();
        const maySelect = () =>
          defaultBotLoadMaySelect(selectionAtStart, selectedSessionRef.current, isCancelled() || intentAtStart !== chat.getBotSelectionVersion());
        setDefaultBotLoadState('loading');
        setDefaultBotError('');
        try {
          await openOpeningOrDefaultBot(openingBotId, maySelect, chat.selectInitialBot);
          if (maySelect()) setDefaultBotLoadState('ready');
        } catch (e) {
          if (maySelect()) {
            const msg = formatActionError(e);
            setDefaultBotLoadState('error');
            setDefaultBotError(msg);
            chat.setPlayStatus({ text: msg, err: true });
          }
        }
      }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chat callbacks are unstable; rerunning cancels the load that selects the bot.
  }, [defaultBotGuard, playSurface, openingBotId, selectedSessionId, defaultBotRetryNonce]);

  // Bot 表面锁定 bot.agentId；否则跟随会话 / 默认 Agent。
  // 必须在绘制前写上：目录按 id 排序，第一项是没有 bash 的 capability-prober，
  // 绘制后的 effect 会给「发送」留出一帧空 agentId，新会话就会落到它上面。
  useLayoutEffect(() => {
    if (playSurface === 'bot' && chat.botId) {
      const bot = bots.find((b) => b.id === chat.botId);
      if (bot) chat.setAgentId(bot.agentId);
      return;
    }
    const sid = selectedSessionRef.current;
    const sess = sid ? sessionsRef.current.find((s) => s.id === sid) : undefined;
    if (sess?.agentId) {
      chat.setAgentId(sess.agentId);
      return;
    }
    chat.setAgentId((prev: string) => {
      if (prev && (agents.length === 0 || agents.some((a) => a.id === prev))) return prev;
      return pickDefaultAgentId(agents);
    });
  }, [agents, bots, chat.botId, playSurface]); // eslint-disable-line react-hooks/exhaustive-deps

  const deleteSessions = async (ids: string[]) => {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (!unique.length) return;
    try {
      if (unique.length === 1) {
        await api(`/api/sessions/${encodeURIComponent(unique[0]!)}`, { method: 'DELETE' });
      } else {
        await api('/api/sessions/bulk-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: unique })
        });
      }
      if (selectedSessionRef.current && unique.includes(selectedSessionRef.current)) {
        setSelectedSessionId(null);
      }
      await loadOverview();
      await chat.refreshPlayPanel();
    } catch (e) {
      chat.setPlayStatus({
        text: t('play.sidebar.deleteFailed', {
          detail: e instanceof Error ? e.message : String(e)
        }),
        err: true
      });
      throw e;
    }
  };

  const selectSession = useCallback(
    async (id: string, scrollToBottom = true): Promise<PlaySurface> => {
      // A new transcript starts at the bottom when it loads. A reselect jumps
      // immediately so pending panel resources cannot override a later scroll.
      if (scrollToBottom && selectedSessionRef.current === id) chat.requestScrollPlayToBottom();
      setSelectedSessionId(id);
      const match = visibleBotForSession(botsRef.current, id, sessionsRef.current);
      let surface: PlaySurface;
      if (match) {
        surface = 'bot';
        lastBotSessionRef.current = id;
        chat.applyBotSelection(match);
      } else {
        surface = 'chat';
        lastChatSessionRef.current = id;
        chat.applyBotSelection(null);
        const sess = sessionsRef.current.find((s) => s.id === id);
        if (sess?.agentId) chat.setAgentId(sess.agentId);
      }
      setPlaySurface(surface);
      await chat.refreshPlayPanel();
      return surface;
    },
    [chat, selectedSessionRef, setPlaySurface, setSelectedSessionId]
  );

  const applySurface = (next: PlaySurface) => {
    if (next === playSurfaceRef.current) return;
    setPlaySurface(next);
    if (next === 'chat') {
      chat.applyBotSelection(null);
      const current = selectedSessionRef.current;
      if (current && visibleBotForSession(botsRef.current, current, sessionsRef.current)) {
        let fallback = lastChatSessionRef.current;
        if (fallback && !sessionsRef.current.some((s) => s.id === fallback)) {
          fallback = null;
          lastChatSessionRef.current = null;
        }
        setSelectedSessionId(fallback);
        const restored = fallback ? sessionsRef.current.find((s) => s.id === fallback) : undefined;
        chat.setAgentId(restored?.agentId || pickDefaultAgentId(agentsRef.current));
        void chat.refreshPlayPanel();
      } else {
        const curSess = current ? sessionsRef.current.find((s) => s.id === current) : undefined;
        chat.setAgentId(curSess?.agentId || pickDefaultAgentId(agentsRef.current));
      }
      return;
    }
    const current = selectedSessionRef.current;
    if (current && visibleBotForSession(botsRef.current, current, sessionsRef.current)) return;
    const fallback = lastBotSessionRef.current;
    if (fallback && visibleBotForSession(botsRef.current, fallback, sessionsRef.current)) {
      void selectSession(fallback);
      return;
    }
    setSelectedSessionId(null);
    void chat.refreshPlayPanel();
  };

  const applySurfaceRef = useRef(applySurface);
  applySurfaceRef.current = applySurface;

  useEffect(() => {
    if (location.section === 'chat' || location.section === 'bot') {
      applySurfaceRef.current(location.section);
    }
  }, [location.section]);

  const onPlaySurfaceChange = (next: PlaySurface) => {
    if (location.section !== next) navigate(next);
    applySurface(next);
  };

  const bridgeRef = useRef({
    refreshPlayPanel: chat.refreshPlayPanel,
    selectSession,
    applyModelCatalog: chat.applyModelCatalog
  });
  bridgeRef.current = {
    refreshPlayPanel: chat.refreshPlayPanel,
    selectSession,
    applyModelCatalog: chat.applyModelCatalog
  };
  useEffect(() => {
    registerChatBridge({
      refreshPlayPanel: () => bridgeRef.current.refreshPlayPanel(),
      selectSession: (id) => bridgeRef.current.selectSession(id),
      applyModelCatalog: (data) => bridgeRef.current.applyModelCatalog(data)
    });
    return () => registerChatBridge(null);
  }, [registerChatBridge]);

  return (
    <PlayPanel
      active={active}
      sessions={playSidebarSessions}
      catalogSessions={sessions}
      agents={agents}
      bots={bots}
      playSurface={playSurface}
      onPlaySurfaceChange={onPlaySurfaceChange}
      approvals={approvals}
      selectedSessionId={selectedSessionId}
      onSelectSession={(id) => void selectSession(id)}
      onSidechatNavigate={async (id) => {
        const surface = await selectSession(id, false);
        if (selectedSessionRef.current === id) navigate(surface);
      }}
      onDeleteSessions={deleteSessions}
      onNewSession={() => {
        chat.applyBotSelection(null);
        setSelectedSessionId(null);
        chat.setAgentId(pickDefaultAgentId(agents));
        void loadOverview().then(() => chat.refreshPlayPanel());
      }}
      onRunSession={() =>
        void api(`/api/sessions/${selectedSessionId}/run`, { method: 'POST' }).then(() =>
          tick({ includePlayPanel: true })
        )
      }
      onCancelSession={() =>
        cancelSessionWithReceipt({
          selectedSessionId,
          stopLiveTurn: chat.stopLiveTurn,
          tick,
          onFailed: (error) => chat.setPlayStatus({ text: t('play.status.stopFailed', { error }), err: true })
        })
      }
      onOpenTrace={() => navigate('settings', 'ops', 'trajectory')}
      onApprovalsChanged={() => void tick({ includePlayPanel: true })}
      onAttachStream={(sessionId) => chat.armLiveSessionStream(sessionId)}
      chat={chat}
      defaultBotLoadState={defaultBotLoadState}
      defaultBotError={defaultBotError}
      onRetryDefaultBot={() => setDefaultBotRetryNonce((n) => n + 1)}
      sessionFilter={sessionSidebarFilter}
      onSessionFilterChange={setSessionSidebarFilter}
      favoritesOnly={favoritesOnly}
      onFavoritesOnlyChange={setFavoritesOnly}
      onSessionFavorite={(session) => patchSessionSummary(session.id, (current) => withSessionFavorite(current, sessionIsFavorited(session)))}
      onOpenModelSetup={() => setModelSetupOpen(true)}
    />
  );
}
