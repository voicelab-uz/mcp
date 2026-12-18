import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getWWWAuthenticateHeader, getInsufficientScopeHeader } from './oauth.js';

// Runs the built server (npm test builds first) as a real process.
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const TOKEN = 'test-legacy-token-0123456789';
const INSIGHTS_KEY = `vlk_${'a'.repeat(43)}`;
const INSIGHTS_HEADER = { 'X-VoiceLab-Insights-Key': INSIGHTS_KEY };
const BASE_ENV = { PATH: process.env.PATH ?? '', VOICELAB_API_KEY: 'vlk_test_dummy', HOST: '127.0.0.1' };

function randomPort(): number {
  return 30000 + Math.floor(Math.random() * 20000);
}

function run(args: string[], env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, [ENTRY, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; stderr: string }> {
  let stderr = '';
  child.stderr!.on('data', (d) => (stderr += d));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, stderr })));
}

async function startHttp(env: Record<string, string>): Promise<{ child: ChildProcess; url: string }> {
  const port = randomPort();
  const child = run(['--http'], { ...BASE_ENV, PORT: String(port), ...env });
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stderr!.on('data', (d) => {
      out += d;
      if (out.includes('listening on')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
  });
  return { child, url: `http://127.0.0.1:${port}` };
}

const LIST_TOOLS = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function mcp(
  url: string,
  headers: Record<string, string> = {},
  auth: string | null = `Bearer ${TOKEN}`,
  body = LIST_TOOLS
) {
  return fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...headers,
    },
    body,
  });
}

before(() => {
  assert.ok(existsSync(ENTRY), 'dist/index.js missing: run npm run build first');
});

describe('HTTP startup', () => {
  it('refuses to start HTTP mode without OAUTH_ISSUER or MCP_AUTH_TOKEN', async () => {
    const result = await waitForExit(run(['--http'], { ...BASE_ENV, PORT: String(randomPort()) }));
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /HTTP mode requires OAUTH_ISSUER or MCP_AUTH_TOKEN/);
  });

  it('still serves stdio with only VOICELAB_API_KEY', async () => {
    const child = run([], BASE_ENV);
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stdin!.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
      }) + '\n'
    );
    for (let i = 0; i < 50 && !out.includes('"id":1'); i++) await new Promise((r) => setTimeout(r, 100));
    child.kill();
    assert.match(out, /"serverInfo":\{"name":"voicelab-mcp"/);
  });

  it('serves both general and Insights tools on stdio when both keys are configured', async (t) => {
    const client = new Client({ name: 'stdio-test', version: 'test' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRY],
      env: { ...BASE_ENV, VOICELAB_INSIGHTS_API_KEY: INSIGHTS_KEY },
    });
    t.after(() => client.close());
    await client.connect(transport);

    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes('text_to_speech'));
    assert.ok(names.includes('insights_list_calls'));
  });

  it('still requires the general API key on stdio when an Insights key is configured', async () => {
    const result = await waitForExit(run([], {
      ...BASE_ENV, VOICELAB_API_KEY: '', VOICELAB_INSIGHTS_API_KEY: INSIGHTS_KEY,
    }));
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /VOICELAB_API_KEY/);
    assert.ok(!result.stderr.includes(INSIGHTS_KEY));
  });
});

describe('HTTP transport guards (legacy token)', () => {
  let server: { child: ChildProcess; url: string };
  before(async () => {
    server = await startHttp({
      MCP_AUTH_TOKEN: TOKEN,
      ALLOWED_ORIGINS: 'https://chatgpt.com',
      RATE_LIMIT_MAX: '3',
    });
  });
  after(() => server.child.kill());

  it('accepts requests without an Origin header', async () => {
    const res = await mcp(server.url, { 'X-Real-IP': '10.0.0.1' });
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /text_to_speech/);
  });

  it('accepts an allowlisted Origin', async () => {
    const res = await mcp(server.url, { Origin: 'https://chatgpt.com', 'X-Real-IP': '10.0.0.2' });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('access-control-allow-headers') ?? '', /\bx-voicelab-insights-key\b/i);
  });

  it('rejects any other Origin with 403 (DNS rebinding)', async () => {
    const res = await mcp(server.url, { Origin: 'http://evil.example', 'X-Real-IP': '10.0.0.3' });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(((await res.json()) as any).error.code, 'origin_forbidden');
  });

  it('accepts the audience origin on /mcp', async () => {
    const res = await mcp(server.url, { Origin: 'https://mcp.voicelab.uz', 'X-Real-IP': '10.0.0.5' });
    assert.strictEqual(res.status, 200);
  });

  it('keeps public metadata open to any Origin, without CORS headers', async () => {
    for (const [path, ip] of [['/health', '10.0.0.6'], ['/.well-known/mcp.json', '10.0.0.7']]) {
      const res = await fetch(`${server.url}${path}`, { headers: { Origin: 'http://evil.example', 'X-Real-IP': ip } });
      assert.strictEqual(res.status, 200, path);
      assert.strictEqual(res.headers.get('access-control-allow-origin'), null, path);
    }
  });

  it('rejects a foreign Host header with 403', async () => {
    // fetch() cannot override Host, so use node:http directly.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        `${server.url}/mcp`,
        {
          method: 'POST',
          headers: {
            Host: 'rebind.evil.example:3100',
            Authorization: `Bearer ${TOKEN}`,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            'X-Real-IP': '10.0.0.4',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on('error', reject);
      req.end(LIST_TOOLS);
    });
    assert.strictEqual(status, 403);
  });

  it('rate-limits by X-Real-IP, not the client-supplied first X-Forwarded-For value', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await fetch(`${server.url}/health`, {
        headers: { 'X-Real-IP': '10.9.9.9', 'X-Forwarded-For': `1.2.3.${i}, 10.9.9.9` },
      });
      statuses.push(res.status);
    }
    assert.deepStrictEqual(statuses, [200, 200, 200, 429]);
  });
});

describe('HTTP Insights credential isolation', () => {
  let server: { child: ChildProcess; url: string };
  before(async () => {
    server = await startHttp({
      MCP_AUTH_TOKEN: TOKEN,
      VOICELAB_INSIGHTS_API_KEY: INSIGHTS_KEY,
    });
  });
  after(() => server.child.kill());

  it('does not accept an Insights key as MCP authentication', async () => {
    for (const auth of [null, `Bearer ${INSIGHTS_KEY}`]) {
      const res = await mcp(server.url, INSIGHTS_HEADER, auth);
      assert.strictEqual(res.status, 401);
      assert.ok(!(await res.text()).includes(INSIGHTS_KEY));
    }
  });

  it('discovers Insights tools only on the request supplying the key', async () => {
    const authorized = await mcp(server.url, INSIGHTS_HEADER);
    assert.strictEqual(authorized.status, 200);
    const listing = await authorized.text();
    assert.match(listing, /"name"\s*:\s*"insights_list_calls"/);
    assert.match(listing, /"name"\s*:\s*"text_to_speech"/);
    assert.ok(!listing.includes(INSIGHTS_KEY));

    const noKey = await mcp(server.url);
    assert.strictEqual(noKey.status, 200);
    assert.doesNotMatch(await noKey.text(), /"name"\s*:\s*"insights_list_calls"/);

    const call = await mcp(server.url, {}, undefined, JSON.stringify({
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'insights_list_calls', arguments: {} },
    }));
    assert.match(await call.text(), /"code"\s*:\s*-32602/);
  });

  it('rejects malformed or combined duplicate Insights credentials without echoing either key', async () => {
    for (const header of ['not-a-key', `${INSIGHTS_KEY}, ${INSIGHTS_KEY}`]) {
      const res = await mcp(server.url, { 'X-VoiceLab-Insights-Key': header });
      assert.strictEqual(res.status, 400);
      const body = await res.text();
      assert.match(body, /invalid_insights_api_key/);
      assert.ok(!body.includes(header));
    }
  });
});

describe('HTTP OAuth challenges', () => {
  let server: { child: ChildProcess; url: string };
  let jwks: HttpServer;
  let issuer: string;
  let privateKey: CryptoKey;
  const audience = 'https://mcp.test.example';

  before(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey as CryptoKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    jwks = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
    const address = jwks.address() as { port: number };
    issuer = `http://127.0.0.1:${address.port}`;
    server = await startHttp({
      OAUTH_ISSUER: issuer,
      OAUTH_AUDIENCE: audience,
      RATE_LIMIT_MAX: '100',
      RATE_LIMIT_SUB_MAX: '2',
    });
  });
  after(() => {
    server.child.kill();
    jwks.close();
  });

  function token(sub: string, scope: string) {
    return new SignJWT({ scope, voicelab_api_key: 'vlk_user_dummy' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(sub)
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  it('401 challenge names the required scope', async () => {
    const res = await mcp(server.url, {}, 'Bearer not-a-jwt');
    assert.strictEqual(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /scope="mcp:tools"/);
    assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/mcp\.test\.example\/\.well-known\/oauth-protected-resource"/);
  });

  it('403 insufficient_scope when the token lacks mcp:tools', async () => {
    const res = await mcp(server.url, INSIGHTS_HEADER, `Bearer ${await token('user_noscope', 'openid email')}`);
    assert.strictEqual(res.status, 403);
    assert.match(res.headers.get('www-authenticate') ?? '', /error="insufficient_scope", scope="mcp:tools"/);
    assert.strictEqual(((await res.json()) as any).error.code, 'insufficient_scope');
  });

  it('discovers Insights with a valid MCP OAuth session and an explicit Insights key', async () => {
    const bearer = `Bearer ${await token('user_insights', 'openid mcp:tools')}`;
    const withKey = await mcp(server.url, INSIGHTS_HEADER, bearer);
    assert.strictEqual(withKey.status, 200);
    assert.match(await withKey.text(), /"name"\s*:\s*"insights_list_calls"/);

    const noKey = await mcp(server.url, {}, bearer);
    assert.strictEqual(noKey.status, 200);
    assert.doesNotMatch(await noKey.text(), /"name"\s*:\s*"insights_list_calls"/);
  });

  it('rate-limits per sub across IPs', async () => {
    const bearer = `Bearer ${await token('user_limited', 'openid mcp:tools')}`;
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await mcp(server.url, { 'X-Real-IP': `10.1.0.${i}` }, bearer)).status);
    }
    assert.deepStrictEqual(statuses, [200, 200, 429]);
  });
});

describe('WWW-Authenticate helpers', () => {
  it('omit metadata when OAuth is not configured', () => {
    assert.strictEqual(getWWWAuthenticateHeader({ legacyToken: 'x' }), 'Bearer');
    assert.match(getInsufficientScopeHeader({}), /^Bearer error="insufficient_scope", scope="mcp:tools"/);
  });
});
