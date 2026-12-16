'use client';

import { useEffect, useState } from 'react';
import { applyThemePreference, currentTheme, readThemePreference, THEME_CHANGED_EVENT, type ThemePreference } from '@/lib/theme';

const SIDEBAR_KEY = 'lab.lite.sidebarCollapsed';

export function useLiteChrome() {
  const [themePref, setThemePref] = useState<ThemePreference>('system');
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [isMobile, setMobile] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    const syncViewport = () => {
      setMobile(media.matches);
      setMobileDrawerOpen(false);
    };
    const syncTheme = () => setThemePref(readThemePreference());
    const syncSystemTheme = () => document.documentElement.setAttribute('data-theme', currentTheme());
    setDesktopCollapsed(readSidebarCollapsed());
    syncViewport();
    syncTheme();
    media.addEventListener('change', syncViewport);
    dark.addEventListener('change', syncSystemTheme);
    window.addEventListener(THEME_CHANGED_EVENT, syncTheme);
    return () => {
      media.removeEventListener('change', syncViewport);
      dark.removeEventListener('change', syncSystemTheme);
      window.removeEventListener(THEME_CHANGED_EVENT, syncTheme);
    };
  }, []);

  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileDrawerOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [mobileDrawerOpen]);

  const toggleSidebar = () => {
    if (isMobile) {
      setMobileDrawerOpen((open) => !open);
      return;
    }
    setDesktopCollapsed(!desktopCollapsed);
    rememberSidebar(!desktopCollapsed);
  };

  const closeSidebar = () => {
    if (isMobile) {
      setMobileDrawerOpen(false);
      return;
    }
    setDesktopCollapsed(true);
    rememberSidebar(true);
  };

  return {
    sidebarOpen: !isMobile && !desktopCollapsed,
    mobileDrawerOpen,
    setMobileDrawerOpen,
    toggleSidebar,
    closeSidebar,
    themePref,
    setThemePref: applyThemePreference,
    searchQuery,
    setSearchQuery,
  };
}

function readSidebarCollapsed(): boolean {
  try { return window.localStorage.getItem(SIDEBAR_KEY) === 'true'; }
  catch { return false; }
}

function rememberSidebar(collapsed: boolean): void {
  try { window.localStorage.setItem(SIDEBAR_KEY, String(collapsed)); }
  catch { /* Storage can be unavailable in restricted browsers. */ }
}
