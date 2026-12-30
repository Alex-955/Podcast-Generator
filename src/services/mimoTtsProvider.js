const { speechScopeHash } = require('./ttsCache');
const { InputError } = require('./validation');
const { TtsCancelledError } = require('./edgeTtsAdapter');
const { checkChatCompletion, readJson, upstreamError } = require('./providerHttp');
const { synthesizeHttp } = require('./httpTts');

const DEFAULT_MIMO_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';
const DEFAULT_MIMO_MODEL = 'mimo-v2.5-tts';
const DEFAULT_MIMO_VOICES = { 阿泽: '苏打', 小晓: '茉莉' };
const TONE_RULE_VERSION = 'mimo-tone-v1';
const AVAILABLE_MIMO_VOICES = [
  { id: '苏打', name: '苏打（中文·男·阳光少年·阿泽推荐）', gender: 'male' },
  { id: '白桦', name: '白桦（中文·男·成熟男声）', gender: 'male' },
  { id: '茉莉', name: '茉莉（中文·女·知性女声·小晓推荐）', gender: 'female' },
  { id: '冰糖', name: '冰糖（中文·女·活泼少女）', gender: 'female' },
  { id: 'Mia', name: 'Mia（英文·女·Lively girl）', gender: 'female' },
  { id: 'Chloe', name: 'Chloe（英文·女·Sweet Dreamy）', gender: 'female' },
  { id: 'Milo', name: 'Milo（英文·男·Sunny boy）', gender: 'male' },
  { id: 'Dean', name: 'Dean（英文·男·Steady Gentle）', gender: 'male' },
  { id: 'mimo_default', name: 'mimo_default（默认·随集群变化）', gender: 'neutral' },
];

function isMimoVoice(voice) {
  return AVAILABLE_MIMO_VOICES.some(item => item.id === voice);
}

const TONES = new Map(Object.entries({
  好奇: '带一点好奇', 笑意: '带一点笑意', 兴奋: '稍显兴奋但不提高音量', 感慨: '略带感慨',
  认真: '认真清晰', 温和: '温和亲切', 平静: '平静从容', 疑惑: '略带疑惑', 温暖: '温暖柔和',
}));

function direction(rate, emotion) {
  const tone = TONES.get(emotion) || '轻松自然';
  const percent = /^([+-]?\d+(?:\.\d+)?)%$/.exec(rate);
  const speed = Number(percent?.[1]);
  const pace = speed < 0 ? '语速稍缓' : speed > 0 ? '语速稍快' : '语速适中';
  return `用${tone}、克制自然的播客聊天语气，${pace}、音量稳定。`;
}

async function readAudio(response, limit) {
  const body = await readJson(response, limit);
  if (body?.error) {
    const code = body.error.code;
    if (Number(code) === 429 || code === 'rate_limit_exceeded') {
      throw upstreamError('MiMo 语音请求限流，请稍后重试', true, { rateLimited: true });
    }
    throw upstreamError('MiMo 语音合成失败，请检查密钥、额度和参数', Number(code) >= 500);
  }
  checkChatCompletion(body, 'MiMo 语音合成');
  const encoded = body?.choices?.[0]?.message?.audio?.data;
  if (typeof encoded !== 'string' || !encoded) throw upstreamError('MiMo 响应缺少音频数据');
  const audio = Buffer.from(encoded, 'base64');
  const canonical = audio.toString('base64');
  if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) {
    throw upstreamError('MiMo 响应中的音频不是有效 Base64 数据');
  }
  return audio;
}

function createMimoProvider(options = {}) {
  return {
    id: 'mimo', name: '小米 MiMo TTS', requiresAuth: true, authModes: ['apiKey'],
    toneVersion: TONE_RULE_VERSION, model: options.model || DEFAULT_MIMO_MODEL,
    availableModels: [DEFAULT_MIMO_MODEL], availableVoices: AVAILABLE_MIMO_VOICES, defaultVoices: DEFAULT_MIMO_VOICES,
    getScopeHash(voices, overrides) {
      const credentials = { ...options, ...overrides };
      return speechScopeHash(credentials.endpoint || DEFAULT_MIMO_ENDPOINT, credentials, voices,
        AVAILABLE_MIMO_VOICES, DEFAULT_MIMO_ENDPOINT, TONE_RULE_VERSION);
    },
    async synthesizeToFile({ text, voice = DEFAULT_MIMO_VOICES.阿泽, rate, emotion, outputPath, signal, adapterOptions }) {
      if (signal?.aborted) throw new TtsCancelledError();
      const { apiKey, endpoint, model, timeoutMs, allowPrivateEndpoint, lookup } = { ...options, ...adapterOptions };
      if (typeof apiKey !== 'string' || !apiKey.trim()) throw new InputError('请先配置小米 MiMo 语音合成 API Key');
      if (!isMimoVoice(voice)) throw new InputError('请选择小米 MiMo 预置音色');
      return synthesizeHttp({
        name: 'MiMo', endpoint: endpoint || DEFAULT_MIMO_ENDPOINT, headers: { 'api-key': apiKey.trim() },
        body: {
          model: model || DEFAULT_MIMO_MODEL, stream: false,
          messages: [{ role: 'user', content: direction(rate, emotion) }, { role: 'assistant', content: text }],
          audio: { format: 'mp3', voice },
        },
        signal, timeoutMs, outputPath, readAudio, allowPrivateEndpoint, lookup,
      });
    },
  };
}

const mimoProvider = createMimoProvider();
module.exports = { DEFAULT_MIMO_ENDPOINT, DEFAULT_MIMO_MODEL, DEFAULT_MIMO_VOICES,
  AVAILABLE_MIMO_VOICES, isMimoVoice, createMimoProvider, mimoProvider };
