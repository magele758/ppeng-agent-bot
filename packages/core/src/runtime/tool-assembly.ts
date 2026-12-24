/**
 * Optional extra tools (browser / cron / discovery / tailscale) assembled at runtime start.
 */

import { routineSettings, type RoutineRuntimeHost } from '../cron/routine-runtime.js';
import { CronJobStore, createCronTools } from '../cron/cron-store.js';
import { CapabilityRegistry } from '../discovery/registry.js';
import type { SqliteStateStore } from '../storage.js';
import { createTailscaleTools } from '../tools/tailscale-tools.js';
import { createDurablePagePort } from '../library/durable-page-port.js';
import { createPageTools } from '../tools/page-tools.js';
import { createVaultTools } from '../tools/vault-tools.js';
import type { UserVault } from '../secrets/user-vault.js';
import { readUserVaultSettings } from '../secrets/user-vault-settings.js';
import {
  DISCLOSED_TOOL_NAMES_META,
  readDisclosedToolNames
} from '../tools/deferred-disclosure.js';
import { createToolSearchTools } from '../tools/tool-search.js';
import { ingestBrowserScreenshotPng } from '../tools/browser-backend.js';
import { createBrowserTools, defaultBrowserAction } from '../tools/browser-tools.js';
import { resolveBrowserToolsEnabled } from '../tools/browser-settings.js';
import { botDefinitionOwner, principalFromSession, resolveBotPrincipal, sameBotPrincipal } from '../bots/bot-identity.js';
import { AuthorizationError } from '../errors.js';
import { createImTools, type ImToolParticipant } from '../tools/im-tools.js';
import { autoDistillResolvedTopic } from '../im/auto-distill.js';
import { syncImEventToContextGraph } from '../im/bot-bridge.js';
import type { ImChannelService } from '../im/service.js';
import { channelContextGraphId } from '../session/context-graph-client.js';
import type { RunContext, SessionRecord, ToolContract } from '../types.js';

function discloseOnDemandTool(store: SqliteStateStore, sessionId: string, name: string): void {
  const session = store.getSession(sessionId);
  if (!session || !name) return;
  const names = readDisclosedToolNames(session.metadata);
  if (names.includes(name)) return;
  store.updateSession(sessionId, {
    metadata: {
      ...session.metadata,
      [DISCLOSED_TOOL_NAMES_META]: [...names, name]
    }
  });
}

function isPinnedImChannelTurn(metadata: Record<string, unknown>, bound: ImToolParticipant): string | undefined {
  const imChannelId = typeof metadata.imChannelId === 'string' ? metadata.imChannelId.trim() : '';
  if (!imChannelId) return undefined;
  const expectedPrincipal = `im-channel:${channelContextGraphId(imChannelId)}`;
  if (metadata.userId !== expectedPrincipal) return undefined;
  if (bound.participantKind !== 'bot' || metadata.botId !== bound.participantId) return undefined;
  return imChannelId;
}

function isBotAccessibleToSession(store: SqliteStateStore, botId: string, session: SessionRecord): boolean {
  const bot = store.getBot(botId);
  if (!bot || bot.hidden) return false;
  const canonical = store.getSession(bot.canonicalSessionId);
  if (!canonical) return false;
  const owner = botDefinitionOwner(store, bot.id) ?? principalFromSession(store, canonical);
  const caller = principalFromSession(store, session);
  return sameBotPrincipal(owner, caller) || sameBotPrincipal(owner, resolveBotPrincipal(store));
}

function isUserActiveInChannel(service: ImChannelService, channelId: string, userId: string): boolean {
  try {
    service.assertActiveMember(channelId, userId);
    return true;
  } catch {
    return false;
  }
}

function authorizeRuntimeImAccess(
  store: SqliteStateStore,
  ctx: { context: RunContext; participant: ImToolParticipant; channelId: string; service: ImChannelService }
): void {
  const session = ctx.context.session;
  const meta = (session?.metadata ?? {}) as Record<string, unknown>;
  const pinnedChannel = isPinnedImChannelTurn(meta, ctx.participant);
  if (pinnedChannel !== undefined) {
    if (ctx.channelId !== pinnedChannel) {
      throw new AuthorizationError('IM bot turn is restricted to its triggering channel');
    }
    return;
  }
  const userId = typeof meta.userId === 'string' ? meta.userId.trim() : '';
  if (!userId) return;
  if (ctx.participant.participantKind === 'bot' && !isBotAccessibleToSession(store, ctx.participant.participantId, session)) {
    throw new AuthorizationError('IM bot identity is not bound to session owner');
  }
  if (!isUserActiveInChannel(ctx.service, ctx.channelId, userId)) {
    throw new AuthorizationError('Session owner is not an active member of this IM channel');
  }
}

export function assembleOptionalTools(input: {
  env: NodeJS.ProcessEnv;
  store: SqliteStateStore;
  stateDir: string;
  getCronStore: () => CronJobStore;
  getUserVault: () => UserVault;
  routineHost?: RoutineRuntimeHost;
  /** Read when tool_search or load_capability_tool runs, not while assembling. */
  getCatalog?: () => ToolContract<any>[];
}): ToolContract<any>[] {
  const optionalExtras: ToolContract<any>[] = [];
  if (resolveBrowserToolsEnabled(input.store, input.env)) {
    optionalExtras.push(
      ...createBrowserTools({
        runBrowserAction: (ctx, action) =>
          defaultBrowserAction(ctx, action, {
            env: input.env,
            ingestScreenshot: (png, shotCtx) =>
              ingestBrowserScreenshotPng(input.store, input.stateDir, shotCtx.session.id, png)
          })
      })
    );
  }
  optionalExtras.push(...createPageTools({ getPagePort: () => createDurablePagePort(input.store) }));
  optionalExtras.push(
    ...createVaultTools({
      getVault: input.getUserVault,
      isEnabled: () => readUserVaultSettings(input.store).enabled,
      isFillTargetAvailable: () => resolveBrowserToolsEnabled(input.store, input.env),
      fillField: async (ctx, selector, value) =>
        (await defaultBrowserAction(ctx, { kind: 'type', selector, text: value }, { env: input.env })).ok
    })
  );
  optionalExtras.push(...createCronTools(() => input.getCronStore(), {runtimeHost:input.routineHost,store:input.store,isEnabled:()=>routineSettings(input.store).dialogToolsEnabled}));
  {
    const getRegistry = () => new CapabilityRegistry(input.store.capabilities());
    optionalExtras.push(
      ...createToolSearchTools({
        getRegistry,
        getShortlist: (sessionId) => {
          const session = input.store.getSession(sessionId);
          const raw = (session?.metadata as Record<string, unknown> | undefined)
            ?.capabilityShortlist;
          return Array.isArray(raw) ? raw.map(String) : [];
        },
        env: input.env,
        settingsStore: input.store,
        getCatalog: input.getCatalog,
        discloseTool: (sessionId, name) => discloseOnDemandTool(input.store, sessionId, name)
      }),
      ...createTailscaleTools({
        getRegistry,
        env: input.env,
        settingsStore: input.store
      })
    );
  }
  optionalExtras.push(
    ...createImTools({
      store: input.store,
      authorizeChannelAccess: (ctx) => authorizeRuntimeImAccess(input.store, ctx),
      onEventPosted: ({ channel, event }) => {
        void syncImEventToContextGraph({
          store: input.store,
          channelId: channel.id,
          event,
          viewerScopes: [`channel:${channel.id}`],
          env: input.env
        });
      },
      onTopicResolved: ({ channel, previousStatus, participantId }) => {
        void autoDistillResolvedTopic({
          store: input.store,
          principalId: participantId,
          channelId: channel.id,
          previousStatus,
          env: input.env
        });
      }
    })
  );
  return optionalExtras;
}
