import { describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadTokenExchangeConfig,
  SYSTEMD_CREDENTIAL_NAME,
  TokenExchanger,
  TokenExchangeError,
  type TokenExchangeConfig,
} from './token-exchange.js';

const SECRET = 'test-client-secret-value';
const API = 'https://api.voicelab.uz';
const ISSUER = 'https://api.voicelab.uz';

function secretFile(content = `${SECRET}\n`): string {
  const dir = mkdtempSync(join(tmpdir(), 'vl-mcp-te-'));
  const file = join(dir, SYSTEMD_CREDENTIAL_NAME);
  writeFileSync(file, content);
  return file;
}

const CONFIG: TokenExchangeConfig = {
  endpoint: 'https://api.voicelab.uz/oauth/token',
  clientId: 'voicelab-mcp-server',
  clientSecret: SECRET,
  resource: API,
  cacheMax: 100,
  timeoutMs: 1000,
};

type Reply = { status?: number; body?: unknown } | Error;

function mockBack(reply: (n: number) => Reply | Promise<Reply>) {
  const calls: Array<{ url: string; init: RequestInit; form: URLSearchParams }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, form: new URLSearchParams(String(init.body)) });
    const r = await reply(calls.length);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (token = 'downstream-1', expiresIn = 600): Reply => ({
  body: { access_token: token, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'Bearer', expires_in: expiresIn },
});

const USER = { sub: 'voicelab|u1', scopes: ['openid', 'mcp:tools'] };

describe('loadTokenExchangeConfig', () => {
  it('is off when neither client id nor secret is set', () => {
    assert.strictEqual(loadTokenExchangeConfig({}, ISSUER, API), undefined);
  });

  it('refuses half a configuration', () => {
    assert.throws(() => loadTokenExchangeConfig({ TOKEN_EXCHANGE_CLIENT_ID: 'c' }, ISSUER, API), /both/);
    assert.throws(
      () => loadTokenExchangeConfig({ TOKEN_EXCHANGE_CLIENT_SECRET_FILE: secretFile() }, ISSUER, API),
      /both/
    );
  });

  it('reads the secret from a file and derives the endpoint and resource', () => {
    const config = loadTokenExchangeConfig(
      { TOKEN_EXCHANGE_CLIENT_ID: 'voicelab-mcp-server', TOKEN_EXCHANGE_CLIENT_SECRET_FILE: secretFile() },
      ISSUER,
      API
    )!;
    assert.strictEqual(config.clientSecret, SECRET);
    assert.strictEqual(config.endpoint, 'https://api.voicelab.uz/oauth/token');
    assert.strictEqual(config.resource, API);
  });

  it('reads the systemd credential from CREDENTIALS_DIRECTORY', () => {
    const file = secretFile();
    const config = loadTokenExchangeConfig(
      { TOKEN_EXCHANGE_CLIENT_ID: 'c', CREDENTIALS_DIRECTORY: join(file, '..') },
      ISSUER,
      API
    )!;
    assert.strictEqual(config.clientSecret, SECRET);
  });

  it('requires https except on loopback, and never echoes the secret', () => {
    const env = { TOKEN_EXCHANGE_CLIENT_ID: 'c', TOKEN_EXCHANGE_CLIENT_SECRET_FILE: secretFile() };
    assert.throws(
      () => loadTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_ENDPOINT: 'http://back.example/oauth/token' }, ISSUER, API),
      (e: Error) => /https/.test(e.message) && !e.message.includes(SECRET)
    );
    assert.ok(loadTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_ENDPOINT: 'http://127.0.0.1:9/oauth/token' }, ISSUER, API));
    assert.throws(() => loadTokenExchangeConfig({ ...env, TOKEN_EXCHANGE_CLIENT_SECRET_FILE: secretFile('  \n') }, ISSUER, API), /empty/);
  });
});

describe('TokenExchanger', () => {
  it('sends an RFC 8693 request with client_secret_basic', async () => {
    const back = mockBack(() => ok());
    const credential = await new TokenExchanger(CONFIG, back.fetchImpl).credentialFor('user-token', USER);
    assert.strictEqual(credential, 'downstream-1');
    const { url, init, form } = back.calls[0];
    assert.strictEqual(url, CONFIG.endpoint);
    assert.strictEqual(init.method, 'POST');
    const auth = (init.headers as Record<string, string>).Authorization;
    assert.strictEqual(Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString(), `voicelab-mcp-server:${SECRET}`);
    assert.strictEqual(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
    assert.strictEqual(form.get('subject_token'), 'user-token');
    assert.strictEqual(form.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:access_token');
    assert.strictEqual(form.get('resource'), API);
  });

  it('caches per (sub, grant, scope) until a minute before expiry', async () => {
    let now = 1_000_000;
    const back = mockBack((n) => ok(`downstream-${n}`, 600));
    const exchanger = new TokenExchanger(CONFIG, back.fetchImpl, () => now);
    assert.strictEqual(await exchanger.credentialFor('t1', USER), 'downstream-1');
    now += 500_000;
    assert.strictEqual(await exchanger.credentialFor('t1', USER), 'downstream-1');
    assert.strictEqual(back.calls.length, 1);
    now += 50_000; // 550 s: inside the 60 s margin of a 600 s credential
    assert.strictEqual(await exchanger.credentialFor('t1', USER), 'downstream-2');
    // Another scope set or grant is a separate entry.
    await exchanger.credentialFor('t1', { ...USER, scopes: ['mcp:tools'] });
    await exchanger.credentialFor('t1', { ...USER, grant: 'g2' });
    assert.strictEqual(back.calls.length, 4);
  });

  it('keys by token hash without a grant claim, so a new token re-exchanges', async () => {
    const back = mockBack((n) => ok(`downstream-${n}`));
    const exchanger = new TokenExchanger(CONFIG, back.fetchImpl);
    await exchanger.credentialFor('old-token', USER);
    assert.strictEqual(await exchanger.credentialFor('new-token', USER), 'downstream-2');
  });

  it('shares one exchange between concurrent callers', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const back = mockBack(async () => {
      await gate;
      return ok();
    });
    const exchanger = new TokenExchanger(CONFIG, back.fetchImpl);
    const pending = Array.from({ length: 10 }, () => exchanger.credentialFor('t1', USER));
    release();
    assert.deepStrictEqual(new Set(await Promise.all(pending)), new Set(['downstream-1']));
    assert.strictEqual(back.calls.length, 1);
  });

  it('bounds the cache (least recently used goes first)', async () => {
    const back = mockBack((n) => ok(`downstream-${n}`));
    const exchanger = new TokenExchanger({ ...CONFIG, cacheMax: 2 }, back.fetchImpl);
    await exchanger.credentialFor('t', { ...USER, sub: 'a' });
    await exchanger.credentialFor('t', { ...USER, sub: 'b' });
    await exchanger.credentialFor('t', { ...USER, sub: 'a' }); // a is now most recent
    await exchanger.credentialFor('t', { ...USER, sub: 'c' }); // evicts b
    assert.strictEqual(back.calls.length, 3);
    await exchanger.credentialFor('t', { ...USER, sub: 'a' });
    assert.strictEqual(back.calls.length, 3);
    await exchanger.credentialFor('t', { ...USER, sub: 'b' });
    assert.strictEqual(back.calls.length, 4);
  });

  it('does not cache a credential without a usable expiry', async () => {
    const back = mockBack(() => ({ body: { access_token: 'x', token_type: 'Bearer' } }));
    const exchanger = new TokenExchanger(CONFIG, back.fetchImpl);
    await exchanger.credentialFor('t', USER);
    await exchanger.credentialFor('t', USER);
    assert.strictEqual(back.calls.length, 2);
  });

  const failures: Array<[string, Reply, 'revoked' | 'unavailable']> = [
    ['invalid_grant', { status: 400, body: { error: 'invalid_grant' } }, 'revoked'],
    ['HTTP 401', { status: 401, body: { error: 'invalid_token' } }, 'revoked'],
    ['invalid_client', { status: 401, body: { error: 'invalid_client' } }, 'unavailable'],
    ['HTTP 500', { status: 500, body: {} }, 'unavailable'],
    ['network error', new TypeError('fetch failed'), 'unavailable'],
    ['missing access_token', { body: { token_type: 'Bearer' } }, 'unavailable'],
  ];
  for (const [label, reply, kind] of failures) {
    it(`maps ${label} to ${kind} and caches nothing`, async () => {
      const back = mockBack(() => reply);
      const exchanger = new TokenExchanger(CONFIG, back.fetchImpl);
      for (let i = 0; i < 2; i++) {
        await assert.rejects(exchanger.credentialFor('t', USER), (e: any) => {
          assert.ok(e instanceof TokenExchangeError);
          assert.strictEqual(e.kind, kind);
          assert.ok(!e.message.includes(SECRET) && !e.message.includes('Basic'));
          return true;
        });
      }
      assert.strictEqual(back.calls.length, 2);
    });
  }
});
