const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createVolcengineProvider } = require('../src/services/volcengineTtsProvider');
const { makeMp3 } = require('./helpers/mp3Fixtures');
const { httpTtsFixture } = require('./helpers/httpTtsFixture');

const provider = createVolcengineProvider({ allowPrivateEndpoint: true, resourceId: 'seed-tts-2.0' });
const apiKey = 'offline-single', appId = 'offline-app', accessKey = 'offline-access';
const audio = makeMp3(4);
test('豆包按认证模式发送请求，解码跨包、多行与结尾残行', async t => {
  const record = part => JSON.stringify({ code: 0, data: part.toString('base64') });
  const first = record(audio.subarray(0, 29));
  const tail = JSON.stringify({ code: 20000000, data: audio.subarray(29).toString('base64') });
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => {
    res.write(first.slice(0, 13));
    setImmediate(() => res.end(first.slice(13) + '\r\n\n' + tail));
  });
  for (const auth of [{ apiKey, appId, accessKey }, { appId, accessKey }]) {
    assert.deepEqual(await provider.synthesizeToFile({ text: '首句', outputPath, adapterOptions: { endpoint, ...auth } }),
      { duration: 0.096, bytes: audio.length });
    assert.deepEqual(fs.readFileSync(outputPath), audio);
    const { headers, body } = requests.at(-1);
    assert.equal(headers['x-api-key'], auth.apiKey);
    assert.equal(headers['x-api-app-id'], auth.apiKey ? undefined : appId);
    assert.equal(headers['x-api-access-key'], auth.apiKey ? undefined : accessKey);
    assert.equal(headers['x-api-resource-id'], 'seed-tts-2.0');
    assert.match(headers['x-api-request-id'], /^[0-9a-f-]{36}$/);
    assert.deepEqual(body, { user: { uid: 'ai-podcast-generator' }, req_params: { text: '首句', speaker: provider.defaultVoices.阿泽,
      audio_params: { format: 'mp3', sample_rate: 24000, bit_rate: 128000 } } });
  }
  assert.notEqual(requests[0].headers['x-api-request-id'], requests[1].headers['x-api-request-id']);
});

test('豆包使用原生语速，零值省略，并将自定义速率限制在 -50 到 100', async t => {
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res =>
    res.end(JSON.stringify({ code: 20000000, data: audio.toString('base64') })));
  for (const [rate, expected] of [['-10%', -10], ['+0%', undefined], [undefined, undefined], ['invalid', undefined],
    ['-900%', -50], ['+900%', 100]]) {
    await provider.synthesizeToFile({ text: '台词', rate, outputPath, adapterOptions: { endpoint, apiKey } });
    const params = requests.at(-1).body.req_params.audio_params;
    assert.equal(params.speech_rate, expected);
    assert.equal(Object.hasOwn(params, 'speech_rate'), expected !== undefined);
  }
});

test('豆包 NDJSON 即使已有音频也拒绝错误行、损坏数据及 HTTP 错误', async t => {
  let line, status;
  const { endpoint, outputPath } = await httpTtsFixture(t, res => { res.statusCode = status; res.end(line); });
  for (const [code, body, expected] of [
    [200, JSON.stringify({ data: audio.toString('base64') }) + '\n' +
      JSON.stringify({ code: 91, message: [apiKey, appId, accessKey, endpoint].join(' ') }), /状态码 91/],
    [401, '鉴权失败 ' + accessKey, /HTTP 401/], [200, 'xxx', /JSON/],
    [200, '{"code":20000000,"data":"b29wcw=="}', /MP3/],
  ]) {
    status = code;
    line = body;
    await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { endpoint, apiKey, appId, accessKey } }),
      e => expected.test(e.message) && [apiKey, appId, accessKey, endpoint].every(value => !e.message.includes(value)));
    assert.equal(fs.existsSync(outputPath), false);
  }
});

test('豆包缺凭据与取消，进行中的请求停止读取响应', async t => {
  const controller = new AbortController();
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => {
    res.write('{"data":"');
    setImmediate(() => controller.abort());
  });
  await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { endpoint, appId } }), { statusCode: 400 });
  await assert.rejects(provider.synthesizeToFile({ outputPath, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
  await assert.rejects(provider.synthesizeToFile({ signal: controller.signal, outputPath, adapterOptions: { endpoint, apiKey } }), { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.equal(fs.existsSync(outputPath), false);
});

test('豆包提前 EOF 不替换文件，收到成功码即返回并关闭长连接', async t => {
  let complete = false;
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const line = JSON.stringify({ code: 0, data: audio.toString('base64') }) + '\n';
  const { endpoint, outputPath } = await httpTtsFixture(t, res => {
    if (!complete) return res.end(line);
    res.on('close', closed);
    res.write(line + '{"code":20000000}');
  });
  const args = { outputPath, adapterOptions: { apiKey, endpoint, timeoutMs: 1000 } };
  fs.writeFileSync(outputPath, '原文件');
  await assert.rejects(provider.synthesizeToFile(args), /缺少成功结束码/);
  assert.equal(fs.readFileSync(outputPath, 'utf8'), '原文件');
  complete = true;
  await provider.synthesizeToFile(args);
  assert.deepEqual(fs.readFileSync(outputPath), audio);
  await disconnected;
});

test('跨包 NDJSON 单行缓存有上限', async t => {
  const { endpoint, outputPath } = await httpTtsFixture(t, res => res.end('x'.repeat(4 * 1024 * 1024 + 1)));
  await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { apiKey, endpoint } }), /响应行超过/);
  assert.ok(!fs.existsSync(outputPath));
});

test('豆包资源系列后缀和大小写均使用对应版本的默认音色', async t => {
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res =>
    res.end(JSON.stringify({ code: 20000000, data: audio.toString('base64') })));
  for (const [resourceId, voice] of [['seed-tts-1.0-concurr', 'zh_male_taocheng_uranus_bigtts'],
    ['SEED-TTS-1.0-concurr', 'zh_male_taocheng_uranus_bigtts'], ['seed-tts-2.0-concurr', 'zh_male_taocheng_uranus_bigtts']]) {
    await provider.synthesizeToFile({ outputPath, text: '你好', adapterOptions: { endpoint, apiKey, resourceId } });
    assert.equal(requests.at(-1).headers['x-api-resource-id'], /1\.0/.test(resourceId) ? 'seed-tts-2.0' : resourceId);
    assert.equal(requests.at(-1).body.req_params.speaker, voice);
  }
});

test('豆包 2.0 的情绪提示使用 additions JSON 字符串，旧资源和空情绪省略该字段', async t => {
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res =>
    res.end(JSON.stringify({ code: 20000000, data: audio.toString('base64') })));
  assert.deepEqual(provider.defaultVoices, { 阿泽: 'zh_male_taocheng_uranus_bigtts', 小晓: 'zh_female_vv_uranus_bigtts' });
  const restrainedCue = '用自然生动、略有兴致的播客聊天语气，克制平稳，切勿夸张惊呼或突然拔高音量';
  for (const [options, emotion, cue] of [
    [{}, ' 温暖 ', '用真诚温暖、娓娓道来的朋友聊天语气，音量清晰平稳不要压低变小'],
    [{ resourceId: 'seed-tts-2.0-concurr' }, '兴奋', restrainedCue],
    [{}, '惊讶', restrainedCue],
    [{}, '震惊', restrainedCue],
    [{}, '诚恳', '用自然生动的诚恳播客聊天语气，音量保持清晰平稳'],
    [{}, ' '], [{}, undefined],
    [{ resourceId: 'volc.service_type.10029' }, '好奇'],
    [{ resourceId: 'legacy-custom', speaker: 'zh_female_cancan_mars_bigtts' }, '好奇'],
  ]) {
    const { resourceId, speaker: voice } = options;
    await provider.synthesizeToFile({ outputPath, text: '你好', emotion, voice, adapterOptions: { endpoint, apiKey, resourceId } });
    const { req_params: params } = requests.at(-1).body;
    assert.equal(Object.hasOwn(params, 'additions'), cue !== undefined);
    if (cue) {
      assert.equal(typeof params.additions, 'string');
      assert.deepEqual(JSON.parse(params.additions), { disable_markdown_filter: true, context_texts: [cue] });
    }
  }
});

test('豆包 HTTP 客户端错误只请求一次，408 和 429 重试', async t => {
  const { synthesizeSentence } = require('../src/services/ttsService');
  let status;
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => res.writeHead(status).end());
  for (const [code, count] of [[413, 1], [414, 1], [415, 1], [408, 3], [429, 6]]) {
    status = code;
    const before = requests.length;
    const retries = [];
    await assert.rejects(synthesizeSentence({ text: '你好', provider, outputPath, adapterOptions: { endpoint, apiKey },
      rateLimitBackoffMs: [5, 5, 5, 5, 5], onRetry: info => retries.push(info) }),
    error => error.message.includes('HTTP ' + code) &&
      (count === 1 ? error.retryable === false : error.message.includes(`已尝试 ${count} 次`)));
    assert.equal(requests.length - before, count, 'HTTP ' + code);
    assert.deepEqual(retries.map(info => info.rateLimited), Array(count - 1).fill(code === 429));
  }
});

test('豆包 HTTP 200 中的参数、音色或授权错误只请求一次，并发限流仍重试', async t => {
  const { synthesizeSentence } = require('../src/services/ttsService');
  let record;
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => res.end(JSON.stringify(record) + '\n'));
  for (const [code, message, count] of [
    [40402003, 'text too long', 1], [45000001, '', 1], [45000002, '', 1], [45000010, '', 1],
    [45000000, 'speaker not granted for this resource', 1], [45000000, 'permission denied', 1],
    [45002001, 'no readable text', 1], [413, '', 1],
    [45000000, 'no permission to use concurrent resource seed-tts-1.0-concurr', 1],
    [45000000, 'concurrent resource not activated, QPS limit applies', 1],
    [45000000, '资源未开通，无法提高并发限制', 1],
    [45000000, 'concurrent resource seed-tts-1.0-concurr', 1],
    [45000000, 'Concurrent requests', 1],
    [45000000, 'Concurrency has reached the limit', 6],
    [45000000, 'Concurrent session quota exceeded', 6],
    [45000000, 'Concurrent request limit exceeded for this payload', 6],
    [45000000, 'Concurrent connection pool size limit reached', 6],
    [45000000, 'Concurrent resource quota upgrade requires permission', 1],
    [45000000, '并发数超过限制', 6],
    [45000000, 'permission denied for seed-tts-1.0-concurr', 1],
    [45000000, 'unauthorized for concurrent requests', 1],
    [45000000, 'Authentication failed for concurrent requests', 1],
    [45000000, 'Authentication failed: QPS limit exceeded', 1],
    [55000000, 'Authorization failed', 1],
    [55000000, '认证失败', 1],
    [45000000, 'request body too large', 1],
    [45000000, 'text length exceeds limit', 1],
    [45000000, 'payload size exceeds the rate limit', 1],
    [45000000, 'generic provider error', 1],
    [45000000, 'quota not enough for voice', 1], [45000000, 'resource concurrency limit exceeded', 6],
  ]) {
    record = { code, message };
    const before = requests.length;
    await assert.rejects(synthesizeSentence({ text: '你好', provider, outputPath, adapterOptions: { endpoint, apiKey },
      rateLimitBackoffMs: [5, 5, 5, 5, 5] }),
    error => error.message.includes(String(code)) &&
      (count === 1 ? error.retryable === false : error.message.includes('已尝试 6 次')));
    assert.equal(requests.length - before, count, message);
  }
});

test('完整的无权限错误即使缺少末尾换行且连接保活也只请求一次', async t => {
  const { synthesizeSentence } = require('../src/services/ttsService');
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res =>
    res.write('{"code":45000000,"message":"speaker not granted"}'));
  await assert.rejects(synthesizeSentence({ text: '你好', provider, outputPath, adapterOptions: { endpoint, apiKey, timeoutMs: 1000 } }),
    { statusCode: 502, retryable: false });
  assert.equal(requests.length, 1);
  assert.equal(fs.existsSync(outputPath), false);
});

const v3 = createVolcengineProvider({ allowPrivateEndpoint: true });
const v3Model = 'doubao-seed-tts-3.0';

test('豆包 3.0 默认音色、模型别名、旧配置回退与版本校验', () => {
  const { getTtsCredentials, resolveVoiceMapping } = require('../src/services/ttsCredentials');
  assert.equal(v3.model, v3Model);
  assert.deepEqual(v3.availableModels, [v3Model, 'seed-tts-2.0']);
  assert.equal(v3.availableVoices.length, 12);
  assert.equal(v3.availableVoices.filter(item => item.id.includes('_v3_')).length, 5);
  assert.deepEqual(v3.defaultVoices, { 阿泽: 'multi_male_taocheng_v3_uranus_bigtts', 小晓: 'multi_female_vv_v3_uranus_bigtts' });
  const options = getTtsCredentials(v3, { apiKey, model: 'seed-tts-3.0' });
  assert.equal(options.resourceId, v3Model);
  assert.equal(options.endpoint, 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech');
  assert.throws(() => getTtsCredentials(v3, { appId, accessKey, model: v3Model }), {
    statusCode: 400, message: '豆包语音 3.0 需使用新版 API Key，请改填 API Key 或切换为 2.0',
  });
  const old = getTtsCredentials(v3, { appId, accessKey, resourceId: 'seed-tts-1.0' });
  assert.equal(old.model, 'seed-tts-2.0');
  assert.equal(old.endpoint, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  assert.deepEqual(resolveVoiceMapping(v3, old.model, { 小晓: 'zh_female_cancan_mars_bigtts' }, old), provider.defaultVoices);
  for (const [model, wrong] of [[v3Model, provider.defaultVoices], [old.model, v3.defaultVoices]]) {
    assert.throws(() => resolveVoiceMapping(v3, model, wrong), /版本不匹配/);
    assert.equal(resolveVoiceMapping(v3, model, { 阿泽: 'S_copy' }).阿泽, 'S_copy');
  }
  const hash = (model, endpoint) => v3.getScopeHash(['S_copy'], { apiKey, model, endpoint });
  const custom = 'https://fixture.example/tts';
  assert.notEqual(hash(v3Model, custom), hash(old.model, custom));
  assert.notEqual(hash(v3Model, custom), hash(v3Model));
  assert.equal(hash(v3Model), hash('seed-tts-3.0'));
});

test('豆包 3.0 单向流跨包解析、请求体、语速、端点和鉴权', async t => {
  const part = JSON.stringify({ event: 'audio', audio: audio.subarray(0, 16).toString('base64') });
  const rest = JSON.stringify({ event: 'audio', data: audio.subarray(16).toString('base64') });
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => {
    res.write('{"event":"ready"}\n' + part.slice(0, 12));
    setImmediate(() => res.write(part.slice(12) + '\r\n' + rest + '\n{"event":"alignment"}\n' +
      '{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'));
  });
  const voice = 'S_copy 1';
  const path = '/api/v3/text-to-speech/S_copy%201/streaming';
  for (const [rate, speed, suffix, expected] of [
    [undefined, 1, '', path], ['-10%', 0.9, '/api/v3', path], ['-90%', 0.5, '/api/v3/text-to-speech/', path],
    ['+120%', 2, '/custom/streaming?mode=test', '/custom/streaming?mode=test'],
    ['+25%', 1.25, '/custom/{speaker}/streaming', '/custom/S_copy%201/streaming'],
  ]) {
    const before = requests.at(-1);
    await v3.synthesizeToFile({ text: '你好', rate, emotion: '兴奋', voice, outputPath,
      adapterOptions: { endpoint: endpoint + suffix, apiKey, appId, accessKey, timeoutMs: 2000 } });
    const { headers, body, url } = requests.at(-1);
    assert.equal(url, expected);
    assert.equal(headers['x-api-key'], apiKey);
    assert.equal(headers['content-type'], 'application/json');
    assert.match(headers['x-request-id'], /^[a-f0-9-]{36}$/);
    assert.notEqual(headers['x-request-id'], before?.headers['x-request-id']);
    assert.deepEqual(Object.keys(headers).filter(key => key.startsWith('x-api-')), ['x-api-key']);
    assert.deepEqual(body, { model_id: v3Model, text: '你好',
      output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 128000 }, voice_settings: { speed } });
    assert.deepEqual(fs.readFileSync(outputPath), audio);
  }
});

test('豆包 3.0 拒绝截断、异常结束、损坏音频和错误事件，脱敏且保留原文件', async t => {
  let stream;
  const { endpoint, outputPath } = await httpTtsFixture(t, res => res.end(stream));
  fs.writeFileSync(outputPath, '原文件');
  const part = JSON.stringify({ event: 'audio', audio: audio.toString('base64') }) + '\n';
  const error = (code, type, message = '') => part + JSON.stringify({ event: 'error', error: { code, type, message: message + apiKey + endpoint } });
  for (const [data, expected] of [
    [part, /提前结束/], [part + '{"event":"final","reason":"FAILED"}', /合成失败/],
    ['{"event":"audio","audio":"***"}\n{"event":"final"}', /base64/],
    ['{"event":"audio","audio":"YWJj"}\n{"event":"final"}', /MP3/],
    [error(429), { rateLimited: true, retryable: true }], [error('rate_limit_exceeded'), { rateLimited: true, retryable: true }],
    [error('concurrent_limit_exceeded'), { rateLimited: true, retryable: true }],
    [error('unlisted', 'rate_limit_error', 'permission denied '), { rateLimited: true, retryable: true }],
    [error('unlisted', 'payment_required', 'rate limited '), { retryable: false }],
    [error('voice_not_found'), { retryable: false }], [error('insufficient_credits'), { retryable: false }],
    [error(401), { retryable: false }], [error('permission_denied'), { retryable: false }],
  ]) {
    stream = data;
    const result = v3.synthesizeToFile({ outputPath, adapterOptions: { endpoint, apiKey } });
    await assert.rejects(result, expected);
    await assert.rejects(result, e => !e.message.includes(apiKey) && !e.message.includes(endpoint));
    assert.equal(fs.readFileSync(outputPath, 'utf8'), '原文件');
  }
});

test('切换模型时环境与表单的旧官方端点跟随版本，自定义服务保持凭据隔离', t => {
  const { getTtsCredentials } = require('../src/services/ttsCredentials');
  const env = process.env;
  for (const name of ['VOLCENGINE_TTS_ENDPOINT', 'VOLCENGINE_TTS_API_KEY']) {
    const value = env[name];
    t.after(() => { if (value === undefined) delete env[name]; else env[name] = value; });
  }
  const v2Url = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
  const v3Url = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
  env.VOLCENGINE_TTS_API_KEY = apiKey;
  for (const [model, from, to] of [[v3Model, v2Url, v3Url], ['seed-tts-2.0', v3Url, v2Url]]) {
    env.VOLCENGINE_TTS_ENDPOINT = from;
    assert.equal(getTtsCredentials(v3, { model }).endpoint, to);
    assert.equal(getTtsCredentials(v3, { model, endpoint: from + '/' }).endpoint, to);
  }
  const custom = 'https://proxy.example/tts';
  env.VOLCENGINE_TTS_ENDPOINT = custom;
  assert.equal(getTtsCredentials(v3, { model: v3Model }).endpoint, custom);
  assert.throws(() => getTtsCredentials(v3, { model: v3Model, endpoint: v3Url }), /对应凭据/);
});
