const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createMimoProvider, DEFAULT_MIMO_ENDPOINT } = require('../src/services/mimoTtsProvider');
const { ProviderError } = require('../src/services/providerHttp');
const { httpTtsFixture } = require('./helpers/httpTtsFixture');
const { makeMp3 } = require('./helpers/mp3Fixtures');

const provider = createMimoProvider({ allowPrivateEndpoint: true });
const audio = makeMp3(10);
const apiKey = 'offline-mimo-key';
const completion = (data, finish_reason = 'stop') => ({ choices: [{ message: { audio: { data } }, finish_reason }] });

test('MiMo 九种预置音色使用 api-key、非流式 MP3 和独立的指令与朗读消息', async t => {
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res =>
    res.end(JSON.stringify(completion(audio.toString('base64')))));
  const voices = ['苏打', '白桦', '茉莉', '冰糖', 'Mia', 'Chloe', 'Milo', 'Dean', 'mimo_default'];
  assert.deepEqual(provider.availableVoices.map(v => v.id), voices);
  assert.deepEqual(provider.defaultVoices, { 阿泽: '苏打', 小晓: '茉莉' });
  assert.deepEqual(provider.availableModels, ['mimo-v2.5-tts']);
  assert.equal(provider.toneVersion, 'mimo-tone-v1');
  const text = '这是唯一需要朗读的内容。';
  for (const [i, voice] of voices.entries()) {
    const key = ['sk', 'tp', 'ttp'][i % 3] + '-fixture';
    const result = await provider.synthesizeToFile({ text, voice, rate: i ? '-10%' : '+0%', emotion: i ? '笑意' : '未知',
      outputPath, adapterOptions: { endpoint, apiKey: key } });
    assert.deepEqual(result, { bytes: audio.length, duration: 0.24 });
    assert.deepEqual(fs.readFileSync(outputPath), audio);
    const { headers, body } = requests.at(-1);
    assert.equal(headers['api-key'], key);
    assert.equal(headers.authorization, undefined);
    const direction = body.messages[0].content;
    assert.match(direction, i ? /笑意.*语速稍缓/ : /语速适中/);
    assert.ok(!direction.includes(text) && !direction.includes('未知'));
    assert.deepEqual(body, {
      model: 'mimo-v2.5-tts', stream: false, audio: { format: 'mp3', voice },
      messages: [{ role: 'user', content: direction }, { role: 'assistant', content: text }],
    });
  }
});

test('MiMo 缺少密钥、未知音色和预取消均不会发起请求', async t => {
  const { endpoint, outputPath, requests } = await httpTtsFixture(t, res => res.end());
  const args = { outputPath, adapterOptions: { endpoint, apiKey } };
  for (const voice of ['未知', 'mia', '苏打 ', '', 'S_copy', 'Mia2']) {
    await assert.rejects(provider.synthesizeToFile({ ...args, voice }), { statusCode: 400 });
  }
  await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { endpoint, apiKey: ' ' } }), { statusCode: 400 });
  await assert.rejects(provider.synthesizeToFile({ ...args, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(requests.length, 0);
});

test('MiMo 拒绝非法 Base64、缺失音频、无效 MP3、截断与内容过滤，不覆盖原文件', async t => {
  let response;
  const { endpoint, outputPath } = await httpTtsFixture(t, res => res.end(JSON.stringify(response)));
  const valid = audio.toString('base64');
  fs.writeFileSync(outputPath, audio);
  for (const [body, expected] of [
    [completion(undefined), /缺少音频/], [completion(''), /缺少音频/],
    [completion(valid + '!'), /Base64/], [completion('YR=='), /Base64/], [completion('YWJj'), /MP3/],
    [completion(valid, 'length'), /长度上限/], [completion(valid, 'content_filter'), /内容过滤/],
    [{ ...completion(valid), error: { code: 401, message: apiKey + endpoint } }, /合成失败/],
  ]) {
    response = body;
    await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { endpoint, apiKey } }), error =>
      error instanceof ProviderError && expected.test(error.message) && !error.message.includes(apiKey) && !error.message.includes(endpoint));
    assert.deepEqual(fs.readFileSync(outputPath), audio);
  }
});

test('MiMo HTTP 限流可重试，错误内容不回显，鉴权和参数错误不重试', async t => {
  let status;
  const { endpoint, outputPath } = await httpTtsFixture(t, res => res.writeHead(status).end(apiKey + endpoint));
  for (status of [400, 401, 403, 404, 429, 503]) {
    await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { endpoint, apiKey } }), error =>
      error instanceof ProviderError && error.message === 'HTTP ' + status &&
      error.retryable === (status === 429 || status === 503) && error.rateLimited === (status === 429));
  }
  assert.ok(!fs.existsSync(outputPath));
});

test('MiMo 响应超时和合成中取消不写入音频', async t => {
  const started = Promise.withResolvers();
  const { endpoint, outputPath } = await httpTtsFixture(t, res => {
    res.write('{');
    started.resolve();
  });
  const controller = new AbortController();
  const options = { endpoint, apiKey };
  const pending = provider.synthesizeToFile({ outputPath, signal: controller.signal, adapterOptions: options });
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(provider.synthesizeToFile({ outputPath, adapterOptions: { ...options, timeoutMs: 50 } }), /超时/);
  assert.ok(!fs.existsSync(outputPath));
});

test('MiMo 预置音色在官方端点共享缓存，自定义端点按地址与账户隔离', () => {
  assert.equal(DEFAULT_MIMO_ENDPOINT, 'https://api.xiaomimimo.com/v1/chat/completions');
  const scope = (endpoint, key = apiKey) => provider.getScopeHash(['苏打'], { endpoint, apiKey: key });
  const custom = 'https://gateway.example/v1/chat/completions';
  assert.equal(scope(), scope(DEFAULT_MIMO_ENDPOINT, 'other'));
  assert.notEqual(scope(), scope(custom));
  assert.notEqual(scope(custom), scope(custom, 'other'));
  assert.notEqual(scope(custom), scope(custom + '/other'));
});
