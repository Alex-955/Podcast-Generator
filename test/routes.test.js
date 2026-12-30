const { articleUrl, extractRedirectedArticle } = require('./helpers/wechatVerification');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { extractArticle } = require('../src/services/extractor');
const { makeMp3 } = require('./helpers/mp3Fixtures');
const { completion, response } = require('./helpers/llmFixture');
const { browserFixture } = require('./helpers/browserFixture');
const { upstreamError } = require('../src/services/providerHttp');

const { version: currentVersion } = require('../package.json');
const apiKey = 'offline-credential';
const baseURL = 'https://offline-task.example';
const payload = { mode: 'text', content: '离线文章正文', apiKey, baseURL };
let root, publicDir, server, base, previousEnv;
let generate, llmRequest, observeProbe, synthesizeOverride, previewOverride;
const { getTtsProvider } = require('../src/services/ttsProvider');

test.before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-routes-'));
  publicDir = path.join(root, 'public');
  fs.mkdirSync(publicDir);
  for (const file of ['index.html', 'style.css', 'app.js', 'inputSource.js', 'audioEngine.js', 'icon.png']) {
    fs.writeFileSync(path.join(publicDir, file), file);
  }
  const settings = {
    DATA_DIR: path.join(root, 'data'), PODCASTS_DIR: path.join(publicDir, 'external-audio'),
    CORS_ORIGIN: 'https://one.example, https://two.example', DEEPSEEK_API_KEY: '', TTS_PROVIDER: '',
  };
  previousEnv = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  const { createApp } = require('../server');
  const app = createApp({
    publicDir, dataDir: path.join(publicDir, 'custom-data'),
    llmRequest: (...args) => llmRequest(...args),
    getTtsProviderById(id) {
      const provider = getTtsProvider(id);
      if (previewOverride) return { ...provider, synthesizeToFile: previewOverride };
      if (!observeProbe) return provider;
      return { ...provider, synthesizeToFile(args) { observeProbe(args); return provider.synthesizeToFile(args); } };
    },
    extractor(params, opts) {
      if (params.url === articleUrl) return extractRedirectedArticle(params, opts);
      if (params.url === 'https://offline.example/fail') {
        throw Object.assign(new Error('抓取错误 Bearer private-value'), { statusCode: 502 });
      }
      return extractArticle(params);
    },
    scriptGenerator: args => generate(args),
    ttsProvider: {
      id: 'offline', model: 'test',
      synthesizeToFile(args) {
        if (synthesizeOverride) return synthesizeOverride(args);
        const { outputPath } = args;
        const mp3 = makeMp3(10);
        fs.writeFileSync(outputPath, mp3);
        return { bytes: mp3.length, duration: 0.24 };
      },
    },
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function request(route, status, body, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(base + '/api/' + route, body === undefined ? { method } : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json();
  assert.equal(res.status, status, JSON.stringify(json));
  for (const secret of [apiKey, '"apiKey"', '"baseURL"', '"filePath"', root, 'private-value']) {
    assert.ok(!JSON.stringify(json).includes(secret));
  }
  if (status >= 400) {
    assert.equal(json.success, false);
    assert.ok(json.error);
  }
  return json;
}

async function updateEndpoint(t, options) {
  const app = require('../server').createApp({
    ...options, dataDir: path.join(root, 'update-check'), publicDir,
  });
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  return 'http://127.0.0.1:' + listener.address().port + '/api/update-check';
}

test('更新路由只解析明确的 force 值，检查器异常时仍返回 HTTP 200', async t => {
  const calls = [];
  const endpoint = await updateEndpoint(t, { updateChecker(options) {
    calls.push(options);
    throw new Error('private upstream detail');
  } });
  for (const [query, force] of [['', false], ['?force=1', true], ['?force=true', true],
    ['?force=0', false], ['?force=yes', false], ['?force=1&force=true', false]]) {
    const res = await fetch(endpoint + query);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      success: true, data: {
        currentVersion, checked: false, hasUpdate: false, offline: true,
        message: '暂无法连接更新服务，请稍后重试', downloadPageUrl: 'https://podcast.ai955.xyz/#onboarding',
        releaseUrl: 'https://github.com/Alex-955/Podcast-Generator/releases/latest', notes: [],
      },
    });
    assert.deepEqual(calls.at(-1), { force });
  }
});

test('更新路由使用注入的传输，离线重试可恢复，后续强制请求受节流', async t => {
  const calls = [];
  let online = false;
  const latestVersion = (Number(currentVersion.split('.')[0]) + 1) + '.0.0';
  const endpoint = await updateEndpoint(t, { updateFetcher(url, options) {
    calls.push([url, options]);
    if (!online) throw new Error('DNS failure');
    return { version: latestVersion, notes: ['更新说明'] };
  } });
  async function query(suffix = '') {
    const res = await fetch(endpoint + suffix, { headers: { Authorization: 'Bearer private-value' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { success, data } = await res.json();
    assert.equal(success, true);
    return data;
  }
  assert.equal((await query()).offline, true);
  online = true;
  const result = await query('?podcast=private-value');
  assert.deepEqual(result, {
    currentVersion, latestVersion, checked: true, hasUpdate: true, offline: false,
    source: 'official', notes: ['更新说明'], releaseDate: '', checkedAt: new Date(result.checkedAt).toISOString(),
    downloadPageUrl: 'https://podcast.ai955.xyz/#onboarding',
    releaseUrl: 'https://github.com/Alex-955/Podcast-Generator/releases/latest',
  });
  assert.deepEqual(await query('?force=1'), result);
  assert.equal(calls.length, 3);
  assert.equal(JSON.stringify(calls).includes('private-value'), false);
});

test('监听端口在未设置或空白时取 3456，保留显式的 0 和指定端口', () => {
  const { parsePort } = require('../server');
  for (const value of [undefined, '', '   ']) assert.equal(parsePort(value), 3456);
  assert.equal(parsePort('0'), 0);
  assert.equal(parsePort('4000'), 4000);
  for (const value of ['-1', '3.5', 'abc', '65536']) assert.throws(() => parsePort(value), RangeError);
});

test('健康、文章预览、CORS 白名单与上游错误脱敏', async () => {
  assert.equal((await request('health', 200)).status, 'ok');
  assert.deepEqual((await request('extract-article', 200, { rawText: ' 正文 ' })).data,
    { title: '', content: '正文', length: 2, truncated: false });
  await request('extract-article', 400, {});
  await request('extract-article', 400, { url: '这是正文' });
  await request('extract-article', 400, { rawText: 42 });
  await request('extract-article', 502, { url: 'https://offline.example/fail' });
  for (const [origin, allowed] of [['https://one.example', true], ['https://two.example', true], ['https://other.example', false]]) {
    const res = await fetch(base + '/api/health', { headers: { Origin: origin } });
    assert.equal(res.headers.get('access-control-allow-origin'), allowed ? origin : null);
  }
});

test('微信文章跳转验证页，预览接口返回人工导入标记', async () => {
  const result = await request('extract-article', 502, { url: articleUrl });
  assert.equal(result.code, 'WECHAT_ANTISPAM');
});

test('图片提取接口按顺序发送多张图片并返回结构化正文', async () => {
  const images = ['data:image/png;base64,YQ==', 'data:image/webp;base64,Yg=='];
  const visionBaseURL = 'https://offline-vision.example/API/v1/';
  const visionApiKey = 'offline-request-vision-token';
  let calls = 0;
  llmRequest = async (url, options) => {
    calls++;
    assert.equal(url, 'https://offline-vision.example/API/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer ' + visionApiKey);
    const { model, messages } = JSON.parse(options.body);
    assert.equal(model, 'vision-fixture');
    assert.deepEqual(messages[1].content.filter(item => item.type === 'image_url').map(item => item.image_url.url), images);
    const response = Readable.from([Buffer.from(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ title: '长截图', content: '第一段\n\n第二段' }) } }],
    }))]);
    return Object.assign(response, { statusCode: 200, headers: {} });
  };
  const result = await request('extract-image', 200, { images, visionApiKey, visionBaseURL, visionModel: 'vision-fixture' });
  assert.deepEqual(result, { success: true, data: { title: '长截图', content: '第一段\n\n第二段', length: 8, truncated: false,
    imageCount: 2, hasIssues: false, issueHint: '' } });
  assert.equal(calls, 1);
});

test('图片提取接口遮盖请求和服务端的视觉配置，拒绝无效请求与超限请求', async t => {
  const visionApiKey = 'offline-request-vision-secret';
  const visionBaseURL = 'https://caller-vision.example/private';
  const VISION_API_KEY = 'offline-server-vision-secret';
  const VISION_BASE_URL = 'https://server-vision.example/private';
  setEnv(t, { VISION_API_KEY, VISION_BASE_URL, VISION_MODEL: 'test-vision' });
  const images = ['data:image/jpeg;base64,YQ=='];
  const body = { images, visionApiKey, visionBaseURL, visionModel: 'test-vision' };
  const sensitive = [visionApiKey, visionBaseURL, VISION_API_KEY, VISION_BASE_URL];
  let calls = 0;
  llmRequest = async () => {
    calls++;
    throw upstreamError('识图失败 ' + sensitive.join(' '));
  };
  const failed = await request('extract-image', 502, body);
  assert.equal(failed.error, '识图失败 *** *** *** ***');
  for (const invalid of [[], '截图', ['data:image/gif;base64,YQ==']]) {
    const result = await request('extract-image', 400, { ...body, images: invalid });
    assert.ok(sensitive.every(value => !JSON.stringify(result).includes(value)));
  }
  const invalidJson = await fetch(base + '/api/extract-image', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body).slice(0, -1),
  });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error, '请求体必须是有效 JSON');
  const img = 'data:image/png;base64,' + 'A'.repeat(5.5 * 1024 * 1024);
  await request('extract-image', 502, { ...body, images: [img, img] });
  await request('extract-article', 413, { rawText: img + img });
  const oversized = await request('extract-image', 413, { ...body, padding: 'A'.repeat(25 * 1024 * 1024) });
  assert.ok(sensitive.every(value => !JSON.stringify(oversized).includes(value)));
  assert.equal(calls, 2);
});

test('任务入参、不存在资源、非法 ID 与移除的接口', async () => {
  for (const body of [
    { mode: 'text', content: '正文' }, { ...payload, mode: 'unknown' },
    { ...payload, content: 'https://example.com/a' }, { ...payload, mode: 'url', url: '非链接' },
    { ...payload, voiceMapping: { 阿泽: 'bad' } },
  ]) await request('tasks', 400, body);
  for (const route of ['tasks/missing', 'podcasts/missing']) await request(route, 404);
  for (const action of ['cancel', 'resume']) await request('tasks/missing/' + action, 404, {});
  for (const type of ['tasks', 'podcasts']) await request(type + '/..%2Fprivate', 400);
  for (const route of ['voices', 'bgm-list']) await request(route, 404);
  for (const route of ['generate-script', 'synthesize-podcast', 'one-click-generate']) await request(route, 404, {});
});

test('前端只公开指定的 GET/HEAD 文件，运行目录只通过音频路由公开 MP3', async () => {
  const audioDir = path.join(publicDir, 'external-audio', 'sample');
  const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.writeFileSync(path.join(audioDir, 'meta.json'), '{}');
  fs.writeFileSync(path.join(tasksDir, 'sample.json'), '{}');
  const bytes = makeMp3(2);
  fs.writeFileSync(path.join(audioDir, 'clip.mp3'), bytes);

  for (const route of ['/', '/index.html', '/style.css', '/app.js', '/inputSource.js', '/audioEngine.js', '/icon.png']) {
    const get = await fetch(base + route);
    assert.equal(get.status, 200);
    assert.equal(await get.text(), route === '/' ? 'index.html' : route.slice(1));
    const head = await fetch(base + route, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  const audio = await fetch(base + '/podcasts/sample/clip.mp3');
  assert.equal(audio.status, 200);
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), bytes);
  for (const route of ['/external-audio/sample/meta.json', '/custom-data/tasks/sample.json',
    '/EXTERNAL-AUDIO/sample/META.JSON', '/custom-data/tasks/%73ample.json', '/podcasts/sample/meta.json',
    '/external-audio/sample/clip.mp3', '/APP.JS', '/%61pp.js']) {
    assert.equal((await fetch(base + route)).status, 404, route);
  }
  for (const method of ['POST', 'OPTIONS']) assert.equal((await fetch(base + '/app.js', { method })).status, 404);
});

test('自动风格任务创建、排队、取消、续跑、轮询成品、历史与外置静态音频', async () => {
  const invalidStyle = '节目风格仅支持自动推荐（auto）、深度主讲（deep_dive）、轻松对谈（dialogue）或正反交锋（debate）';
  const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
  const taskFiles = () => fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir) : [];
  const before = taskFiles();
  for (const podcastStyle of [null, 123, 'unknown']) {
    assert.equal((await request('tasks', 400, { ...payload, podcastStyle })).error, invalidStyle);
  }
  for (const sourceType of [null, 123, 'other', '', ' \n ']) {
    assert.equal((await request('tasks', 400, { ...payload, sourceType })).error, '来源类型仅支持 url、text 或 image');
  }
  assert.deepEqual(taskFiles(), before);
  let recommendations = 0;
  llmRequest = async (url, { headers, body }) => {
    recommendations++;
    assert.equal(url, baseURL + '/v1/chat/completions');
    assert.equal(headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(JSON.parse(body).model, 'offline-model');
    return response(completion('{"style":"debate"}'));
  };
  generate = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('迟到的上游失败')), { once: true });
  });
  const { data: task } = await request('tasks', 202, { ...payload, podcastStyle: ' AUTO ', model: 'offline-model', sourceType: 'image' });
  const route = 'tasks/' + task.id;
  assert.equal(task.status, 'running');
  assert.equal(task.podcastStyle, 'auto');
  assert.equal(task.sourceType, 'image');
  const { data: waiting } = await request('tasks', 202, payload);
  assert.equal(waiting.queuePosition, 1);
  const listing = await request('tasks?limit=2', 200);
  assert.equal(listing.success, true);
  assert.deepEqual(listing.data.items.map(t => [t.id, t.status, t.queuePosition]),
    [[task.id, 'running', null], [waiting.id, 'queued', 1]]);
  assert.equal((await request('tasks/' + waiting.id + '/cancel', 200, {})).data.queuePosition, null);
  await request(route + '/resume', 409, {});
  assert.equal((await request(route + '/cancel', 200, {})).data.status, 'cancelled');
  await request(route + '/cancel', 409, {});
  assert.equal((await request(route, 200)).data.error, null);
  await request(route + '/resume', 400, {});
  const record = path.join(tasksDir, task.id + '.json');
  const checkpoint = fs.readFileSync(record, 'utf8');
  for (const podcastStyle of [null, 123, 'unknown']) {
    assert.equal((await request(route + '/resume', 400, { apiKey, baseURL, podcastStyle })).error, invalidStyle);
  }
  assert.equal(fs.readFileSync(record, 'utf8'), checkpoint);

  generate = async ({ podcastStyle }) => {
    assert.equal(podcastStyle, 'debate');
    return { podcastTitle: '路由测试', summary: '测试', dialogue: [{ speaker: '阿泽', text: '开场' }] };
  };
  assert.equal((await request(route + '/resume', 202, { apiKey, baseURL })).data.podcastStyle, 'debate');
  const deadline = performance.now() + 5000;
  let completed;
  do {
    completed = (await request(route, 200)).data;
    if (completed.status === 'completed') break;
    await delay(10);
  } while (performance.now() < deadline);
  assert.equal(completed.status, 'completed');
  const detail = (await request('podcasts/' + task.id, 200)).data;
  assert.deepEqual(completed.podcast, detail);
  assert.equal(detail.podcastStyle, 'debate');
  assert.equal(recommendations, 1);
  assert.equal(detail.sentences[0].startTime, 0);
  assert.equal(detail.sourceType, 'image');
  const { id, sourceType, ttsProvider, ttsModel, voiceMapping } = (await request('podcasts', 200)).data.items[0];
  assert.deepEqual({ id, sourceType, ttsProvider, ttsModel, voiceMapping }, {
    id: task.id, sourceType: 'image', ttsProvider: 'offline', ttsModel: 'test', voiceMapping: detail.voiceMapping,
  });
  for (const url of [detail.fullAudioUrl, detail.sentences[0].audioUrl]) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), makeMp3(10));
  }
  assert.ok(fs.existsSync(record));
  assert.ok(fs.existsSync(path.join(publicDir, 'external-audio', task.id, 'meta.json')));
  await request(route + '/resume', 409, { apiKey, baseURL });
  await request(route + '/cancel', 409, {});
});

test('删除接口只清除指定播客与任务，保留其他播客和语音缓存', async () => {
  const podcastsDir = path.join(publicDir, 'external-audio');
  const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
  const cacheDir = path.join(publicDir, 'custom-data', 'tts-cache');
  const target = path.join(podcastsDir, 'delete-target');
  const sibling = path.join(podcastsDir, 'delete-sibling');
  const taskFile = path.join(tasksDir, 'delete-target.json');
  const siblingFile = path.join(tasksDir, 'delete-sibling.json');
  const cacheFile = path.join(cacheDir, 'delete-retained.mp3');
  const backup = path.join(podcastsDir, 'import-backup');
  const strayTask = path.join(tasksDir, 'import-backup.json');
  const audio = makeMp3(2);
  for (const dir of [target, sibling, tasksDir, cacheDir, backup]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [target, sibling]) {
    fs.writeFileSync(path.join(dir, 'full_podcast.mp3'), audio);
    fs.writeFileSync(path.join(dir, 'meta.json'), '{}');
  }
  fs.symlinkSync(sibling, path.join(target, 'sibling-link'), 'dir');
  fs.writeFileSync(taskFile, JSON.stringify({ id: 'delete-target', status: 'completed', stage: 'done',
    input: { mode: 'text' }, progress: {}, sourceContent: '离线正文' }));
  fs.writeFileSync(siblingFile, '{}');
  fs.writeFileSync(cacheFile, audio);
  fs.writeFileSync(path.join(backup, 'original.txt'), '备份');
  fs.writeFileSync(strayTask, '{}');

  const remove = (id, status) => request('podcasts/' + id, status, undefined, 'DELETE');
  assert.equal((await remove('..%2Fdelete-target', 400)).error, '无效的资源 ID');
  assert.equal((await remove('delete-missing', 404)).error, '播客不存在');
  assert.equal((await remove('import-backup', 404)).error, '播客不存在');
  assert.equal(fs.readFileSync(path.join(backup, 'original.txt'), 'utf8'), '备份');
  assert.equal(fs.readFileSync(strayTask, 'utf8'), '{}');
  assert.deepEqual(await remove('delete-target', 200), { success: true, data: { id: 'delete-target', deleted: true } });
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(taskFile), false);
  assert.deepEqual(fs.readFileSync(path.join(sibling, 'full_podcast.mp3')), audio);
  assert.equal(fs.readFileSync(siblingFile, 'utf8'), '{}');
  assert.deepEqual(fs.readFileSync(cacheFile), audio);
  await remove('delete-target', 404);
  await request('podcasts/delete-target', 404);
  await request('podcasts/delete-sibling', 200);
});

test('生成中的任务拒绝删除，取消后可删除仅有任务记录的播客', async () => {
  generate = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const { data: task } = await request('tasks', 202, payload);
  const route = 'podcasts/' + task.id;
  try {
    assert.equal((await request(route, 409, undefined, 'DELETE')).error, '当前播客正在生成中，请先取消后再删除');
    const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
    const uppercase = task.id.toUpperCase();
    const aliasExists = fs.existsSync(path.join(tasksDir, uppercase + '.json'));
    await request('podcasts/' + uppercase, aliasExists ? 409 : 404, undefined, 'DELETE');
    assert.ok(fs.existsSync(path.join(tasksDir, task.id + '.json')));
  } finally {
    await request('tasks/' + task.id + '/cancel', 200, {});
  }
  assert.deepEqual((await request(route, 200, undefined, 'DELETE')).data, { id: task.id, deleted: true });
  await request('tasks/' + task.id, 404);
});

test('续跑时锁住原来以大写保存的任务文件和播客目录', { timeout: 10000 }, async () => {
  const id = 'restore-lower-id';
  const alias = id.toUpperCase();
  const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
  const podcastsDir = path.join(publicDir, 'external-audio');
  const upperFile = path.join(tasksDir, alias + '.json');
  const lowerFile = path.join(tasksDir, id + '.json');
  const upperDir = path.join(podcastsDir, alias);
  fs.mkdirSync(upperDir, { recursive: true });
  const marker = path.join(upperDir, 'original.mp3');
  fs.writeFileSync(marker, makeMp3(2));
  const record = { id, status: 'failed', stage: 'script', input: { mode: 'text' }, progress: {}, sourceContent: '离线正文' };
  fs.writeFileSync(upperFile, JSON.stringify(record));
  const isAlias = fs.existsSync(lowerFile);
  if (!isAlias) fs.copyFileSync(upperFile, lowerFile);
  let started;
  const enteredScript = new Promise(resolve => { started = resolve; });
  generate = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started();
  });

  await request('tasks/' + id + '/resume', 202, { apiKey, baseURL });
  try {
    await enteredScript;
    if (isAlias) {
      // Atomic checkpoint writes can adopt the lowercase spelling during resume.
      const intermediate = path.join(tasksDir, id + '.tmp');
      fs.renameSync(lowerFile, intermediate);
      fs.renameSync(intermediate, upperFile);
    }
    assert.ok(fs.readdirSync(tasksDir).includes(alias + '.json'));
    const checkpoint = fs.readFileSync(upperFile, 'utf8');
    assert.equal(JSON.parse(fs.readFileSync(lowerFile)).status, 'running');
    assert.equal(JSON.parse(checkpoint).id, id);
    await request('podcasts/' + alias, isAlias ? 409 : 404, undefined, 'DELETE');
    assert.equal(fs.readFileSync(upperFile, 'utf8'), checkpoint);
    assert.deepEqual(fs.readFileSync(marker), makeMp3(2));
  } finally {
    await request('tasks/' + id + '/cancel', 200, {});
  }
});

test('删除鉴权使用套接字回环地址或配置的管理令牌', async t => {
  const { createApp, isLoopbackAddress } = require('../server');
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(address), true);
  for (const address of ['127.0.0.2', '192.168.0.10', '::ffff:192.168.0.10', undefined]) assert.equal(isLoopbackAddress(address), false);
  const configuredToken = 'fixture-admin-secret';
  const wrongToken = 'fixture-incorrect-secret';
  const xHeader = 'fixture-x-secret';
  const authHeader = 'fixture-auth-secret';
  const calls = [];
  async function listen(options) {
    const app = createApp({ ...options, taskManager: {
      deletePodcast(id) {
        calls.push(id);
        if (id === 'redaction') throw Object.assign(new Error([configuredToken, xHeader, authHeader].join(' ')), { statusCode: 409 });
        return { id, deleted: true };
      },
    } });
    const local = app.listen(0, '127.0.0.1');
    await once(local, 'listening');
    t.after(() => new Promise(resolve => local.close(resolve)));
    return async (id, status, headers = {}) => {
      const res = await fetch('http://127.0.0.1:' + local.address().port + '/api/podcasts/' + id, { method: 'DELETE', headers });
      const json = await res.json();
      assert.equal(res.status, status);
      for (const token of [configuredToken, wrongToken, xHeader, authHeader]) assert.ok(!JSON.stringify(json).includes(token));
      return json;
    };
  }
  const local = await listen({ adminToken: configuredToken });
  assert.equal((await local('loopback', 200)).data.deleted, true);
  assert.deepEqual(await local('redaction', 409, { 'X-Admin-Token': xHeader, Authorization: 'Bearer ' + authHeader }),
    { success: false, error: '*** *** ***' });
  const nonLoopback = { isLoopbackRequest: () => false };
  const defaultRemote = await listen({ ...nonLoopback, adminToken: '' });
  const spoofed = { 'X-Forwarded-For': '127.0.0.1', Host: 'localhost' };
  for (const headers of [{}, spoofed]) {
    assert.deepEqual(await defaultRemote('remote', 403, headers), { success: false,
      error: '为保护本地播客，局域网设备默认禁止删除历史播客，请在启动服务的电脑本机删除' });
  }
  setEnv(t, { ADMIN_TOKEN: ` ${configuredToken} ` });
  const managedRemote = await listen(nonLoopback);
  for (const headers of [{}, { 'X-Admin-Token': wrongToken }, { Authorization: 'Bearer ' + wrongToken }, spoofed]) {
    assert.deepEqual(await managedRemote('remote', 403, headers), { success: false,
      error: '局域网客户端无权删除本地播客，请在本机操作或提供有效管理令牌' });
  }
  for (const [id, headers] of [['bearer', { Authorization: 'Bearer ' + configuredToken }],
    ['admin-header', { 'X-Admin-Token': configuredToken }]]) {
    assert.deepEqual(await managedRemote(id, 200, headers), { success: true, data: { id, deleted: true } });
  }
  assert.deepEqual(calls, ['loopback', 'redaction', 'bearer', 'admin-header']);
});

test('语音服务目录实时报告配置状态，创建任务同步拒绝缺失凭据与端点错配', async t => {
  const env = {
    TTS_PROVIDER: 'minimax', MIMO_API_KEY: '', MINIMAX_API_KEY: '', MINIMAX_TTS_ENDPOINT: 'https://minimax-private.example/speech',
    VOLCENGINE_TTS_API_KEY: '', VOLCENGINE_TTS_APP_ID: '', VOLCENGINE_TTS_ACCESS_KEY: '',
    VOLCENGINE_TTS_ENDPOINT: 'https://volc-private.example/speech',
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const list = async () => {
    const response = await fetch(base + '/api/tts/providers');
    assert.equal(response.status, 200);
    const { success, data } = await response.json();
    assert.equal(success, true);
    assert.equal(data.defaultProvider, 'minimax');
    assert.deepEqual(data.items.map(p => p.id), ['edge', 'minimax', 'volcengine', 'mimo']);
    for (const value of [env.MINIMAX_TTS_ENDPOINT, env.VOLCENGINE_TTS_ENDPOINT, 'fake-mini-key', 'fake-app-id', 'fake-access-key']) {
      assert.ok(!JSON.stringify(data).includes(value));
    }
    return data.items.map(p => p.serverConfigured);
  };
  assert.deepEqual(await list(), [true, false, false, false]);
  await request('tasks', 400, payload);
  for (const provider of ['minimax', 'volcengine', 'mimo', 'missing']) await request('tasks', 400, { ...payload, tts: { provider } });
  Object.assign(process.env, { MINIMAX_API_KEY: 'fake-mini-key', VOLCENGINE_TTS_APP_ID: 'fake-app-id', VOLCENGINE_TTS_ACCESS_KEY: 'fake-access-key' });
  assert.deepEqual(await list(), [true, true, true, false]);
  const endpoint = 'https://other-offline.example/audio';
  for (const tts of [{ provider: 'minimax' }, { provider: 'volcengine' }, { provider: 'volcengine', appId: 'own-app' },
    { provider: 'volcengine', accessKey: 'own-access' }]) {
    const error = await request('tasks', 400, { ...payload, tts: { ...tts, endpoint } });
    assert.ok(!JSON.stringify(error).includes(endpoint));
  }
  await request('tasks', 400, { ...payload, tts: { provider: 'minimax', apiKey: 'own-key', endpoint: 'file:///tmp/' } });
});

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    process.env[name] = value;
  }
}

test('模型配置目录屏蔽误填为模型名称的带空白凭据', async t => {
  const secret = 'misconfigured-credential';
  setEnv(t, { MINIMAX_API_KEY: '  ' + secret + '  ', MINIMAX_TTS_MODEL: secret });
  const { data } = await (await fetch(base + '/api/tts/providers')).json();
  assert.equal(data.items.find(item => item.id === 'minimax').defaultModel, 'speech-2.8-turbo');
  assert.ok(!JSON.stringify(data).includes(secret));
});

test('当前使用摘要独立报告服务端 Key 的接口绑定和模型名校验，仅返回两个布尔值', async t => {
  const endpoint = 'https://gateway.invalid/private-alpha';
  const otherEndpoint = 'https://gateway.invalid/private-beta';
  const serverKey = 'offline-server-key';
  const voiceKey = 'offline-voice-key';
  setEnv(t, { LLM_BASE_URL: endpoint, LLM_MODEL: '', DEEPSEEK_API_KEY: '', MINIMAX_API_KEY: voiceKey });
  async function check(body, serverConfigured, modelValid) {
    const result = await request('llm/config-status', 200, body);
    assert.deepEqual(result, { success: true, data: { serverConfigured, modelValid } });
  }
  await check({ baseURL: endpoint, apiKey: 'ignored-fixture-key' }, false, true);
  process.env.DEEPSEEK_API_KEY = serverKey;
  await check({}, true, true);
  await check({ baseURL: '', model: '' }, true, true);
  await check({ baseURL: endpoint + '/v1/', model: 'vendor/model:fast' }, true, true);
  await check({ baseURL: otherEndpoint, model: 'vendor/model:fast' }, false, true);
  await check({ baseURL: otherEndpoint, model: serverKey }, false, false);
  await check({ baseURL: otherEndpoint, apiKey: 'offline-client-key', model: 'offline-client-key' }, false, false);
  await check({ baseURL: endpoint, model: 'a'.repeat(160) }, true, true);
  for (const model of [null, 42, false, {}, [], ' ', 'file:local', 'vendor/../model', 'a'.repeat(161),
    serverKey, 'vendor/' + voiceKey, 'sk-abcdef']) {
    await check({ baseURL: endpoint, model }, true, false);
  }
  process.env.LLM_MODEL = serverKey;
  await check({ baseURL: '', model: '' }, true, false);
  await check({ baseURL: otherEndpoint, model: 'vendor/model:fast' }, false, true);
});

function modelSummaries(page) {
  const button = page.id('btnSettings');
  return [page.id('settingsModelLabel').textContent, page.id('activeLlmSummary').textContent,
    button.title, button.getAttribute('aria-label')];
}

test('四处当前使用摘要等待本机校验，保存、重开和旧配置恢复都使用校验结果', async t => {
  const serverKey = '07f65e13-761b-45d6-a8fb-919a713d4a92';
  const endpoint = 'https://gateway.invalid/private-alpha';
  setEnv(t, { DEEPSEEK_API_KEY: serverKey, LLM_BASE_URL: endpoint, LLM_MODEL: '' });

  function open(storage) {
    let pending;
    const page = browserFixture('index', { storage, fetchData(url, opts) {
      if (url !== '/api/llm/config-status') return { items: [] };
      pending = { ...Promise.withResolvers(), opts };
      return pending.promise;
    } });
    async function confirm(expectedBody) {
      assert.ok(pending, '工作台应请求本机校验');
      const { opts, resolve } = pending;
      assert.deepEqual(JSON.parse(opts.body), expectedBody);
      const response = await fetch(base + '/api/llm/config-status', opts);
      assert.equal(response.status, 200);
      const { data } = await response.json();
      resolve(data);
      await new Promise(done => setImmediate(done));
    }
    return { page, confirm };
  }

  async function check(ui, baseURL, model, valid) {
    const { page } = ui;
    const dot = page.id('apiKeyStatusDot').classList;
    for (const text of modelSummaries(page)) assert.ok(!text.includes(model), '确认前回显了原值');
    assert.equal(dot.contains('is-configured'), false);
    await ui.confirm({ baseURL, model });
    for (const text of modelSummaries(page)) {
      assert.ok(!text.includes('gateway.invalid') && !text.includes(serverKey));
      if (valid) assert.ok(text.includes(model));
      else {
        assert.match(text, /模型名称无效/);
        assert.ok(!text.includes(model));
      }
    }
    assert.equal(dot.contains('is-configured'), valid);
  }

  const saved = new Map();
  await t.test('服务端假 Key 误填模型后保存并重开', async () => {
    const ui = open(saved);
    await ui.page.start();
    await ui.confirm({});
    await ui.page.id('btnSettings').fire('click');
    const address = ui.page.id('settingBaseUrl');
    address.value = endpoint;
    await address.fire('input');
    assert.equal(ui.page.id('settingApiKey').value, '');
    const model = ui.page.id('settingModel');
    model.value = serverKey;
    await model.fire('input');
    const saving = ui.page.id('settingsForm').fire('submit');
    await new Promise(done => setImmediate(done));
    await check(ui, endpoint, serverKey, false);
    await saving;
    assert.equal(ui.page.id('settingsModal').classList.contains('hidden'), true);
    const reopened = open(saved);
    await reopened.page.start();
    await check(reopened, endpoint, serverKey, false);
  });

  await t.test('客户端空 Key 从旧配置恢复服务端假 Key', async () => {
    const ui = open(new Map(Object.entries({ ai_podcast_baseurl: endpoint, ai_podcast_model: serverKey })));
    await ui.page.start();
    await check(ui, endpoint, serverKey, false);
  });

  await t.test('自定义模型名和长度边界与服务端一致', async () => {
    const customBase = 'https://other-gateway.invalid/private-beta';
    for (const [model, valid] of [['tenant/MASK-ENCODER-v2', true], ['publisher/family/model-v2', true],
      ['publisher/model:free', true], ['vendor/model-2026-11-30', true], ['vendor/model-v2.4.1', true],
      ['m'.repeat(159), true], ['m'.repeat(160), true], ['m'.repeat(161), false]]) {
      const ui = open(new Map(Object.entries({ ai_podcast_baseurl: customBase, ai_podcast_model: model,
        ai_podcast_apikey: 'offline-client-fixture' })));
      await ui.page.start();
      await check(ui, customBase, model, valid);
    }
  });
});

test('局域网工作台保存并重开配置，四处模型摘要和状态点一致，自动请求不含候选原文或 Key', async t => {
  const hostname = '192.0.2.17';
  const serverKey = '52af671b-fc21-4cbf-9449-6046a60c49f1';
  const clientKey = 'f73c42ef-5a8d-48c1-a64b-5acba44ea5ec';
  const serverURL = 'https://server-gateway.invalid/private-alpha';
  const clientURL = 'https://client-gateway.invalid/private-beta';
  setEnv(t, { LLM_BASE_URL: serverURL, LLM_MODEL: '', DEEPSEEK_API_KEY: serverKey });

  const upstream = t.mock.fn(async () => response(completion('ok')));
  const dataDir = fs.mkdtempSync(path.join(root, 'lan-summary-'));
  async function listen(port) {
    const app = require('../server').createApp({ dataDir, taskManager: {}, isLoopbackRequest: () => false, llmRequest: upstream });
    const server = app.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server;
  }
  let lastSealedRequest;
  let listener = await listen(0);
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const port = listener.address().port;
  const host = hostname + ':' + port;

  async function post(url, options) {
    // Only Host and Origin use the LAN address. The socket stays on loopback.
    const req = require('node:http').request({ host: '127.0.0.1', port, path: url, method: options.method, agent: false,
      headers: { ...options.headers, Host: host, Origin: 'http://' + host, 'Sec-Fetch-Site': 'same-origin' } });
    const received = once(req, 'response');
    req.end(options.body);
    const [res] = await received;
    const json = await require('node:stream/consumers').json(res);
    assert.equal(res.statusCode, 200);
    assert.equal(json.success, true);
    return { res, json };
  }

  function open(storage, model) {
    const requests = [];
    const pending = [];
    const page = browserFixture('index', { storage, hostname, fetchData(url, options) {
      requests.push([url, options]);
      if (!['/api/llm/summary-public-key', '/api/llm/config-status/lan'].includes(url)) return { items: [] };
      const reply = Promise.withResolvers();
      pending.push({ options, url, reply });
      return reply.promise;
    } });

    async function confirm() {
      while (pending.length) {
        const { options, url, reply } = pending.shift();
        const { res, json } = await post(url, options);
        assert.equal(res.headers['cache-control'], 'no-store');
        assert.deepEqual(Object.keys(json).sort(), ['data', 'success']);
        if (url === '/api/llm/summary-public-key') {
          assert.deepEqual(Object.keys(json.data), ['publicKey']);
          assert.equal(Buffer.from(json.data.publicKey, 'base64').length, 32);
        } else {
          assert.deepEqual(Object.keys(json.data).sort(), ['modelValid', 'serverConfigured']);
          assert.ok(Object.values(json.data).every(value => typeof value === 'boolean'));
          const sealed = JSON.parse(options.body);
          assert.deepEqual(Object.keys(sealed).sort(), ['box', 'nonce', 'sender']);
          lastSealedRequest = options;
        }
        reply.resolve(json.data);
        await new Promise(resolve => setImmediate(resolve));
      }
      for (const [url, options] of requests) {
        const wire = JSON.stringify([url, options]);
        assert.ok(!['/api/llm/test', '/api/llm/models'].includes(url), '普通保存或重开不应调用厂商');
        for (const value of [model, serverKey, clientKey, serverURL, clientURL, process.env.DEEPSEEK_API_KEY].filter(Boolean)) {
          assert.ok(!wire.includes(value) && !wire.includes(encodeURIComponent(value)), '自动请求泄露了候选原文或 Key');
        }
      }
    }
    return { page, confirm };
  }

  async function check(ui, model, valid) {
    const { page } = ui;
    function assertPrivate() {
      for (const text of modelSummaries(page)) {
        for (const value of [serverKey, clientKey, serverURL, clientURL, process.env.DEEPSEEK_API_KEY].filter(Boolean)) {
          assert.ok(!text.includes(value));
        }
        if (!valid) assert.ok(!text.includes(model));
      }
      if (!valid) assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), false);
    }
    assertPrivate();
    assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), false);
    for (const text of modelSummaries(page)) assert.ok(!text.includes(model), '确认前不应回显模型名');
    await ui.confirm();
    assertPrivate();
    for (const text of modelSummaries(page)) {
      if (valid) assert.ok(text.includes(model), '已配置的模型应显示在四处摘要');
      else assert.match(text, /模型名称无效/);
    }
    assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), valid);
  }

  async function save(storage, model, key, url, valid) {
    const ui = open(storage, model);
    await ui.page.start();
    await ui.confirm();
    await ui.page.id('btnSettings').fire('click');
    for (const [id, value] of [['settingBaseUrl', url], ['settingApiKey', key], ['settingModel', model]]) {
      const field = ui.page.id(id);
      field.value = value;
      await field.fire('input');
    }
    const saving = ui.page.id('settingsForm').fire('submit');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.page.id('settingsModal').classList.contains('hidden'), true);
    await check(ui, model, valid);
    await saving;
  }

  async function reopen(storage, model, valid) {
    const ui = open(storage, model);
    await ui.page.start();
    await check(ui, model, valid);
  }

  await t.test('工作台按顺序加载实际交付的加密脚本和模型校验脚本', async () => {
    const origin = 'http://127.0.0.1:' + port;
    const html = await (await fetch(origin)).text();
    const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(match => match[1]);
    for (const [asset, source] of [['model-box.js', 'tweetnacl/nacl-fast.min.js'],
      ['publicModel.js', '../src/services/publicModel']]) {
      assert.ok(scripts.includes(asset) && scripts.indexOf(asset) < scripts.indexOf('app.js'));
      const res = await fetch(origin + '/' + asset);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /javascript/);
      assert.equal(await res.text(), fs.readFileSync(require.resolve(source), 'utf8'));
    }
  });

  await t.test('未选模型时按服务端默认模型及当前接口绑定决定状态', async t => {
    setEnv(t, { LLM_MODEL: '' });
    for (const [url, defaultModel, expected] of [[serverURL, 'publisher/model', true],
      [clientURL, 'publisher/model', false], [serverURL, serverKey, false]]) {
      process.env.LLM_MODEL = defaultModel;
      const ui = open(new Map([['ai_podcast_baseurl', url]]), '');
      await ui.page.start();
      await ui.confirm();
      assert.equal(ui.page.id('apiKeyStatusDot').classList.contains('is-configured'), expected);
      for (const text of modelSummaries(ui.page)) {
        assert.ok(!text.includes(serverKey) && !text.includes(url));
        assert.match(text, expected ? /服务端默认模型/ : /尚未配置|模型名称无效/);
      }
    }
  });

  const cases = [];
  for (const model of ['publisher/model:free', 'tenant/MASK-ENCODER-v2']) {
    cases.push(['服务端 Key · ' + model, model, '', serverURL, true],
      ['客户端 Key · ' + model, model, clientKey, clientURL, true, '']);
  }
  const longModel = 'publisher/team/assistant-multilingual-instruct-2026-v2.4:preview';
  cases.push(['服务端短 Key 与大小写不同的模型名', 'tenant/MASK-ENCODER-v2', '', serverURL, true, 'mask-encoder'],
    ['服务端短 Key 原样出现在模型名中', 'tenant/mask-encoder-v2', '', serverURL, false, 'mask-encoder'],
    ['服务端 UUID 形状 Key 与长模型名', longModel, '', serverURL, true],
    ['客户端自定义接口和 Key 与服务端 UUID 形状 Key 并存', longModel, clientKey, clientURL, true],
    ['使用客户端接口时模型包含服务端 Key', 'tenant/' + serverKey, clientKey, clientURL, false],
    ['仅服务端持有的 Key 误填', serverKey, '', '', false],
    ['模型路径包含仅服务端持有的 Key', 'vendor/' + serverKey, '', '', false],
    ['仅服务端持有的完整接口地址误填', serverURL, '', '', false],
    ['客户端 Key 误填', clientKey, clientKey, clientURL, false],
    ['客户端完整接口地址误填', clientURL, clientKey, clientURL, false]);

  for (const [label, model, key, url, valid, configuredKey] of cases) {
    await t.test(label, async t => {
      if (configuredKey !== undefined) setEnv(t, { DEEPSEEK_API_KEY: configuredKey });
      const storage = new Map();
      await save(storage, model, key, url, valid);
      await reopen(storage, model, valid);
    });
  }

  await t.test('此前合法的模型名成为服务端 Key，原浏览器重开时隐藏原名', async t => {
    const model = 'publisher/model:free';
    const storage = new Map();
    await save(storage, model, '', serverURL, true);
    setEnv(t, { DEEPSEEK_API_KEY: model });
    await reopen(storage, model, false);
  });

  await t.test('合法名称直接保存；篡改密文和服务重启后的旧密文均无法点亮状态', async t => {
    const model = 'ABC/XYZ/model';
    const storage = new Map();
    setEnv(t, { DEEPSEEK_API_KEY: 'abc/xyz' });
    await save(storage, model, '', serverURL, true);
    const original = lastSealedRequest;
    const sealed = JSON.parse(original.body);
    const bytes = Buffer.from(sealed.box, 'base64');
    bytes[0] ^= 1;
    const route = '/api/llm/config-status/lan';
    for (const box of [bytes.toString('base64'), 'A'.repeat(16388)]) {
      const result = await post(route, { ...original, body: JSON.stringify({ ...sealed, box }) });
      assert.deepEqual(result.json.data, { modelValid: false, serverConfigured: false });
    }
    await reopen(storage, model, true);
    assert.notEqual(original.body, lastSealedRequest.body, '相同模型的两次请求应使用独立密文');
    await new Promise(resolve => listener.close(resolve));
    listener = await listen(port);
    await reopen(storage, model, true);
    assert.deepEqual((await post(route, original)).json.data, { modelValid: false, serverConfigured: false });
    process.env.DEEPSEEK_API_KEY = model;
    await reopen(storage, model, false);
  });

  await t.test('旧版局域网配置中的服务端 Key 误填', async () => {
    const legacy = new Map(Object.entries({ ai_podcast_baseurl: serverURL, ai_podcast_model: serverKey }));
    await reopen(legacy, serverKey, false);
  });
  assert.equal(upstream.mock.callCount(), 0);
});

test('局域网明文模型、跨域或无来源的校验请求被拒绝，旧字符标记无法确认模型', async t => {
  const app = require('../server').createApp({ taskManager: {}, isLoopbackRequest: () => false });
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const remote = 'http://127.0.0.1:' + listener.address().port;
  const route = '/api/llm/config-status';
  const raw = { model: 'offline-candidate' };
  const range = { modelRange: { maxLength: 16, letters: 1, pairs: 1 } };
  for (const [url, headers, body] of [
    [remote + route, {}, raw], [base + route, { Origin: 'https://outside.invalid' }, raw],
    [remote + route + '/lan', {}, raw], [base + route + '/lan', {}, raw],
    [remote + route + '/lan', {}, range],
    [remote + route + '/lan', { Origin: 'https://outside.invalid' }, range],
    [remote + route + '/lan', { 'Sec-Fetch-Site': 'cross-site' }, range],
  ]) {
    const res = await fetch(url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal(res.status, 403);
    const json = await res.json();
    assert.equal(json.data, undefined);
    assert.ok(!JSON.stringify(json).includes('offline-candidate'));
  }
  const res = await fetch(remote + route + '/lan', { method: 'POST', headers: { Origin: remote,
    'Content-Type': 'application/json' }, body: JSON.stringify(range) });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data, { serverConfigured: false, modelValid: false });
});

test('模型连接测试校验绑定与鉴权，404/405 时尝试一个 token 的对话', async t => {
  const endpoint = 'https://llm-service.example/api/v1/';
  setEnv(t, { DEEPSEEK_API_KEY: '', LLM_BASE_URL: endpoint, LLM_MODEL: 'server-model' });
  const calls = [];
  let status = 200;
  llmRequest = async (url, args) => {
    assert.ok(args.signal instanceof AbortSignal);
    calls.push({ url, ...args });
    const chat = url.endsWith('/chat/completions');
    const body = chat ? { choices: [{ message: { content: 'hi' } }] } : { data: [{ id: 'server-model' }], detail: '/Users/private/secret' };
    const response = Readable.from([Buffer.from(JSON.stringify(body))]);
    response.statusCode = chat ? 200 : status;
    response.headers = {};
    return response;
  };
  await request('llm/test', 400, {});
  process.env.DEEPSEEK_API_KEY = apiKey;
  await request('llm/test', 400, { baseURL: 'https://other-service.example' });
  await request('llm/test', 400, { model: apiKey });
  assert.equal(calls.length, 0);
  const result = await request('llm/test', 200, {});
  assert.equal(result.data.ok, true);
  assert.equal(result.data.model, 'server-model');
  assert.equal(result.data.message, '连接成功，模型接口可用');
  assert.ok(result.data.latencyMs >= 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, endpoint + 'models');
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + apiKey);
  for (status of [404, 405]) {
    calls.length = 0;
    await request('llm/test', 200, { apiKey: 'own-key', baseURL: 'https://own.example', model: 'choice' });
    assert.deepEqual(calls.map(c => [c.method, c.url]), [['GET', 'https://own.example/v1/models'], ['POST', 'https://own.example/v1/chat/completions']]);
    assert.equal(calls[0].signal, calls[1].signal);
    assert.equal(JSON.parse(calls[1].body).max_tokens, 1);
    assert.equal(JSON.parse(calls[1].body).model, 'choice');
  }
  status = 401;
  calls.length = 0;
  const failed = await request('llm/test', 502, {});
  assert.equal(calls.length, 1);
  assert.match(failed.error, /401/);
  assert.ok(!JSON.stringify(failed).includes(endpoint));
  llmRequest = () => { throw new Error('private-value /Users/unknown/path'); };
  assert.equal((await request('llm/test', 502, {})).error, '模型接口连接失败');
});

test('verifyChat 为 true 时只发送最小对话并按结果判断模型能否响应', async t => {
  const baseURL = 'https://offline-model.example/service';
  setEnv(t, { LLM_BASE_URL: '', LLM_MODEL: '', DEEPSEEK_API_KEY: '' });
  let status = 200;
  llmRequest = t.mock.fn(async (url, options) => {
    assert.equal(url, baseURL + '/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    assert.deepEqual(JSON.parse(options.body), { model: 'selected-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 });
    return response(completion('hi'), status);
  });
  const body = { apiKey, baseURL, model: 'selected-model', verifyChat: true };
  const result = await request('llm/test', 200, body);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.model, body.model);
  for (const [invalidStatus, guidance] of [[401, /API Key/], [403, /模型访问权限/], [404, /模型名称/], [405, /支持对话的接口地址/]]) {
    status = invalidStatus;
    const { error } = await request('llm/test', 502, body);
    assert.match(error, new RegExp('HTTP ' + status));
    assert.match(error, guidance);
  }
  assert.equal(llmRequest.mock.callCount(), 5);
});

test('调用方主模型或独立识图 Key 缺少各自接口地址时返回 400，并且不发请求或保存任务', async t => {
  const llmBase = 'https://configured-llm.example/v1/';
  const visionBase = 'https://configured-vision.example/v1/';
  setEnv(t, { LLM_BASE_URL: llmBase, VISION_BASE_URL: visionBase,
    DEEPSEEK_API_KEY: 'configured-llm-key', VISION_API_KEY: 'configured-vision-key' });
  llmRequest = t.mock.fn();
  generate = t.mock.fn();
  const tasksDir = path.join(publicDir, 'custom-data', 'tasks');
  const filesBefore = fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir) : [];
  const article = { mode: 'text', apiKey, content: '正文', images: ['data:image/png;base64,YQ=='] };
  for (const route of ['llm/models', 'llm/test', 'polish-text', 'recommend-style', 'extract-image', 'tasks']) {
    const response = await request(route, 400, article);
    assert.equal(response.error, '填写自定义 API Key 时，请同时填写对应的接口地址（Base URL）');
  }
  for (const route of ['llm/models', 'extract-image']) {
    const imageRequest = { scope: 'vision', images: article.images, visionApiKey: apiKey, baseURL: llmBase };
    const response = await request(route, 400, imageRequest);
    assert.equal(response.error, '填写独立识图 API Key 时，请同时填写对应的识图 Base URL');
  }
  assert.deepEqual(fs.existsSync(tasksDir) ? fs.readdirSync(tasksDir) : [], filesBefore);
  assert.equal(llmRequest.mock.callCount(), 0);
  assert.equal(generate.mock.callCount(), 0);
});

test('连接测试和模型列表拒绝非法或敏感模型字段，并在发请求前校验地址', async t => {
  const configuredSecret = 'configured-vision-secret';
  const callerSecret = 'caller-vision-secret';
  setEnv(t, { VISION_API_KEY: configuredSecret, LLM_BASE_URL: 'http://127.0.0.1:7913/llm/v1/', LLM_MODEL: 'configured-model' });
  llmRequest = t.mock.fn(async (url, args) => {
    assert.equal(url, 'http://127.0.0.1:7913/llm/v1/chat/completions');
    assert.equal(args.allowPrivateEndpoint, true);
    return response(completion('hi'));
  });
  const body = { apiKey, baseURL: 'http://127.0.0.1:7913/llm', verifyChat: true, visionApiKey: callerSecret };
  const badModels = [null, 123, false, {}, 'C:/local/model', 'c:\\local\\model', 'a/../b', ' x',
    'a'.repeat(161), configuredSecret, callerSecret];
  for (const route of ['llm/test', 'llm/models']) {
    for (const fields of [...badModels.map(model => ({ model })), { visionModel: null }]) {
      const result = await request(route, 400, { ...body, ...fields });
      assert.equal(result.error, '模型名称无效或包含敏感配置');
    }
  }
  for (const baseURL of [body.baseURL + '#', body.baseURL + '?', body.baseURL + '/other']) {
    await request('llm/test', 400, { ...body, baseURL });
  }
  assert.equal(llmRequest.mock.callCount(), 0);
  const result = await request('llm/test', 200, { ...body, model: '', visionModel: '' });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.model, 'configured-model');
  assert.equal(llmRequest.mock.callCount(), 1);
});

test('模型列表过滤请求中的 TTS 凭据和冒号后路径，保留 HTTPS 链接及模型标签', async t => {
  const tts = { apiKey: 'offline-tts-credential', accessKey: 'offline-tts-access', appId: 'offline-tts-app',
    endpoint: 'https://offline-tts.example/service' };
  const publicURL = 'https://docs.example/v1/models';
  const secrets = Object.values(tts);
  llmRequest = t.mock.fn(async () => response({ data: [
    ...secrets.map(id => ({ id })),
    { id: 'vendor/model:fast', owned_by: [...secrets, 'path:C:/Users/private', 'path:/Users/private/a', publicURL].join(' ') },
  ] }));
  const result = await request('llm/models', 200, { apiKey, baseURL: 'https://offline-model.example', tts });
  assert.equal(result.data.count, 1);
  assert.deepEqual(result.data.models, [{ id: 'vendor/model:fast', ownedBy: '*** *** *** *** path:*** path:*** ' + publicURL }]);
  assert.equal(llmRequest.mock.callCount(), 1);
});

test('模型列表路由返回模型或手动填写提示，并校验查询范围', async t => {
  setEnv(t, { DEEPSEEK_API_KEY: '', LLM_BASE_URL: '', VISION_API_KEY: '', VISION_BASE_URL: '' });
  const visionBaseURL = 'https://offline-vision.example';
  let status = 200;
  llmRequest = t.mock.fn(async (url, options) => {
    assert.equal(url, visionBaseURL + '/v1/models');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    return response({ data: [{ id: 'vision-test', owned_by: 'fixture' }] }, status);
  });
  const body = { scope: 'vision', visionApiKey: apiKey, visionBaseURL };
  const listed = await request('llm/models', 200, body);
  assert.equal(listed.success, true);
  assert.equal(listed.data.supported, true);
  assert.equal(listed.data.count, 1);
  assert.deepEqual(listed.data.models, [{ id: 'vision-test', ownedBy: 'fixture' }]);
  status = 405;
  const unsupported = await request('llm/models', 200, body);
  assert.equal(unsupported.data.supported, false);
  assert.match(unsupported.data.message, /手动填写/);
  await request('llm/models', 400, { ...body, scope: 'other' });
  assert.equal(llmRequest.mock.callCount(), 2);
});

test('正文润色路由返回脱敏结果，并在无正文时不调用上游', async t => {
  const baseURL = 'https://offline-model.example';
  llmRequest = t.mock.fn(async (url, options) => {
    assert.equal(url, baseURL + '/v1/chat/completions');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    return response(completion(JSON.stringify({ edits: [{ find: '这里是路由测试用的正文', replace: '这里是路由测试用的正文。' }],
      changeSummary: '修正标点 ' + baseURL })));
  });
  const body = { apiKey, baseURL, title: '原始标题', content: '这里是路由测试用的正文' };
  const polished = await request('polish-text', 200, body);
  assert.deepEqual(polished, { success: true, data: {
    title: '原始标题', content: '这里是路由测试用的正文。', length: 12, truncated: false, changeSummary: '修正标点 ***', mode: 'patch', editCount: 1,
  } });
  await request('polish-text', 400, { ...body, content: '' });
  assert.equal(llmRequest.mock.callCount(), 1);
});

test('推荐风格路由返回脱敏结果，无效输入或上游风格分别返回 400 和 502', async t => {
  const baseURL = 'https://offline-model.example';
  let style = 'dialogue';
  llmRequest = t.mock.fn(async (url, options) => {
    assert.equal(url, baseURL + '/v1/chat/completions');
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, 512);
    return response(completion(JSON.stringify({ style, reason: '适合聊天 ' + apiKey + ' /Users/private/file' })));
  });
  const body = { apiKey, baseURL, title: '原始标题', content: '这里是推荐测试用的正文' };
  assert.deepEqual(await request('recommend-style', 200, body), {
    success: true, data: { style: 'dialogue', reason: '适合聊天 *** ***' },
  });
  await request('recommend-style', 400, { ...body, content: '' });
  assert.equal(llmRequest.mock.callCount(), 1);
  style = apiKey;
  assert.deepEqual(await request('recommend-style', 502, body), {
    success: false, error: '风格推荐接口返回了无效风格',
  });
  assert.equal(llmRequest.mock.callCount(), 2);
});

test('模型列表、润色和推荐风格路由在客户端断开时取消上游请求', { timeout: 10000 }, async () => {
  for (const route of ['llm/models', 'polish-text', 'recommend-style']) {
    const client = new AbortController();
    let ready, stopped;
    const started = new Promise(resolve => { ready = resolve; });
    const abortedUpstream = new Promise(resolve => { stopped = resolve; });
    llmRequest = (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(signal.reason);
        stopped();
      }, { once: true });
      ready();
    });
    const pending = fetch(base + '/api/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: client.signal,
      body: JSON.stringify({ apiKey, baseURL: 'https://offline-model.example', content: '正文' }),
    });
    const failed = assert.rejects(pending, { name: 'AbortError' });
    try {
      await started;
      client.abort();
      await Promise.all([failed, abortedUpstream]);
    } finally {
      client.abort();
    }
  }
});

test('语音连接测试仅在临时目录合成，成功和错误后都清理', async t => {
  const { httpTtsFixture } = require('./helpers/httpTtsFixture');
  let status = 200;
  const { endpoint, requests } = await httpTtsFixture(t, res => {
    res.statusCode = status;
    res.end(status === 200 ? JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: makeMp3(3).toString('hex') } }) :
      'private-value ' + endpoint + ' /Users/private/unknown');
  });
  setEnv(t, { MINIMAX_TTS_ENDPOINT: endpoint, MINIMAX_API_KEY: '', MINIMAX_TTS_MODEL: 'speech-02-hd', ALLOW_PRIVATE_TTS_ENDPOINT: '1' });
  const files = fs.readdirSync(root, { recursive: true });
  let outputPath;
  observeProbe = args => { outputPath = args.outputPath; assert.equal(args.text, '你好'); };
  t.after(() => { observeProbe = undefined; });
  const tts = { provider: 'minimax', model: 'speech-02-turbo', voiceMapping: { 阿泽: 'S_probe' } };
  await request('tts/test', 400, { tts });
  process.env.MINIMAX_API_KEY = apiKey;
  await request('tts/test', 400, { tts: { ...tts, endpoint: 'https://other-service.example' } });
  assert.match((await request('tts/test', 200, { tts: { provider: 'edge' } })).data.message, /未发起/);
  assert.equal(requests.length, 0);
  const result = await request('tts/test', 200, { tts });
  assert.equal(result.data.provider, 'minimax');
  assert.equal(result.data.model, 'speech-02-turbo');
  assert.equal(result.data.duration, 0.072);
  assert.equal(result.data.ok, true);
  assert.equal(requests[0].body.voice_setting.voice_id, 'S_probe');
  assert.equal(requests[0].body.model, 'speech-02-turbo');
  assert.equal(path.dirname(path.dirname(outputPath)), path.resolve(os.tmpdir()));
  assert.ok(!fs.existsSync(path.dirname(outputPath)));
  status = 403;
  const failed = await request('tts/test', 502, { tts });
  assert.match(failed.error, /403/);
  assert.ok(!failed.error.includes('/Users') && !failed.error.includes(endpoint));
  assert.ok(!fs.existsSync(path.dirname(outputPath)));
  assert.deepEqual(fs.readdirSync(root, { recursive: true }), files);
});

test('本地模型服务经实际 HTTP 传输完成 /models 及最小对话探测', async t => {
  const http = require('node:http');
  const { requestProvider } = require('../src/services/providerHttp');
  const calls = [];
  let catalogue, chatStatus;
  let chatBody = { choices: [{ message: { content: 'hi' } }] };
  const fixture = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    if (req.method === 'GET') return res.end(catalogue);
    res.writeHead(chatStatus).end(chatStatus === 200 ? JSON.stringify(chatBody) : '{"error":"model not found"}');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  setEnv(t, { LLM_BASE_URL: 'http://127.0.0.1:' + fixture.address().port, DEEPSEEK_API_KEY: apiKey, LLM_MODEL: 'local-model' });
  llmRequest = requestProvider;
  for (const [list, chat, expectedStatus, needsChat] of [
    [{ data: [null, { id: 'local-model' }] }, 404, 200, false],
    [{ error: 'invalid catalogue', data: [{ id: 'local-model' }] }, 404, 502, true],
    [{ data: [{ id: 'other-model' }] }, 404, 502, true],
    [{ data: [{ id: 'other-model' }] }, 200, 200, true],
    [{ data: [] }, 200, 200, true],
    [{ models: [] }, 200, 200, true],
    ['not JSON', 200, 200, true],
  ]) {
    calls.length = 0;
    catalogue = typeof list === 'string' ? list : JSON.stringify(list);
    chatStatus = chat;
    const response = await request('llm/test', expectedStatus, {});
    if (expectedStatus === 502) assert.match(response.error, /模型.*404/);
    else assert.equal(response.data.ok, true);
    assert.equal(calls.length, needsChat ? 2 : 1);
    assert.deepEqual(calls[0], { url: '/v1/models', method: 'GET', auth: 'Bearer ' + apiKey, body: '' });
    if (needsChat) {
      assert.equal(calls[1].url, '/v1/chat/completions');
      assert.equal(calls[1].method, 'POST');
      assert.equal(calls[1].auth, 'Bearer ' + apiKey);
      assert.deepEqual(JSON.parse(calls[1].body), { model: 'local-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 });
    }
  }
  catalogue = JSON.stringify({ data: [] });
  chatStatus = 200;
  for (const first of [null, {}, [], 'hi', { message: { content: 42 } },
    { message: { content: '' } }, { message: { reasoning_content: '   ' } }, { text: '' }]) {
    chatBody = { choices: [first, { text: 'only the first choice counts' }] };
    const result = await request('llm/test', 502, {});
    assert.equal(result.error, '模型接口响应格式无效');
  }
  for (const first of [{ message: { content: '', reasoning_content: ' hi ' } }, { text: 'hi' }]) {
    chatBody = { choices: [first] };
    assert.equal((await request('llm/test', 200, {})).data.ok, true);
  }
  calls.length = 0;
  await request('llm/test', 400, { apiKey, baseURL: process.env.LLM_BASE_URL + '/untrusted' });
  assert.equal(calls.length, 0);
});

test('微调接口只合成改写的一句，清空缓存后复用归档并保持帧时间轴', async t => {
  const lines = Array.from({ length: 10 }, (_, i) => ({
    speaker: i % 2 ? '小晓' : '阿泽', text: '交锋台词' + i, emotion: '认真',
  }));
  let calls = 0;
  let gate;
  synthesizeOverride = async ({ outputPath, text }) => {
    if (gate) await gate.promise;
    calls++;
    const mp3 = makeMp3(2 + text.length);
    fs.writeFileSync(outputPath, mp3);
    return { duration: 1, bytes: mp3.length };
  };
  t.after(() => { synthesizeOverride = undefined; });
  generate = () => ({ podcastTitle: '交锋', summary: '摘要', dialogue: lines });
  const poll = async id => {
    for (let i = 0; i < 300; i++) {
      const { data } = await request('tasks/' + id, 200);
      if (data.status === 'completed') return data;
      assert.notEqual(data.status, 'failed', JSON.stringify(data.error));
      await delay(10);
    }
    assert.fail('任务未完成');
  };
  const { id } = (await request('tasks', 202, { ...payload, sourceType: 'image', podcastStyle: 'debate' })).data;
  const original = (await poll(id)).podcast;
  assert.equal(calls, 10);
  assert.equal(original.audioVersion, undefined);
  const dir = path.join(publicDir, 'external-audio', id);
  const metaFile = path.join(dir, 'meta.json');
  const route = 'podcasts/' + id + '/resynthesize';
  assert.equal((await request(route, 400, { dialogue: lines })).error, '缺少播客版本号，请刷新最新剧本后再微调');
  let previous = original;
  for (const legacy of [true, false]) {
    if (legacy) {
      fs.rmSync(path.join(publicDir, 'custom-data', 'tts-cache'), { recursive: true });
      const meta = JSON.parse(fs.readFileSync(metaFile));
      delete meta.cacheKeys;
      fs.writeFileSync(metaFile, JSON.stringify(meta));
    }
    const before = fs.readFileSync(path.join(dir, 'full_podcast.mp3'));
    const edits = previous.sentences.map(line => ({ ...line }));
    edits[legacy ? 6 : 4].text += '补充论据';
    calls = 0;
    const tts = { apiKey, appId: 'offline-edit-app', accessKey: 'offline-edit-access', endpoint: 'https://edit.example/speech' };
    gate = Promise.withResolvers();
    let queued;
    try {
      queued = (await request(route, 202, { dialogue: edits, baseVersion: previous.audioVersion ?? null, tts })).data;
      await request('podcasts/' + id, 409, undefined, 'DELETE');
      const hidden = '/podcasts/.resynth-' + queued.id + '/sentence_000.mp3';
      assert.equal((await fetch(base + hidden)).status, 404);
    } finally {
      gate.resolve();
      gate = null;
    }
    assert.equal(queued.targetPodcastId, id);
    assert.equal(queued.stage, 'tts');
    const completed = await poll(queued.id);
    assert.equal(calls, 1);
    assert.equal(completed.progress.cachedSegments, 9);
    const detail = completed.podcast;
    const meta = JSON.parse(fs.readFileSync(metaFile));
    const checkpoint = fs.readFileSync(path.join(publicDir, 'custom-data', 'tasks', queued.id + '.json'), 'utf8');
    for (const value of [...Object.values(tts), root]) {
      assert.ok(!JSON.stringify(meta).includes(value));
      assert.ok(!checkpoint.includes(value));
    }
    assert.match(detail.audioVersion, /^[a-zA-Z0-9_-]{1,32}$/);
    assert.notEqual(detail.audioVersion, previous.audioVersion);
    assert.equal(detail.audioVersion, meta.audioVersion);
    assert.ok(Number.isFinite(Date.parse(detail.updatedAt)));
    for (const name of ['createAt', 'podcastStyle', 'id', 'podcastTitle', 'summary', 'sourceType', 'sourceTruncated',
      'ttsModel', 'speechSpeed', 'ttsProvider', 'voiceMapping']) assert.deepEqual(detail[name], original[name]);
    const version = '?v=' + detail.audioVersion;
    assert.equal(detail.fullAudioUrl, original.fullAudioUrl + version);
    const full = Buffer.from(await (await fetch(base + detail.fullAudioUrl)).arrayBuffer());
    assert.notDeepEqual(full, before);
    const duration = require('../src/services/mp3Utils').getMp3DurationSeconds;
    assert.ok(Math.abs(duration(full) - detail.totalDuration) < 1e-9);
    assert.equal(meta.totalDuration, detail.sentences.at(-1).endTime);
    for (const [index, sentence] of detail.sentences.entries()) {
      assert.equal(sentence.text, edits[index].text);
      assert.equal(sentence.audioUrl, original.sentences[index].audioUrl + version);
      const bytes = Buffer.from(await (await fetch(base + sentence.audioUrl)).arrayBuffer());
      assert.ok(Math.abs(duration(bytes) - (sentence.endTime - sentence.startTime)) < 1e-9);
      assert.equal(sentence.startTime, index ? detail.sentences[index - 1].endTime + detail.sentenceGap : 0);
    }
    assert.equal(fs.existsSync(path.join(publicDir, 'external-audio', '.resynth-' + queued.id)), false);
    const stale = await request(route, 409, { dialogue: lines, baseVersion: previous.audioVersion ?? null });
    assert.equal(stale.code, 'PODCAST_VERSION_CONFLICT');
    assert.deepEqual((await request('podcasts/' + id, 200)).data, detail);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'full_podcast.mp3')), full);
    assert.equal(JSON.parse(checkpoint).baseVersion, previous.audioVersion ?? null);
    const cache = path.join(publicDir, 'custom-data', 'tts-cache');
    assert.equal(fs.readdirSync(cache).length, legacy ? 1 : 2);
    previous = detail;
  }
  for (const dialogue of [[], Array(301).fill(lines[0]), [{ speaker: '第三人', text: '正文' }],
    [{ speaker: '阿泽', text: ' ' }], [{ speaker: '小晓', text: '文'.repeat(2001) }]]) {
    await request(route, 400, { baseVersion: previous.audioVersion, dialogue });
  }
  for (const baseVersion of [false, 0, {}, [], '', ' invalid ', 'v'.repeat(33)]) {
    assert.equal((await request(route, 400, { dialogue: lines, baseVersion })).error, '无效的播客版本号');
  }
  await request(route, 400, { baseVersion: previous.audioVersion, dialogue: [{ speaker: '阿泽', text: apiKey }], tts: { apiKey } });
  await request('podcasts/missing/resynthesize', 404, { baseVersion: null, dialogue: lines });
  await request('podcasts/..%2Fprivate/resynthesize', 400, { baseVersion: null, dialogue: lines });
});

test('启动时隔离不完整或损坏的备份，其他任务运行期间仍返回准确的错误', async t => {
  const podcastsDir = path.join(root, 'recovery-podcasts');
  const dataDir = path.join(root, 'recovery-data');
  const tasksDir = path.join(dataDir, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const audio = makeMp3(2);
  const product = { 'meta.json': Buffer.from('{"podcastTitle":"现有成品"}'), 'full_podcast.mp3': audio, 'sentence_000.mp3': audio };
  const backup = { 'meta.json': Buffer.from('{"podcastTitle":"备份"}'), 'full_podcast.mp3': makeMp3(3), 'sentence_000.mp3': makeMp3(1) };
  const originals = Object.fromEntries(Object.entries(backup)
    .map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')]));
  const edit = { baseVersion: null, dialogue: [{ speaker: '阿泽', text: '离线微调' }] };
  const faults = {
    'missing-dir': () => {},
    'changed-audio': dir => fs.writeFileSync(path.join(dir, 'full_podcast.mp3'), makeMp3(4)),
    'changed-meta': dir => fs.writeFileSync(path.join(dir, 'meta.json'), '{"podcastTitle":"篡改"}'),
    'extra-segment': dir => fs.writeFileSync(path.join(dir, 'sentence_001.mp3'), audio),
    'missing-segment': dir => fs.unlinkSync(path.join(dir, 'sentence_000.mp3')),
    'legacy-meta': dir => fs.writeFileSync(path.join(dir, 'meta.json'), '{'),
    'legacy-audio': dir => fs.writeFileSync(path.join(dir, 'full_podcast.mp3'), audio.subarray(0, -1)),
    'legacy-segment': dir => fs.writeFileSync(path.join(dir, 'sentence_000.mp3'), 'invalid'),
  };
  for (const id of ['healthy', ...Object.keys(faults)]) {
    const dir = path.join(podcastsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, bytes] of Object.entries(product)) fs.writeFileSync(path.join(dir, name), bytes);
    if (id === 'healthy') continue;
    const taskId = 'edit-' + id;
    fs.writeFileSync(path.join(tasksDir, taskId + '.json'), JSON.stringify({
      id: taskId, targetPodcastId: id, baseVersion: null, status: 'failed', stage: 'tts',
      input: { mode: 'text' }, progress: {}, script: { dialogue: edit.dialogue },
    }));
    const transaction = path.join(dir, '.tmp-publish-' + taskId);
    fs.mkdirSync(transaction);
    fs.writeFileSync(path.join(transaction, 'prepared'), JSON.stringify({
      taskId, previousVersion: null, targetVersion: 'target', dialogueCount: 1,
      originals: id.startsWith('legacy-') ? undefined : originals,
    }));
    if (id === 'missing-dir') continue;
    const saved = path.join(transaction, 'originals');
    fs.mkdirSync(saved);
    for (const [name, bytes] of Object.entries(backup)) fs.writeFileSync(path.join(saved, name), bytes);
    faults[id](saved);
  }

  const warnings = t.mock.method(console, 'warn', () => {});
  const gate = Promise.withResolvers();
  const local = await require('../server').startServer({
    port: 0, publicDir, podcastsDir, dataDir,
    ttsProvider: { id: 'edge', model: 'offline', async synthesizeToFile({ outputPath }) {
      await gate.promise;
      fs.writeFileSync(outputPath, audio);
      return { bytes: audio.length, duration: 1 };
    } },
  });
  t.after(() => { gate.resolve(); return local.close(); });
  assert.equal(warnings.mock.callCount(), Object.keys(faults).length);
  for (const call of warnings.mock.calls) assert.ok(!JSON.stringify(call.arguments).includes(root));
  const url = 'http://127.0.0.1:' + local.port;
  const list = await fetch(url + '/api/podcasts');
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).data.items.map(item => item.id), ['healthy']);
  const detail = await fetch(url + '/api/podcasts/healthy');
  assert.equal(detail.status, 200);
  const playback = await fetch(url + (await detail.json()).data.fullAudioUrl);
  assert.equal(playback.status, 200);
  assert.deepEqual(Buffer.from(await playback.arrayBuffer()), audio);

  const post = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const healthyEdit = url + '/api/podcasts/healthy/resynthesize';
  assert.equal((await fetch(healthyEdit, post(edit))).status, 202);
  for (const invalid of [{ dialogue: edit.dialogue }, { ...edit, baseVersion: false }, { ...edit, dialogue: [] }]) {
    assert.equal((await fetch(healthyEdit, post(invalid))).status, 400);
  }
  assert.equal((await fetch(url + '/api/podcasts/absent/resynthesize', post(edit))).status, 404);
  for (const [baseVersion, code] of [['older', 'PODCAST_VERSION_CONFLICT'], [null, 'TASK_ALREADY_RUNNING']]) {
    const res = await fetch(healthyEdit, post({ ...edit, baseVersion }));
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, code);
  }
  for (const id of Object.keys(faults)) {
    const taskId = 'edit-' + id;
    for (const [route, options] of [
      ['/api/podcasts/' + id], ['/podcasts/' + id + '/full_podcast.mp3'],
      ['/api/podcasts/' + id + '/resynthesize', post(edit)], ['/api/tasks/' + taskId + '/resume', post({})],
      ['/api/podcasts/' + id, { method: 'DELETE' }],
    ]) {
      const res = await fetch(url + route, options);
      assert.equal(res.status, 503, route);
      assert.equal((await res.json()).code, 'PODCAST_RECOVERY_FAILED');
    }
    const dir = path.join(podcastsDir, id);
    assert.ok(fs.existsSync(path.join(dir, '.tmp-publish-' + taskId, 'prepared')));
    for (const [name, bytes] of Object.entries(product)) assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
  }

  const legacy = path.join(podcastsDir, 'legacy-segment');
  const transaction = path.join(legacy, '.tmp-publish-edit-legacy-segment');
  fs.writeFileSync(path.join(transaction, 'originals', 'sentence_000.mp3'), backup['sentence_000.mp3']);
  assert.equal((await fetch(url + '/api/podcasts/legacy-segment')).status, 503);
  const marker = path.join(transaction, 'prepared');
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker)), originals }));
  assert.equal((await fetch(url + '/api/podcasts/legacy-segment')).status, 200);
  for (const [name, bytes] of Object.entries(backup)) assert.deepEqual(fs.readFileSync(path.join(legacy, name)), bytes);
  assert.equal(fs.existsSync(transaction), false);
});

test('任务列表仅返回脱敏摘要，队列满额、排队微调的局域网写权限通过 HTTP 生效', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-queue-http-'));
  const podcastsDir = path.join(dir, 'podcasts');
  const archive = path.join(podcastsDir, 'original');
  fs.mkdirSync(archive, { recursive: true });
  fs.writeFileSync(path.join(archive, 'meta.json'), JSON.stringify({ sentences: [] }));
  fs.writeFileSync(path.join(archive, 'full_podcast.mp3'), makeMp3(2));
  const token = 'offline-queue-admin';
  const tts = { provider: 'minimax', apiKey: 'opaque-queue-voice', endpoint: 'https://offline-voice.example/tts' };
  const local = await require('../server').startServer({
    port: 0, publicDir, podcastsDir, dataDir: path.join(dir, 'data'), queueCapacity: 2,
    isLoopbackRequest: () => false, adminToken: token,
    scriptGenerator: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    ttsSynthesizer: () => assert.fail('排队微调不应启动'),
  });
  t.after(async () => { await local.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function api(route, status, body, admin = false) {
    const res = await fetch('http://127.0.0.1:' + local.port + '/api/' + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(admin && { 'X-Admin-Token': token }) },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status);
    const text = await res.text();
    for (const secret of [dir, token, apiKey, baseURL, tts.apiKey, tts.endpoint]) assert.ok(!text.includes(secret));
    assert.doesNotMatch(text, /"(?:creds|adapterOptions|secrets|script|sourceContent|apiKey|appId|accessKey|endpoint|baseURL)":/i);
    return JSON.parse(text);
  }
  assert.deepEqual(await api('tasks', 200), { success: true, data: { items: [] } });
  const { data: active } = await api('tasks', 202, payload);
  const { data: edit } = await api('podcasts/original/resynthesize', 202,
    { tts, baseVersion: null, dialogue: [{ speaker: '小晓', text: '离线微调' }] }, true);
  assert.equal(edit.targetPodcastId, 'original');
  assert.equal(edit.queuePosition, 1);
  assert.equal((await api('tasks', 409, payload)).code, 'QUEUE_FULL');
  await api('tasks/' + edit.id + '/cancel', 403, {});
  await api('tasks/' + edit.id + '/resume', 403, {});
  assert.deepEqual((await api('tasks', 200)).data.items.map(t => [t.id, t.queuePosition]), [[active.id, null], [edit.id, 1]]);
  assert.deepEqual((await api('tasks?limit=1', 200)).data.items.map(t => t.id), [active.id]);
  for (const query of ['0', '-2', 'abc', '1.5', '1&limit=2']) await api('tasks?limit=' + query, 400);
  assert.equal((await api('tasks/' + edit.id + '/cancel', 200, {}, true)).data.status, 'cancelled');
  await api('tasks/' + edit.id + '/resume', 403, { tts });
  assert.equal((await api('tasks/' + edit.id + '/resume', 202, { tts }, true)).data.queuePosition, 1);
  await api('tasks/' + active.id + '/cancel', 403, {});
  await api('tasks/' + edit.id + '/cancel', 200, {}, true);
  const url = 'https://article.example/s?__biz=offline&mid=42&sn=edition';
  const { data: article } = await api('tasks', 202, { ...payload, mode: 'url', url });
  assert.equal(article.status, 'queued');
  const listed = (await api('tasks', 200)).data.items.find(task => task.id === article.id);
  for (const task of [article, listed, (await api('tasks/' + article.id, 200)).data]) assert.equal(task.input.url, url);
  await api('tasks/' + article.id + '/cancel', 403, {});
  assert.equal((await api('tasks/' + article.id, 200)).data.status, 'queued');
  await api('tasks/' + article.id + '/cancel', 200, {}, true);
  const credentials = { apiKey, baseURL };
  await api('tasks/' + article.id + '/resume', 403, credentials);
  assert.equal((await api('tasks/' + article.id, 200)).data.status, 'cancelled');
  assert.equal((await api('tasks/' + article.id + '/resume', 202, credentials, true)).data.queuePosition, 1);
});

test('局域网微调及其续跑、取消都验证管理令牌', async t => {
  const calls = [];
  const taskManager = {
    resynthesizePodcast: id => { calls.push(id); return { id: 'edit', targetPodcastId: id }; },
    resumeTask: id => { calls.push(id); return { id }; },
    cancelTask: id => { calls.push(id); return { id }; },
  };
  const token = 'offline-edit-admin';
  const app = require('../server').createApp({ taskManager, adminToken: token, isLoopbackRequest: () => false });
  const local = app.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => new Promise(resolve => local.close(resolve)));
  for (const [route, ok] of [['podcasts/original/resynthesize', 202], ['tasks/edit/resume', 202], ['tasks/edit/cancel', 200]]) {
    for (const [headers, status] of [[{}, 403], [{ 'x-admin-token': 'invalid' }, 403], [{ authorization: 'Bearer ' + token }, ok]]) {
      const res = await fetch(`http://127.0.0.1:${local.address().port}/api/${route}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: route.endsWith('/resynthesize') ? JSON.stringify({ baseVersion: null }) : undefined,
      });
      assert.equal(res.status, status);
      assert.ok(!(await res.text()).includes(token));
    }
  }
  assert.deepEqual(calls, ['original', 'edit', 'edit']);
});

test('音色试听只合成固定问候，按角色选音色并返回不可缓存的 MP3', async t => {
  const audio = makeMp3(4);
  const calls = [];
  previewOverride = args => {
    calls.push(args);
    fs.writeFileSync(args.outputPath, audio);
  };
  t.after(() => { previewOverride = undefined; });
  const files = fs.readdirSync(root, { recursive: true });
  for (const [provider, model, role, voiceId, expected] of [
    ['edge', undefined, '小晓', undefined, 'zh-CN-XiaoxiaoNeural'],
    ['minimax', 'speech-02-turbo', '阿泽', 'S_custom', 'S_custom'],
    ['mimo', 'mimo-v2.5-tts', '小晓', undefined, '茉莉'],
    ['volcengine', 'seed-tts-2.0', '小晓', undefined, 'zh_female_vv_uranus_bigtts'],
    ['volcengine', 'seed-tts-3.0', '阿泽', undefined, 'multi_male_taocheng_v3_uranus_bigtts'],
  ]) {
    const tts = { provider, model, apiKey, speechSpeed: 'relaxed' };
    const res = await fetch(base + '/api/tts/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, voiceId, tts, text: '不得朗读'.repeat(1000) }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), audio);
    const call = calls.at(-1);
    assert.equal(call.voice, expected);
    assert.equal(call.text, `你好，我是${role}，欢迎收听拾声集。`);
    assert.equal(call.rate, provider === 'edge' ? '-8%' : '-10%');
    assert.equal(path.dirname(path.dirname(call.outputPath)), path.resolve(os.tmpdir()));
    assert.equal(fs.existsSync(path.dirname(call.outputPath)), false);
  }
  await request('tts/preview', 400, { role: '其他' });
  await request('tts/preview', 400, { role: '阿泽', tts: { provider: 'edge' }, voiceId: 'wrong' });
  assert.equal(calls.length, 5);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }), files);
});

test('试听拒绝损坏的音频，失败不泄露上游凭据、接口地址或临时路径', async t => {
  const endpoint = 'https://voice-preview.example/private';
  const tts = { provider: 'volcengine', model: 'doubao-seed-tts-3.0', apiKey, endpoint };
  t.after(() => { previewOverride = undefined; });
  for (const fail of [true, false]) {
    let dir;
    previewOverride = ({ outputPath }) => {
      dir = path.dirname(outputPath);
      fs.writeFileSync(outputPath, 'broken');
      if (fail) throw upstreamError(`X-Api-Key: ${apiKey} ${endpoint} ${outputPath}`);
    };
    const result = await request('tts/preview', 502, { role: '小晓', tts });
    assert.match(result.error, /试听失败/);
    assert.ok(dir && !fs.existsSync(dir));
    for (const secret of ['X-Api-Key', endpoint, dir]) assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('试听客户端断开后取消合成并清理临时目录', { timeout: 5000 }, async t => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  previewOverride = ({ outputPath, signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { cancelled.resolve(); reject(signal.reason); }, { once: true });
    started.resolve(path.dirname(outputPath));
  });
  t.after(() => { previewOverride = undefined; controller.abort(); });
  const pending = fetch(base + '/api/tts/preview', {
    method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: '阿泽', tts: { provider: 'edge' } }),
  });
  const dir = await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancelled.promise;
  for (let i = 0; i < 100 && fs.existsSync(dir); i++) await delay(10);
  assert.equal(fs.existsSync(dir), false);
});

test('豆包试听从旧版回退到 2.0，切换 3.0 后通过同一接口读取 JSONL 音频', async t => {
  const { httpTtsFixture } = require('./helpers/httpTtsFixture');
  const audio = makeMp3(4);
  const data = audio.toString('base64');
  const { endpoint, requests } = await httpTtsFixture(t, (res, req) => {
    if (req.body.model_id) {
      res.write(JSON.stringify({ event: 'audio', audio: data }) + '\n');
      res.end(JSON.stringify({ event: 'final', reason: 'TTS_STREAM_FINAL_REASON_CLOSED' }));
    } else {
      res.end(JSON.stringify({ code: 0, data }) + '\n' + JSON.stringify({ code: 20000000 }));
    }
  });
  setEnv(t, { ALLOW_PRIVATE_TTS_ENDPOINT: '1', VOLCENGINE_TTS_API_KEY: '' });
  const tts = { provider: 'volcengine', endpoint, appId: 'fixture-app', accessKey: 'fixture-access' };
  const role = '小晓';
  const denied = await request('tts/preview', 400, { role, tts: { ...tts, resourceId: 'seed-tts-3.0' } });
  assert.match(denied.error, /3\.0 需使用新版 API Key/);
  assert.equal(requests.length, 0);
  for (const settings of [{ ...tts, resourceId: 'seed-tts-1.0' },
    { provider: 'volcengine', endpoint, apiKey, resourceId: 'seed-tts-3.0' }]) {
    const res = await fetch(base + '/api/tts/preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, tts: settings, voiceId: settings.apiKey ? 'S_preview' : 'zh_female_cancan_mars_bigtts' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), audio);
  }
  assert.equal(requests[0].headers['x-api-resource-id'], 'seed-tts-2.0');
  assert.equal(requests[0].body.req_params.speaker, 'zh_female_vv_uranus_bigtts');
  assert.equal(requests[1].body.model_id, 'doubao-seed-tts-3.0');
  assert.equal(requests[1].headers['x-api-key'], apiKey);
  assert.equal(requests[1].body.text, requests[0].body.req_params.text);
});

test('MiMo 服务端凭据仅用于绑定的接口，连接测试与实时试听共用预置音色', async t => {
  const { httpTtsFixture } = require('./helpers/httpTtsFixture');
  const audio = makeMp3(4);
  const { endpoint, requests } = await httpTtsFixture(t, res => res.end(JSON.stringify({
    choices: [{ message: { audio: { data: audio.toString('base64') } } }],
  })));
  setEnv(t, { MIMO_API_KEY: apiKey, MIMO_TTS_MODEL: 'mimo-fixture', MIMO_TTS_ENDPOINT: endpoint,
    ALLOW_PRIVATE_TTS_ENDPOINT: '1' });
  const catalog = await (await fetch(base + '/api/tts/providers')).json();
  const mimo = catalog.data.items.find(item => item.id === 'mimo');
  assert.equal(mimo.serverConfigured, true);
  assert.equal(mimo.defaultModel, 'mimo-fixture');
  assert.deepEqual(mimo.availableModels, ['mimo-v2.5-tts']);
  for (const secret of [endpoint, apiKey]) assert.ok(!JSON.stringify(catalog).includes(secret));
  const tts = { provider: 'mimo' };
  const other = { ...tts, endpoint: endpoint + '/other', appId: 'unused', accessKey: 'unused' };
  await request('tts/test', 400, { tts: other });
  await request('tts/preview', 400, { tts: other, role: '小晓' });
  assert.equal(requests.length, 0);
  await request('tts/test', 200, { tts });
  assert.equal(requests[0].headers['api-key'], apiKey);
  assert.equal(requests[0].body.model, 'mimo-fixture');
  assert.equal(requests[0].body.audio.voice, '苏打');
  const res = await fetch(base + '/api/tts/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tts: { ...other, apiKey: 'own-credential', model: 'mimo-v2.5-tts' }, role: '小晓', voiceId: '冰糖' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), audio);
  assert.equal(requests[1].headers['api-key'], 'own-credential');
  assert.equal(requests[1].body.audio.voice, '冰糖');
  assert.match(requests[1].body.messages.at(-1).content, /小晓/);
  process.env.ALLOW_PRIVATE_TTS_ENDPOINT = '';
  await request('tts/test', 400, { tts });
  assert.equal(requests.length, 2);
});
