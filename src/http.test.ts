import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { getWWWAuthenticateHeader, getInsufficientScopeHeader } from './oauth.js';

// Runs the built server (npm test builds first) as a real process.
const ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const TOKEN = 'test-legacy-token-0123456789';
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

async function startHttp(env: Record<string, string>): Promise<{ child: ChildProcess; url: string; logs: () => string }> {
  const port = randomPort();
  const child = run(['--http'], { ...BASE_ENV, PORT: String(port), ...env });
  let out = '';
  await new Promise<void>((resolve, reject) => {
    child.stderr!.on('data', (d) => {
      out += d;
      if (out.includes('listening on')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
  });
  return { child, url: `http://127.0.0.1:${port}`, logs: () => out };
}

const LIST_TOOLS = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

function mcp(url: string, headers: Record<string, string> = {}, auth = `Bearer ${TOKEN}`) {
  return fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: auth,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: LIST_TOOLS,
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
    const res = await mcp(server.url, {}, `Bearer ${await token('user_noscope', 'openid email')}`);
    assert.strictEqual(res.status, 403);
    assert.match(res.headers.get('www-authenticate') ?? '', /error="insufficient_scope", scope="mcp:tools"/);
    assert.strictEqual(((await res.json()) as any).error.code, 'insufficient_scope');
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

describe('HTTP token exchange (mocked back)', () => {
  const SECRET = 'e2e-client-secret-value';
  const DOWNSTREAM = 'downstream-credential-value';
  const audience = 'https://mcp.test.example';
  let server: { child: ChildProcess; url: string; logs: () => string };
  let back: HttpServer;
  let issuer: string;
  let privateKey: CryptoKey;
  const exchanges: Array<{ auth: string; form: URLSearchParams }> = [];

  before(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey as CryptoKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    back = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/oauth/token' && req.method === 'POST') {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          const form = new URLSearchParams(raw);
          exchanges.push({ auth: req.headers.authorization ?? '', form });
          const subject = JSON.parse(
            Buffer.from((form.get('subject_token') ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}'
          );
          if (subject.sub === 'voicelab|revoked') {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          res.end(JSON.stringify({ access_token: DOWNSTREAM, token_type: 'Bearer', expires_in: 600 }));
        });
        return;
      }
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => back.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(back.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'vl-mcp-e2e-'));
    writeFileSync(join(dir, 'token-exchange-client-secret'), SECRET);
    server = await startHttp({
      OAUTH_ISSUER: issuer,
      OAUTH_AUDIENCE: audience,
      TOKEN_EXCHANGE_CLIENT_ID: 'voicelab-mcp-server',
      CREDENTIALS_DIRECTORY: dir,
    });
  });
  after(() => {
    server.child.kill();
    back.close();
  });

  function token(sub: string) {
    // No voicelab_api_key claim: the exchange supplies the downstream credential.
    return new SignJWT({ scope: 'openid mcp:tools' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(sub)
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  it('accepts a token without the API key claim and exchanges it once', async () => {
    const jwt = await token('voicelab|active');
    for (let i = 0; i < 2; i++) {
      const res = await mcp(server.url, { 'X-Real-IP': '10.2.0.1' }, `Bearer ${jwt}`);
      assert.strictEqual(res.status, 200);
    }
    assert.strictEqual(exchanges.length, 1, 'second request uses the cache');
    assert.strictEqual(exchanges[0].form.get('subject_token'), jwt);
    assert.strictEqual(
      Buffer.from(exchanges[0].auth.replace(/^Basic /, ''), 'base64').toString(),
      `voicelab-mcp-server:${SECRET}`
    );
  });

  it('answers 401 invalid_token when back reports the grant revoked', async () => {
    const res = await mcp(server.url, { 'X-Real-IP': '10.2.0.2' }, `Bearer ${await token('voicelab|revoked')}`);
    assert.strictEqual(res.status, 401);
    const challenge = res.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /error="invalid_token"/);
    assert.match(challenge, /resource_metadata="https:\/\/mcp\.test\.example\/\.well-known\/oauth-protected-resource"/);
  });

  it('never logs the client secret or the downstream credential', () => {
    assert.match(server.logs(), /Token exchange: enabled/);
    assert.ok(!server.logs().includes(SECRET));
    assert.ok(!server.logs().includes(DOWNSTREAM));
  });
});

describe('WWW-Authenticate helpers', () => {
  it('omit metadata when OAuth is not configured', () => {
    assert.strictEqual(getWWWAuthenticateHeader({ legacyToken: 'x' }), 'Bearer');
    assert.match(getInsufficientScopeHeader({}), /^Bearer error="insufficient_scope", scope="mcp:tools"/);
  });
});
