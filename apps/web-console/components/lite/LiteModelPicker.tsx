'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useI18n } from '@/lib/i18n';
import { LITE_FULL_CONSOLE_LINKS, type LiteModelCatalogState } from '@/lib/lite/types';
import type { ModelPickerOption, ModelRef } from '@/lib/model-providers';
import { LiteIcon } from './LiteIcons';
import {
  emptyModelLabelKey,
  findSelectedModel,
  modelOptionClass,
  modelOptionSelected,
  modelOptionValue,
  modelSetupLabelKey,
  modelTriggerText,
  modelTriggerTitle,
  visibleLiteModels,
} from './lite-composer-state';

export interface LiteModelPickerProps {
  modelState: LiteModelCatalogState;
  locked: boolean;
  onSelect: (ref: ModelRef) => void;
}

function pickerNeedsSetup(state: Pick<LiteModelCatalogState, 'loaded' | 'needsSetup'>): boolean {
  return state.loaded && state.needsSetup;
}

/** Shared catalog picker. Env fallback models stay hidden. Setup jumps to the full console. */
export function LiteModelPicker({ modelState, locked, onSelect }: LiteModelPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useModelMenuDismiss(open, rootRef, () => setOpen(false));
  const options = visibleLiteModels(modelState.options);
  const selected = findSelectedModel(options, modelState.selectedRef);
  const needsSetup = pickerNeedsSetup(modelState);
  return (
    <div className="lite-model-picker" ref={rootRef}>
      <ModelTrigger
        open={open}
        locked={locked}
        label={modelTriggerText(selected, t(emptyModelLabelKey(needsSetup)))}
        title={modelTriggerTitle(selected)}
        ariaLabel={t('lite.modelPickerLabel')}
        onToggle={() => toggleModelMenu(locked, setOpen)}
      />
      <ModelMenuSlot
        open={open}
        options={options}
        selectedRef={modelState.selectedRef}
        menuLabel={t('lite.modelPickerLabel')}
        setupHref={LITE_FULL_CONSOLE_LINKS.models}
        setupLabel={t(modelSetupLabelKey(needsSetup))}
        onSelect={(ref) => chooseModel(ref, onSelect, setOpen)}
      />
    </div>
  );
}

export function LiteModelMenu({
  options,
  selectedRef,
  menuLabel,
  setupHref,
  setupLabel,
  onSelect,
}: {
  options: readonly ModelPickerOption[];
  selectedRef: ModelRef | null;
  menuLabel: string;
  setupHref: string;
  setupLabel: string;
  onSelect: (ref: ModelRef) => void;
}) {
  return (
    <div className="lite-model-menu" role="listbox" aria-label={menuLabel}>
      {options.map((option) => (
        <ModelOption key={modelOptionValue(option)} option={option} selectedRef={selectedRef} onSelect={onSelect} />
      ))}
      <Link prefetch={false} className="lite-model-setup-link" href={setupHref}>
        {setupLabel}
        <LiteIcon name="external" />
      </Link>
    </div>
  );
}

function useModelMenuDismiss(open: boolean, rootRef: RefObject<HTMLDivElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    return bindModelMenuDismiss(rootRef, close);
  }, [open, rootRef, close]);
}

function ModelMenuSlot(props: {
  open: boolean;
  options: readonly ModelPickerOption[];
  selectedRef: ModelRef | null;
  menuLabel: string;
  setupHref: string;
  setupLabel: string;
  onSelect: (ref: ModelRef) => void;
}) {
  if (!props.open) return null;
  return (
    <LiteModelMenu
      options={props.options}
      selectedRef={props.selectedRef}
      menuLabel={props.menuLabel}
      setupHref={props.setupHref}
      setupLabel={props.setupLabel}
      onSelect={props.onSelect}
    />
  );
}

function ModelTrigger({
  open,
  locked,
  label,
  title,
  ariaLabel,
  onToggle,
}: {
  open: boolean;
  locked: boolean;
  label: string;
  title: string;
  ariaLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="lite-model-trigger"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={ariaLabel}
      title={title}
      disabled={locked}
      onClick={onToggle}
    >
      <LiteIcon name="model" />
      <span className="lite-model-trigger__label">{label}</span>
      <LiteIcon name="chevronDown" />
    </button>
  );
}

function ModelOption({
  option,
  selectedRef,
  onSelect,
}: {
  option: ModelPickerOption;
  selectedRef: ModelRef | null;
  onSelect: (ref: ModelRef) => void;
}) {
  const selected = modelOptionSelected(option, selectedRef);
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={modelOptionClass(selected)}
      data-model-value={modelOptionValue(option)}
      title={`${option.modelId} (${option.providerName})`}
      onClick={() => onSelect({ providerId: option.providerId, modelId: option.modelId })}
    >
      <span className="lite-model-option__name">{option.modelId}</span>
      <span className="lite-model-option__provider">{option.providerName}</span>
    </button>
  );
}

function toggleModelMenu(locked: boolean, setOpen: Dispatch<SetStateAction<boolean>>): void {
  if (locked) return;
  setOpen((value) => !value);
}

function chooseModel(
  ref: ModelRef,
  onSelect: (ref: ModelRef) => void,
  setOpen: Dispatch<SetStateAction<boolean>>,
): void {
  onSelect(ref);
  setOpen(false);
}

function bindModelMenuDismiss(rootRef: RefObject<HTMLElement | null>, close: () => void): () => void {
  const onDoc = (event: MouseEvent) => {
    if (insideMenu(rootRef.current, event.target)) return;
    close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    close();
  };
  document.addEventListener('mousedown', onDoc);
  window.addEventListener('keydown', onKey);
  return () => {
    document.removeEventListener('mousedown', onDoc);
    window.removeEventListener('keydown', onKey);
  };
}

function insideMenu(root: HTMLElement | null, target: EventTarget | null): boolean {
  if (!root || !(target instanceof Node)) return false;
  return root.contains(target);
}
