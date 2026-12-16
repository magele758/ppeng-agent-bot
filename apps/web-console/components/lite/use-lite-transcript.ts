'use client';

import { useCallback, useRef, useState } from 'react';
import { mergeHistoryWindow, prependHistoryPage } from '@/lib/history-window';
import { fetchLiteSessionDetail, type LiteSessionDetail } from '@/lib/lite/api';
import type { ChatMessage, SessionSummary } from '@/lib/types';

type HistoryPage = Omit<LiteSessionDetail, 'messages'> & { messages: Array<ChatMessage & { id: string; seq?: number }> };

interface Transcript {
  detail: HistoryPage | null;
  loading: boolean;
  loadingMore: boolean;
}

const EMPTY_TRANSCRIPT: Transcript = { detail: null, loading: false, loadingMore: false };

export function useLiteTranscript(onSession: (session: SessionSummary) => void) {
  const [state, setState] = useState(EMPTY_TRANSCRIPT);
  const current = useRef(EMPTY_TRANSCRIPT);
  const selection = useRef(0);
  const latestRead = useRef(0);

  const update = useCallback((next: Transcript) => {
    current.current = next;
    setState(next);
  }, []);

  const reset = useCallback((loading: boolean) => {
    selection.current += 1;
    update({ ...EMPTY_TRANSCRIPT, loading });
  }, [update]);

  const refresh = useCallback(async (sessionId: string) => {
    const epoch = selection.current;
    const read = ++latestRead.current;
    const isCurrent = () => epoch === selection.current && read === latestRead.current;
    try {
      const detail = await fetchHistoryPage(sessionId);
      if (!isCurrent()) return false;
      update({ ...current.current, detail: mergeLatest(current.current.detail, detail), loading: false });
      onSession(detail.session);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      update({ ...current.current, loading: false });
      throw error;
    }
  }, [onSession, update]);

  const loadOlder = async () => {
    const { detail, loadingMore } = current.current;
    if (!hasOlderPage(detail, loadingMore)) return;
    const epoch = selection.current;
    update({ ...current.current, loadingMore: true });
    try {
      const page = await fetchHistoryPage(detail.session.id, detail.nextCursor);
      if (epoch !== selection.current) return;
      update(applyOlderPage(current.current, detail.nextCursor, page));
    } finally {
      if (epoch === selection.current) update({ ...current.current, loadingMore: false });
    }
  };

  const invalidateRead = () => { latestRead.current += 1; };
  return { ...state, reset, refresh, loadOlder, invalidateRead };
}

function fetchHistoryPage(sessionId: string, beforeSeq?: number): Promise<HistoryPage> {
  // The session feed returns persisted messages with stable IDs and sequence numbers.
  return fetchLiteSessionDetail(sessionId, beforeSeq) as Promise<HistoryPage>;
}

function hasOlderPage(detail: HistoryPage | null, loadingMore: boolean): detail is HistoryPage & { nextCursor: number } {
  return !loadingMore && detail !== null && detail.nextCursor !== null;
}

function mergeLatest(current: HistoryPage | null, incoming: HistoryPage): HistoryPage {
  if (!current || current.session.id !== incoming.session.id) return incoming;
  const merged = mergeHistoryWindow(current.messages, incoming.messages, true);
  if (merged.reset) return incoming;
  return { ...current, session: incoming.session, messages: merged.messages };
}

function applyOlderPage(current: Transcript, cursor: number, older: HistoryPage): Transcript {
  const { detail } = current;
  if (!detail || detail.nextCursor !== cursor) return current;
  return {
    ...current,
    detail: {
      ...detail,
      hasMore: older.hasMore,
      nextCursor: older.nextCursor,
      messages: prependHistoryPage(detail.messages, older.messages),
    },
  };
}
