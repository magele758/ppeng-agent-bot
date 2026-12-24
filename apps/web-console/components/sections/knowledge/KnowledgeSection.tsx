'use client';

import type { ReactNode } from 'react';
import { IngestionSettingsCard } from '../../IngestionSettingsCard';
import { SavedNotes } from './SavedNotes';
import { MemoryPanel } from '../../MemoryPanel';
import { useLab } from '../../shell/LabProvider';
import { AdvancedToggle } from '../../ui';
import { SectionFrame } from '../SectionFrame';
import { LibraryDirsCard } from './LibraryDirsCard';
import { LibraryPagesPanel } from './LibraryPagesPanel';
import { StageABridgePanel } from './StageABridgePanel';

function MemorySubView() {
  return (
    <>
      <LibraryDirsCard />
      <MemoryPanel />
    </>
  );
}

function BridgeSubView() {
  const { navigate } = useLab();
  return <StageABridgePanel onOpenSettings={() => navigate('settings', 'integrations')} />;
}

const KNOWLEDGE_VIEWS = new Map<string, () => ReactNode>([
  ['memory', () => <MemorySubView />],
  ['collections', () => <SavedNotes />],
  ['pages', () => <LibraryPagesPanel />],
  ['ingestion', () => <IngestionSettingsCard />],
  ['bridge', () => <BridgeSubView />]
]);

function renderKnowledgeSub(sub: string): ReactNode {
  const render = KNOWLEDGE_VIEWS.get(sub);
  return render ? render() : null;
}

export function KnowledgeSection({ active }: { active: boolean }) {
  return (
    <SectionFrame
      section="knowledge"
      active={active}
      actions={<AdvancedToggle />}
      renderSub={renderKnowledgeSub}
    />
  );
}
