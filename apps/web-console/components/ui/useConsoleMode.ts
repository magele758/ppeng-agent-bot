'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import {
  CONSOLE_MODE_CHANGED_EVENT,
  CONSOLE_MODE_KEY,
  DEFAULT_CONSOLE_MODE,
  EDITION_PROFILE_ENDPOINT,
  parseConsoleMode,
  readStoredConsoleMode,
  writeStoredConsoleMode,
  type ConsoleMode
} from '@/lib/console-mode';
import {
  acknowledgePreferences,
  PREFERENCES_CHANGED,
  preferenceStorage
} from '@/lib/user-preference-storage';
import { createPreferenceSync } from '@/lib/user-preference-sync';

const listeners = new Set<() => void>();
let hydratedFromServer = false;

function readCurrentMode(): ConsoleMode {
  if (typeof window === 'undefined') return DEFAULT_CONSOLE_MODE;
  return readStoredConsoleMode(preferenceStorage);
}

function readRawStoredMode(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return preferenceStorage.getItem(CONSOLE_MODE_KEY);
  } catch {
    return null;
  }
}

function notifyListeners(mode: ConsoleMode): void {
  listeners.forEach((listener) => listener());
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CONSOLE_MODE_CHANGED_EVENT, { detail: { mode } }));
  window.dispatchEvent(new Event(PREFERENCES_CHANGED));
}

function extractServerProfile(body: unknown): ConsoleMode | null {
  const obj = body as { profile?: unknown; effective?: { profile?: unknown } } | null | undefined;
  if (typeof obj?.profile === 'string') return parseConsoleMode(obj.profile);
  if (typeof obj?.effective?.profile === 'string') return parseConsoleMode(obj.effective.profile);
  return null;
}

async function flushConsoleModePreference(next: ConsoleMode): Promise<void> {
  const values = { [CONSOLE_MODE_KEY]: next };
  await createPreferenceSync(api).save(values);
  acknowledgePreferences(values);
}

async function syncEditionProfileToServer(next: ConsoleMode): Promise<void> {
  await api(EDITION_PROFILE_ENDPOINT, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ profile: next })
  });
}

function cacheHydratedMode(remote: ConsoleMode): void {
  try {
    window.localStorage.setItem(CONSOLE_MODE_KEY, remote);
  } catch {
    /* ignore unavailable storage */
  }
}

function applyHydratedMode(remote: ConsoleMode | null): void {
  if (!remote || remote === DEFAULT_CONSOLE_MODE) return;
  if (readRawStoredMode() !== null) return;
  cacheHydratedMode(remote);
  listeners.forEach((listener) => listener());
}

async function fetchServerProfile(): Promise<void> {
  try {
    const body = await api(EDITION_PROFILE_ENDPOINT);
    const remote = extractServerProfile(body);
    applyHydratedMode(remote);
  } catch {
    /* ignore offline or unauthenticated hydrate */
  }
}

function hydrateFromServerOnce(): void {
  if (hydratedFromServer || typeof window === 'undefined' || readRawStoredMode() !== null) return;
  hydratedFromServer = true;
  void fetchServerProfile();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (typeof window === 'undefined') {
    return () => {
      listeners.delete(cb);
    };
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key === CONSOLE_MODE_KEY || e.key === null) cb();
  };
  const onChange = () => cb();
  window.addEventListener('storage', onStorage);
  window.addEventListener(CONSOLE_MODE_CHANGED_EVENT, onChange);
  window.addEventListener(PREFERENCES_CHANGED, onChange);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CONSOLE_MODE_CHANGED_EVENT, onChange);
    window.removeEventListener(PREFERENCES_CHANGED, onChange);
  };
}

/** 全局控制台模式偏好（standard / lab）；SSR 恒为 standard，挂载后读取本地存储并按需从服务端补水 */
export function useConsoleMode(): readonly [ConsoleMode, (next: ConsoleMode) => Promise<void>] {
  const mode = useSyncExternalStore(subscribe, readCurrentMode, () => DEFAULT_CONSOLE_MODE);
  useEffect(() => {
    hydrateFromServerOnce();
  }, []);
  const setMode = useCallback(async (next: ConsoleMode): Promise<void> => {
    writeStoredConsoleMode(preferenceStorage, next);
    notifyListeners(next);
    await Promise.allSettled([
      flushConsoleModePreference(next),
      syncEditionProfileToServer(next)
    ]);
  }, []);
  return [mode, setMode] as const;
}
