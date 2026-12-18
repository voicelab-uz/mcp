import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from './server.js';
import { loadAppsConfig } from './apps-config.js';
import { VoiceLabClient } from './client.js';
import { listTools, serializeToolError, validateToolArguments } from './tools.js';

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
const realFetch = globalThis.fetch;
const ENV_KEYS = ['VOICELAB_REQUEST_TIMEOUT_MS', 'MCP_MAX_TOOL_TEXT_CHARS', 'MCP_MAX_INLINE_BYTES'];

function mockFetch(impl: FetchImpl): Array<{ url: string; init: RequestInit }> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return impl(url, init);
  }) as typeof fetch;
  return calls;
}

/** Resolve never; reject with the signal's reason once it aborts. */
function hangUntilAborted(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  });
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function connect(insightsApiKey?: string): Promise<Client> {
  const server = createMcpServer({
    apiKey: 'vlk_test_dummy',
    insightsApiKey,
    baseUrl: 'https://api.voicelab.uz',
    apps: loadAppsConfig({}),
    verifiedUser: 'legacy',
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);
  return client;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of ENV_KEYS) delete process.env[key];
});

describe('unknown tool', () => {
  it('is a JSON-RPC -32602 protocol error, not a tool result', async () => {
    const calls = mockFetch(async () => json({}));
    const client = await connect();
    await assert.rejects(client.callTool({ name: 'no_such_tool', arguments: {} }), (error: any) => {
      assert.strictEqual(error.code, -32602);
      assert.match(error.message, /Unknown tool: no_such_tool/);
      return true;
    });
    assert.strictEqual(calls.length, 0);
  });
});

describe('Insights workspace credentials', () => {
  const keyA = `vlk_${'A'.repeat(43)}`;
  const keyB = `vlk_${'B'.repeat(43)}`;
  const callId = 'ins_call_test_fixture_12345678';

  it('uses the credential-bound workspace and separate REST client for all Insights reads', async () => {
    const calls = mockFetch(async (_url, init) => {
      const authorization = new Headers(init.headers).get('authorization');
      return json({ workspace: authorization === `Bearer ${keyA}` ? 'a' : 'b' });
    });
    const [clientA, clientB] = await Promise.all([connect(keyA), connect(keyB)]);
    try {
      const read = (client: Client, name: string, args: Record<string, unknown> = {}) =>
        client.callTool({ name, arguments: args });
      const first = await Promise.all([
        read(clientA, 'insights_list_calls', { query: 'Qo‘ng‘iroq', limit: 10, needs_review: false }),
        read(clientB, 'insights_get_call', { call_id: callId }),
      ]);
      assert.match(JSON.stringify(first[0]), /workspace.*a/);
      assert.match(JSON.stringify(first[1]), /workspace.*b/);
      const routes = [
        ['insights_list_agents', '/agents', { limit: 10, search: 'Test' }],
        ['insights_get_agent_stats', '/agents/agent_demo/detail', { agent_id: 'agent_demo', include_overview: false }],
        ['insights_get_statistics', '/overview', { granularity: 'week', time_zone: 'Asia/Tashkent' }],
        ['insights_list_checklists', '/checklists', {}],
        ['insights_list_restricted_word_detections', `/calls/${callId}/restricted-words`, { call_id: callId }],
      ] as const;
      for (const [name, path, args] of routes) {
        const response = await read(clientA, name, args);
        assert.equal(response.isError, undefined, JSON.stringify(response));
        const request = calls.at(-1)!;
        assert.equal(new URL(request.url).pathname, `/api/v1/insights${path}`);
        assert.equal(new Headers(request.init.headers).get('authorization'), `Bearer ${keyA}`);
      }
      const list = calls.find(request => new URL(request.url).pathname === '/api/v1/insights/calls')!;
      assert.equal(new URL(list.url).searchParams.get('query'), 'Qo‘ng‘iroq');
      assert.equal(new URL(list.url).searchParams.get('needs_review'), 'false');
      const detail = calls.find(request => new URL(request.url).pathname === `/api/v1/insights/calls/${callId}`)!;
      assert.equal(new Headers(detail.init.headers).get('authorization'), `Bearer ${keyB}`);
      for (const { init } of calls) {
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'error');
        assert.equal(new Headers(init.headers).has('x-workspace-id'), false);
      }

      await read(clientA, 'list_voices');
      assert.equal(new Headers(calls.at(-1)!.init.headers).get('authorization'), 'Bearer vlk_test_dummy');
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
    }
  });

  it('blocks workspace overrides and unsafe IDs before any upstream request', async () => {
    const calls = mockFetch(async () => json({}));
    const client = await connect(keyA);
    try {
      for (const [name, args] of [
        ['insights_list_calls', { workspace_id: 'other' }],
        ['insights_get_call', { call_id: '../api-keys' }],
        ['insights_get_agent_stats', { agent_id: '..' }],
      ] as const) {
        const response = await client.callTool({ name, arguments: args });
        assert.equal(response.isError, true);
        assert.match(JSON.stringify(response.content), /validation_error/);
      }
      assert.equal(calls.length, 0);
    } finally {
      await client.close();
    }
  });

  it('reports scope and workspace denials without relinking OAuth or substituting another key', async () => {
    const errors = [
      [401, 'invalid_api_key', 'invalid_insights_api_key'],
      [403, 'insights_scope_forbidden', 'insights_scope_forbidden'],
      [403, 'workspace_forbidden', 'workspace_forbidden'],
      [404, 'call_not_found', 'call_not_found'],
    ] as const;
    let index = 0;
    const calls = mockFetch(async () => {
      const [status, code] = errors[index++];
      return new Response(JSON.stringify({ error: { code, message: code }, request_id: 'test' }), { status });
    });
    const client = await connect(keyB);
    try {
      for (const [status, _upstreamCode, code] of errors) {
        const response = await client.callTool({ name: 'insights_get_call', arguments: { call_id: callId } });
        assert.equal(response.isError, true);
        assert.match(JSON.stringify(response.content), new RegExp(`${code}.*${status}`));
        assert.equal(response._meta?.['mcp/www_authenticate'], undefined);
      }
      assert.equal(calls.length, errors.length);
      assert.ok(calls.every(({ init }) => new Headers(init.headers).get('authorization') === `Bearer ${keyB}`));
    } finally {
      await client.close();
    }
  });
});

describe('argument validation', () => {
  it('rejects arguments that do not match inputSchema before calling the API', async () => {
    const calls = mockFetch(async () => json({}));
    const client = await connect();
    const result: any = await client.callTool({
      name: 'text_to_speech',
      arguments: { text: 123, language: 'en' },
    });
    assert.strictEqual(result.isError, true);
    const body = JSON.parse(result.content[0].text);
    assert.strictEqual(body.code, 'validation_error');
    assert.match(body.error, /Invalid arguments for text_to_speech/);
    assert.match(body.error, /voice_id/);
    assert.strictEqual(calls.length, 0);
  });

  it('compiles every tool schema', () => {
    const apps = loadAppsConfig({ MCP_ENABLE_UPLOAD_SESSIONS: '1', MCP_ENABLE_SPIKE: '1', SPIKE_ECHO_URL: 'https://echo.example/put' });
    for (const tool of listTools({ apps })) {
      assert.doesNotThrow(() => {
        try {
          validateToolArguments(tool, {});
        } catch (error: any) {
          if (error?.name !== 'ToolInputError') throw error;
        }
      }, tool.name);
    }
  });

  it('coerces numeric and boolean strings and drops null keys before the handler runs', async () => {
    const calls = mockFetch(async () => json({ data: [], next_cursor: null }));
    const client = await connect();
    const result: any = await client.callTool({
      name: 'list_meetings',
      arguments: { limit: '10', cursor: null },
    });
    assert.ok(!result.isError, JSON.stringify(result));
    const url = new URL(calls[0].url);
    assert.strictEqual(url.searchParams.get('limit'), '10');
    assert.strictEqual(url.searchParams.has('cursor'), false);

    const stt: any = await client.callTool({
      name: 'speech_to_text',
      arguments: { language: 'en', audio_url: 'https://example.com/a.mp3', include_speakers: 'true', idempotency_key: null },
    });
    assert.ok(!stt.isError, JSON.stringify(stt));
    const form = calls[1].init.body as FormData;
    assert.strictEqual(form.get('include_speakers'), 'true');
  });

  it('coerces into a copy and still rejects values that cannot be coerced', () => {
    const tool = listTools().find((t) => t.name === 'list_meetings')!;
    const args = { limit: '10', cursor: null };
    assert.deepStrictEqual(validateToolArguments(tool, args), { limit: 10 });
    assert.deepStrictEqual(args, { limit: '10', cursor: null });
    assert.throws(() => validateToolArguments(tool, { limit: 'ten' }), /Invalid arguments for list_meetings/);
  });

  it('accepts valid arguments', async () => {
    const calls = mockFetch(async () => json({ data: [], next_cursor: null }));
    const client = await connect();
    const result: any = await client.callTool({ name: 'list_meetings', arguments: { limit: 5 } });
    assert.ok(!result.isError, JSON.stringify(result));
    assert.strictEqual(calls.length, 1);
  });
});

describe('upstream timeout and cancellation', () => {
  it('aborts a hung upstream request after the timeout', async () => {
    mockFetch(hangUntilAborted);
    const client = new VoiceLabClient({ apiKey: 'vlk_test_dummy', timeoutMs: 50 });
    const error = await client.request('GET', '/v1/meetings').then(
      () => assert.fail('expected a timeout'),
      (e) => e
    );
    assert.strictEqual(error.name, 'TimeoutError');
    const serialized = JSON.parse(serializeToolError(error).content[0].text);
    assert.strictEqual(serialized.code, 'upstream_timeout');
    assert.strictEqual(serialized.statusCode, 504);
  });

  it('returns upstream_timeout from a tool call', async () => {
    process.env.VOICELAB_REQUEST_TIMEOUT_MS = '50';
    mockFetch(hangUntilAborted);
    const client = await connect();
    const result: any = await client.callTool({ name: 'list_meetings', arguments: {} });
    assert.strictEqual(result.isError, true);
    assert.strictEqual(JSON.parse(result.content[0].text).code, 'upstream_timeout');
  });

  it('aborts the upstream fetch when the MCP client cancels the call', async () => {
    const calls = mockFetch(hangUntilAborted);
    const client = await connect();
    const controller = new AbortController();
    const pending = client.callTool({ name: 'list_meetings', arguments: {} }, undefined, {
      signal: controller.signal,
    });
    for (let i = 0; i < 50 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(calls.length, 1, 'upstream fetch started');
    controller.abort();
    await assert.rejects(pending);
    for (let i = 0; i < 50 && !calls[0].init.signal!.aborted; i++) await new Promise((r) => setTimeout(r, 5));
    assert.strictEqual(calls[0].init.signal!.aborted, true, 'upstream fetch was aborted');
  });
});

describe('output size caps', () => {
  it('truncates a large meeting into valid JSON with a hint', async () => {
    process.env.MCP_MAX_TOOL_TEXT_CHARS = '3000';
    mockFetch(async () => json({ meeting: { id: 'm1', title: 'Weekly', transcript: 'x'.repeat(20000) } }));
    const client = await connect();
    const result: any = await client.callTool({ name: 'get_meeting', arguments: { meeting_id: 'm1' } });
    const text: string = result.content[0].text;
    assert.ok(text.length <= 3000, `length ${text.length}`);
    const body = JSON.parse(text);
    assert.strictEqual(body.truncated, true);
    assert.strictEqual(body.meeting.id, 'm1');
    assert.strictEqual(body.meeting.title, 'Weekly');
    assert.ok(body.meeting.transcript.length > 1000 && body.meeting.transcript.length < 20000);
    assert.deepStrictEqual(body.truncated_fields, [
      { path: 'meeting.transcript', kept: body.meeting.transcript.length, total: 20000 },
    ]);
    assert.match(body.truncation_hint, /VoiceLab app/);
  });

  it('keeps the first list items, next_cursor and a limit/cursor hint', async () => {
    process.env.MCP_MAX_TOOL_TEXT_CHARS = '2000';
    mockFetch(async () => json({ data: Array.from({ length: 200 }, (_, i) => ({ id: `m${i}` })), next_cursor: 'c' }));
    const client = await connect();
    const result: any = await client.callTool({ name: 'list_meetings', arguments: {} });
    const body = JSON.parse(result.content[0].text);
    assert.ok(result.content[0].text.length <= 2000);
    assert.strictEqual(body.truncated, true);
    assert.strictEqual(body.next_cursor, 'c');
    assert.strictEqual(body.data[0].id, 'm0');
    assert.ok(body.data.length > 5 && body.data.length < 200);
    assert.match(body.truncation_hint, /limit and continue with cursor/);
  });

  it('leaves output under the cap untouched', async () => {
    mockFetch(async () => json({ data: [{ id: 'm1' }], next_cursor: null }));
    const client = await connect();
    const result: any = await client.callTool({ name: 'list_meetings', arguments: {} });
    assert.strictEqual(JSON.parse(result.content[0].text).truncated, undefined);
  });

  it('does not inline text-to-speech audio over the inline limit', async () => {
    process.env.MCP_MAX_INLINE_BYTES = '1024';
    mockFetch(async () => new Response(new Uint8Array(4096), { status: 200 }));
    const client = await connect();
    const args = { text: 'hello', language: 'en', voice_id: 'v1' };
    const result: any = await client.callTool({ name: 'text_to_speech', arguments: args });
    assert.ok(!result.isError);
    assert.strictEqual(result._meta?.['voicelab/audio'], undefined);
    assert.strictEqual(result.structuredContent.audio_inline, false);
    assert.match(result.content[0].text, /get_tts_generation/);

    const withBase64: any = await client.callTool({
      name: 'text_to_speech',
      arguments: { ...args, include_audio_base64: true },
    });
    assert.strictEqual(withBase64.isError, true);
    assert.doesNotMatch(withBase64.content[0].text, /audio_base64/);
  });

  it('still inlines audio under the limit', async () => {
    mockFetch(async () => new Response(new Uint8Array(64), { status: 200 }));
    const client = await connect();
    const result: any = await client.callTool({
      name: 'text_to_speech',
      arguments: { text: 'hello', language: 'en', voice_id: 'v1' },
    });
    assert.strictEqual(typeof result._meta['voicelab/audio'].audio_base64, 'string');
  });
});
