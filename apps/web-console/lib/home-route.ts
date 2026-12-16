import { isSectionId } from './nav.ts';

export type HomeRoute = 'lite' | 'full';

function isFullConsoleHash(hash: string): boolean {
  if (hash.startsWith('#/')) return true;
  if (!hash.startsWith('#')) return false;
  const [section = ''] = hash.slice(1).split(/[/?]/, 1);
  return section === 'ops' || isSectionId(section);
}

export function resolveHomeRoute(pathname: string, hash: string): HomeRoute {
  if (pathname === '/full' || pathname === '/full/') return 'full';
  if (pathname !== '/') return 'lite';
  return isFullConsoleHash(hash) ? 'full' : 'lite';
}
