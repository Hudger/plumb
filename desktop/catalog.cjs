'use strict';

const CATALOG_URL = 'https://models.dev/api.json';
const LOGO_ORIGIN = 'https://models.dev';
const CATALOG_TIMEOUT_MS = 15_000;
const LOGO_TIMEOUT_MS = 5_000;
const MAX_CATALOG_BYTES = 16 * 1024 * 1024;
const MAX_LOGO_BYTES = 128 * 1024;
const MAX_PROVIDERS = 600;
const MAX_SCANNED_PROVIDERS = 2_000;
const MAX_MODELS_PER_PROVIDER = 1_000;
const MAX_PROVIDER_ID_LENGTH = 64;
const MAX_NAME_LENGTH = 120;
const MAX_URL_LENGTH = 2_048;
const LOGO_CACHE_LIMIT = 256;
const LOGO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LOGO_FAILURE_TTL_MS = 5 * 60 * 1000;

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9~][A-Za-z0-9._:/@+~-]{0,199}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Only providers that expose one of the three supported wire protocols are listed.
const NPM_PROTOCOL = new Map([
  ['@ai-sdk/openai', 'responses'],
  ['@ai-sdk/anthropic', 'messages'],
  ['@ai-sdk/openai-compatible', 'chat'],
  ['@openrouter/ai-sdk-provider', 'chat'],
  ['@ai-sdk/google', 'chat'],
  ['@ai-sdk/groq', 'chat'],
  ['@ai-sdk/mistral', 'chat'],
  ['@ai-sdk/xai', 'chat'],
  ['@ai-sdk/deepinfra', 'chat'],
  ['@ai-sdk/cerebras', 'chat'],
  ['@ai-sdk/togetherai', 'chat'],
  ['@ai-sdk/perplexity', 'chat'],
]);

// These are suggestions only. The user confirms the endpoint and protocol in the UI.
const FIXED_PROVIDERS = new Map([
  ['openai', { protocol: 'responses', url: 'https://api.openai.com/v1/responses' }],
  ['anthropic', { protocol: 'messages', url: 'https://api.anthropic.com/v1/messages' }],
  ['google', {
    protocol: 'chat',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  }],
]);

const KNOWN_CHAT_ENDPOINTS = new Map([
  ['groq', 'https://api.groq.com/openai/v1/chat/completions'],
  ['mistral', 'https://api.mistral.ai/v1/chat/completions'],
  ['xai', 'https://api.x.ai/v1/chat/completions'],
  ['deepinfra', 'https://api.deepinfra.com/v1/openai/chat/completions'],
  ['cerebras', 'https://api.cerebras.ai/v1/chat/completions'],
  ['togetherai', 'https://api.together.xyz/v1/chat/completions'],
  ['perplexity', 'https://api.perplexity.ai/chat/completions'],
]);

const PROVIDER_PRIORITY = [
  'openai',
  'anthropic',
  'google',
  'openrouter',
  'deepseek',
  'groq',
  'mistral',
  'xai',
];

const FALLBACK_PROVIDERS = [
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'responses',
    url: 'https://api.openai.com/v1/responses',
    models: [
      { id: 'gpt-4.1', name: 'GPT-4.1', context: 1_047_576, input: 2, output: 8, reasoning: false },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', context: 1_047_576, input: 0.4, output: 1.6, reasoning: false },
      { id: 'gpt-4o', name: 'GPT-4o', context: 128_000, input: 2.5, output: 10, reasoning: false },
      { id: 'gpt-4o-mini', name: 'GPT-4o mini', context: 128_000, input: 0.15, output: 0.6, reasoning: false },
      { id: 'o3', name: 'o3', context: 200_000, input: 2, output: 8, reasoning: true },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    protocol: 'messages',
    url: 'https://api.anthropic.com/v1/messages',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', context: 200_000, input: 3, output: 15, reasoning: true },
      { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', context: 200_000, input: 0.8, output: 4, reasoning: false },
    ],
  },
  {
    id: 'google',
    name: 'Google',
    protocol: 'chat',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', context: 1_048_576, input: 1.25, output: 10, reasoning: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', context: 1_048_576, input: 0.3, output: 2.5, reasoning: true },
    ],
  },
];

const logoCache = new Map();

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidProviderId(id) {
  return (
    typeof id === 'string' &&
    id.length <= MAX_PROVIDER_ID_LENGTH &&
    !CONTROL_CHAR_PATTERN.test(id) &&
    PROVIDER_ID_PATTERN.test(id) &&
    !id.includes('..') &&
    !id.endsWith('.')
  );
}

function sanitizeName(value, fallback) {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  return cleaned.length > MAX_NAME_LENGTH ? cleaned.slice(0, MAX_NAME_LENGTH).trimEnd() : cleaned;
}

function validPrice(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function protocolSuffix(protocol) {
  if (protocol === 'responses') {
    return '/responses';
  }
  if (protocol === 'messages') {
    return '/messages';
  }
  return '/chat/completions';
}

function endpointFromBase(base, protocol) {
  if (
    typeof base !== 'string' ||
    base.length === 0 ||
    base.length > MAX_URL_LENGTH ||
    base.includes('$') ||
    base.includes('{') ||
    base.includes('}')
  ) {
    return '';
  }
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:') {
    return '';
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return '';
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') {
    return '';
  }
  const suffix = protocolSuffix(protocol);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith(suffix)) {
    pathname += suffix;
  }
  parsed.pathname = pathname;
  const result = parsed.toString();
  return result.length <= MAX_URL_LENGTH ? result : '';
}

function providerProtocol(provider) {
  const fixed = FIXED_PROVIDERS.get(provider.id);
  if (fixed) {
    return fixed.protocol;
  }
  return NPM_PROTOCOL.get(provider.npm) || null;
}

function providerEndpoint(provider, protocol) {
  const fixed = FIXED_PROVIDERS.get(provider.id);
  if (fixed && fixed.protocol === protocol) {
    return fixed.url;
  }
  if (protocol === 'chat' && KNOWN_CHAT_ENDPOINTS.has(provider.id)) {
    return KNOWN_CHAT_ENDPOINTS.get(provider.id);
  }
  if (typeof provider.api === 'string' && provider.api.length > 0) {
    return endpointFromBase(provider.api, protocol);
  }
  return '';
}

function modelMatchesProtocol(model, provider, protocol) {
  const override = model.provider;
  if (override === undefined || override === null) {
    return true;
  }
  if (!isPlainObject(override)) {
    return false;
  }
  if (typeof override.api === 'string' && override.api !== provider.api) {
    return false;
  }
  if (typeof override.npm === 'string') {
    const mapped = NPM_PROTOCOL.get(override.npm);
    if (!mapped || mapped !== protocol) {
      return false;
    }
  }
  if (typeof override.shape === 'string') {
    if (override.shape === 'responses') {
      return protocol === 'responses';
    }
    if (override.shape === 'completions') {
      return protocol === 'chat';
    }
    return false;
  }
  return true;
}

function mapModel(raw, key, provider, protocol) {
  if (!isPlainObject(raw)) {
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id : key;
  if (
    typeof id !== 'string' ||
    id.length > 200 ||
    CONTROL_CHAR_PATTERN.test(id) ||
    !MODEL_ID_PATTERN.test(id)
  ) {
    return null;
  }
  if (raw.type !== undefined && raw.type !== null && raw.type !== 'chat') {
    return null;
  }
  const modalities = raw.modalities;
  if (!isPlainObject(modalities) || !Array.isArray(modalities.input) || !Array.isArray(modalities.output)) {
    return null;
  }
  if (!modalities.input.includes('text') || !modalities.output.includes('text')) {
    return null;
  }
  if (!modelMatchesProtocol(raw, provider, protocol)) {
    return null;
  }
  const limit = raw.limit;
  const context = isPlainObject(limit) ? limit.context : null;
  if (typeof context !== 'number' || !Number.isFinite(context) || context <= 0) {
    return null;
  }
  const cost = isPlainObject(raw.cost) ? raw.cost : null;
  return {
    id,
    name: sanitizeName(raw.name, id),
    context: Math.trunc(context),
    input: cost ? validPrice(cost.input) : null,
    output: cost ? validPrice(cost.output) : null,
    reasoning: raw.reasoning === true,
  };
}

function compareText(a, b) {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function providerRank(id) {
  const index = PROVIDER_PRIORITY.indexOf(id);
  return index === -1 ? PROVIDER_PRIORITY.length : index;
}

function mapCatalog(data) {
  if (!isPlainObject(data)) {
    throw new Error('Malformed catalog');
  }
  const providers = [];
  const entries = Object.keys(data).slice(0, MAX_SCANNED_PROVIDERS).map((key) => [key, data[key]]);
  for (let i = 0; i < entries.length && providers.length < MAX_PROVIDERS; i += 1) {
    const [key, raw] = entries[i];
    if (!isPlainObject(raw)) {
      continue;
    }
    const id = typeof raw.id === 'string' ? raw.id : key;
    if (!isValidProviderId(id) || FORBIDDEN_KEYS.has(id)) {
      continue;
    }
    const protocol = providerProtocol(raw);
    if (!protocol || !isPlainObject(raw.models)) {
      continue;
    }
    const url = providerEndpoint(raw, protocol);
    const models = [];
    const modelKeys = Object.keys(raw.models).slice(0, MAX_MODELS_PER_PROVIDER);
    for (let j = 0; j < modelKeys.length; j += 1) {
      const modelKey = modelKeys[j];
      if (FORBIDDEN_KEYS.has(modelKey)) {
        continue;
      }
      const mapped = mapModel(raw.models[modelKey], modelKey, raw, protocol);
      if (mapped) {
        models.push(mapped);
      }
    }
    if (models.length === 0) {
      continue;
    }
    providers.push({
      id,
      name: sanitizeName(raw.name, id),
      protocol,
      url,
      models,
    });
  }
  providers.sort((a, b) => {
    const rankDiff = providerRank(a.id) - providerRank(b.id);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return compareText(a.name, b.name) || compareText(a.id, b.id);
  });
  return providers;
}

function fallbackCatalog() {
  return FALLBACK_PROVIDERS.map((provider) => ({
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    url: provider.url,
    offline: true,
    models: provider.models.map((model) => ({
      id: model.id,
      name: model.name,
      context: model.context,
      input: model.input,
      output: model.output,
      reasoning: model.reasoning,
    })),
  }));
}

function declaredLength(response) {
  const headers = response && response.headers;
  if (!headers || typeof headers.get !== 'function') {
    return null;
  }
  const raw = headers.get('content-length');
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function contentType(response) {
  const headers = response && response.headers;
  if (!headers || typeof headers.get !== 'function') {
    return '';
  }
  const raw = headers.get('content-type');
  return typeof raw === 'string' ? raw.toLowerCase().split(';')[0].trim() : '';
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

async function readBoundedBody(response, maxBytes) {
  const body = response && response.body;
  if (!body || typeof body.getReader !== 'function') {
    throw new Error('Missing response body');
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!(value instanceof Uint8Array)) {
        throw new Error('Invalid response chunk');
      }
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel failure while rejecting an oversized body.
        }
        throw new Error('Response exceeds size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (typeof reader.releaseLock === 'function') {
      reader.releaseLock();
    }
  }
  if (total === 0) {
    throw new Error('Empty response');
  }
  return Buffer.concat(chunks, total);
}

async function fetchCatalog() {
  const fetchImpl = globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch unavailable');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
  try {
    const response = await fetchImpl(CATALOG_URL, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response || response.status !== 200 || response.redirected === true) {
      throw new Error('Catalog request rejected');
    }
    if (typeof response.url === 'string' && response.url.length > 0 && originOf(response.url) !== LOGO_ORIGIN) {
      throw new Error('Catalog origin rejected');
    }
    if (contentType(response) !== 'application/json') {
      throw new Error('Catalog response must be JSON');
    }
    const length = declaredLength(response);
    if (length !== null && length > MAX_CATALOG_BYTES) {
      throw new Error('Catalog response exceeds size limit');
    }
    const bytes = await readBoundedBody(response, MAX_CATALOG_BYTES);
    return JSON.parse(bytes.toString('utf8'));
  } finally {
    clearTimeout(timer);
  }
}

async function catalog() {
  try {
    const data = await fetchCatalog();
    const providers = mapCatalog(data);
    if (providers.length === 0) {
      return fallbackCatalog();
    }
    return providers;
  } catch {
    return fallbackCatalog();
  }
}

function isSafeSvg(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_LOGO_BYTES) {
    return false;
  }
  let start = text.replace(/^\uFEFF/, '').trimStart();
  start = start.replace(/^<\?xml[\s\S]*?\?>\s*/i, '');
  if (!/^<svg(?:\s|>)/i.test(start)) {
    return false;
  }
  if (/<!DOCTYPE\b/i.test(text) || /<!ENTITY\b/i.test(text)) {
    return false;
  }
  if (/<(?:script|foreignObject|iframe|object|embed|image|style)\b/i.test(text)) {
    return false;
  }
  if (/\son[a-z]+\s*=/i.test(text)) {
    return false;
  }
  if (/javascript:/i.test(text)) {
    return false;
  }
  if (/(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|data:|\/)/i.test(text)) {
    return false;
  }
  if (/url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:)/i.test(text)) {
    return false;
  }
  return true;
}

function cachedLogo(id) {
  const entry = logoCache.get(id);
  if (!entry) {
    return undefined;
  }
  if (Date.now() >= entry.expires) {
    logoCache.delete(id);
    return undefined;
  }
  return entry.value;
}

function rememberLogo(id, value, ttl) {
  if (logoCache.has(id)) {
    logoCache.delete(id);
  }
  logoCache.set(id, { value, expires: Date.now() + ttl });
  while (logoCache.size > LOGO_CACHE_LIMIT) {
    const oldest = logoCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    logoCache.delete(oldest);
  }
}

async function fetchLogo(id) {
  const fetchImpl = globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return '';
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGO_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${LOGO_ORIGIN}/logos/${id}.svg`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'image/svg+xml' },
    });
    if (!response || response.status !== 200 || response.redirected === true) {
      return '';
    }
    if (typeof response.url === 'string' && response.url.length > 0 && originOf(response.url) !== LOGO_ORIGIN) {
      return '';
    }
    if (contentType(response) !== 'image/svg+xml') {
      return '';
    }
    const length = declaredLength(response);
    if (length !== null && length > MAX_LOGO_BYTES) {
      return '';
    }
    const bytes = await readBoundedBody(response, MAX_LOGO_BYTES);
    if (!isSafeSvg(bytes.toString('utf8'))) {
      return '';
    }
    return `data:image/svg+xml;base64,${bytes.toString('base64')}`;
  } finally {
    clearTimeout(timer);
  }
}

async function logo(id) {
  if (!isValidProviderId(id)) {
    return '';
  }
  const cached = cachedLogo(id);
  if (cached !== undefined) {
    return cached;
  }
  let value = '';
  try {
    value = await fetchLogo(id);
  } catch {
    value = '';
  }
  rememberLogo(id, value, value.length > 0 ? LOGO_CACHE_TTL_MS : LOGO_FAILURE_TTL_MS);
  return value;
}

module.exports = { catalog, logo };
