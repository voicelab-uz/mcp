#!/usr/bin/env node

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer as buildMcpServer } from './server.js';
import { loadAppsConfig } from './apps-config.js';
import { 
  type OAuthConfig, 
  type VerifiedOAuthUser,
  getOAuthResourceMetadata, 
  getWWWAuthenticateHeader, 
  getInsufficientScopeHeader,
  getInvalidTokenHeader,
  bearerToken,
  hasRequiredScope,
  REQUIRED_SCOPE,
  verifyRequest,
} from './oauth.js';
import { VERSION } from './version.js';
import { createMcpAnalytics } from './analytics.js';
import { loadTokenExchangeConfig, TokenExchanger, TokenExchangeError } from './token-exchange.js';

const MCP_ANALYTICS = createMcpAnalytics(process.env);
let shuttingDown = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (MCP_ANALYTICS?.shutdown() ?? Promise.resolve()).catch(() => undefined).finally(() => process.exit(0));
  });
}

process.once('beforeExit', () => {
  if (!shuttingDown) {
    shuttingDown = true;
    void MCP_ANALYTICS?.shutdown().catch(() => undefined);
  }
});

const FALLBACK_API_KEY = process.env.VOICELAB_API_KEY;
const BASE_URL = process.env.VOICELAB_BASE_URL || 'https://api.voicelab.uz';
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const OAUTH_ISSUER = process.env.OAUTH_ISSUER || '';
const OAUTH_AUDIENCE = process.env.OAUTH_AUDIENCE || 'https://mcp.voicelab.uz';
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 10 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 120_000);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 120);
const RATE_LIMIT_SUB_MAX = Number(process.env.RATE_LIMIT_SUB_MAX || RATE_LIMIT_MAX);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
/** Origins accepted on /mcp: ALLOWED_ORIGINS plus this server's own (audience) origin. */
const MCP_ALLOWED_ORIGINS = [...ALLOWED_ORIGINS];
try {
  MCP_ALLOWED_ORIGINS.push(new URL(OAUTH_AUDIENCE).origin);
} catch {
  // invalid audience: ALLOWED_ORIGINS only
}
/** Host header values accepted on /mcp (DNS rebinding protection). Defaults are set in startHttp. */
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// MCP Apps / audio ingestion config (UPLOAD_PAGE_URL, MCP_WIDGET_DOMAIN, MCP_ENABLE_SPIKE, SPIKE_ECHO_URL)
const APPS_CONFIG = loadAppsConfig(process.env, BASE_URL);
for (const warning of APPS_CONFIG.warnings) {
  console.error(`Config warning: ${warning}`);
}

// Per-user API keys from OAuth require fallback key OR OAuth issuer
if (!FALLBACK_API_KEY && !OAUTH_ISSUER) {
  console.error('Error: Either VOICELAB_API_KEY (fallback) or OAUTH_ISSUER must be set');
  process.exit(1);
}

// RFC 8693 token exchange for the downstream credential (replaces the voicelab_api_key claim).
let TOKEN_EXCHANGER: TokenExchanger | undefined;
try {
  const exchangeConfig = loadTokenExchangeConfig(process.env, OAUTH_ISSUER || undefined, BASE_URL);
  TOKEN_EXCHANGER = exchangeConfig ? new TokenExchanger(exchangeConfig) : undefined;
} catch (error) {
  console.error('Error: invalid token exchange configuration:', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
}

/**
 * Create MCP server with per-user or fallback API key
 * 
 * @param apiKey - VoiceLab API key (from OAuth JWT or fallback)
 * @param verifiedUser - OAuth user info (for profile tool)
 */
function createMcpServer(apiKey: string, verifiedUser?: VerifiedOAuthUser | 'legacy'): Server {
  return buildMcpServer({ apiKey, baseUrl: BASE_URL, apps: APPS_CONFIG, verifiedUser, analytics: MCP_ANALYTICS });
}

function getOAuthConfig(): OAuthConfig {
  return {
    issuer: OAUTH_ISSUER || undefined,
    audience: OAUTH_AUDIENCE || undefined,
    legacyToken: MCP_AUTH_TOKEN || undefined,
    apiKeyClaimOptional: TOKEN_EXCHANGER !== undefined,
  };
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('Cache-Control', 'no-store');
  // Harmless behind TLS-terminating nginx; nginx also sets HSTS on the edge.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function applyCors(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Server-side clients (Claude, ChatGPT, Cursor, Claude Code) send no Origin.
    return true;
  }
  // MCP spec: validate Origin on /mcp and answer 403 to anything not allowlisted (DNS rebinding).
  if (MCP_ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, mcp-session-id, Accept, Last-Event-ID'
    );
    res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
    res.setHeader('Access-Control-Max-Age', '86400');
    return true;
  }
  if (path !== '/mcp') {
    // Public metadata (/health, /.well-known/*) stays readable; no CORS headers for unknown origins.
    return true;
  }
  console.error(`Rejected Origin: ${origin.slice(0, 100).replace(/[^\x20-\x7e]/g, '?')}`);
  return false;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  applySecurityHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendApiError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string
): void {
  sendJson(res, status, { error: { code, message } });
}

/** Constant-time-ish compare via SHA-256 digests (avoids length oracle on timingSafeEqual). */
function safeEqualString(a: string, b: string): boolean {
  const digA = createHash('sha256').update(a).digest();
  const digB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digA, digB) && a.length === b.length;
}

function isAuthorized(req: IncomingMessage): boolean {
  if (!MCP_AUTH_TOKEN) {
    return true;
  }
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    return false;
  }
  return safeEqualString(match[1], MCP_AUTH_TOKEN);
}

/**
 * Client IP for rate limiting. nginx sets X-Real-IP to $remote_addr; the first
 * X-Forwarded-For value is client-controlled, so only the last hop (the one nginx
 * appended) is used as a fallback.
 */
function clientIp(req: IncomingMessage): string {
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real.trim()) {
    return real.trim();
  }
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.length > 0) {
    const last = xf.split(',').pop()?.trim();
    if (last) return last;
  }
  return req.socket.remoteAddress || 'unknown';
}

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();

function checkRateLimit(key: string, max: number = RATE_LIMIT_MAX): boolean {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  // Opportunistic cleanup
  if (rateBuckets.size > 10_000) {
    for (const [key, value] of rateBuckets) {
      if (now >= value.resetAt) rateBuckets.delete(key);
    }
  }
  return bucket.count <= max;
}

function contentLengthTooLarge(req: IncomingMessage): boolean {
  const raw = req.headers['content-length'];
  if (!raw) return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > MAX_BODY_BYTES;
}

function healthBody() {
  return {
    status: 'healthy',
    version: VERSION,
    links: {
      self: '/',
      health: '/health',
      discovery: '/v1',
      mcp: '/mcp',
      well_known: '/.well-known/mcp.json',
      documentation: 'https://docs.voicelab.uz',
      repository: 'https://github.com/voicelab-uz/mcp',
    },
  };
}

function discoveryBody() {
  const config = getOAuthConfig();
  const oauthMeta = getOAuthResourceMetadata(config);

  let authInfo: any;
  if (oauthMeta) {
    authInfo = {
      type: 'oauth2',
      scheme: 'bearer',
      header: 'Authorization',
      format: 'Bearer <access_token>',
      note: 'OAuth 2.1 via VoiceLab. Per-user API keys extracted from JWTs. Legacy Bearer tokens supported for non-OpenAI clients.',
      oauth: {
        authorization_servers: oauthMeta.authorization_servers,
        scopes: oauthMeta.scopes_supported,
        resource: oauthMeta.resource,
        issuer: config.issuer,
      },
    };
  } else if (MCP_AUTH_TOKEN) {
    authInfo = {
      type: 'http',
      scheme: 'bearer',
      header: 'Authorization',
      format: 'Bearer <token>',
      note: 'Required for /mcp. Obtain token from the VoiceLab MCP operator.',
    };
  } else {
    authInfo = {
      type: 'none',
      note: 'No authentication configured. Set OAUTH_ISSUER or MCP_AUTH_TOKEN to enable.',
    };
  }

  return {
    name: 'voicelab-mcp',
    version: VERSION,
    description: 'VoiceLab Model Context Protocol server with OAuth 2.1 per-user billing',
    protocol: 'mcp',
    transport: 'streamable-http',
    links: {
      mcp: '/mcp',
      health: '/health',
      documentation: 'https://docs.voicelab.uz',
      repository: 'https://github.com/voicelab-uz/mcp',
      ...(oauthMeta ? { oauth_resource_metadata: '/.well-known/oauth-protected-resource' } : {}),
    },
    auth: authInfo,
    endpoints: {
      mcp: {
        path: '/mcp',
        methods: ['POST', 'GET', 'DELETE'],
        accept: ['application/json', 'text/event-stream'],
      },
      health: { path: '/health', methods: ['GET'] },
      ...(oauthMeta ? {
        oauth_metadata: {
          path: '/.well-known/oauth-protected-resource',
          methods: ['GET'],
        },
      } : {}),
    },
  };
}

/**
 * Log which MCP methods a client calls (method, tool name, ui:// resource, client name).
 * Never logs arguments or results. Lets an operator see whether a host fetched the
 * tool list and the widget templates.
 */
function logMcpMethods(transport: StreamableHTTPServerTransport): void {
  const forward = transport.onmessage;
  transport.onmessage = (message, extra) => {
    try {
      const msg = message as { method?: unknown; params?: Record<string, any> };
      if (typeof msg.method === 'string' && !msg.method.startsWith('notifications/')) {
        const params = msg.params ?? {};
        let detail = '';
        if (msg.method === 'tools/call' && typeof params.name === 'string') {
          detail = ` tool=${params.name.slice(0, 64)}`;
        } else if (msg.method === 'resources/read' && typeof params.uri === 'string' && params.uri.startsWith('ui://')) {
          detail = ` uri=${params.uri.slice(0, 64)}`;
        } else if (msg.method === 'initialize' && typeof params.clientInfo?.name === 'string') {
          detail = ` client=${params.clientInfo.name.slice(0, 64)}`;
        }
        console.error(`[mcp] v${VERSION} ${msg.method.slice(0, 64)}${detail.replace(/[\r\n]/g, ' ')}`);
      }
    } catch {
      // logging must never break a request
    }
    forward?.(message, extra);
  };
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  apiKey: string,
  verifiedUser?: VerifiedOAuthUser | 'legacy'
): Promise<void> {
  applySecurityHeaders(res);
  const server = createMcpServer(apiKey, verifiedUser);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // SDK DNS-rebinding protection: Host must be ours; Origin (when sent) allowlisted.
    enableDnsRebindingProtection: true,
    allowedHosts: ALLOWED_HOSTS,
    allowedOrigins: MCP_ALLOWED_ORIGINS,
  });
  await server.connect(transport);
  logMcpMethods(transport);
  // Registered before handling so a client disconnect mid-call closes the server,
  // which aborts the in-flight tool's signal and its upstream fetch.
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await transport.handleRequest(req, res);
}

async function startHttp(): Promise<void> {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3100);
  const authConfig = getOAuthConfig();

  // An unauthenticated HTTP server would let any caller (or a DNS-rebinding web page)
  // spend VOICELAB_API_KEY. Local users run stdio mode instead.
  if (!OAUTH_ISSUER && !MCP_AUTH_TOKEN) {
    console.error('Error: HTTP mode requires OAUTH_ISSUER or MCP_AUTH_TOKEN (use stdio mode for local use)');
    process.exit(1);
  }
  if (ALLOWED_HOSTS.length === 0) {
    try {
      ALLOWED_HOSTS.push(new URL(OAUTH_AUDIENCE).host);
    } catch {
      // invalid audience: only local hosts below
    }
    ALLOWED_HOSTS.push(`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`);
  }

  console.error('=== VoiceLab MCP Server Starting ===');
  
  if (OAUTH_ISSUER) {
    console.error('OAuth 2.1: enabled (VoiceLab AS)');
    console.error(`  Issuer: ${OAUTH_ISSUER}`);
    console.error(`  Audience: ${OAUTH_AUDIENCE}`);
    console.error('  Per-user billing: API keys extracted from JWTs');
  }
  
  console.error(`Token exchange: ${TOKEN_EXCHANGER ? 'enabled (voicelab_api_key claim not used)' : 'not configured (using the voicelab_api_key claim)'}`);

  if (MCP_AUTH_TOKEN) {
    console.error('Legacy auth: static Bearer token enabled for fallback');
  }
  
  if (FALLBACK_API_KEY) {
    console.error('Fallback API key: available for non-OAuth users');
  }
  
  if (APPS_CONFIG.spike) {
    console.error(`MCP Apps spike: ENABLED (echo origin ${APPS_CONFIG.spike.echoOrigin}) — staging only`);
  }
  console.error(`Upload sessions (MCP_ENABLE_UPLOAD_SESSIONS): ${APPS_CONFIG.uploadSessions ? 'enabled' : 'disabled'}`);
  console.error(`Browser upload page: ${APPS_CONFIG.uploadPageUrl ? 'configured' : 'not configured (audio_url fallback)'}`);

  if (ALLOWED_ORIGINS.length > 0) {
    console.error(`CORS allowlist: ${ALLOWED_ORIGINS.length} origin(s)`);
  } else {
    console.error('CORS: no ALLOWED_ORIGINS (requests with any Origin header get 403)');
  }
  console.error(`Allowed Host headers on /mcp: ${ALLOWED_HOSTS.join(', ')}`);

  const httpServer = createServer(async (req, res) => {
    try {
      applySecurityHeaders(res);

      if (!checkRateLimit(`ip:${clientIp(req)}`)) {
        res.setHeader('Retry-After', '60');
        sendApiError(res, 429, 'rate_limited', 'Too many requests');
        return;
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const path = url.pathname.replace(/\/+$/, '') || '/';

      const corsOk = applyCors(req, res, path);
      if (!corsOk) {
        sendApiError(res, 403, 'origin_forbidden', 'Origin not allowed');
        return;
      }

      if (req.method === 'OPTIONS') {
        if (ALLOWED_ORIGINS.length === 0) {
          // No CORS configured — nothing to preflight for browsers.
          sendApiError(res, 403, 'cors_disabled', 'CORS is not enabled');
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }


      if (path === '/' || path === '/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
          return;
        }
        sendJson(res, 200, healthBody());
        return;
      }

      if (path === '/v1' || path === '/.well-known/mcp.json') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
          return;
        }
        sendJson(res, 200, discoveryBody());
        return;
      }

      if (path === '/.well-known/oauth-protected-resource') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
          return;
        }
        const metadata = getOAuthResourceMetadata(authConfig);
        if (!metadata) {
          sendApiError(res, 404, 'not_found', 'OAuth not configured');
          return;
        }
        sendJson(res, 200, metadata);
        return;
      }

      if (path === '/mcp') {
        const method = req.method || 'GET';
        if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
          res.setHeader('Allow', 'GET, POST, DELETE');
          sendApiError(res, 405, 'method_not_allowed', 'Method not allowed');
          return;
        }

        // Verify OAuth JWT or legacy token
        const verified = await verifyRequest(req, authConfig);
        if (!verified) {
          res.setHeader('WWW-Authenticate', getWWWAuthenticateHeader(authConfig));
          sendApiError(res, 401, 'unauthorized', 'Unauthorized');
          return;
        }

        if (verified !== 'legacy' && !hasRequiredScope(verified, REQUIRED_SCOPE)) {
          res.setHeader('WWW-Authenticate', getInsufficientScopeHeader(authConfig));
          sendApiError(res, 403, 'insufficient_scope', `The ${REQUIRED_SCOPE} scope is required`);
          return;
        }

        if (verified !== 'legacy' && verified.sub && !checkRateLimit(`sub:${verified.sub}`, RATE_LIMIT_SUB_MAX)) {
          res.setHeader('Retry-After', '60');
          sendApiError(res, 429, 'rate_limited', 'Too many requests');
          return;
        }

        // Extract API key: per-user from OAuth JWT, or fallback for legacy
        let apiKey: string;
        if (verified !== 'legacy' && TOKEN_EXCHANGER) {
          // Exchange the user's MCP token for a short-lived downstream credential.
          try {
            apiKey = await TOKEN_EXCHANGER.credentialFor(bearerToken(req) ?? '', verified);
          } catch (error) {
            if (error instanceof TokenExchangeError && error.kind === 'revoked') {
              res.setHeader('WWW-Authenticate', getInvalidTokenHeader(authConfig));
              sendApiError(res, 401, 'invalid_token', 'The VoiceLab connection was revoked. Reconnect VoiceLab.');
              return;
            }
            console.error('Token exchange unavailable:', error instanceof Error ? error.message : 'unknown');
            res.setHeader('Retry-After', '5');
            sendApiError(res, 503, 'token_exchange_unavailable', 'Temporarily unable to authorize the request');
            return;
          }
        } else if (verified !== 'legacy' && verified.voicelab_api_key) {
          // OAuth user - use their personal API key from JWT (per-user billing)
          apiKey = verified.voicelab_api_key;
          console.error(`OAuth user: ${verified.sub} (using per-user API key)`);
        } else {
          // Legacy token or OAuth without API key - use fallback
          if (!FALLBACK_API_KEY) {
            sendApiError(
              res,
              503,
              'no_api_key',
              'No per-user API key in JWT and no fallback key configured'
            );
            return;
          }
          apiKey = FALLBACK_API_KEY;
        }

        if ((method === 'POST' || method === 'DELETE') && contentLengthTooLarge(req)) {
          sendApiError(res, 413, 'payload_too_large', 'Request body too large');
          req.resume();
          return;
        }

        try {
          await handleMcpRequest(req, res, apiKey, verified);
        } catch (error) {
          const err = error as Error;
          console.error('MCP error:', err?.name || 'Error', err?.message || 'unknown');
          if (!res.headersSent) {
            sendJson(res, 500, {
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal server error' },
              id: null,
            });
          }
        }
        return;
      }

      sendApiError(res, 404, 'not_found', 'Not found');
    } catch (error) {
      const err = error as Error;
      console.error('Request handler error:', err?.name || 'Error', err?.message || 'unknown');
      if (!res.headersSent) {
        sendApiError(res, 500, 'internal_error', 'Internal server error');
      }
    }
  });

  httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
  httpServer.headersTimeout = Math.min(60_000, REQUEST_TIMEOUT_MS);
  httpServer.keepAliveTimeout = 10_000;
  httpServer.maxHeadersCount = 50;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      console.error(`VoiceLab MCP HTTP server listening on http://${host}:${port}`);
      console.error(`Health: http://${host}:${port}/health`);
      console.error(`MCP:    http://${host}:${port}/mcp`);
      resolve();
    });
  });
}

async function startStdio(): Promise<void> {
  // Stdio mode uses fallback API key (no per-user billing in stdio)
  if (!FALLBACK_API_KEY) {
    console.error('Error: VOICELAB_API_KEY required for stdio mode');
    process.exit(1);
  }
  const server = createMcpServer(FALLBACK_API_KEY, 'legacy');
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('VoiceLab MCP server running on stdio (using fallback API key)');
}

async function main(): Promise<void> {
  if (process.argv.includes('--http')) {
    await startHttp();
  } else {
    await startStdio();
  }
}

main().catch((error) => {
  console.error('Fatal error:', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
});
