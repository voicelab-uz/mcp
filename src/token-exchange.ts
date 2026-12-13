/**
 * RFC 8693 token exchange: trade the user's MCP access token for a short-lived
 * downstream credential for the VoiceLab API, so access tokens no longer need to
 * carry a raw API key. The MCP server authenticates as a confidential client.
 *
 * The client secret and every credential handled here are never logged.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TokenExchangeConfig {
  endpoint: string;
  clientId: string;
  clientSecret: string;
  resource: string;
  cacheMax: number;
  timeoutMs: number;
}

/** systemd LoadCredential= name read from $CREDENTIALS_DIRECTORY. */
export const SYSTEMD_CREDENTIAL_NAME = 'token-exchange-client-secret';

const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** Stop using a cached credential this long before it expires. */
const EXPIRY_MARGIN_MS = 60_000;

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function readSecret(env: Record<string, string | undefined>): string | undefined {
  const file =
    env.TOKEN_EXCHANGE_CLIENT_SECRET_FILE ||
    (env.CREDENTIALS_DIRECTORY && existsSync(join(env.CREDENTIALS_DIRECTORY, SYSTEMD_CREDENTIAL_NAME))
      ? join(env.CREDENTIALS_DIRECTORY, SYSTEMD_CREDENTIAL_NAME)
      : undefined);
  if (!file) return undefined;
  const secret = readFileSync(file, 'utf8').trim();
  if (!secret) throw new Error('Token exchange client secret file is empty');
  return secret;
}

/**
 * Exchange is configured only when both the client id and the secret (file or systemd
 * credential) are present. Exactly one of them is a configuration error.
 */
export function loadTokenExchangeConfig(
  env: Record<string, string | undefined>,
  issuer: string | undefined,
  apiBaseUrl: string
): TokenExchangeConfig | undefined {
  const clientId = env.TOKEN_EXCHANGE_CLIENT_ID?.trim();
  const clientSecret = readSecret(env);
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret) {
    throw new Error('Token exchange needs both TOKEN_EXCHANGE_CLIENT_ID and a client secret file');
  }
  const rawEndpoint = env.TOKEN_EXCHANGE_ENDPOINT || (issuer ? new URL('/oauth/token', issuer).toString() : '');
  if (!rawEndpoint) throw new Error('Token exchange needs TOKEN_EXCHANGE_ENDPOINT or OAUTH_ISSUER');
  const endpoint = new URL(rawEndpoint);
  if (endpoint.username || endpoint.password) throw new Error('TOKEN_EXCHANGE_ENDPOINT must not contain credentials');
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && isLoopback(endpoint.hostname))) {
    throw new Error('TOKEN_EXCHANGE_ENDPOINT must use https');
  }
  const cacheMax = Number(env.TOKEN_EXCHANGE_CACHE_MAX || 10_000);
  const timeoutMs = Number(env.TOKEN_EXCHANGE_TIMEOUT_MS || 10_000);
  return {
    endpoint: endpoint.toString(),
    clientId,
    clientSecret,
    resource: env.TOKEN_EXCHANGE_RESOURCE || new URL(apiBaseUrl).origin,
    cacheMax: Number.isFinite(cacheMax) && cacheMax > 0 ? cacheMax : 10_000,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000,
  };
}

/** revoked: the user's grant or token is no longer valid (answer 401). unavailable: our side or back failed (503). */
export class TokenExchangeError extends Error {
  constructor(public kind: 'revoked' | 'unavailable', message: string) {
    super(message);
    this.name = 'TokenExchangeError';
  }
}

export interface ExchangeSubject {
  sub: string;
  /** Grant id claim when the issuer provides one. */
  grant?: string;
  scopes: string[];
}

type CacheEntry = { credential: string; usableUntil: number };

export class TokenExchanger {
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<string>>();

  constructor(
    private config: TokenExchangeConfig,
    private fetchImpl: typeof fetch = (...args) => fetch(...args),
    private now: () => number = Date.now
  ) {}

  /**
   * Downstream credential for this user's token, from cache or one exchange shared by
   * concurrent callers. Keyed per (sub, grant, scope); without a grant claim the token
   * hash stands in for the grant, so a reconnect never reuses the old credential.
   */
  async credentialFor(subjectToken: string, subject: ExchangeSubject): Promise<string> {
    const grant = subject.grant || `token:${createHash('sha256').update(subjectToken).digest('hex')}`;
    const key = JSON.stringify([subject.sub, grant, [...subject.scopes].sort().join(' ')]);

    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      if (cached.usableUntil > this.now()) {
        this.cache.set(key, cached); // most recently used goes last
        return cached.credential;
      }
    }

    const pending = this.inflight.get(key);
    if (pending) return pending;
    const exchange = this.exchange(subjectToken)
      .then(({ credential, expiresInMs }) => {
        const usableUntil = this.now() + expiresInMs - EXPIRY_MARGIN_MS;
        if (usableUntil > this.now()) this.remember(key, { credential, usableUntil });
        return credential;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, exchange);
    return exchange;
  }

  private remember(key: string, entry: CacheEntry): void {
    this.cache.set(key, entry);
    while (this.cache.size > this.config.cacheMax) {
      const oldest = this.cache.keys().next().value as string;
      this.cache.delete(oldest);
    }
  }

  private async exchange(subjectToken: string): Promise<{ credential: string; expiresInMs: number }> {
    const basic = Buffer.from(
      `${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`
    ).toString('base64');
    let response: Response;
    try {
      response = await this.fetchImpl(this.config.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: GRANT_TYPE,
          subject_token: subjectToken,
          subject_token_type: ACCESS_TOKEN_TYPE,
          resource: this.config.resource,
        }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      throw new TokenExchangeError('unavailable', `token exchange request failed (${(error as Error)?.name || 'Error'})`);
    }

    let body: any;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      const code = typeof body?.error === 'string' ? body.error : '';
      // invalid_client means our own credentials are wrong, not the user's grant.
      if (code === 'invalid_client') {
        throw new TokenExchangeError('unavailable', 'token exchange client authentication failed');
      }
      if (code === 'invalid_grant' || code === 'invalid_token' || response.status === 401) {
        throw new TokenExchangeError('revoked', 'grant is no longer active');
      }
      throw new TokenExchangeError('unavailable', `token exchange failed with HTTP ${response.status}`);
    }

    const credential = body?.access_token;
    if (typeof credential !== 'string' || !credential) {
      throw new TokenExchangeError('unavailable', 'token exchange response has no access_token');
    }
    const expiresIn = Number(body.expires_in);
    return { credential, expiresInMs: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 0 };
  }
}
