# VoiceLab MCP Server

Official [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for [VoiceLab](https://voicelab.uz) — enabling AI agents (Cursor, ChatGPT, Grok, Muse, etc.) to use VoiceLab's speech AI capabilities.

## Features

- **LLM Completions**: Chat with Aisha models, manage requests
- **Text-to-Speech**: Generate natural speech in Uzbek, Russian, and English
- **Speech-to-Text**: Transcribe audio with timing and speaker labels
- **Voice Isolation**: Remove background noise with optional speech restoration
- **Voice Management**: List and discover available voices
- **Realtime Support**: Create WebSocket tickets for streaming TTS/STT
- **Meeting AI**: Upload recordings, poll transcripts, summaries, decisions, and action items

## Installation

### Prerequisites

- Node.js 20.0.0 or later
- VoiceLab API key (get one at [voicelab.uz](https://voicelab.uz))

### Install from npm

```bash
npm install -g @voicelab/mcp
```

### Or build from source

```bash
git clone https://github.com/voicelab/voicelab-mcp.git
cd voicelab-mcp
npm install
npm run build
```

## Configuration

### Environment Variables

```bash
export VOICELAB_API_KEY='vlk_your_api_key_here'
export VOICELAB_BASE_URL='https://api.voicelab.uz'  # Optional, uses default if not set
```

Store your API key securely. Never commit it to version control.

### Cursor Configuration

Add to your Cursor settings (`~/.cursor/mcp.json` or workspace `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "voicelab": {
      "command": "npx",
      "args": ["@voicelab/mcp"],
      "env": {
        "VOICELAB_API_KEY": "${VOICELAB_API_KEY}"
      }
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "voicelab": {
      "command": "voicelab-mcp",
      "env": {
        "VOICELAB_API_KEY": "vlk_your_api_key_here"
      }
    }
  }
}
```

## Remote Usage (ChatGPT, Grok, Muse)

Once deployed (Node HTTP mode behind nginx), agents can connect to the hosted endpoint.

### ChatGPT / OpenAI Plugins

OpenAI Plugins require **OAuth 2.1** authentication with per-user billing (static API keys are not supported).

**Quick Setup:**
1. VoiceLab backend implements OAuth AS (see [`BACKEND_OAUTH_SPEC.md`](./BACKEND_OAUTH_SPEC.md))
2. Configure MCP server:
   ```bash
   export OAUTH_ISSUER='https://auth.voicelab.uz'
   export OAUTH_AUDIENCE='https://mcp.voicelab.uz'
   export VOICELAB_API_KEY='vlk_fallback_...'  # For non-OAuth clients
   ```
3. Register plugin in ChatGPT: `https://mcp.voicelab.uz`

ChatGPT discovers OAuth via `/.well-known/oauth-protected-resource` and initiates authorization-code + PKCE flow with VoiceLab.

**Per-User Billing**: OAuth JWTs contain each user's VoiceLab API key in the `voicelab_api_key` claim. MCP extracts this key and uses it for all API calls, charging the correct user's account.

**Full documentation**: [docs/OAUTH_INTEGRATION.md](./docs/OAUTH_INTEGRATION.md)  
**Backend requirements**: [BACKEND_OAUTH_SPEC.md](./BACKEND_OAUTH_SPEC.md)

### Grok

```bash
grok mcp add --transport http voicelab https://mcp.voicelab.uz/mcp
```

Or use custom connector in grok.com/connectors.

### Muse

Submit connector at muse.ai/platform → "Existing MCP" with:
- Endpoint: `https://mcp.voicelab.uz/mcp`
- Auth: Bearer token (user provides their API key)

See `packaging/` folders for detailed catalog submission guides.

## Usage

### Start the Server

**stdio mode** (for local Cursor):
```bash
npm start
# or
voicelab-mcp
```

**HTTP mode** (for remote hosting):
```bash
npm run start:http
```

HTTP mode binds to `127.0.0.1:3100` by default (`HOST` / `PORT`). Put nginx (or another TLS terminator) in front. HTTP mode refuses to start unless `OAUTH_ISSUER` or `MCP_AUTH_TOKEN` is set; local users without either run stdio mode.

#### HTTP environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `VOICELAB_API_KEY` | _(optional)_ | Fallback API key for legacy token users; OAuth users get per-user keys from JWT |
| `VOICELAB_BASE_URL` | `https://api.voicelab.uz` | VoiceLab API origin (must be HTTPS and allowlisted) |
| **OAuth 2.1 (OpenAI)** | | |
| `OAUTH_ISSUER` | _(empty)_ | VoiceLab OAuth issuer — enables OAuth. **MUST exactly match backend `OAUTH_ISSUER_URL` and JWT `iss` claim** |
| `OAUTH_AUDIENCE` | `https://mcp.voicelab.uz` | MCP resource identifier (audience claim in JWTs). **MUST match JWT `aud` claim** |
| **Legacy Auth** | | |
| `MCP_AUTH_TOKEN` | _(empty)_ | Static Bearer token for non-OpenAI clients (Cursor, Claude, Grok) |
| **Server Config** | | |
| `ALLOWED_ORIGINS` | _(empty)_ | Comma-separated browser origins allowed on `/mcp` (and given CORS headers). The `OAUTH_AUDIENCE` origin is always allowed. A `/mcp` request with any other `Origin` gets 403; requests without `Origin` (server-side clients) and the public `/health` and `/.well-known/*` endpoints are unaffected. For local testing with the MCP Inspector, add its origin, e.g. `ALLOWED_ORIGINS=http://localhost:6274` (never in production) |
| `ALLOWED_HOSTS` | audience host + `127.0.0.1`/`localhost`/`[::1]` with `PORT` | Comma-separated `Host` header values accepted on `/mcp` (DNS-rebinding protection) |
| `MAX_BODY_BYTES` | `10485760` | Max request body size (10 MiB) |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `120` / `60000` | App-level rate limit per client IP (`X-Real-IP` from nginx, else the last `X-Forwarded-For` hop). If a CDN or load balancer is put in front of nginx, configure nginx's `real_ip` module (`set_real_ip_from` the CDN ranges + `real_ip_header`) so `$remote_addr`, and therefore `X-Real-IP`, is the end client; otherwise every user shares the CDN's IP bucket |
| `RATE_LIMIT_SUB_MAX` | `RATE_LIMIT_MAX` | Rate limit per OAuth user (`sub`) in the same window |
| `HOST` / `PORT` | `127.0.0.1` / `3100` | Listen address (keep loopback in production) |
| `VOICELAB_REQUEST_TIMEOUT_MS` | `300000` | Timeout for each VoiceLab API request (stdio too). Client cancellation also aborts the request |
| `MCP_MAX_TOOL_TEXT_CHARS` | `1000000` | Longer tool text is shortened. JSON stays valid: the largest arrays/strings keep their first items/characters and the object gains `truncated: true`, `truncated_fields` and a `truncation_hint` (e.g. use `limit`/`cursor`). Non-JSON text is cut with a trailing note |
| `MCP_MAX_INLINE_BYTES` | `16777216` | Largest TTS audio or transcript export returned inline as base64; larger TTS audio points to `get_tts_generation` |
| **MCP Apps / audio upload** | | |
| `MCP_ENABLE_UPLOAD_SESSIONS` | _(off)_ | `1` enables upload sessions (requires backend `POST /v1/uploads`): `upload_audio`, `create_upload_session`, `get_upload`, the `ui://voicelab/upload` resource, and the `upload_id` source on `create_meeting` / `speech_to_text` |
| `UPLOAD_PAGE_URL` | _(empty)_ | Optional HTTPS browser upload page (only with `MCP_ENABLE_UPLOAD_SESSIONS=1`). When set, `upload_audio` returns `${UPLOAD_PAGE_URL}#t=<token>&id=<upload_id>&p=<purpose>` as a no-widget fallback; otherwise it suggests `audio_url` |
| `MCP_WIDGET_DOMAIN` | `https://mcp.voicelab.uz` | ChatGPT `openai/widgetDomain` for ui:// resources |
| `MCP_ENABLE_SPIKE` / `SPIKE_ECHO_URL` | _(off)_ | Staging only: `1` + an HTTPS echo URL exposes the Phase 0 spike tool/resource. See [docs/MCP_APPS_SPIKE.md](./docs/MCP_APPS_SPIKE.md) |

#### Token exchange (replaces the `voicelab_api_key` claim)

When configured, the server no longer reads an API key from the access token. For each OAuth request it exchanges the
user's MCP access token at the VoiceLab token endpoint (RFC 8693, `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`,
`subject_token_type=…:access_token`, `resource=<API origin>`) as the confidential client `TOKEN_EXCHANGE_CLIENT_ID`
using `client_secret_basic`, and calls the API with the returned short-lived credential.

| Variable | Default | Purpose |
|----------|---------|---------|
| `TOKEN_EXCHANGE_CLIENT_ID` | _(empty)_ | Confidential client id registered on the VoiceLab authorization server |
| `TOKEN_EXCHANGE_CLIENT_SECRET_FILE` | _(empty)_ | Path to a file holding the client secret. Alternatively use the systemd credential `token-exchange-client-secret` (`LoadCredential=token-exchange-client-secret:/path`), read from `$CREDENTIALS_DIRECTORY`. The secret is never read from a plain environment variable and never logged |
| `TOKEN_EXCHANGE_ENDPOINT` | `${OAUTH_ISSUER}/oauth/token` | Token endpoint (HTTPS; plain HTTP only on loopback) |
| `TOKEN_EXCHANGE_RESOURCE` | origin of `VOICELAB_BASE_URL` | `resource` requested for the downstream credential |
| `TOKEN_EXCHANGE_CACHE_MAX` / `TOKEN_EXCHANGE_TIMEOUT_MS` | `10000` / `10000` | LRU size of the credential cache; exchange request timeout |

- Exchange is on only when both the client id and the secret are present; exactly one of them fails startup.
  Without it, the server keeps using the legacy `voicelab_api_key` claim.
- Credentials are cached per (`sub`, grant, scopes) until one minute before `expires_in`; concurrent requests share one
  exchange. The grant is the token's `grant_id` claim, or a hash of the token when the issuer sets none.
- `invalid_grant` / HTTP 401 from the exchange means the user's grant was revoked: the client gets HTTP 401 with
  `WWW-Authenticate: Bearer …, error="invalid_token"` and reconnects. Other failures (including `invalid_client`) return 503.

Example systemd drop-in (placeholder values):

```ini
[Service]
Environment="TOKEN_EXCHANGE_CLIENT_ID=<client-id>"
LoadCredential=token-exchange-client-secret:/etc/voicelab-mcp/token-exchange-client-secret
```

#### Dual Authentication Mode

The server supports **both OAuth 2.1 and legacy Bearer tokens** simultaneously:

- **OAuth (VoiceLab AS)**: Required for OpenAI ChatGPT/Codex Plugins. Enable by setting `OAUTH_ISSUER`.
  - Per-user billing: JWTs contain user's API key in `voicelab_api_key` claim
  - MCP extracts this key and charges the correct user's VoiceLab account
- **Legacy Token**: Works for Cursor, Claude Desktop, Grok, and other MCP clients. Enable by setting `MCP_AUTH_TOKEN`.
- **Coexistence**: Both can be active — OpenAI clients use OAuth, others use the legacy token.
- **Fallback Key**: `VOICELAB_API_KEY` used when legacy token auth succeeds or JWT missing per-user key.

**Why Per-User Keys?** OpenAI ChatGPT users share one MCP endpoint. Without per-user keys, all users would charge a single shared VoiceLab account. OAuth JWTs carry each user's API key, ensuring correct billing attribution.

See [docs/OAUTH_INTEGRATION.md](./docs/OAUTH_INTEGRATION.md) for OAuth setup and [BACKEND_OAUTH_SPEC.md](./BACKEND_OAUTH_SPEC.md) for backend implementation requirements.

#### MCP Bearer auth (clients)

When `MCP_AUTH_TOKEN` is set on the server, every `/mcp` request must include:

```http
Authorization: Bearer <MCP_AUTH_TOKEN>
Accept: application/json, text/event-stream
Content-Type: application/json
```

Example initialize:

```bash
curl -sS https://mcp.voicelab.uz/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

Public discovery (no auth): `GET /health`, `GET /v1`, `GET /.well-known/mcp.json`.

### Available Tools

#### LLM

- `list_models` — List available LLM models with pricing
- `chat_completions` — Create chat completion (auto-generates idempotency key)
- `get_llm_request` — Get request status and token usage

#### Text-to-Speech

- `list_tts_languages` — List supported languages and models
- `list_voices` — List available voices (filter by language)
- `text_to_speech` — Generate speech; shown to the user in an inline audio player (`ui://voicelab/audio`) in clients that render MCP Apps / ChatGPT widgets. The model gets metadata only; pass `include_audio_base64: true` for the raw base64 WAV
- `list_tts_generations` — List generation history
- `get_tts_generation` — Get generation details with audio URL
- `delete_tts_generation` — Delete a generation (destructive)

#### Speech-to-Text

- `speech_to_text` — Transcribe audio from exactly one of `audio_url` or `audio_base64` (≤ ~7 MB), or `upload_id` when upload sessions are enabled; returns job ID
- `get_transcription` — Get transcription status and results (poll until complete)
- `list_transcriptions` — List transcription history
- `update_transcription` — Update transcription title
- `edit_transcription_document` — Atomically replace transcript document (segments, speakers, revision-based)
- `delete_transcription` — Delete transcription (destructive)
- `export_transcription` — Export as TXT, JSON, SRT, or VTT (returns base64)

#### Voice Isolation

- `isolate_voice` — Remove background noise (returns job ID for polling)
- `isolate_voice_batch` — Submit 1-4 files for atomic batch processing
- `get_isolation` — Get job status and audio URLs (poll until complete)
- `list_isolations` — List isolation history
- `create_isolation_export` — Request export in specific format
- `get_isolation_export` — Get export status and download URL
- `hide_isolation` — Hide job from history (does not delete audio)

#### Realtime

- `create_realtime_ticket` — Create WebSocket ticket for streaming TTS or STT

#### Meeting AI

- `list_meeting_capabilities` — List supported recording languages and feature flags
- `create_meeting` — Submit a recording from exactly one of `audio_url` or `audio_base64` (≤ ~7 MB), or `upload_id` when upload sessions are enabled; returns 202, poll `get_meeting`
- `list_meetings` — List meetings or refresh selected IDs
- `get_meeting` — Poll status and read transcript, summary, decisions, and action items
- `rename_meeting` — Change a meeting title
- `delete_meeting` — Delete a meeting and its results (destructive)
- `regenerate_meeting_notes` — Retry notes after a notes failure (`transcribed` only)
- `get_meeting_translations` — Attempt translations (docs: not available with API keys)

#### Audio upload (MCP Apps) and ChatGPT files

Always on:

- `create_meeting_from_file` — ChatGPT only (`openai/fileParams`): create a meeting from a file attached in ChatGPT
- `transcribe_file` — ChatGPT only (`openai/fileParams`): transcribe a file attached in ChatGPT

Only with `MCP_ENABLE_UPLOAD_SESSIONS=1` (backend upload sessions required):

- `upload_audio` — Open the VoiceLab upload widget (`ui://voicelab/upload`) so the user can send a local file (up to 500 MB) directly to VoiceLab; processing starts automatically. Text fallback for clients without MCP Apps
- `create_upload_session` — App-only (`_meta.ui.visibility: ["app"]`): fresh single-use upload session for the widget
- `get_upload` — Upload session status (`pending` / `ready` / `consumed` / `failed` / `expired`)

The server always advertises `capabilities.resources`; with upload sessions enabled it serves `ui://voicelab/upload` as `text/html;profile=mcp-app` (MCP Apps spec 2026-01-26). Hosts without MCP Apps ignore the UI metadata.

### Example Agent Prompts

**Generate speech:**
```
Use VoiceLab to generate Uzbek speech for: "Salom, dunyo!"
```

**Transcribe audio:**
```
Transcribe this meeting recording with speaker labels.
[Attach audio file]
```

**Clean audio:**
```
Remove background noise from this call recording using VoiceLab voice isolation.
[Attach audio file]
```

**Meeting notes:**
```
Upload this recording to VoiceLab Meeting AI, poll until it is ready, and give me the summary, decisions, and action items.
[Attach audio file]
```

## API Reference

Full API documentation: [https://docs.voicelab.uz](https://docs.voicelab.uz)

### Idempotency

STT, TTS, Voice Isolator, and Meeting AI upload tools auto-generate UUIDs for idempotency when not provided. Retries with the same key and body return the original result without reprocessing or charging again.

### Binary Audio Handling

- **Input** (`create_meeting`, `speech_to_text`): exactly one of `audio_url` (public HTTPS URL, ≤ 4096 chars) or `audio_base64`, plus `upload_id` (from `upload_audio`) when `MCP_ENABLE_UPLOAD_SESSIONS=1`. The MCP request body is capped at 10 MiB, so base64 audio must stay under ~7 MB. Voice isolation tools accept `audio_base64` only
- **Output**: Audio returned as `audio_base64` (WAV/export format) or via signed URLs in job responses

### Polling

STT transcriptions, Voice Isolator jobs, and Meeting AI uploads are asynchronous:
1. Call `speech_to_text`, `isolate_voice`, or `create_meeting` to submit
2. Poll `get_transcription` or `get_isolation` until `status: "completed"`; poll `get_meeting` until status is `ready`, `transcribed`, or `failed` (not `queued` or `running`)
3. Access results from the completed response

Respect `Retry-After` headers when present. Meeting AI has no completion webhooks.

## Development

### Build

```bash
npm run build
```

### Test

```bash
npm test
```

### Project Structure

```
src/
├── index.ts          # MCP server and tool registration
├── client.ts         # HTTP client and error handling
├── llm.ts            # LLM module
├── tts.ts            # Text-to-Speech module
├── stt.ts            # Speech-to-Text module
├── voices.ts         # Voices module
├── isolator.ts       # Voice Isolator module
├── realtime.ts       # Realtime ticket module
└── meetings.ts       # Meeting AI module
```

## Deployment

### VPS (production)

`mcp.voicelab.uz` runs `node dist/index.js --http` behind nginx (see [`packaging/nginx`](./packaging/nginx) and
[`docs/OAUTH_INTEGRATION.md`](./docs/OAUTH_INTEGRATION.md)). HTTP mode requires `OAUTH_ISSUER` or `MCP_AUTH_TOKEN`.
The former Cloudflare Worker entry point was removed.

### Docker (Optional)

Create a `Dockerfile`:

```dockerfile
FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY dist ./dist
ENV VOICELAB_API_KEY=""
CMD ["node", "dist/index.js"]
```

Build and run:

```bash
docker build -t voicelab-mcp .
docker run -e VOICELAB_API_KEY=vlk_your_key voicelab-mcp
```

### Hosting for Remote MCP

The server supports both **stdio** (local Cursor) and **HTTP** (remote agents) transports:

**Stdio** (default): For local Cursor usage
```bash
npm start
```

**HTTP**: For remote access (behind nginx)
```bash
npm run start:http
# Endpoint: https://mcp.voicelab.uz/mcp
```

Use the HTTP deployment for ChatGPT, Grok, Muse, and other agents that require remote MCP endpoints.

## Security

- **Never expose your API key** in client code, URLs, or version control
- Store keys in environment variables or a secret manager
- Use restricted API keys with minimum required permissions
- Set `allowed_ips` and `expires_at` when creating keys
- Signed audio URLs expire after ~10 minutes; refresh as needed
- Realtime tickets expire after ~2 minutes; mint fresh tickets per connection

## Troubleshooting

### "VOICELAB_API_KEY environment variable is required"

Set the environment variable before starting:
```bash
export VOICELAB_API_KEY='vlk_...'
npm start
```

### "401 invalid_api_key"

- Check that your key is correct and not expired
- Verify the key is enabled in the VoiceLab dashboard
- Ensure the key has required permissions (`llm:access`, `tts:write`, `stt:write`, etc.)

### "402 insufficient_credits"

Add credits to your VoiceLab account at [voicelab.uz](https://voicelab.uz).

### "409 idempotency_key_reused"

You're retrying with a different request body but the same idempotency key. Either:
- Use a new key for the new request
- Reuse the original body to retrieve the cached result

## Contributing

Contributions are welcome! Please:

1. Fork the repository
2. Create a feature branch
3. Add tests for new functionality
4. Ensure `npm test` and `npm run build` pass
5. Submit a pull request

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Links

- [VoiceLab Website](https://voicelab.uz)
- [API Documentation](https://docs.voicelab.uz)
- [Model Context Protocol](https://modelcontextprotocol.io)
- [Support](mailto:support@voicelab.uz)

## What's Not Included

Per the VoiceLab developer API contract, this MCP server does **not** expose:

- Account JWT analytics and API-key management UI routes
- Meeting AI dashboard-only surfaces (audio download, transcript/notes editing, speaker renaming, webhooks). Translations are documented as unavailable with API keys; `get_meeting_translations` still attempts `GET /v1/meetings/{id}/translations` and may fail.
- Voice-agent dashboard data
- Browser realtime streams (use `create_realtime_ticket` for WebSocket setup)

Developer Meeting AI uses `/v1/meetings` with an API key (`meetings` Access). Dashboard routes at `/api/v1/meetings` require a user JWT and are not used here.

## AI pull request review

Changed files receive stack-specific security, readability, scalability, test and
applicable UX feedback through AI&. See [setup, review labels and limits](docs/ai-pr-review.md).
