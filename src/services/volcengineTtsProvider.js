const { speechScopeHash } = require('./ttsCache');
const { randomUUID } = require('node:crypto');
const { InputError } = require('./validation');
const { TtsCancelledError } = require('./edgeTtsAdapter');
const { boundedChunks, upstreamError } = require('./providerHttp');
const { synthesizeHttp } = require('./httpTts');

const DEFAULT_VOLCENGINE_ENDPOINT = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const DEFAULT_VOLCENGINE_RESOURCE_ID = 'doubao-seed-tts-3.0';
const V2_ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const V2_MODEL = 'seed-tts-2.0';
const V3_KEY_REQUIRED = '豆包语音 3.0 需使用新版 API Key，请改填 API Key 或切换为 2.0';
const TONE_RULE_VERSION = 'tone-v2';
const DEFAULT_VOLCENGINE_VOICES = { 阿泽: 'multi_male_taocheng_v3_uranus_bigtts', 小晓: 'multi_female_vv_v3_uranus_bigtts' };
const V2_VOICES = { 阿泽: 'zh_male_taocheng_uranus_bigtts', 小晓: 'zh_female_vv_uranus_bigtts' };
const V1_RESOURCE = /^seed-tts-1\.0(?:-|$)/i;
const V2_RESOURCE = /^seed-tts-2\.0/i;
const V1_SPEAKER = /_(?:moon|mars|wvae)_bigtts$/i;

function normalizeVolcengineModel(model) {
  if (V1_RESOURCE.test(model)) return V2_MODEL;
  if (!model || /^(?:doubao-)?seed-tts-3\.0$/i.test(model)) return DEFAULT_VOLCENGINE_RESOURCE_ID;
  return model;
}

function resolveVolcengineEndpoint(model, configured) {
  const base = configured?.replace(/\/+$/, '');
  if (base && base !== V2_ENDPOINT && base !== DEFAULT_VOLCENGINE_ENDPOINT) return configured;
  return normalizeVolcengineModel(model) === DEFAULT_VOLCENGINE_RESOURCE_ID ? DEFAULT_VOLCENGINE_ENDPOINT : V2_ENDPOINT;
}

function streamingEndpoint(endpoint, speaker) {
  const url = URL.parse(endpoint);
  if (!url) throw new InputError('语音接口地址无效');
  const path = url.pathname.replace(/\/+$/, '');
  const encoded = encodeURIComponent(speaker);
  if (/%7Bspeaker%7D/i.test(path)) url.pathname = path.replace(/%7Bspeaker%7D/i, encoded);
  else if (!path || path.endsWith('/api/v3') || path.endsWith('/text-to-speech')) {
    const base = !path ? '/api/v3/text-to-speech' : path.endsWith('/api/v3') ? path + '/text-to-speech' : path;
    url.pathname = base + '/' + encoded + '/streaming';
  }
  return url.href;
}

function defaultVolcengineVoices(resourceId) {
  return normalizeVolcengineModel(resourceId) === DEFAULT_VOLCENGINE_RESOURCE_ID ? DEFAULT_VOLCENGINE_VOICES : V2_VOICES;
}

function validateVolcengineVoice(resourceId, voice) {
  if (voice.startsWith('S_')) return;
  const model = normalizeVolcengineModel(resourceId);
  const v3Voice = voice.includes('_v3_');
  if ((model === DEFAULT_VOLCENGINE_RESOURCE_ID && !v3Voice) ||
      (V2_RESOURCE.test(model) && (v3Voice || V1_SPEAKER.test(voice)))) {
    throw new InputError('所选音色与豆包语音资源版本不匹配');
  }
}

const AVAILABLE_VOLCENGINE_VOICES = [
  { id: DEFAULT_VOLCENGINE_VOICES.阿泽, name: '小天 3.0（明快青年男声·阿泽推荐）', gender: 'male' },
  { id: 'multi_male_m191_v3_uranus_bigtts', name: '云舟 3.0（沉稳播客男声）', gender: 'male' },
  { id: DEFAULT_VOLCENGINE_VOICES.小晓, name: 'Vivi 3.0（灵动自然女声·小晓推荐）', gender: 'female' },
  { id: 'multi_female_xiaohe_v3_uranus_bigtts', name: '小何 3.0（亲和对话女声）', gender: 'female' },
  { id: 'multi_female_tuanzi_v3_uranus_bigtts', name: '团子 3.0（清甜自然女声）', gender: 'female' },
  { id: 'zh_male_taocheng_uranus_bigtts', name: '小天 2.0（明快青年男声·阿泽推荐）', gender: 'male' },
  { id: 'zh_male_m191_uranus_bigtts', name: '云舟 2.0（沉稳播客男声）', gender: 'male' },
  { id: 'zh_male_liufei_uranus_bigtts', name: '刘飞 2.0（对话磁性男声）', gender: 'male' },
  { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0（灵动自然女声·小晓推荐）', gender: 'female' },
  { id: 'zh_female_xiaohe_uranus_bigtts', name: '小何 2.0（亲和对话女声）', gender: 'female' },
  { id: 'zh_female_cancan_uranus_bigtts', name: '知性灿灿 2.0（清亮拆解女声）', gender: 'female' },
  { id: 'zh_female_shuangkuaisisi_uranus_bigtts', name: '爽快思思 2.0（干脆活波女声）', gender: 'female' },
];

const DIRECTOR_CUES = new Map([
  ['平静 温和', '用平和柔和、自然松弛的播客聊天语气，音量适中清晰不要偏高'],
  ['笑意 开心', '用轻松自然、带点笑意的播客聊天语气，音量稳定清晰'],
  ['感慨 温暖 总结', '用真诚温暖、娓娓道来的朋友聊天语气，音量清晰平稳不要压低变小'],
  ['好奇 疑惑 追问', '用自然好奇、像朋友插话提问的轻松语气，音量清晰平稳'],
  ['兴奋 惊讶 震惊', '用自然生动、略有兴致的播客聊天语气，克制平稳，切勿夸张惊呼或突然拔高音量'],
  ['认真 分析', '用专注清楚、不端架子的日常聊天语气，音量平稳'],
].flatMap(([tags, cue]) => tags.split(' ').map(tag => [tag, cue])));

function permanentBusinessError(code, message) {
  if ([400, 401, 403, 404, 413, 422, 40402003, 45000001, 45000002, 45000010, 45001001, 45002001].includes(code)) return true;
  if (code === 45000000) {
    const denied = /\b(?:permission\s+denied|(?:no|without|lack(?:s|ing)?|requires?)\s+permission|access\s+denied|auth(?:entication|orization)?\s+fail\w*|unauthori[sz]ed|forbidden|not\s+(?:granted|allowed|authorized|found|supported|enabled|activated)|unsupported|not\s+exist|invalid\s+(?:token|key|app|credential|parameter|param|resource|speaker|voice|argument|request))\b|权限不足|无权限|没有权限|未开通|未授权|鉴权失败|认证失败|不支持|不存在/i.test(message);
    const oversized = /\b(?:too\s+(?:large|long)|too\s+many\s+(?:characters|tokens)|(?:body|payload|text|request)\s+(?:is\s+)?(?:too\s+)?(?:large|long|oversized)|(?:body|payload|text)\s+(?:size|length)\s+(?:limit\s+)?exceed\w*|(?:size|length)\s+exceed\w*)\b|请求体过大|文本过大|文本过长|超长/i.test(message);
    if (denied || oversized) return true;

    const throttled =
      /\brate[\s_-]*limit\w*|\bthrottl\w*|\btoo\s+many\s+requests\b|限流|请求过于频繁/i.test(message) ||
      (/\b(?:concurren(?:t|cy)|qps|rate)\b/i.test(message) && /\b(?:limit\w*|quota\w*|exceed\w*|reach(?:ed|ing)?|max(?:imum)?|full|exhaust\w*|too\s+high)\b/i.test(message)) ||
      (/(?:并发|频[率次]|qps)/i.test(message) && /(?:超限|超过|超额|上限|限制|已满|过高)/.test(message));
    return !throttled;
  }
  return /\bunauthori[sz]ed\b|\bforbidden\b|\bauth(?:entication|orization)?\s+fail\w*|\binvalid\s+(?:token|key|parameter|speaker)\b|鉴权失败|认证失败|参数错误/i.test(message);
}

const PERMANENT_ERROR_TYPES = new Set(['validation_error', 'invalid_request', 'authentication_error',
  'payment_required', 'authorization_error', 'not_found']);
const PERMANENT_ERROR_CODES = new Set(['missing_api_key', 'invalid_api_key', 'invalid_voice_id',
  'voice_access_denied', 'voice_not_found', 'insufficient_credits']);

function streamError(record) {
  const detail = record.error || record;
  const code = detail.code ?? record.code ?? record.error_code;
  const denied = () => upstreamError('豆包语音请求被拒绝，请检查 API Key、音色授权、额度和参数', false);
  const throttled = () => upstreamError('豆包语音请求限流，请稍后重试', true, { rateLimited: true });
  if (PERMANENT_ERROR_TYPES.has(detail.type)) return denied();
  if (detail.type === 'rate_limit_error') return throttled();
  if (PERMANENT_ERROR_CODES.has(code)) return denied();
  if (Number(code) === 429 || code === 'concurrent_limit_exceeded' || code === 'rate_limit_exceeded') return throttled();
  // Use untrusted diagnostics only for classification, never for the public message.
  const description = [code, detail.message, record.message, record.error_message, record.reason,
    typeof detail === 'string' && detail].join(' ').replace(/[_-]/g, ' ');
  if (permanentBusinessError(Number(code), description) ||
      /permission|not granted|access denied|invalid api key|unauthenticated|未授权|无权限|未开通/i.test(description)) return denied();
  if (!permanentBusinessError(45000000, description)) return throttled();
  return upstreamError('豆包语音合成失败');
}

async function readAudio(response, limit, v3 = false) {
  const chunks = [];
  function readLine(line) {
    if (!line.trim()) return;
    let obj;
    try { obj = JSON.parse(line); }
    catch { throw upstreamError('响应行不是有效 JSON'); }
    return consumeRecord(obj);
  }
  function consumeRecord(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw upstreamError('响应行格式无效');
    const event = obj.event ?? obj.type;
    if (v3) {
      if (event === 'error' || obj.error || (obj.code && obj.code !== 20000000)) throw streamError(obj);
      if (event === 'final') {
        if (obj.reason && obj.reason !== 'TTS_STREAM_FINAL_REASON_CLOSED') throw streamError(obj);
        return true;
      }
      if (event === 'ready' || event === 'alignment') return false;
      if (event !== 'audio') throw upstreamError('语音响应事件无效');
    } else if (obj.code !== undefined && obj.code !== 0 && obj.code !== 20000000) {
      const code = obj.code;
      const permanent = permanentBusinessError(code, typeof obj.message === 'string' ? obj.message : '');
      throw upstreamError(`状态码 ${Number.isSafeInteger(code) ? code : '未知'}：语音请求失败`, !permanent,
        { rateLimited: code === 45000000 && !permanent });
    }
    const encoded = v3 ? obj.audio ?? obj.data : obj.data;
    if (v3 && (typeof encoded !== 'string' || !encoded)) throw upstreamError('语音响应缺少音频分片');
    if (typeof encoded === 'string' && encoded.length) {
      const bytes = Buffer.from(encoded, 'base64');
      const canonical = bytes.toString('base64');
      if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) {
        throw upstreamError('响应中的音频不是有效 base64 数据');
      }
      chunks.push(bytes);
    }
    return !v3 && obj.code === 20000000;
  }
  let pending = [], size = 0;
  // Follow object boundaries across chunks so that an unterminated final line can
  // finish a keep-alive response. Parse at most once speculatively per line.
  let depth = 0, quoted = false, escaped = false, inspected = false;
  function closesObject(bytes) {
    if (inspected) return false;
    for (const byte of bytes) {
      if (escaped) escaped = false;
      else if (quoted && byte === 92) escaped = true;
      else if (byte === 34) quoted = !quoted;
      else if (!quoted && byte === 123) depth++;
      else if (!quoted && byte === 125 && --depth === 0) {
        inspected = true;
        return true;
      }
    }
    return false;
  }
  function append(bytes) {
    size += bytes.length;
    if (size > 4 * 1024 * 1024) throw upstreamError('语音响应行超过大小限制', false);
    if (bytes.length) pending.push(bytes);
  }
  for await (const chunk of boundedChunks(response, limit)) {
    let start = 0, end;
    while ((end = chunk.indexOf(10, start)) !== -1) {
      append(chunk.subarray(start, end));
      if (readLine(Buffer.concat(pending, size).toString())) return Buffer.concat(chunks);
      pending = [];
      size = depth = 0;
      inspected = quoted = escaped = false;
      start = end + 1;
    }
    const tail = chunk.subarray(start);
    append(tail);
    // Some servers send the complete last object without a delimiter and keep HTTP open.
    // Both a completion code and an error code end the stream without a newline.
    if (closesObject(tail)) {
      let record;
      try { record = JSON.parse(Buffer.concat(pending, size).toString()); }
      catch { /* The regular line parser reports malformed records at the delimiter or EOF. */ }
      const terminal = v3 ? ['final', 'error'].includes(record?.event ?? record?.type) : record?.code !== undefined && record.code !== 0;
      if (terminal && consumeRecord(record)) return Buffer.concat(chunks);
    }
  }
  if (size && readLine(Buffer.concat(pending, size).toString())) return Buffer.concat(chunks);
  throw upstreamError('语音响应提前结束，缺少成功结束码');
}

function createVolcengineProvider(options = {}) {
  const model = normalizeVolcengineModel(options.resourceId || options.model);
  return {
    id: 'volcengine', name: '火山引擎（豆包语音 V3）', requiresAuth: true, authModes: ['apiKey', 'appIdAccessKey'],
    toneVersion: TONE_RULE_VERSION,
    model, availableModels: [DEFAULT_VOLCENGINE_RESOURCE_ID, V2_MODEL],
    defaultVoices: defaultVolcengineVoices(model), defaultVoicesForModel: defaultVolcengineVoices, availableVoices: AVAILABLE_VOLCENGINE_VOICES,
    getScopeHash(voices, overrides) {
      const credentials = { ...options, ...overrides };
      const resource = normalizeVolcengineModel(overrides?.resourceId || overrides?.model || model);
      const official = resolveVolcengineEndpoint(resource);
      const scope = resource === DEFAULT_VOLCENGINE_RESOURCE_ID ? resource : TONE_RULE_VERSION;
      return speechScopeHash(resolveVolcengineEndpoint(resource, credentials.endpoint), credentials, voices, AVAILABLE_VOLCENGINE_VOICES, official, scope);
    },
    async synthesizeToFile({ text, voice, rate, emotion, outputPath, signal, adapterOptions }) {
      if (signal?.aborted) throw new TtsCancelledError();
      const { apiKey, appId, accessKey, endpoint: configured, timeoutMs, allowPrivateEndpoint, lookup } = { ...options, ...adapterOptions };
      const requested = adapterOptions?.resourceId || adapterOptions?.model || model;
      const resource = normalizeVolcengineModel(requested);
      const v3 = resource === DEFAULT_VOLCENGINE_RESOURCE_ID;
      const endpoint = resolveVolcengineEndpoint(resource, configured);
      if (v3 && !apiKey?.trim()) throw new InputError(V3_KEY_REQUIRED);
      if (!apiKey?.trim() && !(appId?.trim() && accessKey?.trim())) {
        throw new InputError('请先配置火山引擎语音 API Key（或 AppID + Access Key）后再生成');
      }
      const speaker = voice && !V1_RESOURCE.test(requested) ? voice : defaultVolcengineVoices(resource).阿泽;
      validateVolcengineVoice(resource, speaker);
      const percent = /^([+-]?\d+(?:\.\d+)?)%$/.exec(rate);
      const audioParams = { format: 'mp3', sample_rate: 24000, bit_rate: 128000 };
      if (v3) {
        const speed = percent ? Math.max(0.5, Math.min(2, 1 + Number(percent[1]) / 100)) : 1;
        return synthesizeHttp({
          name: '火山引擎', endpoint: streamingEndpoint(endpoint, speaker),
          headers: { 'X-Api-Key': apiKey, 'X-Request-Id': randomUUID() },
          body: { model_id: resource, text, output_format: audioParams, voice_settings: { speed } },
          signal, timeoutMs, outputPath, allowPrivateEndpoint, lookup,
          readAudio: (response, limit) => readAudio(response, limit, true),
        });
      }
      const speechRate = percent ? Math.max(-50, Math.min(100, Math.round(Number(percent[1])))) : 0;
      if (speechRate) audioParams.speech_rate = speechRate;
      const reqParams = { text, speaker, audio_params: audioParams };
      const cleanEmotion = typeof emotion === 'string' && emotion.trim();
      if (cleanEmotion && V2_RESOURCE.test(resource) && !V1_SPEAKER.test(speaker.toLowerCase())) {
        const cue = DIRECTOR_CUES.get(cleanEmotion) || `用自然生动的${cleanEmotion}播客聊天语气，音量保持清晰平稳`;
        reqParams.additions = JSON.stringify({ disable_markdown_filter: true, context_texts: [cue] });
      }
      const auth = apiKey?.trim() ? { 'X-Api-Key': apiKey } : { 'X-Api-App-Id': appId, 'X-Api-Access-Key': accessKey };
      return synthesizeHttp({
        name: '火山引擎', endpoint,
        headers: { ...auth, 'X-Api-Resource-Id': resource, 'X-Api-Request-Id': randomUUID() },
        body: {
          user: { uid: 'ai-podcast-generator' },
          req_params: reqParams,
        },
        signal, timeoutMs, outputPath, allowPrivateEndpoint, lookup, readAudio,
      });
    },
  };
}

const volcengineProvider = createVolcengineProvider();
module.exports = { normalizeVolcengineModel, resolveVolcengineEndpoint, V3_KEY_REQUIRED, V1_RESOURCE, validateVolcengineVoice, DEFAULT_VOLCENGINE_ENDPOINT, DEFAULT_VOLCENGINE_RESOURCE_ID, DEFAULT_VOLCENGINE_VOICES,
  AVAILABLE_VOLCENGINE_VOICES, createVolcengineProvider, volcengineProvider };
