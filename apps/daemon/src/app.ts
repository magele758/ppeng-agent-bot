import { botCoachingRoutes } from './routes/bot-coaching.js';
import { clientErrorRoutes } from './routes/client-errors.js';
import { botDaydreamRoutes } from './routes/bot-daydream.js';
import { userPreferenceRoutes } from './routes/user-preferences.js';
import { botPinSettingsRoutes } from './routes/bot-pin-settings.js';
import { runtimeCapabilitiesRoutes } from './routes/runtime-capabilities.js';
import {learningRoutes} from './routes/learning.js';
import { toolExposureRoutes } from './routes/tool-exposure.js';
import { botRoomsRoutes } from './routes/bot-rooms.js';
import { botFunctionalGroupRoutes } from './routes/bot-functional-groups.js';
import { botWorkRoutes } from './routes/bot-work.js';
import { botGoalsRoutes } from './routes/bot-goals.js';
import { botFinishRoutes } from './routes/bot-finish.js';
import { gitCheckpointRoutes } from './routes/git-checkpoints.js';
import { contextGraphRoutes } from './routes/context-graph.js';
import { eakbRoutes } from './routes/eakb.js';
import { imRoutes } from './routes/im.js';
import { botHistoryRoutes } from './routes/bot-history.js';
import { computerUseRoutes } from './routes/computer-use.js';
import { appControlRoutes } from './routes/app-control.js';
import { externalAiRoutes } from './routes/external-ai.js';
import { connectorRoutes } from './routes/connectors.js';
/**
 * Daemon HTTP application: route registry + auth pipeline, without listening
 * or background timers, so tests can drive the real registry in-process.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteSpec } from './routing.js';
import { handleGatewayHttp, type GatewayHandleContext } from '@ppeng/agent-capability-gateway';
import {
  oauthPublicConfig,
  type AuthStore,
  type RawAgentRuntime
} from '@ppeng/agent-core';
import { buildRoutePolicy } from './access/policy.js';
import { checkAuth, hasDaemonBearer } from './auth.js';
import { evolutionRoutes } from './evolution-api.js';
import { json, sendIfNotModified } from './http-utils.js';
import { Router } from './routing.js';
import { attachmentRoutes } from './routes/attachments.js';
import { libraryPickRoutes } from './routes/library-pick.js';
import { libraryPageRoutes } from './routes/library-pages.js';
import { authRoutes } from './routes/auth.js';
import { botsRoutes } from './routes/bots.js';
import { botMaterialRoutes } from './routes/bot-materials.js';
import { capabilitiesRoutes } from './routes/capabilities.js';
import { compactRoutes } from './routes/compact.js';
import { gatewaySettingsRoutes } from './routes/gateway-settings.js';
import { configRoutes, type ConfigRoutesDeps } from './routes/config.js';
import { editionProfileRoutes } from './routes/edition-profile.js';
import { cronRoutes } from './routes/cron.js';
import { dynToolRoutes } from './routes/dyn-tools.js';
import { promptVariantRoutes } from './routes/prompt-variant.js';
import { thinkingEffortRoutes } from './routes/thinking-effort.js';
import { goalRoutes } from './routes/goals.js';
import { jevRoutes } from './routes/jev.js';
import { langfuseRoutes } from './routes/langfuse.js';
import { loopRoutes } from './routes/loop.js';
import { durableRoutes } from './routes/durable.js';
import { inputSuggestionRoutes } from './routes/input-suggestion.js';
import { approvalExplanationRoutes } from './routes/approval-explanation.js';
import { obsidianRoutes } from './routes/obsidian.js';
import { sessionRecapRoutes } from './routes/session-recap.js';
import { mailboxRoutes } from './routes/mailbox.js';
import { mcpOAuthRoutes } from './routes/mcp-oauth.js';
import { memoryRoutes } from './routes/memory.js';
import { magpieCacheRoute } from './routes/magpie-cache.js';
import { miscRoutes } from './routes/misc.js';
import { modelFallbackRoutes } from './routes/model-fallback.js';
import { modelProviderRoutes } from './routes/model-providers.js';
import { orchestrationRoutes } from './routes/orchestration.js';
import { deliveryQuietHoursRoutes } from './routes/delivery-quiet-hours.js';
import { desktopAgentRoutes } from './routes/desktop-agent.js';
import { deviceLocalRoutes } from './routes/device-local.js';
import { outboundDraftRoutes } from './routes/outbound-drafts.js';
import { sandboxRoutes } from './routes/sandbox.js';
import { secretsRoutes } from './routes/secrets.js';
import { userVaultRoutes } from './routes/user-vault.js';
import { selfHealRoutes } from './routes/self-heal.js';
import { sessionsRoutes } from './routes/sessions.js';
import { composerHintRoutes } from './routes/composer-hint.js';
import { skillEvalRoutes } from './routes/skill-eval.js';
import { skillProposalRoutes } from './routes/skill-proposals.js';
import { skillSettingsRoutes } from './routes/skill-settings.js';
import { swarmRoutes } from './routes/swarm.js';
import { tasksRoutes } from './routes/tasks.js';
import { teamsDagRoutes } from './routes/teams-dag.js';
import { trajectoryRoutes } from './routes/trajectory.js';
import { workspaceRoutes } from './routes/workspace.js';
import { requireLabLogin, resolveRequestAuth } from './user-auth.js';
import { isExternalAgentTaskPath } from './external-agent-settings.js';
import { externalAgentRoutes } from './routes/external-agents.js';
import { sidechatRoutes } from './routes/sidechat.js';
import { registeredMachinesRoutes } from './routes/registered-machines.js';
import { realtimeVoiceRoutes } from './routes/realtime-voice.js';
import type { GracefulShutdownController } from './graceful-shutdown.js';

export interface DaemonAppDeps {
  runtime: RawAgentRuntime;
  authStore: AuthStore;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  config: Omit<ConfigRoutesDeps, 'env' | 'repoRoot'>;
  pkgName: string;
  pkgVersion: string;
  readBody: (request: IncomingMessage) => Promise<unknown>;
  readBodyLimit: number;
  applyCors?: (request: IncomingMessage, response: ServerResponse<IncomingMessage>) => boolean;
  /** Current capability-gateway context (reloadable), if the gateway is enabled. */
  gateway?: () => GatewayHandleContext | undefined;
  /** Runs after authentication; return false once a response was written (rate limiting). */
  admit?: (request: IncomingMessage, response: ServerResponse<IncomingMessage>, url: URL) => boolean;
  /** Optional graceful shutdown controller for readiness 503 draining and SSE/WS teardown. */
  shutdownController?: GracefulShutdownController;
  /** Optional override for readiness shutdown check (defaults to shutdownController.isShuttingDown). */
  isShuttingDown?: () => boolean;
  /** Optional background-task status. A standby daemon can still serve HTTP. */
  isBackgroundTasksActive?: () => boolean;
}

export function withAgentsEtag(routes: RouteSpec[], runtime: Pick<RawAgentRuntime, 'ensureBuiltinAgentsSynced' | 'listAgents'>): RouteSpec[] {
  return routes.map((route) => {
    if (route.method !== 'GET' || route.pattern !== '/api/agents') return route;
    return {
      ...route,
      handler: ({ request, response }) => {
        runtime.ensureBuiltinAgentsSynced();
        const agents = runtime.listAgents();
        const etag = 'W/"agents-' + createHash('sha256').update(JSON.stringify(agents)).digest('hex') + '"';
        if (request && sendIfNotModified(request, response, etag)) return;
        json(response, 200, { agents });
      }
    };
  });
}

export function buildDaemonRouter(deps: DaemonAppDeps): Router {
  const { runtime, env, repoRoot } = deps;
  const policy = buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() });
  const isShuttingDown =
    deps.isShuttingDown ??
    (deps.shutdownController ? () => deps.shutdownController!.isShuttingDown() : undefined);
  return new Router({ applyCors: deps.applyCors, readBody: deps.readBody, policy })
    .addAll(authRoutes({ runtime, authStore: deps.authStore, env }))
    .add(magpieCacheRoute(runtime.stateDir, deps.env))
    .addAll(
      withAgentsEtag(
        miscRoutes(runtime, {
          pkgName: deps.pkgName,
          pkgVersion: deps.pkgVersion,
          isShuttingDown,
          isBackgroundTasksActive: deps.isBackgroundTasksActive
        }),
        runtime
      )
    )
    .addAll(sessionsRoutes(runtime))
    .addAll(sidechatRoutes(runtime,env))
    .addAll(composerHintRoutes(runtime))
    .addAll(botsRoutes(runtime))
    .addAll(botCoachingRoutes(runtime))
    .addAll(botDaydreamRoutes(runtime))
    .addAll(botMaterialRoutes(runtime))
    .addAll(botFunctionalGroupRoutes(runtime))
    .addAll(botPinSettingsRoutes(runtime))
    .addAll(userPreferenceRoutes(runtime))
    .addAll(clientErrorRoutes(runtime))
    .addAll(botWorkRoutes(runtime))
    .addAll(botGoalsRoutes(runtime))
    .addAll(botFinishRoutes(runtime))
    .addAll(gitCheckpointRoutes(runtime))
    .addAll(contextGraphRoutes(runtime, env))
    .addAll(imRoutes(runtime, env))
    .addAll(eakbRoutes(runtime, env))
    .addAll(botRoomsRoutes(runtime))
    .addAll(botHistoryRoutes(runtime))
    .addAll(cronRoutes(runtime))
    .addAll(configRoutes(runtime, { ...deps.config, env, repoRoot }))
    .addAll(editionProfileRoutes(runtime, env))
    .addAll(loopRoutes(runtime))
    .addAll(durableRoutes(runtime))
    .addAll(inputSuggestionRoutes(runtime))
    .addAll(sessionRecapRoutes(runtime))
    .addAll(obsidianRoutes(runtime))
    .addAll(approvalExplanationRoutes(runtime))
    .addAll(compactRoutes(runtime))
    .addAll(learningRoutes(runtime))
    .addAll(gatewaySettingsRoutes(runtime))
    .addAll(tasksRoutes(runtime))
    .addAll(externalAgentRoutes(runtime))
    .addAll(outboundDraftRoutes(runtime, repoRoot, env))
    .addAll(deliveryQuietHoursRoutes(runtime))
    .addAll(selfHealRoutes(runtime))
    .addAll(mailboxRoutes(runtime))
    .addAll(orchestrationRoutes(runtime))
    .addAll(memoryRoutes(runtime))
    .addAll(swarmRoutes(runtime))
    .addAll(goalRoutes(runtime))
    .addAll(jevRoutes(runtime))
    .addAll(langfuseRoutes(runtime))
    .addAll(teamsDagRoutes(runtime))
    .addAll(capabilitiesRoutes(runtime))
    .addAll(computerUseRoutes(runtime))
    .addAll(appControlRoutes(runtime))
    .addAll(externalAiRoutes(runtime, env))
    .addAll(connectorRoutes(runtime))
    .addAll(modelProviderRoutes(runtime))
    .addAll(modelFallbackRoutes(runtime))
    .addAll(
      realtimeVoiceRoutes(
        runtime,
        deps.shutdownController ? { shutdownController: deps.shutdownController } : undefined
      )
    )
    .addAll(secretsRoutes(runtime))
    .addAll(userVaultRoutes(runtime))
    .addAll(mcpOAuthRoutes(runtime))
    .addAll(skillEvalRoutes(runtime))
    .addAll(skillSettingsRoutes(runtime))
    .addAll(runtimeCapabilitiesRoutes(runtime))
    .addAll(skillProposalRoutes(runtime))
    .addAll(dynToolRoutes(runtime))
    .addAll(promptVariantRoutes(runtime))
    .addAll(thinkingEffortRoutes(runtime))
    .addAll(toolExposureRoutes(runtime))
    .addAll(attachmentRoutes(runtime))
    .addAll(libraryPickRoutes(runtime))
    .addAll(libraryPageRoutes(runtime))
    .addAll(registeredMachinesRoutes(runtime))
    .addAll(sandboxRoutes(runtime))
    .addAll(desktopAgentRoutes())
    .addAll(deviceLocalRoutes())
    .addAll(trajectoryRoutes(runtime))
    .addAll(workspaceRoutes(runtime))
    .addAll(evolutionRoutes(repoRoot));
}

/**
 * Gateway paths without `RAW_AGENT_GATEWAY_TOKEN` fall back to the daemon bearer;
 * with neither configured they stay open only while Lab login is off.
 */
export function gatewayAuthorizer(env: NodeJS.ProcessEnv): (request: IncomingMessage) => boolean {
  return (request) => {
    if (String(env.RAW_AGENT_AUTH_TOKEN ?? '').trim()) return hasDaemonBearer(request, env);
    return !oauthPublicConfig(env).loginRequired;
  };
}

export interface DaemonApp {
  router: Router;
  /** Handles gateway, `/api/*`, and public `/pages/*` share HTML; returns false for static files. */
  handle(request: IncomingMessage, response: ServerResponse<IncomingMessage>): Promise<boolean>;
}

export function createDaemonApp(deps: DaemonAppDeps): DaemonApp {
  const router = buildDaemonRouter(deps);
  const authorize = gatewayAuthorizer(deps.env);

  const handleApi = async (request: IncomingMessage, response: ServerResponse<IncomingMessage>, url: URL) => {
    // Only these exact task paths use independent scoped credentials. Their handlers
    // require an external credential even when daemon auth / Lab login are disabled.
    if (isExternalAgentTaskPath(url.pathname)) {
      if (deps.admit && !deps.admit(request, response, url)) return;
      if (!(await router.dispatch(request, response, url))) json(response, 404, { error: 'Route not found' });
      return;
    }
    if (!checkAuth(request, response, deps.env)) return;
    const auth = resolveRequestAuth({
      request,
      env: deps.env,
      memory: deps.runtime.store.agentMemory(),
      authStore: deps.authStore
    });
    if (!requireLabLogin(request, response, deps.env, auth)) return;
    if (deps.admit && !deps.admit(request, response, url)) return;
    if (!(await router.dispatch(request, response, url, auth))) json(response, 404, { error: 'Route not found' });
  };

  return {
    router,
    async handle(request, response) {
      const url = new URL(request.url ?? '/', 'http://daemon.local');
      const gateway = deps.gateway?.();
      if (gateway && (await handleGatewayHttp(request, response, { ...gateway, authorize }, deps.readBodyLimit))) {
        return true;
      }
      const isPublicPageShare = /^\/pages\/[^/]+$/.test(url.pathname);
      if (!url.pathname.startsWith('/api/') && !isPublicPageShare) return false;
      await handleApi(request, response, url);
      return true;
    }
  };
}
