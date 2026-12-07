import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

type ChatRole = 'assistant' | 'user';

type ClientMessage = {
  content: string;
  role: ChatRole;
};

type ApiResponse = {
  error?: string;
  reply?: string;
};

type RequestWithBody = IncomingMessage & {
  body?: unknown;
  socket?: { remoteAddress?: string };
};

type OpenAIChatResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
};

type BedrockConverseResponse = {
  output?: {
    message?: {
      content?: Array<{
        text?: string;
      }>;
    };
  };
};

const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_BEDROCK_MODEL_ID = 'amazon.nova-lite-v1:0';
const DEFAULT_BEDROCK_REGION = 'us-east-1';
const MAX_MESSAGES = 20;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_TOTAL_MESSAGE_LENGTH = 12000;
const MAX_BODY_BYTES = 20000;
const AUTH_TIMEOUT_MS = 5000;
const PROVIDER_TIMEOUT_MS = 30000;
const ACE_AI_SYSTEM_PROMPT = 'You are Ace Domain AI for ACE DOMAIN - MEET THE WORLD. Reply clearly, safely, and helpfully for a global social app.';
const allowedRoles = new Set<ChatRole>(['assistant', 'user']);

type UserIdentity = { id: string };
type UsageLimitResult = { allowed: boolean; retryAfterSeconds?: number };
type UsageLimiter = (userId: string, inputCharacters: number) => Promise<UsageLimitResult>;
type PreAuthLimiter = (clientIdentity: string) => Promise<UsageLimitResult>;
type HandlerDependencies = {
  environment?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  usageLimiter?: UsageLimiter;
  preAuthLimiter?: PreAuthLimiter;
  clientIdentityResolver?: (request: RequestWithBody, environment: Record<string, string | undefined>) => string | null;
};

export const UPSTASH_USAGE_LIMIT_SCRIPT = `
local userCalls = tonumber(redis.call('GET', KEYS[2]) or '0')
local userChars = tonumber(redis.call('GET', KEYS[3]) or '0')
local globalCalls = tonumber(redis.call('GET', KEYS[4]) or '0')
local globalChars = tonumber(redis.call('GET', KEYS[5]) or '0')
local incomingChars = tonumber(ARGV[6])
if userCalls + 1 > tonumber(ARGV[2]) or userChars + incomingChars > tonumber(ARGV[3]) or
  globalCalls + 1 > tonumber(ARGV[4]) or globalChars + incomingChars > tonumber(ARGV[5]) then
  return {0, tonumber(ARGV[8]), 'daily'}
end
local tokenCapacity = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[7]) * 1000
local nowMs = tonumber(ARGV[9])
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens')) or tokenCapacity
local lastUpdatedMs = tonumber(redis.call('HGET', KEYS[1], 'updated')) or nowMs
tokens = math.min(tokenCapacity, tokens + math.max(0, nowMs - lastUpdatedMs) * tokenCapacity / windowMs)
if tokens < 1 then
  return {0, math.max(1, math.ceil((1 - tokens) * windowMs / tokenCapacity / 1000)), 'rate'}
end
tokens = tokens - 1
redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated', nowMs)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[7]) * 2)
local function incrementWithExpiry(key, amount, ttl)
  local value = redis.call('INCRBY', key, amount)
  if value == amount then redis.call('EXPIRE', key, ttl) end
end
incrementWithExpiry(KEYS[2], 1, tonumber(ARGV[8]))
incrementWithExpiry(KEYS[3], incomingChars, tonumber(ARGV[8]))
incrementWithExpiry(KEYS[4], 1, tonumber(ARGV[8]))
incrementWithExpiry(KEYS[5], incomingChars, tonumber(ARGV[8]))
return {1, 0, 'allowed'}
`;

export const UPSTASH_PREAUTH_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
if count > tonumber(ARGV[1]) then return {0, math.max(1, redis.call('TTL', KEYS[1])), 'rate'} end
return {1, 0, 'allowed'}
`;

const developmentUsage = new Map<string, { calls: number; chars: number; rate: number; rateWindow: number; day: number }>();

function getHeaderValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function getAllowedCorsOrigins(environment: Record<string, string | undefined> = process.env) {
  return (environment.ACE_AI_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function applyCorsHeaders(request: IncomingMessage, response: ServerResponse, environment: Record<string, string | undefined> = process.env) {
  const requestOrigin = getHeaderValue(request.headers.origin);

  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  response.setHeader('Access-Control-Max-Age', '86400');

  if (!requestOrigin) {
    return true;
  }

  const allowedOrigins = getAllowedCorsOrigins(environment);
  const allowsAnyOrigin = allowedOrigins.includes('*');
  const isAllowed = allowsAnyOrigin || allowedOrigins.includes(requestOrigin);

  if (!isAllowed) {
    return false;
  }

  response.setHeader('Access-Control-Allow-Origin', allowsAnyOrigin ? '*' : requestOrigin);

  if (!allowsAnyOrigin) {
    response.setHeader('Vary', 'Origin');
  }

  return true;
}

function getBearerToken(request: IncomingMessage) {
  const authorization = getHeaderValue(request.headers.authorization)?.trim() ?? '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization);
  const token = match?.[1] ?? '';
  return token.length <= 8192 ? token : '';
}

async function verifySupabaseUser(
  request: IncomingMessage,
  environment: Record<string, string | undefined>,
  fetcher: typeof fetch
): Promise<UserIdentity | null> {
  const token = getBearerToken(request);
  const supabaseUrl = (environment.SUPABASE_URL || environment.VITE_SUPABASE_URL || '').trim();
  const anonKey = (environment.SUPABASE_ANON_KEY || environment.VITE_SUPABASE_ANON_KEY || '').trim();

  if (!token || !supabaseUrl || !anonKey) return null;

  let userEndpoint: URL;
  try {
    userEndpoint = new URL('/auth/v1/user', supabaseUrl);
  } catch {
    throw new Error('Supabase authentication is misconfigured.');
  }

  try {
    const response = await fetcher(userEndpoint, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
      method: 'GET',
      signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
    });
    if (response.status >= 500) throw new Error('Supabase authentication is unavailable.');
    if (!response.ok) return null;
    const user: unknown = await response.json();
    if (!isRecord(user) || typeof user.id !== 'string' || !user.id) return null;
    return { id: user.id };
  } catch {
    throw new Error('Supabase authentication is unavailable.');
  }
}

function secondsUntilUtcDayEnds(now: Date) {
  const nextUtcDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((nextUtcDay - now.getTime()) / 1000));
}

async function checkSharedUsageLimit(
  userId: string,
  inputCharacters: number,
  environment: Record<string, string | undefined>,
  fetcher: typeof fetch
): Promise<UsageLimitResult> {
  const redisUrl = environment.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = environment.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!redisUrl || !redisToken) {
    if (!isLocalDevelopment(environment)) throw new Error('Shared usage controls are not configured.');
    return checkDevelopmentUsage(`user:${userId}`, inputCharacters);
  }

  const endpoint = getRedisEndpoint(redisUrl);

  const now = new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const nowMs = now.getTime();
  const userHash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId));
  const userKey = Array.from(new Uint8Array(userHash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const keys = [
    `aceai:v1:rate:${userKey}`,
    `aceai:v1:user-calls:${userKey}:${utcDay}`,
    `aceai:v1:user-chars:${userKey}:${utcDay}`,
    `aceai:v1:global-calls:${utcDay}`,
    `aceai:v1:global-chars:${utcDay}`
  ];
  const args = [5, 40, 40000, 1000, 1000000, inputCharacters, 60, secondsUntilUtcDayEnds(now), nowMs];
  const command = ['EVAL', UPSTASH_USAGE_LIMIT_SCRIPT, keys.length, ...keys, ...args];

  const response = await fetcher(`${endpoint}/pipeline`, {
    body: JSON.stringify([command]),
    headers: { Authorization: `Bearer ${redisToken}`, 'Content-Type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('Shared usage control request failed.');
  const payload: unknown = await response.json();
  if (!Array.isArray(payload) || !isRecord(payload[0]) || !Array.isArray(payload[0].result)) {
    throw new Error('Shared usage control returned an invalid response.');
  }
  const [allowed, retryAfter] = payload[0].result;
  if (allowed === 1) return { allowed: true };
  const retryAfterSeconds = typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : 60;
  return { allowed: false, retryAfterSeconds };
}

function isLocalDevelopment(environment: Record<string, string | undefined>) {
  return environment.ACE_AI_LOCAL_DEVELOPMENT === 'true' && environment.NODE_ENV !== 'production' && environment.VERCEL !== '1';
}

function getRedisEndpoint(redisUrl: string) {
  let parsed: URL;
  try { parsed = new URL(redisUrl); } catch { throw new Error('Shared usage controls are not configured.'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Shared usage controls require a secure HTTPS endpoint.');
  }
  return parsed.toString().replace(/\/$/, '');
}

async function checkSharedPreAuthLimit(identity: string, environment: Record<string, string | undefined>, fetcher: typeof fetch): Promise<UsageLimitResult> {
  const redisUrl = environment.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = environment.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!redisUrl || !redisToken) {
    if (!isLocalDevelopment(environment)) throw new Error('Shared usage controls are not configured.');
    const result = checkDevelopmentUsage(`preauth:${identity}`, 0);
    return result;
  }
  const endpoint = getRedisEndpoint(redisUrl);
  const digest = createHash('sha256').update(identity).digest('hex');
  const ttl = 60;
  const command = ['EVAL', UPSTASH_PREAUTH_LIMIT_SCRIPT, 1, `aceai:v1:preauth:${digest}`, 30, ttl];
  const response = await fetcher(`${endpoint}/pipeline`, {
    body: JSON.stringify([command]),
    headers: { Authorization: `Bearer ${redisToken}`, 'Content-Type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error('Shared pre-authentication control request failed.');
  const payload: unknown = await response.json();
  if (!Array.isArray(payload) || !isRecord(payload[0]) || !Array.isArray(payload[0].result)) throw new Error('Shared pre-authentication control returned an invalid response.');
  const [allowed, retryAfter] = payload[0].result;
  return allowed === 1 ? { allowed: true } : { allowed: false, retryAfterSeconds: typeof retryAfter === 'number' && retryAfter > 0 ? retryAfter : ttl };
}

function resolveTrustedClientIdentity(request: RequestWithBody, environment: Record<string, string | undefined>) {
  if (environment.VERCEL === '1') {
    // Vercel overwrites this platform header; require one canonical IP, never a client-supplied list.
    const value = getHeaderValue(request.headers['x-vercel-forwarded-for'])?.trim();
    return value && isIP(value) ? value : null;
  }
  if (isLocalDevelopment(environment)) {
    const value = request.socket?.remoteAddress?.trim();
    return value && isIP(value) ? value : null;
  }
  return null;
}

function checkDevelopmentUsage(userId: string, inputCharacters: number): UsageLimitResult {
  const now = Date.now();
  const minuteBucket = Math.floor(now / 60000);
  const dayBucket = Math.floor(now / 86400000);
  const previous = developmentUsage.get(userId);
  const current = previous?.day === dayBucket
    ? previous
    : { calls: 0, chars: 0, rate: 0, rateWindow: minuteBucket, day: dayBucket };
  if (current.rateWindow !== minuteBucket) {
    current.rate = 0;
    current.rateWindow = minuteBucket;
  }
  if (current.rate >= 5) return { allowed: false, retryAfterSeconds: 60 };
  if (current.calls >= 40 || current.chars + inputCharacters > 40000) {
    return { allowed: false, retryAfterSeconds: 60 };
  }
  current.rate += 1;
  current.calls += 1;
  current.chars += inputCharacters;
  developmentUsage.set(userId, current);
  return { allowed: true };
}

function sendJson(response: ServerResponse, statusCode: number, payload: ApiResponse) {
  response.statusCode = statusCode;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(JSON.stringify(payload));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string) {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function readRequestBody(request: RequestWithBody): Promise<{ body: unknown; tooLarge: boolean }> {
  const declaredLength = Number(getHeaderValue(request.headers['content-length']) ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return { body: null, tooLarge: true };
  if (request.body !== undefined) {
    if (typeof request.body === 'string') {
      return Buffer.byteLength(request.body, 'utf8') > MAX_BODY_BYTES
        ? { body: null, tooLarge: true }
        : { body: parseJson(request.body), tooLarge: false };
    }
    try {
      const serializedBody = JSON.stringify(request.body);
      if (typeof serializedBody !== 'string') return { body: null, tooLarge: false };
      return Buffer.byteLength(serializedBody, 'utf8') > MAX_BODY_BYTES
        ? { body: null, tooLarge: true }
        : { body: request.body, tooLarge: false };
    } catch {
      return { body: null, tooLarge: false };
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of request as AsyncIterable<Buffer | string>) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buffer.length;
    if (totalBytes <= MAX_BODY_BYTES) chunks.push(buffer);
  }

  if (totalBytes > MAX_BODY_BYTES) return { body: null, tooLarge: true };

  const rawBody = Buffer.concat(chunks).toString('utf8').trim();

  if (!rawBody) {
    return { body: null, tooLarge: false };
  }

  return { body: parseJson(rawBody), tooLarge: false };
}

export function normalizeMessages(body: unknown): { error?: string; messages?: ClientMessage[] } {
  if (!isRecord(body)) {
    return { error: 'Invalid request body. Send JSON with message or messages.' };
  }

  if (Array.isArray(body.messages)) {
    if (body.messages.length > MAX_MESSAGES) return { error: 'Too many messages. Start a new chat and try again.' };
    const messages = body.messages.map((item): ClientMessage | null => {
      if (!isRecord(item) || typeof item.content !== 'string' || typeof item.role !== 'string') {
        return null;
      }

      const role = item.role as ChatRole;
      const content = item.content.trim();

      if (item.role === 'system') return null;
      if (!allowedRoles.has(role) || !content) {
        return null;
      }
      if (content.length > MAX_MESSAGE_LENGTH) return null;

      return { content, role };
    });

    if (messages.some((message) => message === null)) {
      return { error: 'Invalid messages. Each message needs role and content.' };
    }

    const validMessages = messages.filter((message): message is ClientMessage => message !== null);
    const hasUserMessage = validMessages.some((message) => message.role === 'user' && message.content.length > 0);
    const totalLength = validMessages.reduce((total, message) => total + message.content.length, 0);

    if (!validMessages.length || !hasUserMessage) {
      return { error: 'Empty message. Send at least one user message.' };
    }
    if (totalLength > MAX_TOTAL_MESSAGE_LENGTH) return { error: 'Conversation is too long. Start a new chat and try again.' };

    return { messages: validMessages };
  }

  if (typeof body.message !== 'string') {
    return { error: 'Invalid request body. Send JSON with message or messages.' };
  }

  const message = body.message.trim();

  if (!message) {
    return { error: 'Empty message. Send a non-empty message.' };
  }
  if (message.length > MAX_MESSAGE_LENGTH) return { error: 'Message is too long. Shorten it and try again.' };

  return { messages: [{ content: message, role: 'user' }] };
}

function resolveAiProvider(environment: Record<string, string | undefined>) {
  const requestedProvider = environment.AI_PROVIDER?.trim().toLowerCase();
  const hasBedrockKey = Boolean(environment.AWS_BEARER_TOKEN_BEDROCK?.trim());
  const hasOpenAIKey = Boolean(environment.OPENAI_API_KEY?.trim());

  if (requestedProvider && !['bedrock', 'openai'].includes(requestedProvider)) {
    return {
      error: 'AI_PROVIDER must be set to bedrock or openai.'
    };
  }

  if (requestedProvider === 'bedrock') {
    return hasBedrockKey
      ? { provider: 'bedrock' as const }
      : { error: 'AWS_BEARER_TOKEN_BEDROCK is missing from the backend environment.' };
  }

  if (requestedProvider === 'openai') {
    return hasOpenAIKey
      ? { provider: 'openai' as const }
      : { error: 'OPENAI_API_KEY is missing from the backend environment.' };
  }

  if (hasBedrockKey) {
    return { provider: 'bedrock' as const };
  }

  if (hasOpenAIKey) {
    return { provider: 'openai' as const };
  }

  return {
    error: 'No backend AI provider is configured. Add AWS_BEARER_TOKEN_BEDROCK or OPENAI_API_KEY.'
  };
}

async function requestOpenAI(messages: ClientMessage[], apiKey: string, environment: Record<string, string | undefined>, fetcher: typeof fetch) {
  const openAIResponse = await fetcher(OPENAI_CHAT_COMPLETIONS_URL, {
    body: JSON.stringify({
      messages: [
        {
          content: ACE_AI_SYSTEM_PROMPT,
          role: 'system'
        },
        ...messages
      ],
      max_tokens: 900,
      model: environment.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
      temperature: 0.7
    }),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    method: 'POST',
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
  });

  if (!openAIResponse.ok) {
    return { error: 'OpenAI request failed. Please try again later.' };
  }

  const data = await openAIResponse.json() as OpenAIChatResponse;
  const reply = data.choices?.[0]?.message?.content?.trim();

  if (!reply) {
    return { error: 'OpenAI response did not include a reply.' };
  }

  return { reply };
}

async function requestBedrock(messages: ClientMessage[], apiKey: string, environment: Record<string, string | undefined>, fetcher: typeof fetch) {
  const region = environment.BEDROCK_REGION?.trim() || environment.AWS_REGION?.trim() || DEFAULT_BEDROCK_REGION;
  const modelId = environment.BEDROCK_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
  const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/converse`;
  const conversationMessages = messages
    .map((message) => ({
      content: [{ text: message.content }],
      role: message.role
    }));

  const bedrockResponse = await fetcher(url, {
    body: JSON.stringify({
      inferenceConfig: {
        maxTokens: 900,
        temperature: 0.7
      },
      messages: conversationMessages,
      system: [{ text: ACE_AI_SYSTEM_PROMPT }]
    }),
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    method: 'POST',
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
  });

  if (!bedrockResponse.ok) {
    return { error: 'Amazon Bedrock request failed. Please try again later.' };
  }

  const data = await bedrockResponse.json() as BedrockConverseResponse;
  const reply = data.output?.message?.content
    ?.map((item) => item.text?.trim())
    .filter((text): text is string => Boolean(text))
    .join('\n')
    .trim();

  if (!reply) {
    return { error: 'Amazon Bedrock response did not include a reply.' };
  }

  return { reply };
}

export function createAiChatHandler(dependencies: HandlerDependencies = {}) {
  const environment = dependencies.environment ?? process.env;
  const fetcher = dependencies.fetcher ?? fetch;
  const usageLimiter = dependencies.usageLimiter ?? ((userId, inputCharacters) =>
    checkSharedUsageLimit(userId, inputCharacters, environment, fetcher));
  const preAuthLimiter = dependencies.preAuthLimiter ?? ((identity) => checkSharedPreAuthLimit(identity, environment, fetcher));
  const clientIdentityResolver = dependencies.clientIdentityResolver ?? resolveTrustedClientIdentity;

  return async function handler(request: RequestWithBody, response: ServerResponse) {
    const corsAllowed = applyCorsHeaders(request, response, environment);

    if (request.method === 'OPTIONS') {
      response.statusCode = corsAllowed ? 204 : 403;
      response.end();
      return;
    }

    if (!corsAllowed) {
      sendJson(response, 403, { error: 'Origin is not allowed for Ace AI.' });
      return;
    }

    if (request.method !== 'POST') {
      sendJson(response, 405, { error: 'Invalid request method. Use POST.' });
      return;
    }

    const clientIdentity = clientIdentityResolver(request, environment);
    if (!clientIdentity) {
      sendJson(response, 503, { error: 'Ace AI request controls are temporarily unavailable.' });
      return;
    }
    try {
      const preAuth = await preAuthLimiter(clientIdentity);
      if (!preAuth.allowed) {
        if (preAuth.retryAfterSeconds) response.setHeader('Retry-After', String(preAuth.retryAfterSeconds));
        sendJson(response, 429, { error: 'Too many Ace AI requests. Please try again later.' });
        return;
      }
    } catch {
      sendJson(response, 503, { error: 'Ace AI request controls are temporarily unavailable.' });
      return;
    }

    const supabaseUrl = environment.SUPABASE_URL || environment.VITE_SUPABASE_URL;
    const supabaseAnonKey = environment.SUPABASE_ANON_KEY || environment.VITE_SUPABASE_ANON_KEY;
    if (!supabaseUrl?.trim() || !supabaseAnonKey?.trim()) {
      sendJson(response, 503, { error: 'Ace AI authentication is temporarily unavailable.' });
      return;
    }

    let user: UserIdentity | null;
    try {
      user = await verifySupabaseUser(request, environment, fetcher);
    } catch {
      sendJson(response, 503, { error: 'Ace AI authentication is temporarily unavailable.' });
      return;
    }
    if (!user) {
      sendJson(response, 401, { error: 'A valid Ace Domain sign-in is required to use Ace AI.' });
      return;
    }

    const provider = resolveAiProvider(environment);
    if (provider.error || !provider.provider) {
      sendJson(response, 500, { error: provider.error ?? 'Ace AI is not configured.' });
      return;
    }

    let requestBody: { body: unknown; tooLarge: boolean };
    try {
      requestBody = await readRequestBody(request);
    } catch {
      sendJson(response, 400, { error: 'Invalid request body. Send JSON with message or messages.' });
      return;
    }
    if (requestBody.tooLarge) {
      sendJson(response, 413, { error: 'Message is too large. Shorten it and try again.' });
      return;
    }
    const normalized = normalizeMessages(requestBody.body);
    if (normalized.error || !normalized.messages) {
      sendJson(response, 400, { error: normalized.error ?? 'Invalid request body.' });
      return;
    }

    const inputCharacters = normalized.messages.reduce((total, message) => total + message.content.length, 0);
    try {
      const usage = await usageLimiter(user.id, inputCharacters);
      if (!usage.allowed) {
        if (usage.retryAfterSeconds) response.setHeader('Retry-After', String(usage.retryAfterSeconds));
        sendJson(response, 429, { error: 'Ace AI usage limit reached. Please try again later.' });
        return;
      }
    } catch {
      sendJson(response, 503, { error: 'Ace AI usage controls are temporarily unavailable.' });
      return;
    }

    try {
      const apiKey = provider.provider === 'bedrock'
        ? environment.AWS_BEARER_TOKEN_BEDROCK
        : environment.OPENAI_API_KEY;
      const result = provider.provider === 'bedrock'
        ? await requestBedrock(normalized.messages, apiKey ?? '', environment, fetcher)
        : await requestOpenAI(normalized.messages, apiKey ?? '', environment, fetcher);

      if (result.error || !result.reply) {
        sendJson(response, 502, { error: result.error ?? 'AI provider request failed. Please try again later.' });
        return;
      }

      sendJson(response, 200, { reply: result.reply });
    } catch {
      sendJson(response, 502, { error: 'AI provider request failed. Please try again later.' });
    }
  };
}

export default createAiChatHandler();
