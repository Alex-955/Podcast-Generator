const { InputError, validateVoiceMapping } = require('./validation');
const { checkEndpoint } = require('./providerHttp');
const { DEFAULT_MIMO_ENDPOINT } = require('./mimoTtsProvider');
const { DEFAULT_MINIMAX_ENDPOINT } = require('./minimaxTtsProvider');
const { resolveVolcengineEndpoint, normalizeVolcengineModel, DEFAULT_VOLCENGINE_RESOURCE_ID,
  V3_KEY_REQUIRED, V1_RESOURCE, validateVolcengineVoice } = require('./volcengineTtsProvider');
const { resolveDefaultModel, DEFAULT_VOICES } = require('./ttsProvider');

function stringSetting(value) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new InputError('语音配置项必须是文本');
  return value.trim();
}

function normalizedEndpoint(value) {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//i.test(value) || url.username || url.password || url.hash) {
    throw new InputError('语音接口地址必须是有效的 HTTP 或 HTTPS 地址，且不能包含登录信息或片段');
  }
  return url.href;
}

function getTtsCredentials(provider, tts, previousModel) {
  const env = process.env;
  const volc = provider.id === 'volcengine';
  const mimo = provider.id === 'mimo';
  if (!volc && !mimo && provider.id !== 'minimax') return { model: provider.model };
  const requested = (volc && stringSetting(tts.resourceId)) || stringSetting(tts.model) || previousModel ||
    (volc && env.VOLCENGINE_TTS_RESOURCE_ID?.trim()) || resolveDefaultModel(provider);
  const model = volc ? normalizeVolcengineModel(requested) : requested;
  if (!/^[a-zA-Z0-9_.:-]{1,120}$/.test(model)) throw new InputError('语音模型或资源 ID 格式无效');
  const ownKey = stringSetting(tts.apiKey);
  const ownApp = stringSetting(tts.appId);
  const ownAccess = stringSetting(tts.accessKey);
  const configured = mimo ? env.MIMO_TTS_ENDPOINT : env.MINIMAX_TTS_ENDPOINT;
  const fallback = mimo ? DEFAULT_MIMO_ENDPOINT : DEFAULT_MINIMAX_ENDPOINT;
  const resolveEndpoint = value => normalizedEndpoint(volc ? resolveVolcengineEndpoint(model, value) : value || fallback);
  const serverEndpoint = resolveEndpoint(volc ? env.VOLCENGINE_TTS_ENDPOINT : configured);
  const endpoint = resolveEndpoint(stringSetting(tts.endpoint) || serverEndpoint);
  if (endpoint !== serverEndpoint && !ownKey && (!volc || !ownApp || !ownAccess)) {
    throw new InputError('使用自定义语音接口地址时请提供完整的对应凭据');
  }
  checkEndpoint(endpoint, env.ALLOW_PRIVATE_TTS_ENDPOINT === '1');
  if (!volc) {
    const apiKey = ownKey || (mimo ? env.MIMO_API_KEY : env.MINIMAX_API_KEY)?.trim();
    if (!apiKey) throw new InputError(`请先配置 ${mimo ? '小米 MiMo' : 'MiniMax'} 语音合成 API Key 后再生成`);
    return { apiKey, endpoint, model };
  }
  const apiKey = ownKey || (!(ownApp && ownAccess) && env.VOLCENGINE_TTS_API_KEY?.trim());
  const settings = { endpoint, model, resourceId: model };
  if (V1_RESOURCE.test(requested)) settings.resetLegacyVoices = true;
  if (apiKey) return { apiKey, ...settings };
  if (model === DEFAULT_VOLCENGINE_RESOURCE_ID) throw new InputError(V3_KEY_REQUIRED);
  const appId = ownApp || env.VOLCENGINE_TTS_APP_ID?.trim();
  const accessKey = ownAccess || env.VOLCENGINE_TTS_ACCESS_KEY?.trim();
  if (!appId || !accessKey) throw new InputError('请先配置火山引擎语音 API Key（或 AppID + Access Key）后再生成');
  return { appId, accessKey, ...settings };
}

function resolveVoiceMapping(provider, model, input, credentials) {
  const defaults = provider.defaultVoicesForModel?.(model) || provider.defaultVoices || DEFAULT_VOICES;
  const mapping = validateVoiceMapping(credentials?.resetLegacyVoices ? undefined : input, provider);
  const fallback = Object.values(defaults)[0];
  const voices = Object.fromEntries(['阿泽', '小晓'].map(name => [name, mapping?.[name] || defaults[name] || fallback]));
  if (provider.id === 'volcengine') {
    for (const voice of Object.values(voices)) validateVolcengineVoice(model, voice);
  }
  return voices;
}

module.exports = { getTtsCredentials, resolveVoiceMapping };
