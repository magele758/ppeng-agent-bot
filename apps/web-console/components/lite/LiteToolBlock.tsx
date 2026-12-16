'use client';

import { useState } from 'react';
import type { MessageKey } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n';
import { LiteIcon } from './LiteIcons';

export interface LiteToolBlockProps {
  name: string;
  pending: boolean;
  failed: boolean;
  inputText: string;
  outputText: string;
  /** Persisted and live tool calls start closed. */
  defaultOpen: boolean;
}

export function LiteToolBlock({ name, pending, failed, inputText, outputText, defaultOpen }: LiteToolBlockProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const shown = shownToolName(name, t('lite.toolUnknown'));
  return (
    <ToolShell
      open={open}
      failed={failed}
      pending={pending}
      name={shown}
      status={t(toolStatusKey(pending, failed), { name: shown })}
      inputText={inputText}
      outputText={outputText}
      inputLabel={t('lite.toolInputLabel')}
      outputLabel={t('lite.toolOutputLabel')}
      onToggle={() => flipOpen(setOpen)}
    />
  );
}

function toolStatusKey(pending: boolean, failed: boolean): MessageKey {
  if (pending) return 'lite.toolCallRunning';
  if (failed) return 'lite.toolCallFailed';
  return 'lite.toolCallDone';
}

function shownToolName(name: string, fallback: string): string {
  const trimmed = name.trim();
  if (trimmed) return trimmed;
  return fallback;
}

function flipOpen(setOpen: (update: (value: boolean) => boolean) => void): void {
  setOpen((value) => !value);
}

function ToolShell({
  open,
  failed,
  pending,
  name,
  status,
  inputText,
  outputText,
  inputLabel,
  outputLabel,
  onToggle,
}: {
  open: boolean;
  failed: boolean;
  pending: boolean;
  name: string;
  status: string;
  inputText: string;
  outputText: string;
  inputLabel: string;
  outputLabel: string;
  onToggle: () => void;
}) {
  return (
    <section className={toolClass(failed)} data-open={openFlag(open)} data-pending={openFlag(pending)} data-tool-name={name}>
      <button type="button" className="lite-tool__trigger" aria-expanded={open} onClick={onToggle}>
        <span className="lite-tool__summary">
          <LiteIcon name="tool" />
          <span className="lite-tool__name">{status}</span>
        </span>
        <LiteIcon name="chevronRight" className="lite-tool__chevron" />
      </button>
      <ToolBody open={open} inputText={inputText} outputText={outputText} inputLabel={inputLabel} outputLabel={outputLabel} />
    </section>
  );
}

function toolClass(failed: boolean): string {
  if (failed) return 'lite-tool lite-tool--failed';
  return 'lite-tool';
}

function openFlag(open: boolean): 'true' | 'false' {
  if (open) return 'true';
  return 'false';
}

function ToolBody({
  open,
  inputText,
  outputText,
  inputLabel,
  outputLabel,
}: {
  open: boolean;
  inputText: string;
  outputText: string;
  inputLabel: string;
  outputLabel: string;
}) {
  if (!open) return null;
  return (
    <div className="lite-tool__body">
      <ToolSection label={inputLabel} text={inputText} />
      <OutputSection label={outputLabel} text={outputText} />
    </div>
  );
}

function OutputSection({ label, text }: { label: string; text: string }) {
  if (!text) return null;
  return <ToolSection label={label} text={text} />;
}

function ToolSection({ label, text }: { label: string; text: string }) {
  return (
    <div className="lite-tool__section">
      <div className="lite-tool__label">{label}</div>
      <pre className="lite-tool__code">{text}</pre>
    </div>
  );
}
