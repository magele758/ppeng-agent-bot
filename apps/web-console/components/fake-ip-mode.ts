export type ProxyFakeIpMode = 'auto' | 'allow' | 'deny';

export function knownFakeIpMode(value: string | undefined): ProxyFakeIpMode | undefined {
  if (value === 'auto' || value === 'allow' || value === 'deny') return value;
  return undefined;
}

/** Active policy wins. Saved Lab values are always present after settings load. */
export function shownFakeIpMode(
  saved: ProxyFakeIpMode | undefined,
  effective: ProxyFakeIpMode | undefined
): ProxyFakeIpMode {
  return effective ?? saved ?? 'auto';
}

export function fakeIpEnvOverrides(
  saved: ProxyFakeIpMode | undefined,
  effective: ProxyFakeIpMode | undefined
): boolean {
  return Boolean(effective && saved && effective !== saved);
}

export function fakeIpSaveNotice(
  requested: ProxyFakeIpMode,
  effective: string | undefined
): 'saved' | 'env-hold' {
  const active = knownFakeIpMode(effective);
  if (active && active !== requested) return 'env-hold';
  return 'saved';
}

export function fakeIpNoticeKey(kind: 'saved' | 'env-hold'):
  | 'knowledge.ingestion.proxyFakeIpSaved'
  | 'knowledge.ingestion.proxyFakeIpEnvHold' {
  if (kind === 'env-hold') return 'knowledge.ingestion.proxyFakeIpEnvHold';
  return 'knowledge.ingestion.proxyFakeIpSaved';
}

export function searchUrlAfterSave(effective: string | undefined, settings: string | undefined): string {
  return effective ?? settings ?? '';
}
