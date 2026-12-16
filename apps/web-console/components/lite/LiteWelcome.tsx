'use client';

import Link from 'next/link';
import type { MessageKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { LITE_FULL_CONSOLE_LINKS } from '@/lib/lite/types';

const STARTER_ORDER = ['code', 'write', 'analyze'] as const;

type StarterId = (typeof STARTER_ORDER)[number];

export interface LiteWelcomeProps {
  needsSetup: boolean;
  onStarter: (prompt: string) => void;
}

export function LiteWelcome({ needsSetup, onStarter }: LiteWelcomeProps) {
  const { t } = useI18n();
  return (
    <section className="lite-welcome">
      <div className="lite-welcome__inner">
        <header className="lite-welcome__hero">
          <h1 className="lite-welcome__title">{t('lite.welcomeTitle')}</h1>
          <p className="lite-welcome__subtitle">{t('lite.welcomeSubtitle')}</p>
        </header>
        <SetupSlot needsSetup={needsSetup} />
        <StarterGrid onStarter={onStarter} />
      </div>
    </section>
  );
}

function SetupSlot({ needsSetup }: { needsSetup: boolean }) {
  if (!needsSetup) return null;
  return <SetupCard />;
}

function SetupCard() {
  const { t } = useI18n();
  return (
    <aside className="lite-setup-card">
      <div className="lite-setup-card__body">
        <h2 className="lite-setup-card__title">{t('lite.modelUnconfiguredTitle')}</h2>
        <p className="lite-setup-card__text">{t('lite.modelUnconfiguredBody')}</p>
      </div>
      <Link prefetch={false} className="lite-btn lite-btn--secondary lite-btn--sm" href={LITE_FULL_CONSOLE_LINKS.models}>
        {t('lite.modelUnconfiguredAction')}
      </Link>
    </aside>
  );
}

function StarterGrid({ onStarter }: { onStarter: (prompt: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="lite-starters">
      {STARTER_ORDER.map((id) => (
        <StarterCard key={id} id={id} copy={starterCopy(id, t)} onStarter={onStarter} />
      ))}
    </div>
  );
}

function starterCopy(id: StarterId, t: (key: MessageKey) => string): { title: string; prompt: string } {
  if (id === 'code') return { title: t('lite.starterCodeTitle'), prompt: t('lite.starterCodePrompt') };
  if (id === 'write') return { title: t('lite.starterWriteTitle'), prompt: t('lite.starterWritePrompt') };
  return { title: t('lite.starterAnalyzeTitle'), prompt: t('lite.starterAnalyzePrompt') };
}

function StarterCard({
  id,
  copy,
  onStarter,
}: {
  id: StarterId;
  copy: { title: string; prompt: string };
  onStarter: (prompt: string) => void;
}) {
  return (
    <button type="button" className="lite-starter-card" data-starter-id={id} onClick={() => onStarter(copy.prompt)}>
      <span className="lite-starter-card__title">{copy.title}</span>
      <span className="lite-starter-card__prompt">{copy.prompt}</span>
    </button>
  );
}
