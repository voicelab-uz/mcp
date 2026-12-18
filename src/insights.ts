import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { VoiceLabClient } from './client.js';

export const INSIGHTS_KEY_HEADER = 'x-voicelab-insights-key';

export function isInsightsApiKey(value: unknown): value is string {
  return typeof value === 'string' && /^vlk_[A-Za-z0-9_-]{43}$/.test(value);
}

type Properties = NonNullable<Tool['inputSchema']['properties']>;
type PathParameter = 'call_id' | 'agent_id';

const callId = {
  type: 'string', pattern: '^ins_call_[A-Za-z0-9_-]{16,64}$',
  description: 'Insights call ID returned by insights_list_calls',
};
const agentId = {
  type: 'string', minLength: 1, maxLength: 96, pattern: '^[A-Za-z0-9_:-]+$',
  description: 'Insights agent profile ID',
};
const dateRange = {
  from: { type: 'string', format: 'date-time', description: 'Inclusive start as an RFC3339 timestamp' },
  to: { type: 'string', format: 'date-time', description: 'Exclusive end as an RFC3339 timestamp' },
};
const limit = { type: 'integer', minimum: 1, maximum: 100, description: 'Page size from 1 to 100' };
const cursor = { type: 'string', minLength: 1, maxLength: 2048, description: 'Opaque next_cursor from the previous page' };
const excludeMissed = { type: 'boolean', description: 'Exclude missed calls from results' };
const pathParameters = { call_id: callId, agent_id: agentId };

function insightTool(
  name: string,
  description: string,
  path: string,
  query: Properties = {},
  pathParam?: PathParameter,
) {
  const tool: Tool = {
    name,
    description,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: pathParam ? { ...query, [pathParam]: pathParameters[pathParam] } : query,
      ...(pathParam ? { required: [pathParam] } : {}),
      additionalProperties: false,
    },
  };
  return { tool, path, pathParam, query: Object.keys(query) };
}

const definitions = [
  insightTool(
    'insights_list_calls',
    'List or search calls in the workspace authorized by your Insights key. Requires insights:calls:read.',
    '/calls',
    {
      ...dateRange, limit, cursor, agent_id: agentId,
      query: { type: 'string', minLength: 1, maxLength: 256, description: 'Search call fields or transcripts (up to 256 UTF-8 bytes)' },
      category_id: { type: 'string', minLength: 1, maxLength: 96, description: 'Call category ID' },
      direction: { type: 'string', enum: ['inbound', 'outbound', 'internal', 'unknown'] },
      status: { type: 'string', enum: ['pending', 'processing', 'success', 'failed', 'missed'] },
      sort: { type: 'string', enum: ['date_desc', 'date_asc', 'duration_desc', 'duration_asc', 'status_desc', 'status_asc'] },
      exclude_missed: excludeMissed,
      needs_review: { type: 'boolean' },
    },
  ),
  insightTool(
    'insights_get_call',
    'Read a call transcript, summary, scorecard, and metadata. Requires insights:calls:read.',
    '/calls/{call_id}', {}, 'call_id',
  ),
  insightTool(
    'insights_list_agents',
    'List workspace agent profiles and metrics. Requires insights:agents:read.',
    '/agents',
    {
      ...dateRange, limit,
      offset: { type: 'integer', minimum: 0, description: 'For paginated results. Requires limit.' },
      search: { type: 'string', minLength: 1, maxLength: 255, description: 'Search by agent name or ATS ID. Requires limit.' },
    },
  ),
  insightTool(
    'insights_get_agent_stats',
    'Read one agent profile, checklist performance, and a page of calls. Requires insights:agents:read.',
    '/agents/{agent_id}/detail',
    {
      ...dateRange, limit, cursor,
      include_overview: { type: 'boolean', description: 'Include computed overview metrics (defaults to true)' },
    },
    'agent_id',
  ),
  insightTool(
    'insights_get_statistics',
    'Read workspace-level call totals, quality metrics, category breakdowns, and trends. Requires insights:analytics:read and Owner or Admin access.',
    '/overview',
    {
      ...dateRange,
      granularity: { type: 'string', enum: ['hour', 'day', 'week', 'month'] },
      time_zone: { type: 'string', minLength: 1, maxLength: 128, description: 'IANA time zone, for example Asia/Tashkent' },
      exclude_missed: excludeMissed,
    },
  ),
  insightTool(
    'insights_list_checklists',
    'Read workspace checklist groups, criteria, and category links. Requires insights:checklists:read.',
    '/checklists',
  ),
  insightTool(
    'insights_list_restricted_word_detections',
    'Read restricted-word detections and transcript context for a call. Requires insights:restricted-words:read.',
    '/calls/{call_id}/restricted-words', {}, 'call_id',
  ),
];

const routes = new Map(definitions.map((def) => [def.tool.name, def]));
export const insightsTools = definitions.map(({ tool }) => tool);

export class InsightsModule {
  constructor(private client: VoiceLabClient) {}

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const route = routes.get(name);
    if (!route) throw new Error('Unknown Insights tool');
    // Only the registered tool's schema can supply path or query values.
    const path = route.pathParam
      ? route.path.replace(`{${route.pathParam}}`, encodeURIComponent(String(args[route.pathParam])))
      : route.path;
    const query: Record<string, string> = {};
    for (const key of route.query) {
      if (args[key] !== undefined) query[key] = String(args[key]);
    }
    return this.client.request('GET', `/api/v1/insights${path}`, { query, redirect: 'error' });
  }
}
