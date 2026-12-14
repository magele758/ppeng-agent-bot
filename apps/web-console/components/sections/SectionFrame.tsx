'use client';

import type { ReactNode } from 'react';
import { useI18n, type MessageKey } from '@/lib/i18n';
import type { SectionId } from '@/lib/nav';
import { Section, SubTabs, type SubTabItem } from '../ui';
import { useSectionNav } from '../shell/useSectionNav';
import './console-sections.css';

export interface SectionFrameProps {
  section: Exclude<SectionId, 'chat' | 'settings' | 'bot'>;
  active: boolean;
  /** 可选：覆盖该 section 副标题 */
  description?: string;
  /** 可选：限制可见子页列表 */
  visibleSubs?: readonly string[];
  /** 可选：覆盖某个子页的徽标 */
  badges?: Partial<Record<string, number>>;
  actions?: ReactNode;
  /** 返回当前子页内容；仅当前激活 section 才会调用 */
  renderSub: (sub: string) => ReactNode;
}

function pickVisibleSubs(
  visibleSubs: readonly string[] | undefined,
  fallback: readonly string[]
): readonly string[] {
  return visibleSubs ?? fallback;
}

function resolveActiveSub(subs: readonly string[], current: string | null): string | null {
  if (current && subs.includes(current)) return current;
  return subs[0] ?? null;
}

/** 带子页签的 section 外框。对话与 Bot 走 Play 面板，设置自有布局。 */
export function SectionFrame({ section, active, description, visibleSubs, badges, actions, renderSub }: SectionFrameProps) {
  const { t } = useI18n();
  const { sub, select, subs } = useSectionNav(section);
  if (!active) return null;
  const shownSubs = pickVisibleSubs(visibleSubs, subs);
  const activeSub = resolveActiveSub(shownSubs, sub);
  const items: SubTabItem[] = shownSubs.map((id) => ({
    id,
    label: t(`shell.sub.${section}.${id}` as MessageKey),
    badge: badges?.[id]
  }));
  return (
    <div className="lab-page console-section">
      <Section
        id={`section-${section}`}
        title={t(`shell.nav.${section}`)}
        description={description ?? t(`shell.desc.${section}`)}
        actions={actions}
        nav={<SubTabs items={items} active={activeSub} onSelect={select} ariaLabel={t('shell.nav.subPages')} idPrefix={`section-${section}`} />}
      >
        {activeSub ? <div id={`section-${section}-${activeSub}`}>{renderSub(activeSub)}</div> : null}
      </Section>
    </div>
  );
}
