'use client';

import { useCallback, useRef, useState } from 'react';
import { fetchLiteBootstrap, type LiteBootstrapData } from '@/lib/lite/api';
import type { SessionSummary } from '@/lib/types';

const EMPTY_OVERVIEW: LiteBootstrapData = { sessions: [], bots: [], modelProviders: null, approvals: [] };

export function useLiteOverview() {
  const [data, setData] = useState(EMPTY_OVERVIEW);
  const [loaded, setLoaded] = useState(false);
  const revision = useRef(0);

  const refresh = useCallback(async (poll = false) => {
    const request = ++revision.current;
    const snapshot = await fetchLiteBootstrap(poll);
    if (request === revision.current) {
      setData(snapshot);
      setLoaded(true);
    }
  }, []);

  const recordSession = useCallback((session: SessionSummary) => {
    setData((previous) => ({ ...previous, sessions: putSession(previous.sessions, session) }));
  }, []);

  const commitSession = (session: SessionSummary) => {
    revision.current += 1;
    recordSession(session);
  };

  const removeSession = (sessionId: string) => {
    revision.current += 1;
    setData((previous) => ({ ...previous, sessions: previous.sessions.filter(({ id }) => id !== sessionId) }));
  };

  const removeApproval = (approvalId: string) => {
    revision.current += 1;
    setData((previous) => ({ ...previous, approvals: previous.approvals.filter(({ id }) => id !== approvalId) }));
  };

  return { ...data, loaded, refresh, recordSession, commitSession, removeSession, removeApproval };
}

function putSession(sessions: SessionSummary[], session: SessionSummary): SessionSummary[] {
  const index = sessions.findIndex(({ id }) => id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item) => item.id === session.id ? session : item);
}
