'use client';

import { ChatMarkdownHost } from '@/components/ChatMarkdownHost';
import { useI18n } from '@/lib/i18n';

export function LiteProse({ html }: { html: string }) {
  const { t } = useI18n();
  if (!html.trim()) return null;
  return (
    <ChatMarkdownHost
      className="lite-prose"
      html={html}
      copyLabel={t('lite.copy')}
      copiedLabel={t('lite.copied')}
    />
  );
}
