import { test as base, expect } from '@playwright/test';
import type { BotInfo } from '../../apps/web-console/lib/types';

/** Each check owns two visible Bots; earlier specs may hide or restyle their roster. */
export const test = base.extend<{ botPair: BotInfo[] }>({
  botPair: async ({ request }, use) => {
    async function createBot(): Promise<BotInfo> {
      const response = await request.post('/api/bots', { data: { name: `E2E-avatar-${crypto.randomUUID()}` } });
      expect(response.ok()).toBeTruthy();
      return (await response.json()).bot;
    }
    const pending = [createBot(), createBot()];
    try {
      await use(await Promise.all(pending));
    } finally {
      // Promise.all fails fast; a successful sibling still needs cleanup.
      const results = await Promise.allSettled(pending);
      await Promise.all(results.map(async result => {
        if (result.status !== 'fulfilled') return;
        const response = await request.patch(`/api/bots/${result.value.id}`, { data: { hidden: true } });
        expect(response.ok()).toBeTruthy();
      }));
    }
  }
});

export { expect };
