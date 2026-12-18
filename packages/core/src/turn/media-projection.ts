import {
  MODEL_PROVIDERS_KEY,
  normalizeCatalog,
  type ModelProviderCatalog,
  type ModelProvidersStore
} from '../model/provider-catalog.js';

/** Resolve the same catalog default used by the attachment settings readiness check. */
export function resolveProjectionSttFallback(
  store: Partial<Pick<ModelProvidersStore, 'getDaemonControl'>>,
  sttBaseUrl: string
): { baseUrl: string; apiKey: string } | undefined {
  if (sttBaseUrl.trim() || !store.getDaemonControl) return undefined;
  const catalog = normalizeCatalog(store.getDaemonControl<Partial<ModelProviderCatalog>>(MODEL_PROVIDERS_KEY));
  const providerId = catalog.defaultRef?.providerId;
  if (!providerId) return undefined;
  const provider = catalog.providers.find((item) => item.id === providerId);
  if (provider?.kind !== 'openai-compatible') return undefined;
  const baseUrl = provider.baseUrl.trim();
  const apiKey = provider.apiKey.trim();
  const protocol = URL.parse(baseUrl)?.protocol;
  if (!apiKey || (protocol !== 'http:' && protocol !== 'https:')) return undefined;
  return { baseUrl, apiKey };
}
