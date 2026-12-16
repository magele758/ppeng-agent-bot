'use client';

import { useState } from 'react';
import type { AuthUser } from '@/lib/auth';
import { AuthGate } from '@/components/AuthGate';
import { ClientErrorBoundary } from '@/components/ClientDiagnostics';
import { UserPreferenceSync } from '@/components/UserPreferenceSync';
import { LiteWorkspace } from '@/components/lite/LiteWorkspace';

export function LiteApp() {
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);

  return (
    <ClientErrorBoundary>
      <AuthGate onUser={setAuthUser}>
        <UserPreferenceSync key={authUser?.id ?? 'local'} />
        <LiteWorkspace />
      </AuthGate>
    </ClientErrorBoundary>
  );
}
