import { expect, type APIRequestContext, type Page } from '@playwright/test';

const CONSOLE_MODE_KEY = 'lab.consoleMode';

/**
 * Forces `lab` console mode strictly for this Playwright `page` without leaking
 * `lab.consoleMode` into the shared daemon's persisted user preferences DB, and
 * prevents a persisted `standard`/`null` value in the daemon DB from overwriting
 * `localStorage['lab.consoleMode']` mid-test via `UserPreferenceSync`.
 */
export async function enableLabConsoleMode(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    window.localStorage.setItem(key, 'lab');
  }, CONSOLE_MODE_KEY);

  await page.route('**/api/user/preferences', async (route) => {
    try {
      const request = route.request();
      const method = request.method();
      let response;
      if (method === 'PATCH') {
        let postData: string | undefined;
        try {
          const body = request.postDataJSON();
          if (
            body &&
            typeof body === 'object' &&
            !Array.isArray(body) &&
            'values' in body &&
            body.values &&
            typeof body.values === 'object' &&
            !Array.isArray(body.values)
          ) {
            const filteredValues = { ...(body.values as Record<string, unknown>) };
            delete filteredValues[CONSOLE_MODE_KEY];
            postData = JSON.stringify({
              ...(body as Record<string, unknown>),
              values: filteredValues
            });
          }
        } catch {
          // Fall back to fetching with original payload if body is not valid JSON.
        }
        response = postData !== undefined ? await route.fetch({ postData }) : await route.fetch();
      } else {
        response = await route.fetch();
      }

      if (page.isClosed()) return;

      if (response.ok()) {
        try {
          const data = (await response.json()) as Record<string, unknown>;
          const existingValues =
            data && typeof data === 'object' && !Array.isArray(data) && data.values && typeof data.values === 'object' && !Array.isArray(data.values)
              ? (data.values as Record<string, unknown>)
              : {};
          const patched = {
            ...(data && typeof data === 'object' && !Array.isArray(data) ? data : {}),
            values: {
              ...existingValues,
              [CONSOLE_MODE_KEY]: 'lab'
            }
          };
          await route.fulfill({ response, json: patched });
          return;
        } catch {
          // Non-JSON response: fulfill original response directly.
        }
      }

      await route.fulfill({ response });
    } catch {
      if (page.isClosed()) return;
      try {
        await route.abort();
      } catch {
        // Ignore teardown races when page/context closes mid-flight.
      }
    }
  });
}

/**
 * Resets both daemon edition profile and persisted `lab.consoleMode` preference
 * back to the clean `standard` state on the shared daemon.
 */
export async function resetEditionConsoleMode(request: APIRequestContext): Promise<void> {
  const profileRes = await request.patch('/api/edition/profile', {
    data: { profile: 'standard' }
  });
  expect(profileRes.ok(), `reset /api/edition/profile failed: ${profileRes.status()} ${await profileRes.text()}`).toBeTruthy();

  const prefRes = await request.patch('/api/user/preferences', {
    data: { values: { [CONSOLE_MODE_KEY]: null }, initialize: false }
  });
  expect(prefRes.ok(), `reset /api/user/preferences failed: ${prefRes.status()} ${await prefRes.text()}`).toBeTruthy();
}
