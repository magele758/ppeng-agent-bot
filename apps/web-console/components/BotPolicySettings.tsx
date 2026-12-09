'use client';

import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { MessageKey } from '@/lib/i18n/messages/types';
import {
  BOT_PERMISSION_MODES,
  needsBypassConfirm,
  parseBotPermissionMode,
  type BotPermissionMode
} from '@/lib/bot-permission';
import {
  filterToolItems,
  findUnavailableSelectedTools,
  isToolUnavailable,
  mergeCatalogWithDraft,
  normalizeToolCatalog,
  toggleToolInDraft,
  type ToolCatalogItem
} from '@/lib/bot-tool-picker';
import { BotBypassRevert, BotPolicyWarnings } from './BotPolicyFollowups';
import { ConfigGroup, FieldLabel } from './ConfigGroup';

const TURN_CHOICES = [0, 24, 48, 96] as const;

const TOOL_REASON_KEYS: Record<string, MessageKey> = {
  web_search_not_configured: 'play.botPolicy.toolReason.web_search_not_configured',
  computer_use_disabled: 'play.botPolicy.toolReason.computer_use_disabled',
  app_control_disabled: 'play.botPolicy.toolReason.app_control_disabled',
  browser_tools_disabled: 'play.botPolicy.toolReason.browser_tools_disabled',
  tailscale_discovery_disabled: 'play.botPolicy.toolReason.tailscale_discovery_disabled',
  skill_proposal_disabled: 'play.botPolicy.toolReason.skill_proposal_disabled',
  routine_dialog_disabled: 'play.botPolicy.toolReason.routine_dialog_disabled',
  runtime_capability_disabled: 'play.botPolicy.toolReason.runtime_capability_disabled'
};

function toolPickerDisabled(botId: string | null, busy: boolean): boolean {
  return !botId || busy;
}

function toolReasonTitle(
  reason: string | undefined,
  t: (key: MessageKey, vars?: Record<string, string | number>) => string
): string | undefined {
  if (!reason) return undefined;
  const key = TOOL_REASON_KEYS[reason];
  return key ? t(key) : reason;
}

function ToolStatusBadge({ item }: { item: ToolCatalogItem }) {
  const { t } = useI18n();
  if (!isToolUnavailable(item)) return null;
  const label =
    item.availability === 'disabled'
      ? t('play.botPolicy.toolStatusDisabled')
      : t('play.botPolicy.toolStatusUnconfigured');
  return (
    <span className="bot-policy-tool-badge" title={toolReasonTitle(item.unavailableReason, t)}>
      {label}
    </span>
  );
}

function BotToolChip({
  name,
  unavailable,
  disabled,
  onRemove
}: {
  name: string;
  unavailable: boolean;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const className = unavailable ? 'bot-policy-picker__chip is-unavailable' : 'bot-policy-picker__chip';
  return (
    <span className={className}>
      <code>{name}</code>
      <button
        type="button"
        aria-label={t('play.botPolicy.toolsRemoveChip', { tool: name })}
        disabled={disabled}
        onClick={onRemove}
      >
        ×
      </button>
    </span>
  );
}

function BotToolChips({
  items,
  draft,
  disabled,
  setDraft
}: {
  items: readonly ToolCatalogItem[];
  draft: readonly string[];
  disabled: boolean;
  setDraft: Dispatch<SetStateAction<string[]>>;
}) {
  if (draft.length === 0) return null;
  const unavailable = new Set(findUnavailableSelectedTools(items, draft).map((item) => item.name));
  return (
    <div className="bot-policy-picker__chips">
      {draft.map((name) => (
        <BotToolChip
          key={name}
          name={name}
          unavailable={unavailable.has(name)}
          disabled={disabled}
          onRemove={() => setDraft((prev) => toggleToolInDraft(prev, name))}
        />
      ))}
    </div>
  );
}

function BotToolPickerHeader({
  selected,
  total,
  disabled,
  onClear
}: {
  selected: number;
  total: number;
  disabled: boolean;
  onClear: () => void;
}) {
  const { t } = useI18n();
  const mode =
    selected === 0
      ? t('play.botPolicy.toolsModeAll')
      : t('play.botPolicy.toolsModeAllowlist', { selected, total });
  return (
    <div className="bot-policy-picker__header">
      <p className="bot-policy-picker__mode">{mode}</p>
      {selected > 0 ? (
        <button type="button" className="bot-policy-picker__clear" disabled={disabled} onClick={onClear}>
          {t('play.botPolicy.toolsClearAll')}
        </button>
      ) : null}
    </div>
  );
}

function FilterPill({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  const className = active ? 'bot-policy-picker__pill is-active' : 'bot-policy-picker__pill';
  return (
    <button type="button" className={className} aria-pressed={active} onClick={onClick}>
      {label}
    </button>
  );
}

function BotToolRow({
  item,
  checked,
  disabled,
  onToggle
}: {
  item: ToolCatalogItem;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className="bot-policy-tool-row"
      data-tool-name={item.name}
      data-availability={item.availability ?? 'available'}
    >
      <input type="checkbox" checked={checked} disabled={disabled} onChange={onToggle} />
      <code className="bot-policy-tool-name">{item.name}</code>
      <ToolStatusBadge item={item} />
    </label>
  );
}

function BotToolList({
  items,
  selected,
  disabled,
  onToggle
}: {
  items: readonly ToolCatalogItem[];
  selected: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (name: string) => void;
}) {
  const { t } = useI18n();
  if (items.length === 0) {
    return <p className="bot-policy-picker__empty">{t('play.botPolicy.toolsEmptyMatch')}</p>;
  }
  return (
    <div className="bot-policy-tools-list">
      {items.map((item) => (
        <BotToolRow
          key={item.name}
          item={item}
          checked={selected.has(item.name)}
          disabled={disabled}
          onToggle={() => onToggle(item.name)}
        />
      ))}
    </div>
  );
}

function UnavailableSelectedNotice({ items }: { items: readonly ToolCatalogItem[] }) {
  const { t } = useI18n();
  if (items.length === 0) return null;
  return (
    <p className="bot-cron-panel__err" role="status" data-testid="bot-tools-unavailable-warning">
      {t('play.botPolicy.toolsSelectedUnavailable', { tools: items.map((item) => item.name).join(', ') })}
    </p>
  );
}

function BotToolPicker({
  catalog,
  draft,
  disabled,
  setDraft
}: {
  catalog: readonly ToolCatalogItem[];
  draft: readonly string[];
  disabled: boolean;
  setDraft: Dispatch<SetStateAction<string[]>>;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'selected'>('all');
  const items = mergeCatalogWithDraft(catalog, draft);
  const selectedSet = new Set(draft);
  const visible = filterToolItems(items, selectedSet, query, filterMode);
  return (
    <div className="bot-policy-picker" data-testid="bot-tool-picker" role="group" aria-label={t('play.botPolicy.allowedToolsAria')}>
      <BotToolPickerHeader
        selected={draft.length}
        total={items.length}
        disabled={disabled}
        onClear={() => setDraft([])}
      />
      <BotToolChips items={items} draft={draft} disabled={disabled} setDraft={setDraft} />
      <div className="bot-policy-picker__toolbar">
        <input
          type="search"
          value={query}
          placeholder={t('play.botPolicy.toolsSearchPh')}
          aria-label={t('play.botPolicy.toolsSearchPh')}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
        <FilterPill
          active={filterMode === 'all'}
          label={t('play.botPolicy.toolsFilterAll', { count: items.length })}
          onClick={() => setFilterMode('all')}
        />
        <FilterPill
          active={filterMode === 'selected'}
          label={t('play.botPolicy.toolsFilterSelected', { count: draft.length })}
          onClick={() => setFilterMode('selected')}
        />
      </div>
      <BotToolList
        items={visible}
        selected={selectedSet}
        disabled={disabled}
        onToggle={(name) => setDraft((prev) => toggleToolInDraft(prev, name))}
      />
      <UnavailableSelectedNotice items={findUnavailableSelectedTools(items, draft)} />
    </div>
  );
}

export function BotPolicySettings({
  botId,
  maxTurns,
  permissionMode,
  allowedTools,
  onlyTools = false,
  onSavePermission,
  onSave
}: {
  botId: string | null;
  maxTurns: number;
  permissionMode: BotPermissionMode;
  onSavePermission: (mode: BotPermissionMode, opts?: { confirmBypass?: boolean }) => Promise<void>;
  allowedTools: string[];
  onlyTools?: boolean;
  onSave: (patch: {
    maxTurns?: number;
    allowedTools?: string[];
  }) => Promise<{ warnings?: unknown } | void>;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<ToolCatalogItem[]>([]);
  const [draft, setDraft] = useState<string[]>(allowedTools);
  const [pendingBypass, setPendingBypass] = useState(false);
  const [warningsNonce, setWarningsNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const toolsKey = allowedTools.join('\n');

  useEffect(() => {
    setDraft(toolsKey ? toolsKey.split('\n') : []);
  }, [toolsKey]);

  useEffect(() => {
    if (!onlyTools) return;
    let cancelled = false;
    void api('/api/tools')
      .then((data) => {
        if (cancelled) return;
        setCatalog(normalizeToolCatalog(data));
        setErr(null);
      })
      .catch(() => {
        if (!cancelled) setErr(t('play.botPolicy.catalogFailed'));
      });
    return () => {
      cancelled = true;
    };
  }, [t, onlyTools]);

  const turnValue = maxTurns === 24 || maxTurns === 48 || maxTurns === 96 ? maxTurns : 0;

  const saveTurns = async (next: number) => {
    if (!botId || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSave({ maxTurns: next });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const savePermission = async (next: BotPermissionMode, confirmBypass = false) => {
    if (!botId || busy) return;
    setPendingBypass(false);
    setBusy(true);
    setErr(null);
    try {
      await onSavePermission(next, confirmBypass ? { confirmBypass: true } : undefined);
      setWarningsNonce((n) => n + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const pickPermission = (next: BotPermissionMode) => {
    if (next === permissionMode) {
      setPendingBypass(false);
      return;
    }
    if (needsBypassConfirm(permissionMode, next)) {
      setPendingBypass(true);
      return;
    }
    void savePermission(next);
  };

  const removeStale = async (next: string[]) => {
    if (!botId || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSave({ allowedTools: next });
      setWarningsNonce((n) => n + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const saveAllowlists = async () => {
    if (!botId || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await onSave({ allowedTools: draft });
      setWarningsNonce((n) => n + 1);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const allowlistFields = (
    <>
      <div className="field field--inline field--grow">
        <span>{t('play.botPolicy.allowedTools')}</span>
        <BotToolPicker
          catalog={catalog}
          draft={draft}
          disabled={toolPickerDisabled(botId, busy)}
          setDraft={setDraft}
        />
      </div>
      <p className="bot-cron-card__meta">{t('play.botPolicy.allowedToolsHint')}</p>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!botId || busy}
        onClick={() => void saveAllowlists()}
      >
        {busy ? t('play.botPolicy.saving') : t('botSettings.saveTools')}
      </button>
    </>
  );

  if (onlyTools) {
    return (
      <ConfigGroup title={t('botSettings.tools')} tip={t('botSettings.toolsHint')}>
        <p>{t('botSettings.toolsHint')}</p>
        <ToolDraftStatus error={err} dirty={draft.join('\n') !== toolsKey} />
        {allowlistFields}
        <BotPolicyWarnings
          botId={botId}
          refreshKey={`${toolsKey}|${warningsNonce}`}
          allowedTools={allowedTools}
          disabled={!botId || busy}
          onRemoveStale={removeStale}
          onKeepBypass={() => savePermission('bypass', true)}
        />
      </ConfigGroup>
    );
  }
  return (
    <ConfigGroup title={t('play.botPolicy.title')} tip={t('play.botPolicy.tip')}>
      {err ? <p className="bot-cron-panel__err">{err}</p> : null}
      <label className="field field--inline">
        <FieldLabel tip={t('play.botPolicy.permissionTip')}>
          {t('play.botPolicy.permission')}
        </FieldLabel>
        <select
          value={permissionMode}
          disabled={!botId || busy}
          aria-label={t('play.botPolicy.permissionAria')}
          onChange={(e) => pickPermission(parseBotPermissionMode(e.target.value))}
        >
          {BOT_PERMISSION_MODES.map((mode) => (
            <option key={mode} value={mode} aria-label={t(`play.botPolicy.permissionMode.${mode}`)}>
              {t(`play.botPolicy.permissionMode.${mode}`)}
            </option>
          ))}
        </select>
      </label>
      {permissionMode === 'bypass' ? (
        <p className="bot-cron-panel__err" role="status">
          {t('play.botPolicy.bypassActive')}
        </p>
      ) : null}
      <BotBypassRevert
        permissionMode={permissionMode}
        disabled={!botId || busy}
        onRevert={() => savePermission('auto')}
      />
      {pendingBypass ? (
        <div className="bot-policy-confirm" role="alertdialog" aria-label={t('play.botPolicy.bypassConfirmTitle')}>
          <strong>{t('play.botPolicy.bypassConfirmTitle')}</strong>
          <p>{t('play.botPolicy.bypassConfirmBody')}</p>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => void savePermission('bypass', true)}
          >
            {t('play.botPolicy.bypassConfirm')}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => setPendingBypass(false)}
          >
            {t('play.botPolicy.bypassCancel')}
          </button>
        </div>
      ) : null}
      <label className="field field--inline">
        <FieldLabel>{t('play.botPolicy.maxTurns')}</FieldLabel>
        <select
          value={turnValue}
          disabled={!botId || busy}
          aria-label={t('play.botPolicy.maxTurnsAria')}
          onChange={(e) => void saveTurns(Number(e.target.value))}
        >
          {TURN_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {choice === 0 ? t('play.botPolicy.unlimitedTurns') : choice}
            </option>
          ))}
        </select>
      </label>
      <p>{t('botSettings.runHint')}</p>
    </ConfigGroup>
  );
}

function ToolDraftStatus({error, dirty}: {error: string | null; dirty: boolean}) {
  const {t} = useI18n();
  return <>{error && <p role="alert">{error}</p>}{dirty && <p>{t('botSettings.unsaved')}</p>}</>;
}
