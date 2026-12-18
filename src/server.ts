import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { VoiceLabClient } from './client.js';
import { LLMModule } from './llm.js';
import { TTSModule } from './tts.js';
import { STTModule } from './stt.js';
import { VoicesModule } from './voices.js';
import { VoiceIsolatorModule } from './isolator.js';
import { RealtimeModule } from './realtime.js';
import { MeetingsModule } from './meetings.js';
import { InsightsModule } from './insights.js';
import { UploadsModule } from './uploads.js';
import { registerTools, listTools } from './tools.js';
import type { McpAnalyticsRuntime } from './analytics.js';
import { registerResources } from './resources.js';
import { type AppsConfig } from './apps-config.js';
import { type VerifiedOAuthUser } from './oauth.js';
import { VERSION } from './version.js';

/** Capabilities advertised by the VoiceLab MCP server. */
export const SERVER_CAPABILITIES = {
  tools: {},
  resources: {},
} as const;

export interface CreateServerOptions {
  apiKey: string;
  insightsApiKey?: string;
  baseUrl: string;
  apps: AppsConfig;
  verifiedUser?: VerifiedOAuthUser | 'legacy';
  analytics?: McpAnalyticsRuntime;
}

/**
 * Build a per-request MCP server (stateless HTTP) or the stdio server.
 * Hosts that do not support MCP Apps simply ignore ui:// resources and tool `_meta.ui`.
 */
export function createMcpServer(options: CreateServerOptions): Server {
  const client = new VoiceLabClient({ apiKey: options.apiKey, baseUrl: options.baseUrl });
  const insights = options.insightsApiKey
    ? new InsightsModule(new VoiceLabClient({ apiKey: options.insightsApiKey, baseUrl: options.baseUrl }))
    : undefined;
  const modules = {
    llm: new LLMModule(client),
    tts: new TTSModule(client),
    stt: new STTModule(client),
    voices: new VoicesModule(client),
    isolator: new VoiceIsolatorModule(client),
    realtime: new RealtimeModule(client),
    meetings: new MeetingsModule(client),
    insights,
    uploads: new UploadsModule(client),
  };

  const server = new Server(
    {
      name: 'voicelab-mcp',
      version: VERSION,
    },
    {
      capabilities: { ...SERVER_CAPABILITIES },
    }
  );
  const toolOptions = { apps: options.apps, insights: Boolean(insights) };
  registerTools(server, modules, options.verifiedUser, toolOptions);
  registerResources(server, options.apps);
  options.analytics?.attach(server, listTools(toolOptions), options.verifiedUser);
  return server;
}
