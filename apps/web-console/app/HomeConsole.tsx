'use client';

import dynamic from 'next/dynamic';
import { useSyncExternalStore } from 'react';
import { resolveHomeRoute, type HomeRoute } from '@/lib/home-route';
import { LiteApp } from './lite/LiteApp';

const FullConsole = dynamic(() => import('@/components/AgentLabApp').then(({ AgentLabApp }) => AgentLabApp));

function subscribeToLocation(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  window.addEventListener('popstate', onChange);
  return () => {
    window.removeEventListener('hashchange', onChange);
    window.removeEventListener('popstate', onChange);
  };
}

function readHomeRoute(): HomeRoute {
  return resolveHomeRoute('/', window.location.hash);
}

// URL fragments only reach the browser. Both consoles render the auth gate during hydration.
function serverHomeRoute(): HomeRoute {
  return 'lite';
}

export function HomeConsole() {
  const route = useSyncExternalStore(subscribeToLocation, readHomeRoute, serverHomeRoute);
  return route === 'full' ? <FullConsole /> : <LiteApp />;
}
