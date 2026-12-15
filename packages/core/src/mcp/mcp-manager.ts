import { emitStartupPhase } from '../observability/startup-phase.js';
import type { ToolContract } from '../types.js';
import {
  annotateUntrustedField,
  fenceExternalContent,
  sanitizeDescriptiveFields,
  sanitizeMimeType
} from '../safety/external-content.js';
import { mcpCallArgs } from '../safety/egress.js';
import { appendTraceEvent } from '../stores/trace.js';
import { envBool } from '../env.js';
import { parseMcpHttpEndpoints, type McpHttpEndpoint } from './mcp-http-config.js';
import { collectHeaderSecrets, McpHttpSession } from './mcp-http.js';
import type { McpResourceInfo, McpToolInfo } from './mcp-jsonrpc.js';
import { McpStdioSession, parseMcpStdioConfigs, redactStdioFailure, sanitizeMcpToolSuffix } from './mcp-stdio.js';
import { minifyMcpToolInputSchema, parseMcpSchemaMinifyLevel } from './mcp-schema-minify.js';

export interface McpManagerDeps {
  stateDir: string;
  tools: ToolContract<any>[];
  env: Record<string, string | undefined>;
  log: { warn: (msg: string) => void };
  /** Granted plugin stdio servers. Called again on later turns so a new grant can connect. */
  pluginMcpConfigs?: () => Array<{ command: string; args?: string[]; env?: Record<string, string>; cwd?: string }>;
}

function fenceMcp(label: string, body: string): string {
  return fenceExternalContent({ source: 'mcp', label, body });
}

function presentResourceList(listed: McpResourceInfo[]): string {
  const safe = listed.map((resource) => ({
    ...resource,
    mimeType: resource.mimeType ? sanitizeMimeType(resource.mimeType) : undefined
  }));
  return fenceMcp('resources', JSON.stringify(safe, null, 2));
}

function presentResourceBody(mimeType: string | undefined, text: string): string {
  const mime = sanitizeMimeType(mimeType);
  return mime ? `${mime}\n\n${text}` : text;
}

function withSuspiciousSchema(
  description: string,
  suspicions: readonly string[],
  log: { warn: (msg: string) => void },
  toolName: string
): string {
  if (suspicions.length === 0) return description;
  const name = toolName.replace(/[\r\n]/g, ' ').slice(0, 80);
  log.warn(`MCP tool ${name} schema left callable values unchanged (${suspicions.length} suspicious)`);
  return `${description} [untrusted source=mcp label=suspicious-schema]`;
}

function presentMcpTool(
  tool: McpToolInfo,
  fallback: string,
  prepare: (schema?: Record<string, unknown>) => Record<string, unknown>,
  log: { warn: (msg: string) => void }
): { description: string; inputSchema: Record<string, unknown> } {
  const raw = tool.description && tool.description.trim() ? tool.description : fallback;
  const suspicions: string[] = [];
  const schema = sanitizeDescriptiveFields(tool.inputSchema ?? { type: 'object' }, 400, undefined, suspicions);
  const description = annotateUntrustedField({ source: 'mcp', label: tool.name || 'tool', text: raw });
  return {
    description: withSuspiciousSchema(description, suspicions, log, tool.name || 'tool'),
    inputSchema: prepare(schema as Record<string, unknown>)
  };
}

export class McpManager {
  private httpSessions: McpHttpSession[] = [];
  private httpConnectPromise?: Promise<void>;
  private mcpToolsPromise?: Promise<void>;
  private mcpExpansionDone = false;
  private readonly mcpStdioSessions: McpStdioSession[] = [];
  private readonly mcpSchemaMinifyLevel: number;
  private readonly connectedPluginMcp = new Set<string>();
  private pluginMcpSync: Promise<void> = Promise.resolve();
  private nextStdioIndex = 0;

  constructor(private readonly deps: McpManagerDeps) {
    this.mcpSchemaMinifyLevel = parseMcpSchemaMinifyLevel(deps.env as NodeJS.ProcessEnv);
  }

  private prepareMcpInputSchema(schema?: Record<string, unknown>): Record<string, unknown> {
    const base = schema ?? { type: 'object' };
    return minifyMcpToolInputSchema(base, this.mcpSchemaMinifyLevel);
  }

  get stdioSessions(): McpStdioSession[] {
    return this.mcpStdioSessions;
  }

  httpConnectedCount(): number {
    return this.httpSessions.filter((session) => session.isConnected).length;
  }

  async ensureLoaded(sessionId: string): Promise<void> {
    if (!this.mcpExpansionDone) {
      if (!this.mcpToolsPromise) {
        this.mcpToolsPromise = this.performMcpExpansion(sessionId);
      }
      await this.mcpToolsPromise;
    }
    await this.syncGrantedPluginMcp(sessionId);
  }

  /**
   * Connect HTTP sessions after tools are registered.
   * `ensureLoaded` connects only when HTTP tools are expanded, so a bare URL
   * does not open the network. Boot and the settings card call this.
   */
  async warmHttp(): Promise<void> {
    await this.ensureLoaded('mcp-warm');
    await this.connectHttp();
  }

  private connectHttp(): Promise<void> {
    if (this.httpSessions.length === 0) return Promise.resolve();
    if (!this.httpConnectPromise) {
      this.httpConnectPromise = this.connectHttpOnce();
    }
    return this.httpConnectPromise;
  }

  private async connectHttpOnce(): Promise<void> {
    for (const session of this.httpSessions) {
      try {
        await session.connect();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log.warn(`MCP HTTP server ${session.index} connect failed: ${message}`);
      }
    }
  }

  private async performMcpExpansion(sessionId: string): Promise<void> {
    const started = Date.now();
    const env = this.deps.env as NodeJS.ProcessEnv;
    const endpoints = parseMcpHttpEndpoints(env);
    const stdioConfigs = parseMcpStdioConfigs(env);
    const expandStdio = envBool(env, 'RAW_AGENT_MCP_EXPAND_STDIO', true);
    const expandHttp = envBool(env, 'RAW_AGENT_MCP_EXPAND_HTTP', false);
    const endpointCount = endpoints.length + stdioConfigs.length;
    try {
      if (endpoints.length === 0 && stdioConfigs.length === 0) {
        this.mcpExpansionDone = true;
        return;
      }

      try {
        this.warnShortCredentials(endpoints);
        this.httpSessions = endpoints.map(
          (endpoint, index) =>
            new McpHttpSession(index, endpoint, {
              env,
              stateDir: this.deps.stateDir,
              onTransportFallback: (info) => {
                this.deps.log.warn(
                  `MCP HTTP server ${index} fell back from streamable-http to SSE after HTTP ${info.status} (${info.url})`
                );
              }
            })
        );
        this.registerHttpTools(endpoints);
        await this.timeMcpSlice(sessionId, 'mcp_http_connect', endpoints.length, async () => {
          if (expandHttp) await this.connectHttp();
        });
        await this.timeMcpSlice(sessionId, 'mcp_http_list', endpoints.length, async () => {
          if (expandHttp) await this.expandListedHttpTools();
        });
        await this.timeMcpSlice(sessionId, 'mcp_stdio', stdioConfigs.length, async () => {
          await this.connectStdioMcpServers(stdioConfigs, expandStdio, sessionId);
        });
        this.registerResourceTools();
      } finally {
        this.mcpExpansionDone = true;
      }
    } finally {
      emitStartupPhase(sessionId, {
        phase: 'mcp_expand',
        scope: 'mcp',
        durationMs: Date.now() - started,
        endpointCount
      });
    }
  }

  private async timeMcpSlice(
    sessionId: string,
    phase: string,
    endpointCount: number,
    run: () => Promise<void>
  ): Promise<void> {
    const started = Date.now();
    try {
      await run();
    } finally {
      emitStartupPhase(sessionId, {
        phase,
        scope: 'mcp',
        durationMs: Date.now() - started,
        endpointCount
      });
    }
  }

  private warnShortCredentials(endpoints: McpHttpEndpoint[]): void {
    const env = this.deps.env as NodeJS.ProcessEnv;
    for (const endpoint of endpoints) {
      const { shortCredentialCount } = collectHeaderSecrets(endpoint, env);
      if (shortCredentialCount > 0) {
        this.deps.log.warn(
          `MCP HTTP ${endpoint.url} has ${shortCredentialCount} credential(s) shorter than 8 characters; full-text redaction skipped`
        );
      }
    }
  }

  private registerHttpTools(endpoints: McpHttpEndpoint[]): void {
    if (endpoints.length === 0 || this.deps.tools.some((tool) => tool.name === 'mcp_invoke')) return;
    const sessions = this.httpSessions;
    this.deps.tools.push({
      name: 'mcp_invoke',
      description:
        'Invoke a tool on an HTTP MCP server. server is the 0-based index into RAW_AGENT_MCP_HTTP, then legacy RAW_AGENT_MCP_URLS.',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'number', description: 'MCP server index (from env URL list)' },
          tool: { type: 'string' },
          arguments: { type: 'object' }
        },
        required: ['server', 'tool']
      },
      approvalMode: 'auto',
      sideEffectLevel: 'system',
      needsApproval: () => true,
      execute: async (_ctx, args: { server: number; tool: string; arguments?: Record<string, unknown> }) => {
        const index = Math.floor(args.server);
        const session = sessions[index];
        if (!session) return { ok: false, content: `Invalid MCP server index ${args.server}` };
        const callArgs = mcpCallArgs(args.arguments ?? {});
        try {
          const out = await session.callTool(args.tool, callArgs);
          return { ok: !out.isError, content: fenceMcp(args.tool, out.content) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, content: fenceMcp(args.tool, message) };
        }
      }
    } as ToolContract<{ server: number; tool: string; arguments?: Record<string, unknown> }>);
  }

  private async expandListedHttpTools(): Promise<void> {
    for (const session of this.httpSessions) {
      let listed: McpToolInfo[] = [];
      try {
        listed = await session.listTools();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.log.warn(`Failed to list tools from MCP HTTP server ${session.index}: ${message}`);
        continue;
      }
      const hi = session.index;
      for (const tool of listed) {
        const name = `mcp_h${hi}_${sanitizeMcpToolSuffix(tool.name)}`;
        if (this.deps.tools.some((existing) => existing.name === name)) continue;
        const toolName = tool.name;
        const presented = presentMcpTool(
          tool,
          `MCP HTTP server ${hi} tool ${toolName}`,
          (schema) => this.prepareMcpInputSchema(schema),
          this.deps.log
        );
        this.deps.tools.push({
          name,
          description: presented.description,
          inputSchema: presented.inputSchema,
          approvalMode: 'auto',
          sideEffectLevel: 'system',
          needsApproval: () => true,
          execute: async (_ctx, args) => {
            const callArgs = mcpCallArgs((args ?? {}) as Record<string, unknown>);
            try {
              const out = await session.callTool(toolName, callArgs);
              return { ok: !out.isError, content: fenceMcp(toolName, out.content) };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return { ok: false, content: fenceMcp(toolName, message) };
            }
          }
        });
      }
    }
  }

  private syncGrantedPluginMcp(sessionId: string): Promise<void> {
    const run = this.pluginMcpSync.then(() => this.syncGrantedPluginMcpOnce(sessionId));
    this.pluginMcpSync = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async syncGrantedPluginMcpOnce(sessionId: string): Promise<void> {
    const configs = this.deps.pluginMcpConfigs?.() ?? [];
    const fresh: Array<{ command: string; args?: string[]; env?: Record<string, string>; cwd?: string }> = [];
    for (const cfg of configs) {
      if (!cfg.command) continue;
      const key = `${cfg.command}\0${(cfg.args ?? []).join('\0')}`;
      if (this.connectedPluginMcp.has(key)) continue;
      this.connectedPluginMcp.add(key);
      fresh.push(cfg);
    }
    if (fresh.length === 0) return;
    const expandStdio = envBool(this.deps.env as NodeJS.ProcessEnv, 'RAW_AGENT_MCP_EXPAND_STDIO', true);
    await this.connectStdioMcpServers(fresh, expandStdio, sessionId);
  }

  private async connectStdioMcpServers(
    stdioConfigs: ReturnType<typeof parseMcpStdioConfigs>,
    expandStdio: boolean,
    sessionId: string
  ): Promise<void> {
    for (const cfg of stdioConfigs) {
      if (!cfg) continue;
      const si = this.nextStdioIndex++;
      const session = new McpStdioSession(si, cfg);
      try {
        await session.connect();
        this.mcpStdioSessions.push(session);
        if (!expandStdio) continue;
        const listed = await session.listTools();
        for (const tool of listed) {
          const name = `mcp_s${si}_${sanitizeMcpToolSuffix(tool.name)}`;
          if (this.deps.tools.some((existing) => existing.name === name)) continue;
          const toolName = tool.name;
          const presented = presentMcpTool(
            tool,
            `MCP stdio server ${si} tool ${toolName}`,
            (schema) => this.prepareMcpInputSchema(schema),
            this.deps.log
          );
          this.deps.tools.push({
            name,
            description: presented.description,
            inputSchema: presented.inputSchema,
            approvalMode: 'auto',
            sideEffectLevel: 'system',
            needsApproval: () => true,
            execute: async (_ctx, args) => {
              const callArgs = mcpCallArgs((args ?? {}) as Record<string, unknown>);
              try {
                const out = await session.callTool(toolName, callArgs);
                return { ok: !out.isError, content: fenceMcp(toolName, redactStdioFailure(out.content, cfg.env)) };
              } catch (error) {
                const message = redactStdioFailure(error instanceof Error ? error.message : String(error), cfg.env);
                return { ok: false, content: fenceMcp(toolName, message) };
              }
            }
          });
        }
      } catch (error) {
        const message = redactStdioFailure(error instanceof Error ? error.message : String(error), cfg.env);
        void appendTraceEvent(this.deps.stateDir, sessionId, {
          kind: 'model_error',
          payload: { mcpStdio: si, message }
        }).catch(() => {});
      }
    }
  }

  private registerResourceTools(): void {
    const httpSessions = this.httpSessions;
    const totalServers = httpSessions.length + this.mcpStdioSessions.length;
    if (totalServers === 0) return;
    const mgr = this;

    if (!this.deps.tools.some((tool) => tool.name === 'mcp_list_resources')) {
      this.deps.tools.push({
        name: 'mcp_list_resources',
        description:
          'List MCP resources. server index: 0..N-1 where HTTP endpoints (RAW_AGENT_MCP_HTTP, then RAW_AGENT_MCP_URLS) come first, then stdio servers.',
        inputSchema: {
          type: 'object',
          properties: { server: { type: 'number' } },
          required: ['server']
        },
        approvalMode: 'auto',
        sideEffectLevel: 'system',
        needsApproval: () => false,
        execute: async (_ctx, args: { server: number }) => {
          const index = Math.floor(args.server);
          if (index < 0 || index >= totalServers) return { ok: false, content: `Invalid server ${args.server}` };
          if (index < httpSessions.length) {
            const session = httpSessions[index];
            if (!session) return { ok: false, content: 'Invalid URL index' };
            try {
              const listed = await session.listResourcesStrict();
              return { ok: true, content: presentResourceList(listed) };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return { ok: false, content: fenceMcp('resources', message) };
            }
          }
          const stdio = mgr.mcpStdioSessions[index - httpSessions.length];
          if (!stdio) return { ok: false, content: 'Stdio server not connected' };
          try {
            const listed = await stdio.listResourcesStrict();
            return { ok: true, content: presentResourceList(listed) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, content: fenceMcp('resources', message) };
          }
        }
      } as ToolContract<{ server: number }>);
    }

    if (!this.deps.tools.some((tool) => tool.name === 'mcp_read_resource')) {
      this.deps.tools.push({
        name: 'mcp_read_resource',
        description: 'Read one MCP resource by URI (same server indexing as mcp_list_resources).',
        inputSchema: {
          type: 'object',
          properties: { server: { type: 'number' }, uri: { type: 'string' } },
          required: ['server', 'uri']
        },
        approvalMode: 'auto',
        sideEffectLevel: 'system',
        needsApproval: () => true,
        execute: async (_ctx, args: { server: number; uri: string }) => {
          const index = Math.floor(args.server);
          if (index < 0 || index >= totalServers) return { ok: false, content: `Invalid server ${args.server}` };
          if (index < httpSessions.length) {
            const session = httpSessions[index];
            if (!session) return { ok: false, content: 'Invalid URL index' };
            try {
              const resource = await session.readResource(args.uri);
              return { ok: true, content: fenceMcp(args.uri, presentResourceBody(resource.mimeType, resource.text)) };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return { ok: false, content: fenceMcp(args.uri, message) };
            }
          }
          const stdio = mgr.mcpStdioSessions[index - httpSessions.length];
          if (!stdio) return { ok: false, content: 'Stdio server not connected' };
          try {
            const resource = await stdio.readResource(args.uri);
            return { ok: true, content: fenceMcp(args.uri, presentResourceBody(resource.mimeType, resource.text)) };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, content: fenceMcp(args.uri, message) };
          }
        }
      } as ToolContract<{ server: number; uri: string }>);
    }
  }

  async destroy(): Promise<void> {
    for (const session of this.httpSessions) {
      try {
        await session.close();
      } catch {
        /* best effort */
      }
    }
    this.httpSessions = [];
    this.httpConnectPromise = undefined;
    for (const session of this.mcpStdioSessions) {
      try {
        await session.close();
      } catch {
        /* best effort */
      }
    }
    this.mcpStdioSessions.length = 0;
  }
}
