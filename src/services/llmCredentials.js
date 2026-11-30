const fs = require('node:fs');
const path = require('node:path');
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { atomicWrite } = require('./atomicWrite');
const { InputError, filterSensitivePath, ttsSecrets } = require('./validation');
const { checkEndpoint } = require('./providerHttp');
const { isPublicModel } = require('./publicModel');

const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const VERSIONED_BASE_PATH = /\/v\d+(?:alpha|beta)?(?:\/openai)?$/i;

function setting(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeBaseURL(value) {
  const url = URL.parse(setting(value));
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.href.includes('?') || url.href.includes('#')) return undefined;
  const pathname = url.pathname.replace(/\/+$/, '');
  url.pathname = VERSIONED_BASE_PATH.test(pathname) ? pathname : pathname + '/v1';
  return url.href;
}

function llmSecrets(payload, { apiKey, baseURL }, { includeDefaultBase = true } = {}) {
  const env = process.env;
  const urls = [baseURL, payload.baseURL, payload.visionBaseURL, env.LLM_BASE_URL, env.VISION_BASE_URL]
    .filter(url => includeDefaultBase || normalizeBaseURL(url) !== DEFAULT_BASE_URL + '/v1');
  const normalized = urls.map(normalizeBaseURL).filter(Boolean);
  const strippedV1 = normalized.filter(url => url.endsWith('/v1')).map(url => url.slice(0, -'/v1'.length));
  const paths = [process.cwd(), env.DATA_DIR, env.PODCASTS_DIR].map(filterSensitivePath).filter(Boolean);
  return [apiKey, payload.apiKey, payload.visionApiKey, env.DEEPSEEK_API_KEY, env.VISION_API_KEY,
    ...urls, ...normalized, ...strippedV1,
    ...ttsSecrets(payload?.tts ?? {}), ...paths];
}

function checkCallerKeyEndpoint(payload) {
  if (setting(payload.apiKey) && !setting(payload.baseURL)) {
    throw new InputError('填写自定义 API Key 时，请同时填写对应的接口地址（Base URL）');
  }
}

// The browser keeps only the approved name and its opaque reference. The data
// directory lock serializes first issuance; the same installation can reopen it.
function createModelReferences(dataDir) {
  const file = path.join(dataDir, '.lan-model-summary-key');
  let key;
  function loadKey(create) {
    if (key) return key;
    try {
      const bytes = fs.readFileSync(file);
      if (bytes.length === 32) key = bytes;
    } catch (error) {
      if (error.code !== 'ENOENT' || !create) return;
      const bytes = randomBytes(32);
      // A read-only data directory must not turn a successful provider test into an error.
      try { atomicWrite(file, bytes, 0o600); } catch { return; }
      key = bytes;
    }
    return key;
  }
  return {
    issue(name) {
      const secret = loadKey(true);
      if (!secret) return;
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, nonce);
      const encrypted = Buffer.concat([cipher.update(name, 'utf8'), cipher.final()]);
      return 'm1.' + Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
    },
    read(ref) {
      if (typeof ref !== 'string' || !/^m1\.[a-zA-Z0-9_-]{39,251}$/.test(ref)) return;
      const secret = loadKey(false);
      if (!secret) return;
      const bytes = Buffer.from(ref.slice(3), 'base64url');
      try {
        const decipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
      } catch {
        return;
      }
    },
  };
}

function checkPublicModel(model, sensitive) {
  if (!isPublicModel(model, sensitive)) throw new InputError('模型名称无效或包含敏感配置');
}

function checkModelInputs(payload, sensitive) {
  for (const key of ['model', 'visionModel']) {
    if (!Object.hasOwn(payload, key) || payload[key] === undefined) continue;
    const model = payload[key];
    if (typeof model !== 'string') throw new InputError('模型名称无效或包含敏感配置');
    if (model !== '') checkPublicModel(model, sensitive);
  }
}

function validateLlmSettings(payload, credentials) {
  const sensitive = llmSecrets(payload, credentials);
  checkModelInputs(payload, sensitive);
  const model = credentials.model || DEFAULT_MODEL;
  checkPublicModel(model, sensitive);
  const baseURL = normalizeBaseURL(credentials.baseURL);
  if (!baseURL) throw new InputError('模型接口地址无效');
  const allowPrivateEndpoint = baseURL === normalizeBaseURL(process.env.LLM_BASE_URL);
  checkEndpoint(baseURL, allowPrivateEndpoint);
  return { baseURL, model, sensitive, allowPrivateEndpoint };
}

function getCredentials(payload) {
  checkCallerKeyEndpoint(payload);
  const requestKey = setting(payload.apiKey);
  const apiKey = requestKey || setting(process.env.DEEPSEEK_API_KEY);
  const requestURL = setting(payload.baseURL);
  const serverURL = setting(process.env.LLM_BASE_URL) || DEFAULT_BASE_URL;
  if (!requestKey && requestURL) {
    const requestBase = normalizeBaseURL(requestURL);
    if (!requestBase || requestBase !== normalizeBaseURL(serverURL)) {
      throw new InputError('使用自定义接口地址时请提供对应的 API Key');
    }
  }
  return {
    apiKey,
    baseURL: requestKey ? requestURL : serverURL,
    model: setting(payload.model) || setting(process.env.LLM_MODEL) || undefined,
  };
}

module.exports = {
  DEFAULT_MODEL, createModelReferences, checkCallerKeyEndpoint, checkModelInputs, checkPublicModel, getCredentials, isPublicModel,
  llmSecrets, normalizeBaseURL, setting, validateLlmSettings,
};
