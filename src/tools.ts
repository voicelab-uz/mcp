import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { Ajv } from 'ajv';
import _addFormats from 'ajv-formats';
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { LLMModule } from './llm.js';
import { TTSModule } from './tts.js';
import { STTModule } from './stt.js';
import { VoicesModule } from './voices.js';
import { VoiceIsolatorModule } from './isolator.js';
import { RealtimeModule } from './realtime.js';
import { MeetingsModule, meetingTools } from './meetings.js';
import { type InsightsModule, insightsTools } from './insights.js';
import { UploadsModule, UPLOAD_ID_PATTERN, isUploadPurpose, type UploadSessionResponse, type UploadPurpose } from './uploads.js';
import { type AudioSource } from './audio-source.js';
import { type AppsConfig, DEFAULT_API_ORIGIN, DEFAULT_WIDGET_DOMAIN } from './apps-config.js';
import { uploadTools, fileParamTools, spikeTools } from './ingestion-tools.js';
import { generateUUID, base64Encode, base64Decode, uuidV5, wavInfo } from './utils.js';
import { AUDIO_RESOURCE_URI } from './resources.js';
import { type VerifiedOAuthUser, hasRequiredScope, REQUIRED_SCOPE } from './oauth.js';
import { VoiceLabError, runWithAbortSignal } from './client.js';

export interface Modules {
  llm: LLMModule;
  tts: TTSModule;
  stt: STTModule;
  voices: VoicesModule;
  isolator: VoiceIsolatorModule;
  realtime: RealtimeModule;
  meetings: MeetingsModule;
  insights?: InsightsModule;
  /** Optional; upload tools error without it. */
  uploads?: UploadsModule;
}

export interface ToolsOptions {
  apps: AppsConfig;
  insights?: boolean;
}

const DEFAULT_TOOLS_OPTIONS: ToolsOptions = {
  apps: { apiOrigin: DEFAULT_API_ORIGIN, widgetDomain: DEFAULT_WIDGET_DOMAIN, uploadSessions: false },
};

const DEFAULT_OAUTH_RESOURCE = 'https://mcp.voicelab.uz';

function oauthResourceMetadataUrl(): string {
  const configured = process.env.OAUTH_AUDIENCE || DEFAULT_OAUTH_RESOURCE;
  try {
    const audience = new URL(configured);
    if (audience.protocol !== 'https:' || audience.username || audience.password) {
      throw new Error('OAuth audience must be an HTTPS URL without credentials');
    }
    return new URL('/.well-known/oauth-protected-resource', audience).toString();
  } catch {
    return `${DEFAULT_OAUTH_RESOURCE}/.well-known/oauth-protected-resource`;
  }
}

/**
 * Convert thrown tool errors into MCP results. Upstream authentication failures
 * receive a sanitized challenge so ChatGPT/Codex can relink the connection.
 * Other upstream and local errors retain the existing response shape.
 */
export function serializeToolError(error: unknown, isInsights = false) {
  const upstream = error instanceof VoiceLabError ? error : undefined;
  const isAuthenticationFailure = upstream !== undefined && (
    upstream.statusCode === 401 ||
    upstream.code === 'invalid_api_key' ||
    upstream.code === 'unauthenticated'
  );

  if (isAuthenticationFailure) {
    if (isInsights) {
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            error: 'The Insights API key is invalid or expired. Update the Insights key in your client configuration.',
            code: 'invalid_insights_api_key',
            statusCode: 401,
          }),
        }],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              error: 'Authentication required',
              code: 'unauthenticated',
              statusCode: 401,
              message: 'The VoiceLab connection is stale or expired. Reconnect VoiceLab and try again.',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
      _meta: {
        'mcp/www_authenticate': [
          `Bearer resource_metadata="${oauthResourceMetadataUrl()}", error="invalid_token", error_description="VoiceLab credentials are stale or expired"`,
        ],
      },
    };
  }

  const name = (error as { name?: string } | undefined)?.name;
  const serialized: { message?: string; code?: string; statusCode?: number } =
    name === 'TimeoutError'
      ? { message: 'The VoiceLab API did not respond in time. Try again later.', code: 'upstream_timeout', statusCode: 504 }
      : name === 'AbortError'
        ? { message: 'The request was cancelled.', code: 'request_cancelled', statusCode: 499 }
        : (error as { message?: string; code?: string; statusCode?: number });
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(
          {
            error: serialized?.message,
            code: serialized?.code,
            statusCode: serialized?.statusCode,
          },
          null,
          2
        ),
      },
    ],
    isError: true,
  };
}

/** Thrown for invalid tool arguments; serialized like VoiceLab API errors. */
export class ToolInputError extends Error {
  statusCode = 400;
  constructor(message: string, public code: string = 'validation_error') {
    super(message);
    this.name = 'ToolInputError';
  }
}

export const MAX_AUDIO_URL_LENGTH = 4096;

/** Validate a public HTTPS audio URL. Error messages never echo the URL. */
export function validateAudioUrl(raw: unknown, field = 'audio_url'): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ToolInputError(`${field} must be a non-empty string`, 'invalid_audio_source');
  }
  const value = raw.trim();
  if (value.length > MAX_AUDIO_URL_LENGTH) {
    throw new ToolInputError(`${field} must be at most ${MAX_AUDIO_URL_LENGTH} characters`, 'invalid_audio_source');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ToolInputError(`${field} must be a valid URL`, 'invalid_audio_source');
  }
  if (url.protocol !== 'https:') {
    throw new ToolInputError(`${field} must use https`, 'invalid_audio_source');
  }
  if (url.username || url.password) {
    throw new ToolInputError(`${field} must not contain credentials`, 'invalid_audio_source');
  }
  return value;
}

const AUDIO_SOURCE_KEYS = ['upload_id', 'audio_url', 'audio_base64'] as const;

/**
 * Resolve exactly one audio source from tool arguments:
 * audio_url (https, <= 4096 chars), audio_base64, or — only when upload sessions
 * are enabled (MCP_ENABLE_UPLOAD_SESSIONS=1) — upload_id (upl_...).
 */
export function resolveAudioSource(
  args: Record<string, unknown>,
  options: { filename?: string; uploadSessions?: boolean } = {}
): AudioSource {
  const provided = AUDIO_SOURCE_KEYS.filter(
    (key) => args[key] !== undefined && args[key] !== null && args[key] !== ''
  );
  if (provided.includes('upload_id') && !options.uploadSessions) {
    throw new ToolInputError(
      'upload_id is not supported on this server yet (upload sessions are disabled); use audio_url or audio_base64',
      'invalid_audio_source'
    );
  }
  const allowed = options.uploadSessions ? 'upload_id, audio_url, or audio_base64' : 'audio_url or audio_base64';
  if (provided.length !== 1) {
    throw new ToolInputError(
      provided.length === 0
        ? `Provide one audio source: ${allowed}`
        : `Provide exactly one audio source; got ${provided.join(', ')}`,
      'invalid_audio_source'
    );
  }
  const key = provided[0];
  const value = args[key];
  switch (key) {
    case 'upload_id': {
      if (typeof value !== 'string' || !UPLOAD_ID_PATTERN.test(value)) {
        throw new ToolInputError('upload_id must match upl_[A-Za-z0-9]{20,40}', 'invalid_audio_source');
      }
      return { kind: 'upload', id: value };
    }
    case 'audio_url':
      return { kind: 'url', url: validateAudioUrl(value) };
    case 'audio_base64': {
      if (typeof value !== 'string') {
        throw new ToolInputError('audio_base64 must be a string', 'invalid_audio_source');
      }
      const bytes = base64Decode(value);
      if (bytes.length === 0) {
        throw new ToolInputError('audio_base64 decoded to an empty file', 'invalid_audio_source');
      }
      return { kind: 'file', blob: new Blob([bytes]), filename: options.filename };
    }
  }
}

/** Namespace for deterministic idempotency keys derived from ChatGPT file ids. */
export const FILE_IDEMPOTENCY_NAMESPACE = '6f1c2a8e-4b7d-5e3f-9a10-7c2d4e5f6a7b';

export interface OpenAIFileParam {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

export function parseOpenAIFile(raw: unknown): OpenAIFileParam {
  if (!raw || typeof raw !== 'object') {
    throw new ToolInputError('file must be an object with download_url and file_id');
  }
  const file = raw as Record<string, unknown>;
  const downloadUrl = validateAudioUrl(file.download_url, 'file.download_url');
  if (typeof file.file_id !== 'string' || !file.file_id.trim() || file.file_id.length > 512) {
    throw new ToolInputError('file.file_id must be a non-empty string');
  }
  return {
    download_url: downloadUrl,
    file_id: file.file_id.trim(),
    mime_type: typeof file.mime_type === 'string' ? file.mime_type : undefined,
    file_name: typeof file.file_name === 'string' ? file.file_name : undefined,
  };
}

/** Default meeting title from a filename: strip extension/control chars, single line, <= 160 chars. */
export function titleFromFilename(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const stem = name.replace(/\.[A-Za-z0-9]{1,8}$/, '');
  const clean = stem.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160).trim();
  return clean || undefined;
}

/** Deep-replace any string that contains a secret (e.g. a signed download URL). */
export function redactSecrets<T>(value: T, secrets: string[]): T {
  const needles = secrets.filter((s) => s.length >= 8);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return needles.some((n) => v.includes(n)) ? '[redacted]' : v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return walk(value) as T;
}

function urlSecrets(url: string): string[] {
  try {
    const parsed = new URL(url);
    return [url, `${parsed.origin}${parsed.pathname}`, parsed.search.slice(1)].filter(Boolean);
  } catch {
    return [url];
  }
}

export function buildBrowserUploadUrl(
  pageUrl: string,
  token: string,
  uploadId: string,
  purpose: UploadPurpose
): string {
  const fragment = new URLSearchParams({ t: token, id: uploadId, p: purpose }).toString();
  return `${pageUrl}#${fragment}`;
}

function uploadSessionResult(
  session: UploadSessionResponse,
  purpose: UploadPurpose,
  apps: AppsConfig,
  mode: 'model' | 'app'
) {
  const upload = session?.upload;
  if (!upload?.id || !session.upload_url || !session.upload_token) {
    throw new Error('VoiceLab returned an incomplete upload session');
  }
  const browserUploadUrl = apps.uploadPageUrl
    ? buildBrowserUploadUrl(apps.uploadPageUrl, session.upload_token, upload.id, purpose)
    : undefined;
  const structuredContent: Record<string, unknown> = {
    upload_id: upload.id,
    purpose,
    status: upload.status,
    expires_at: upload.expires_at,
    ...(browserUploadUrl ? { browser_upload_url: browserUploadUrl } : {}),
  };
  const followUp = purpose === 'meeting' ? 'create_meeting' : 'speech_to_text';
  let text: string;
  if (mode === 'app') {
    text = `Upload session ${upload.id} created (expires ${upload.expires_at ?? 'soon'}).`;
  } else {
    text =
      `Upload session ${upload.id} is ready for a ${purpose === 'meeting' ? 'meeting recording' : 'transcription'} ` +
      `(expires ${upload.expires_at ?? 'in about 15 minutes'}). If the VoiceLab upload widget is shown, ` +
      `the user can pick or drop the audio file there; it uploads directly to VoiceLab and starts processing automatically, ` +
      `then the widget reports the resulting id.`;
    if (browserUploadUrl) {
      text +=
        ` If no widget is shown, give the user this link to upload in their browser: ${browserUploadUrl} — ` +
        `after they confirm, call get_upload with upload_id ${upload.id} and, once status is ready, ${followUp} with upload_id.`;
    } else {
      text +=
        ` If no widget is shown, this client cannot upload local files directly: ask the user for a public HTTPS link ` +
        `to the recording and call ${followUp} with audio_url (or audio_base64 for files under ~7 MB).`;
    }
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    _meta: {
      'voicelab/upload': {
        upload_url: session.upload_url,
        upload_token: session.upload_token,
        max_bytes: upload.max_bytes,
        expires_at: upload.expires_at,
      },
    },
  };
}

function requireUploads(modules: Modules): UploadsModule {
  if (!modules.uploads) {
    throw new ToolInputError('Upload sessions are not available on this server', 'not_supported');
  }
  return modules.uploads;
}

function requirePurpose(value: unknown): UploadPurpose {
  if (!isUploadPurpose(value)) {
    throw new ToolInputError('purpose must be "meeting" or "stt"');
  }
  return value;
}

function requireLanguage(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolInputError('language is required (e.g. uz, en, ru)');
  }
  return value.trim();
}

const UPLOAD_SOURCE_TOOLS: Record<string, string> = {
  create_meeting: 'ID of a ready upload (upl_...) from upload_audio with purpose meeting. Single-use. Mutually exclusive with the other audio sources.',
  speech_to_text: 'ID of a ready upload (upl_...) from upload_audio with purpose stt. Single-use. Mutually exclusive with the other audio sources.',
};

/** Add the upload_id source (schema + description) to create_meeting / speech_to_text. */
function withUploadIdSource(tool: Tool): Tool {
  const uploadIdDescription = UPLOAD_SOURCE_TOOLS[tool.name];
  if (!uploadIdDescription) return tool;
  return {
    ...tool,
    description: (tool.description ?? '')
      .replace('; preferred for large files)', ')')
      .replace(
        'Provide exactly one audio source: ',
        'Provide exactly one audio source: upload_id (preferred for large local files: a ready upload from upload_audio), '
      ),
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        upload_id: { type: 'string', description: uploadIdDescription },
        ...(tool.inputSchema.properties ?? {}),
      },
    },
  };
}

/**
 * Full tool list for the given configuration. Upload-session tools and the upload_id
 * source only with MCP_ENABLE_UPLOAD_SESSIONS=1; spike tools only with MCP_ENABLE_SPIKE=1.
 */
export function listTools(options: ToolsOptions = DEFAULT_TOOLS_OPTIONS): Tool[] {
  const uploads = options.apps.uploadSessions;
  return [
    ...(uploads ? tools.map(withUploadIdSource) : tools),
    ...(uploads ? uploadTools : []),
    ...fileParamTools,
    ...(options.insights ? insightsTools : []),
    ...(options.apps.spike ? spikeTools : []),
  ];
}

const oauthSecurityScheme = {
  type: 'oauth2' as const,
  scopes: ['openid', 'email', 'profile', 'mcp:tools'],
};

const tools: Tool[] = [
  {
    name: 'get_profile',
    description: 'Get authenticated user profile information (OpenAI profile tool)',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_models',
    description: 'List available LLM models with pricing and limits',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'chat_completions',
    description: 'Create an LLM chat completion with optional reasoning controls (thinking, reasoning.enabled/effort, or reasoning_effort). Returns completion ID and text. Generates unique idempotency key if not provided. Model support varies.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model ID from list_models' },
        messages: {
          type: 'array',
          description: 'Conversation messages (1-101)',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
              content: { type: 'string' },
              tool_call_id: { type: 'string' },
            },
            required: ['role', 'content'],
          },
        },
        max_tokens: { type: 'number', description: 'Maximum output tokens (1-4096, default 1024)' },
        temperature: { type: 'number', description: 'Sampling temperature (0-2, model-dependent)' },
        thinking: { type: 'boolean', description: 'Simple reasoning toggle (do not combine with reasoning or reasoning_effort)' },
        reasoning_effort: { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'Reasoning effort level (model-dependent)' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key (auto-generated if omitted)' },
      },
      required: ['model', 'messages'],
    },
  },
  {
    name: 'get_llm_request',
    description: 'Get LLM request status, token usage, and credit details',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'LLM request ID from chat_completions' },
      },
      required: ['request_id'],
    },
  },
  {
    name: 'list_tts_languages',
    description: 'List supported TTS languages and model capabilities',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'list_voices',
    description: 'List available voices, optionally filtered by language',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        language: { type: 'string', description: 'Optional language code filter (e.g., "en", "uz", "ru")' },
      },
    },
  },
  {
    name: 'text_to_speech',
    description: 'Generate speech from text. The audio is shown to the user in an inline VoiceLab audio player (clients that render MCP Apps / ChatGPT widgets); the result you receive contains metadata only (duration, sample rate, idempotency key), not the audio bytes. Set include_audio_base64 to true only for programmatic clients that need the raw WAV as base64 (large). Generates unique idempotency key if not provided.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to synthesize (1-5000 characters)' },
        language: { type: 'string', description: 'Language code (e.g., "en", "uz", "ru")' },
        voice_id: { type: 'string', description: 'Voice ID from list_voices' },
        speed: { type: 'number', description: 'Speech speed (0.5-2.0, default 1)' },
        idempotency_key: { type: 'string', description: 'Optional idempotency key (auto-generated if omitted)' },
        include_audio_base64: { type: 'boolean', description: 'Also return the WAV as base64 in the text result (default false). Not needed to play the audio for the user.' },
      },
      required: ['text', 'language', 'voice_id'],
    },
    _meta: {
      ui: { resourceUri: AUDIO_RESOURCE_URI, visibility: ['model', 'app'] },
      'openai/outputTemplate': AUDIO_RESOURCE_URI,
      'openai/widgetAccessible': true,
      'openai/toolInvocation/invoking': 'Generating audio…',
      'openai/toolInvocation/invoked': 'Audio ready',
    },
  },
  {
    name: 'list_tts_generations',
    description: 'List TTS generation history',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Results per page (1-100, default 30)' },
        cursor: { type: 'string', description: 'Pagination cursor from previous response' },
      },
    },
  },
  {
    name: 'get_tts_generation',
    description: 'Get TTS generation details with audio URL',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        generation_id: { type: 'string', description: 'Generation ID' },
      },
      required: ['generation_id'],
    },
  },
  {
    name: 'delete_tts_generation',
    description: 'Delete a TTS generation and its audio (destructive)',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        generation_id: { type: 'string', description: 'Generation ID to delete' },
      },
      required: ['generation_id'],
    },
  },
  {
    name: 'speech_to_text',
    description: 'Transcribe audio asynchronously. Provide exactly one audio source: audio_url (public HTTPS URL the API downloads; preferred for large files) or audio_base64 (small files only: the MCP request body is capped at 10 MiB, so base64 audio must be under ~7 MB). Returns 202 Accepted with job ID for polling (even for short clips). Poll get_transcription until status is completed. Generates unique idempotency key if not provided.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        audio_url: { type: 'string', description: 'Public HTTPS URL of the audio (max 4096 chars). Mutually exclusive with the other audio sources.' },
        audio_base64: { type: 'string', description: 'Base64-encoded audio file (MP3, WAV, M4A, OGG, WebM, FLAC). Keep under ~7 MB (10 MiB MCP request cap). Mutually exclusive with the other audio sources.' },
        language: { type: 'string', description: 'Language code (uz, en, ru)' },
        include_speakers: { type: 'boolean', description: 'Enable speaker diarization (default false)' },
        idempotency_key: { type: 'string', description: 'Optional UUID idempotency key (auto-generated if omitted)' },
      },
      required: ['language'],
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
      'openai/widgetAccessible': true,
    },
  },
  {
    name: 'get_transcription',
    description: 'Get transcription status and results. Poll this after speech_to_text until status is completed.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        transcription_id: { type: 'string', description: 'Transcription ID from speech_to_text' },
      },
      required: ['transcription_id'],
    },
  },
  {
    name: 'list_transcriptions',
    description: 'List STT transcription history',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Results per page (1-100, default 10)' },
        cursor: { type: 'string', description: 'Pagination cursor' },
      },
    },
  },
  {
    name: 'update_transcription',
    description: 'Update transcription title',
    annotations: {
      destructiveHint: true,
      readOnlyHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        transcription_id: { type: 'string', description: 'Transcription ID' },
        title: { type: 'string', description: 'New title' },
      },
      required: ['transcription_id', 'title'],
    },
  },
  {
    name: 'edit_transcription_document',
    description: 'Atomically replace the complete transcription document (segments, speakers, title). Requires current revision from GET response to prevent conflicts. Returns 409 stt_edit_conflict on stale revision.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        transcription_id: { type: 'string', description: 'Transcription ID' },
        revision: { type: 'number', description: 'Current revision number from GET response (required for conflict detection)' },
        title: { type: 'string', description: 'Document title' },
        segments: {
          type: 'array',
          description: 'Ordered transcript segments with timing',
          items: {
            type: 'object',
            properties: {
              ordinal: { type: 'number', description: 'Segment order (1-indexed)' },
              start_ms: { type: 'number', description: 'Start time in milliseconds' },
              end_ms: { type: 'number', description: 'End time in milliseconds' },
              text: { type: 'string', description: 'Segment text' },
              speaker: { type: 'string', description: 'Optional speaker ID (e.g., speaker_1)' },
            },
            required: ['ordinal', 'start_ms', 'end_ms', 'text'],
          },
        },
        speakers: {
          type: 'array',
          description: 'Speaker metadata for diarization',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Speaker ID (e.g., speaker_1)' },
              display_name: { type: 'string', description: 'Speaker display name' },
            },
            required: ['id', 'display_name'],
          },
        },
      },
      required: ['transcription_id', 'revision'],
    },
  },
  {
    name: 'delete_transcription',
    description: 'Delete a transcription and its audio (destructive)',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        transcription_id: { type: 'string', description: 'Transcription ID to delete' },
      },
      required: ['transcription_id'],
    },
  },
  {
    name: 'export_transcription',
    description: 'Export transcription as TXT, JSON, SRT, or VTT. Returns content as base64-encoded data.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        transcription_id: { type: 'string', description: 'Transcription ID' },
        format: { type: 'string', enum: ['txt', 'json', 'srt', 'vtt'], description: 'Export format' },
      },
      required: ['transcription_id', 'format'],
    },
  },
  {
    name: 'isolate_voice',
    description: 'Remove background noise from audio with optional speech restoration. Returns job ID for polling. Generates unique idempotency key if not provided.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        audio_base64: { type: 'string', description: 'Base64-encoded audio file (max 300 MiB)' },
        title: { type: 'string', description: 'Optional job title' },
        speech_restoration: { type: 'boolean', description: 'Enable Sidon speech restoration (default false)' },
        restoration_model: { type: 'string', description: 'Restoration model (sidon)' },
        idempotency_key: { type: 'string', description: 'Optional UUID idempotency key (auto-generated if omitted)' },
      },
      required: ['audio_base64'],
    },
  },
  {
    name: 'isolate_voice_batch',
    description: 'Submit 1-4 audio files for batch noise removal with atomic validation and credit reservation. Processing options apply to all files. Returns batch ID and individual job IDs. Generates unique idempotency key if not provided.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'Array of 1-4 audio files as base64-encoded data with filenames',
          items: {
            type: 'object',
            properties: {
              audio_base64: { type: 'string', description: 'Base64-encoded audio file' },
              filename: { type: 'string', description: 'Original filename (used as job title)' },
            },
            required: ['audio_base64', 'filename'],
          },
          minItems: 1,
          maxItems: 4,
        },
        speech_restoration: { type: 'boolean', description: 'Enable Sidon speech restoration for all files (default false)' },
        restoration_model: { type: 'string', description: 'Restoration model (sidon)' },
        idempotency_key: { type: 'string', description: 'Optional UUID idempotency key (auto-generated if omitted)' },
      },
      required: ['files'],
    },
  },
  {
    name: 'get_isolation',
    description: 'Get voice isolation job status, processing stage, and audio URLs. Poll until BOTH status=completed AND audio_status=completed for the default MP3. Job can complete while MP3 preparation is still running. Signed URLs expire after ~10 minutes.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        isolation_id: { type: 'string', description: 'Isolation job ID' },
      },
      required: ['isolation_id'],
    },
  },
  {
    name: 'list_isolations',
    description: 'List voice isolation history',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Results per page (1-50, default 20)' },
        cursor: { type: 'string', description: 'Pagination cursor' },
      },
    },
  },
  {
    name: 'create_isolation_export',
    description: 'Create an export of isolated audio in specified format',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        isolation_id: { type: 'string', description: 'Isolation job ID' },
        format: { type: 'string', enum: ['mp3', 'wav', 'flac', 'ogg', 'original'], description: 'Export format' },
      },
      required: ['isolation_id', 'format'],
    },
  },
  {
    name: 'get_isolation_export',
    description: 'Get export status and download URL',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        isolation_id: { type: 'string', description: 'Isolation job ID' },
        format: { type: 'string', description: 'Export format' },
      },
      required: ['isolation_id', 'format'],
    },
  },
  {
    name: 'hide_isolation',
    description: 'Hide isolation job from history (does not delete audio)',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        isolation_id: { type: 'string', description: 'Isolation job ID to hide' },
      },
      required: ['isolation_id'],
    },
  },
  {
    name: 'create_realtime_ticket',
    description: 'Create a short-lived WebSocket ticket for realtime TTS or STT. Tickets expire after ~2 minutes. For browser clients only; server clients can use xvl-api-key header directly on WebSocket handshake.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', enum: ['tts', 'stt'], description: 'Service type (stt or tts)' },
      },
      required: ['service'],
    },
  },
  ...meetingTools,
];

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Longest text block returned to the model; longer text is cut with a hint. */
export function maxToolTextChars(): number {
  return positiveEnv('MCP_MAX_TOOL_TEXT_CHARS', 1_000_000);
}

/** Largest audio or export file returned inline as base64. */
export function maxInlineBytes(): number {
  return positiveEnv('MCP_MAX_INLINE_BYTES', 16 * 1024 * 1024);
}

/** Tools that return base64 files and enforce maxInlineBytes themselves. */
const INLINE_FILE_TOOLS = new Set(['text_to_speech', 'export_transcription']);

const TRANSCRIPT_TOOLS = new Set([
  'get_transcription',
  'speech_to_text',
  'transcribe_file',
  'update_transcription',
  'edit_transcription_document',
]);

function truncationHint(name: string): string {
  if (name.startsWith('list_')) return 'Request fewer items with limit and continue with cursor.';
  if (TRANSCRIPT_TOOLS.has(name)) {
    return 'Use export_transcription with format "txt" for the plain transcript, or open it in the VoiceLab app.';
  }
  return 'Open the full record in the VoiceLab app.';
}

type JsonPath = Array<string | number>;

/** The longest array or string in a JSON value (by serialized length), with its path. */
function largestNode(value: unknown, path: JsonPath = []): { path: JsonPath; size: number } | undefined {
  let best: { path: JsonPath; size: number } | undefined;
  if (typeof value === 'string' || Array.isArray(value)) {
    best = { path, size: JSON.stringify(value).length };
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const found = largestNode(child, [...path, Array.isArray(value) ? Number(key) : key]);
      if (found && (!best || found.size > best.size)) best = found;
    }
  }
  return best;
}

function getAt(root: any, path: JsonPath): any {
  return path.reduce((node, key) => node[key], root);
}

function setAt(root: any, path: JsonPath, value: unknown): void {
  getAt(root, path.slice(0, -1))[path[path.length - 1]] = value;
}

/**
 * Shrink a JSON value to fit maxChars while keeping it valid JSON: the largest arrays
 * keep their first items, the largest strings their first characters. Returns the
 * truncated fields, or undefined when it cannot fit.
 */
function shrinkJson(root: Record<string, unknown>, maxChars: number) {
  const truncated: Array<{ path: string; kept: number; total: number }> = [];
  const size = () => JSON.stringify(root, null, 2).length;
  for (let round = 0; round < 50 && size() > maxChars; round++) {
    const node = largestNode(root);
    if (!node || node.path.length === 0 || node.size <= 2) return undefined;
    const full = getAt(root, node.path) as string | unknown[];
    let low = 0;
    let high = full.length - 1;
    // Largest prefix length that fits (0 when none does; the next round shrinks another node).
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      setAt(root, node.path, full.slice(0, mid));
      if (size() <= maxChars) low = mid;
      else high = mid - 1;
    }
    setAt(root, node.path, full.slice(0, low));
    truncated.push({ path: node.path.join('.'), kept: low, total: full.length });
  }
  return size() <= maxChars ? truncated : undefined;
}

/**
 * Cap each text block so one large meeting or transcript cannot flood the client.
 * JSON stays valid JSON: arrays and strings are shortened and the object gains
 * truncated: true plus a pagination hint. Other text is cut with a trailing note.
 */
export function limitToolOutput<T extends { content?: unknown }>(name: string, result: T): T {
  if (INLINE_FILE_TOOLS.has(name) || !Array.isArray(result.content)) return result;
  const max = maxToolTextChars();
  const hint = truncationHint(name);
  let changed = false;
  const content = result.content.map((item: any) => {
    if (item?.type !== 'text' || typeof item.text !== 'string' || item.text.length <= max) return item;
    changed = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object') {
      const root: Record<string, unknown> = Array.isArray(parsed) ? { data: parsed } : { ...(parsed as object) };
      const marker = { truncated: true, truncation_hint: hint, truncated_fields: [] as unknown[] };
      // Reserve room for the marker fields, then check the final size.
      const fields = shrinkJson(root, max - JSON.stringify(marker, null, 2).length - 512);
      const text = fields && JSON.stringify({ ...root, ...marker, truncated_fields: fields }, null, 2);
      if (text && text.length <= max) return { ...item, text };
    }
    return {
      ...item,
      text: item.text.slice(0, max) + `\n\n[Truncated: showing the first ${max} of ${item.text.length} characters. ${hint}]`,
    };
  });
  return changed ? { ...result, content } : result;
}

// The SDK's default Ajv settings plus coerceTypes, so "10" / "true" from models still work.
const coercingAjv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true, coerceTypes: true });
(_addFormats as unknown as (ajv: Ajv) => Ajv)(coercingAjv);
const schemaValidator = new AjvJsonSchemaValidator(coercingAjv);
const argumentValidators = new Map<string, JsonSchemaValidator<unknown>>();

/**
 * Validate tool arguments against the tool's inputSchema (errors go back to the model).
 * Returns a coerced copy: null-valued keys are dropped (treated as omitted) and
 * numeric/boolean strings become numbers/booleans. The request is not mutated.
 */
export function validateToolArguments(tool: Tool, args: unknown): Record<string, unknown> {
  const key = JSON.stringify(tool.inputSchema);
  let validate = argumentValidators.get(key);
  if (!validate) {
    validate = schemaValidator.getValidator<unknown>(tool.inputSchema as JsonSchemaType);
    argumentValidators.set(key, validate);
  }
  const copy: any = structuredClone(args ?? {});
  if (copy && typeof copy === 'object' && !Array.isArray(copy)) {
    for (const [name, value] of Object.entries(copy)) {
      if (value === null) delete copy[name];
    }
  }
  const result = validate(copy);
  if (!result.valid) {
    throw new ToolInputError(`Invalid arguments for ${tool.name}: ${result.errorMessage}`);
  }
  return copy;
}

export function registerTools(
  server: Server,
  modules: Modules,
  verifiedUser?: VerifiedOAuthUser | 'legacy',
  options: ToolsOptions = DEFAULT_TOOLS_OPTIONS
) {
  const toolList = listTools(options);
  const toolsByName = new Map(toolList.map((tool) => [tool.name, tool]));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: withSecuritySchemes(toolList),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const tool = toolsByName.get(name);
    if (!tool) {
      // Protocol error, not a tool result (MCP spec: unknown tool -> -32602).
      throw unknownToolError(name);
    }
    try {
      const args = validateToolArguments(tool, request.params.arguments);
      // extra.signal aborts on notifications/cancelled or when the HTTP client disconnects.
      const result = await runWithAbortSignal(extra.signal, () =>
        handleToolCall(name, args, modules, verifiedUser, options)
      );
      return limitToolOutput(name, result);
    } catch (error: any) {
      if (error instanceof McpError) throw error;
      return serializeToolError(error, name.startsWith('insights_'));
    }
  });
}

/**
 * Add OAuth security schemes, merging (never replacing) each tool's own _meta.
 */
export function withSecuritySchemes(toolList: Tool[]): Tool[] {
  return toolList.map((tool) => {
    if (tool.name === 'get_profile') {
      // OpenAI profile tool marker
      return { ...tool, _meta: { ...(tool._meta ?? {}), 'openai/profile': true } };
    }
    return { ...tool, securitySchemes: [oauthSecurityScheme] };
  });
}

export async function handleToolCall(
  name: string,
  args: unknown,
  modules: Modules,
  verifiedUser?: VerifiedOAuthUser | 'legacy',
  options: ToolsOptions = DEFAULT_TOOLS_OPTIONS
) {
  const toolArgs = (args || {}) as Record<string, any>;
  const { llm, tts, stt, voices, isolator, realtime, meetings } = modules;

  if (name.startsWith('insights_')) {
    if (!modules.insights) return unknownTool(name);
    const result = await modules.insights.call(name, toolArgs);
    return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
  }

  // Handle get_profile (OpenAI profile tool)
  if (name === 'get_profile') {
    if (!verifiedUser || verifiedUser === 'legacy') {
      // For legacy tokens or no OAuth, we don't have detailed profile data
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'voicelab-user',
              name: 'VoiceLab User',
              note: 'Using legacy authentication (no OAuth profile)',
            }, null, 2),
          },
        ],
        _meta: {
          'openai/profile': true,
        },
      };
    }

    // For OAuth users, return their profile from the JWT
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            id: verifiedUser.sub,
            name: verifiedUser.name,
            email: verifiedUser.email,
          }, null, 2),
        },
      ],
      _meta: {
        'openai/profile': true,
      },
    };
  }

  // All other tools require authentication
  if (!verifiedUser) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'Unauthorized',
            message: 'This tool requires authentication. Please authenticate via OAuth.',
          }, null, 2),
        },
      ],
      isError: true,
      _meta: {
        'mcp/www_authenticate': 'Bearer realm="VoiceLab MCP"',
      },
    };
  }

  // For OAuth users: enforce mcp:tools scope (P1-4 fix)
  if (verifiedUser !== 'legacy' && !hasRequiredScope(verifiedUser, 'mcp:tools')) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: 'Forbidden',
            message: 'This tool requires the mcp:tools scope. Please re-authorize with the required scope.',
          }, null, 2),
        },
      ],
      isError: true,
      _meta: {
        'mcp/www_authenticate': [
          `Bearer error="insufficient_scope", scope="${REQUIRED_SCOPE}", resource_metadata="${oauthResourceMetadataUrl()}"`,
        ],
      },
    };
  }

  switch (name) {
    case 'list_models': {
      const result = await llm.listModels();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'chat_completions': {
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const result = await llm.createChatCompletion(toolArgs as any, idempotencyKey);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              request_id: result.id,
              completion: result.choices[0]?.message?.content,
              usage: result.usage,
              idempotency_key: idempotencyKey,
            }, null, 2),
          },
        ],
      };
    }

    case 'get_llm_request': {
      const result = await llm.getRequest(toolArgs.request_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'list_tts_languages': {
      const result = await tts.listLanguages();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'list_voices': {
      const result = await voices.listVoices(toolArgs.language as string | undefined);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'text_to_speech': {
      // Tool-only arguments never go to the API: the body must stay identical across
      // idempotent replays (the audio player re-calls with the same key).
      const { idempotency_key: _key, include_audio_base64: includeBase64, ...ttsRequest } = toolArgs;
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const audioBuffer = await tts.generateSpeech(ttsRequest as any, idempotencyKey);
      const wav = wavInfo(audioBuffer);
      const sampleRate = wav?.sampleRate ?? 24000;
      const structuredContent: Record<string, unknown> = {
        format: 'wav',
        mime_type: 'audio/wav',
        sample_rate: sampleRate,
        ...(wav ? { duration_ms: wav.durationMs } : {}),
        size_bytes: audioBuffer.byteLength,
        ...(typeof toolArgs.voice_id === 'string' ? { voice_id: toolArgs.voice_id } : {}),
        ...(typeof toolArgs.language === 'string' ? { language: toolArgs.language } : {}),
        idempotency_key: idempotencyKey,
      };
      if (audioBuffer.byteLength > maxInlineBytes()) {
        // Too large to inline; the API keeps it in the TTS history with a signed audio_url.
        const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
        return {
          content: [
            {
              type: 'text' as const,
              text:
                `Audio generated (${mb(audioBuffer.byteLength)} MB WAV) but it is over the ${mb(maxInlineBytes())} MB inline limit, so it is not attached. ` +
                `Get its audio_url with list_tts_generations and get_tts_generation. Idempotency key: ${idempotencyKey}.`,
            },
          ],
          structuredContent: { ...structuredContent, audio_inline: false },
          ...(includeBase64 === true ? { isError: true } : {}),
        };
      }
      const base64Audio = base64Encode(audioBuffer);
      const text =
        includeBase64 === true
          ? JSON.stringify({
              audio_base64: base64Audio,
              format: 'wav',
              sample_rate: sampleRate,
              idempotency_key: idempotencyKey,
            }, null, 2)
          : `Audio generated (${wav ? `${(wav.durationMs / 1000).toFixed(1)} s, ` : ''}WAV, ${sampleRate} Hz). ` +
            'It is shown to the user in the VoiceLab audio player attached to this result, where they can play it. ' +
            'Do not paste audio data or invent a download link. ' +
            `Idempotency key: ${idempotencyKey}.`;
      return {
        content: [{ type: 'text', text }],
        structuredContent,
        // Delivered to the audio player view, not to the model.
        _meta: { 'voicelab/audio': { audio_base64: base64Audio, mime_type: 'audio/wav' } },
      };
    }

    case 'list_tts_generations': {
      const result = await tts.listGenerations(toolArgs.limit as number | undefined, toolArgs.cursor as string | undefined);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'get_tts_generation': {
      const result = await tts.getGeneration(toolArgs.generation_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'delete_tts_generation': {
      await tts.deleteGeneration(toolArgs.generation_id as string);
      return { content: [{ type: 'text', text: 'Generation deleted successfully' }] };
    }

    case 'speech_to_text': {
      const language = requireLanguage(toolArgs.language);
      const source = resolveAudioSource(toolArgs, { uploadSessions: options.apps.uploadSessions });
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const result = await stt.transcribeAudio(
        source,
        language,
        idempotencyKey,
        toolArgs.include_speakers as boolean | undefined
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              idempotency_key: idempotencyKey,
            }, null, 2),
          },
        ],
      };
    }

    case 'get_transcription': {
      const result = await stt.getTranscription(toolArgs.transcription_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'list_transcriptions': {
      const result = await stt.listTranscriptions(toolArgs.limit as number | undefined, toolArgs.cursor as string | undefined);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'update_transcription': {
      const result = await stt.updateTitle(toolArgs.transcription_id as string, toolArgs.title as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'edit_transcription_document': {
      const document = {
        revision: toolArgs.revision as number,
        title: toolArgs.title as string | undefined,
        segments: toolArgs.segments as any[] | undefined,
        speakers: toolArgs.speakers as any[] | undefined,
      };
      const result = await stt.updateDocument(toolArgs.transcription_id as string, document);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'delete_transcription': {
      await stt.deleteTranscription(toolArgs.transcription_id as string);
      return { content: [{ type: 'text', text: 'Transcription deleted successfully' }] };
    }

    case 'export_transcription': {
      const exportBuffer = await stt.exportTranscription(toolArgs.transcription_id as string, toolArgs.format as any);
      if (exportBuffer.byteLength > maxInlineBytes()) {
        throw new ToolInputError('The export is too large to return inline. Download it from the VoiceLab app.', 'export_too_large');
      }
      const base64Export = base64Encode(exportBuffer);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              export_base64: base64Export,
              format: toolArgs.format,
            }, null, 2),
          },
        ],
      };
    }

    case 'isolate_voice': {
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const audioBuffer = base64Decode(toolArgs.audio_base64 as string);
      const audioBlob = new Blob([audioBuffer]);
      const result = await isolator.isolateVoice(
        audioBlob,
        idempotencyKey,
        toolArgs.title as string | undefined,
        toolArgs.speech_restoration as boolean | undefined,
        toolArgs.restoration_model as string | undefined
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              idempotency_key: idempotencyKey,
            }, null, 2),
          },
        ],
      };
    }

    case 'isolate_voice_batch': {
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const filesInput = toolArgs.files as Array<{ audio_base64: string; filename: string }>;
      const files = filesInput.map(file => ({
        blob: new Blob([base64Decode(file.audio_base64)]),
        filename: file.filename,
      }));
      const result = await isolator.isolateVoiceBatch(
        files,
        idempotencyKey,
        toolArgs.speech_restoration as boolean | undefined,
        toolArgs.restoration_model as string | undefined
      );
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              idempotency_key: idempotencyKey,
            }, null, 2),
          },
        ],
      };
    }

    case 'get_isolation': {
      const result = await isolator.getIsolation(toolArgs.isolation_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'list_isolations': {
      const result = await isolator.listIsolations(toolArgs.limit as number | undefined, toolArgs.cursor as string | undefined);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'create_isolation_export': {
      const result = await isolator.createExport(toolArgs.isolation_id as string, toolArgs.format as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'get_isolation_export': {
      const result = await isolator.getExport(toolArgs.isolation_id as string, toolArgs.format as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'hide_isolation': {
      await isolator.hideIsolation(toolArgs.isolation_id as string);
      return { content: [{ type: 'text', text: 'Isolation job hidden successfully' }] };
    }

    case 'create_realtime_ticket': {
      const result = await realtime.createTicket(toolArgs.service as 'tts' | 'stt');
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'list_meeting_capabilities': {
      const result = await meetings.getCapabilities();
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'create_meeting': {
      const filename = (toolArgs.filename as string | undefined) || 'meeting.audio';
      const source = resolveAudioSource(toolArgs, { filename, uploadSessions: options.apps.uploadSessions });
      const idempotencyKey = toolArgs.idempotency_key || generateUUID();
      const result = await meetings.createMeeting(source, idempotencyKey, {
        title: toolArgs.title as string | undefined,
        language: toolArgs.language as string | undefined,
        filename: source.kind === 'file' ? filename : undefined,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...result,
              idempotency_key: idempotencyKey,
            }, null, 2),
          },
        ],
      };
    }

    case 'create_meeting_from_file': {
      const file = parseOpenAIFile(toolArgs.file);
      const idempotencyKey =
        toolArgs.idempotency_key || (await uuidV5(`create_meeting_from_file:${file.file_id}`, FILE_IDEMPOTENCY_NAMESPACE));
      const title = (toolArgs.title as string | undefined) || titleFromFilename(file.file_name);
      const result = await meetings.createMeeting({ kind: 'url', url: file.download_url }, idempotencyKey, {
        title,
        language: toolArgs.language as string | undefined,
      });
      const body = redactSecrets(
        { ...result, idempotency_key: idempotencyKey, source: { file_id: file.file_id, file_name: file.file_name } },
        urlSecrets(file.download_url)
      );
      return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
    }

    case 'transcribe_file': {
      const file = parseOpenAIFile(toolArgs.file);
      const language = requireLanguage(toolArgs.language);
      const idempotencyKey =
        toolArgs.idempotency_key || (await uuidV5(`transcribe_file:${file.file_id}`, FILE_IDEMPOTENCY_NAMESPACE));
      const result = await stt.transcribeAudio(
        { kind: 'url', url: file.download_url },
        language,
        idempotencyKey,
        toolArgs.include_speakers as boolean | undefined
      );
      const body = redactSecrets(
        { ...result, idempotency_key: idempotencyKey, source: { file_id: file.file_id, file_name: file.file_name } },
        urlSecrets(file.download_url)
      );
      return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }] };
    }

    case 'upload_audio': {
      if (!options.apps.uploadSessions) return unknownTool(name);
      const purpose = requirePurpose(toolArgs.purpose);
      const session = await requireUploads(modules).createSession(purpose);
      return uploadSessionResult(session, purpose, options.apps, 'model');
    }

    case 'create_upload_session': {
      if (!options.apps.uploadSessions) return unknownTool(name);
      const purpose = requirePurpose(toolArgs.purpose);
      const filename = typeof toolArgs.filename === 'string' ? toolArgs.filename.slice(0, 255) : undefined;
      const contentType = typeof toolArgs.content_type === 'string' ? toolArgs.content_type.slice(0, 255) : undefined;
      const size = typeof toolArgs.size_bytes === 'number' ? toolArgs.size_bytes : undefined;
      const session = await requireUploads(modules).createSession(purpose, {
        filename,
        content_type: contentType,
        size_bytes: size,
      });
      return uploadSessionResult(session, purpose, options.apps, 'app');
    }

    case 'get_upload': {
      if (!options.apps.uploadSessions) return unknownTool(name);
      const uploadId = toolArgs.upload_id;
      if (typeof uploadId !== 'string' || !UPLOAD_ID_PATTERN.test(uploadId)) {
        throw new ToolInputError('upload_id must match upl_[A-Za-z0-9]{20,40}');
      }
      const result = await requireUploads(modules).get(uploadId);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: { upload: result.upload },
      };
    }

    case 'upload_spike': {
      if (!options.apps.spike) return unknownTool(name);
      const nonce = generateUUID();
      return {
        content: [
          {
            type: 'text',
            text: 'Opened the VoiceLab MCP Apps spike view. If no view is shown, this client does not render MCP Apps for this server.',
          },
        ],
        structuredContent: { spike: true, echo_origin: options.apps.spike.echoOrigin, note: toolArgs.note ?? null },
        _meta: { 'voicelab/spike': { nonce, issued_at: new Date().toISOString() } },
      };
    }

    case 'upload_spike_done': {
      if (!options.apps.spike) return unknownTool(name);
      const report = toolArgs.report && typeof toolArgs.report === 'object' ? toolArgs.report : {};
      const text = JSON.stringify(report, null, 2).slice(0, 4000);
      return {
        content: [{ type: 'text', text: `Spike report received:\n${text}` }],
        structuredContent: { received: true },
      };
    }

    case 'list_meetings': {
      const result = await meetings.listMeetings({
        limit: toolArgs.limit as number | undefined,
        cursor: toolArgs.cursor as string | undefined,
        ids: toolArgs.ids as string | undefined,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'get_meeting': {
      const result = await meetings.getMeeting(toolArgs.meeting_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'rename_meeting': {
      const result = await meetings.renameMeeting(
        toolArgs.meeting_id as string,
        toolArgs.title as string
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'delete_meeting': {
      await meetings.deleteMeeting(toolArgs.meeting_id as string);
      return { content: [{ type: 'text', text: 'Meeting deleted successfully' }] };
    }

    case 'regenerate_meeting_notes': {
      const result = await meetings.regenerateNotes(toolArgs.meeting_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    case 'get_meeting_translations': {
      const result = await meetings.getTranslations(toolArgs.meeting_id as string);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    default:
      return unknownTool(name);
  }
}

function unknownToolError(name: string): McpError {
  return new McpError(ErrorCode.InvalidParams, `Unknown tool: ${String(name).slice(0, 64)}`);
}

function unknownTool(name: string): never {
  throw unknownToolError(name);
}
