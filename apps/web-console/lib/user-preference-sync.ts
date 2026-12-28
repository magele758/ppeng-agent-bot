import type { UserPreferences } from './user-preference-schema.ts';

type PreferenceRequest = (path: string, init?: RequestInit) => Promise<unknown>;

const writeTails = new WeakMap<PreferenceRequest, Promise<void>>();

export function createPreferenceSync(request: PreferenceRequest) {
  const write = async (values: UserPreferences, initialize: boolean) => {
    const body = JSON.stringify({ values, initialize });
    const previous = writeTails.get(request) ?? Promise.resolve();
    const result = previous.then(async () => {
      const response = await request('/api/user/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body
      }) as { values: UserPreferences };
      return response.values;
    });
    // Polling and direct saves share the queue. A failed write must leave it usable.
    writeTails.set(request, result.then(() => undefined, () => undefined));
    return result;
  };
  return {
    migrate: (values: UserPreferences) => write(values, true),
    save: (values: UserPreferences) => write(values, false)
  };
}
