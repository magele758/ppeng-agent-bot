'use client';

import { useState } from 'react';
import type { MessageKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { LiteIcon } from './LiteIcons';

export interface LiteThinkingBlockProps {
  text: string;
  /** History stays closed. A live reasoning segment starts open. */
  defaultOpen: boolean;
  live: boolean;
}

export function LiteThinkingBlock({ text, defaultOpen, live }: LiteThinkingBlockProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <ThinkingShell text={text} open={open} label={thinkingLabel(t, live)} onToggle={() => flipOpen(setOpen)} />
  );
}

function thinkingLabel(t: (key: MessageKey) => string, live: boolean): string {
  if (live) return t('lite.thinkingLive');
  return t('lite.thinkingLabel');
}

function flipOpen(setOpen: (update: (value: boolean) => boolean) => void): void {
  setOpen((value) => !value);
}

function ThinkingShell({
  text,
  open,
  label,
  onToggle,
}: {
  text: string;
  open: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <section className="lite-thinking" data-open={openFlag(open)}>
      <button type="button" className="lite-thinking__trigger" aria-expanded={open} onClick={onToggle}>
        <LiteIcon name="chevronRight" className="lite-thinking__chevron" />
        <span>{label}</span>
      </button>
      <ThinkingBody open={open} text={text} />
    </section>
  );
}

function ThinkingBody({ open, text }: { open: boolean; text: string }) {
  if (!open) return null;
  return <div className="lite-thinking__body">{text}</div>;
}

function openFlag(open: boolean): 'true' | 'false' {
  if (open) return 'true';
  return 'false';
}
