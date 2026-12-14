'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp, startServer } = require('../server');
const { createInboxStore } = require('../src/services/inboxStore');
const { completion, response } = require('./helpers/llmFixture');

const article = { mode: 'text', title: '离线标题', content: '这是合成的文章正文。' };
const articleUrl = 'https://mp.weixin.qq.com/s?__biz=public-doc&mid=123&sn=abc&token=article-signature#rd';
const credentials = { apiKey: 'synthetic-inbox-model-key', baseURL: 'https://model.example' };
const adminToken = 'synthetic-inbox-admin';
const recordKeys = ['id', 'mode', 'url', 'title', 'content', 'podcastStyle', 'status', 'taskId', 'createdAt', 'updatedAt'].sort();
const getLanInterfaces = () => ({ test: [{ address: '127.0.0.1', family: 'IPv4', internal: false }] });

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inkcast-inbox-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const dataDir = path.join(root, 'data');
  return { dataDir, podcastsDir: path.join(root, 'podcasts'), file: path.join(dataDir, 'inbox.json') };
}

async function request(port, route, method = 'GET', body, headers) {
  const res = await fetch('http://127.0.0.1:' + port + route, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const json = res.headers.get('content-type')?.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, headers: res.headers, ...typeof json === 'object' ? json : { text: json } };
}

async function server(t, dirs, options = {}) {
  const handle = await startServer({ ...dirs, adminToken, getLanInterfaces, ...options, host: '127.0.0.1', port: 0 });
  t.after(() => handle.close());
  return handle.port;
}

test('投递仅持久化指定字段，保留完整公开文章链接，拦截敏感输入', t => {
  const { dataDir, file } = scratch(t);
  const store = createInboxStore({ dataDir, sensitive: [adminToken, dataDir] });
  const item = store.add({ mode: 'url', url: articleUrl, podcastStyle: ' DEBATE ', id: 'forged', status: 'queued',
    apiKey: 'synthetic-private', taskId: 'forged', title: 'irrelevant', tts: { accessKey: 'synthetic-speech' } });
  assert.equal(item.url, articleUrl);
  assert.equal(item.status, 'pending');
  assert.equal(item.podcastStyle, 'debate');
  assert.equal(item.title, '');
  assert.equal(store.add(article).podcastStyle, 'deep_dive');
  for (const payload of [
    { mode: 'url', url: 'not-a-url' }, { mode: 'url', url: 'ftp://example.org/doc' },
    { mode: 'url', url: 'https://reader:password@example.org/article' }, { mode: 'url', url: 'http://localhost/story' },
    { mode: 'url', url: articleUrl + adminToken }, { mode: 'url', url: 'https://example.org/?doc=' + encodeURIComponent(dataDir) },
    { ...article, title: '本机 ' + dataDir }, { ...article, content: '本机 C:\\Users\\demo\\drafts' },
    { ...article, content: articleUrl }, { ...article, content: articleUrl + '\nhttps://example.org' },
    { ...article, title: 'a'.repeat(201) }, { ...article, content: 'a'.repeat(12001) }, { ...article, content: ' ' },
    { ...article, podcastStyle: 'other' }, { ...article, content: adminToken },
    { ...article, content: credentials.apiKey, ...credentials },
    { ...article, content: 'synthetic-speech', tts: { accessKey: 'synthetic-speech' } },
  ]) assert.throws(() => store.add(payload), { statusCode: 400 });
  const rows = JSON.parse(fs.readFileSync(file)).items;
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), recordKeys);
  assert.equal(rows.length, 2);
  assert.doesNotMatch(JSON.stringify(rows), /forged|synthetic|irrelevant/);
  assert.deepEqual(fs.readdirSync(dataDir), ['inbox.json']);
  assert.equal(createInboxStore({ dataDir }).list().items.find(row => row.id === item.id).url, articleUrl);
});

test('配对手机投递的中文分隔符能原样读取，本机文件路径仍被拦截', async t => {
  const dirs = scratch(t);
  const port = await server(t, dirs);
  const { data: lan } = await request(port, '/api/lan-companion/start', 'POST', {});
  const paired = await request(lan.port, '/listen' + new URL(lan.url).search);
  const auth = { cookie: paired.headers.get('set-cookie').split(';')[0] };
  const payload = { mode: 'text', title: '设置/隐私', content: '打开设置/隐私，然后返回。输入/输出/格式可以切换。' };
  const submit = body => request(lan.port, '/api/inbox', 'POST', body, auth);
  assert.equal((await submit(payload)).status, 201);
  for (const content of ['目录是/Users/example/document', '请查看 /custom/project/file', '位置是C:\\Users\\example']) {
    assert.equal((await submit({ ...payload, content })).status, 400);
  }
  const records = (await request(lan.port, '/api/inbox', 'GET', undefined, auth)).data.items;
  assert.deepEqual(records.map(({ title, content }) => ({ title, content })), [{ title: payload.title, content: payload.content }]);
  assert.equal(JSON.parse(fs.readFileSync(dirs.file)).items[0].content, payload.content);
});

test('更换模型接口后按条脱敏，仍可读取、投递、接单和忽略其他记录', t => {
  const dirs = scratch(t);
  const endpoint = 'https://changed-model.example';
  const previous = process.env.LLM_BASE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = previous;
  });
  const initial = createInboxStore(dirs);
  const guide = initial.add({ ...article, content: '接口说明 ' + endpoint + '，打开设置/隐私。' });
  const linked = initial.add({ mode: 'url', url: endpoint + '/article' });
  const normal = initial.add(article);
  process.env.LLM_BASE_URL = endpoint;
  const restarted = createInboxStore(dirs);
  const { items } = restarted.list();
  assert.equal(items.find(item => item.id === guide.id).content, '接口说明 ***，打开设置/隐私。');
  assert.equal(items.find(item => item.id === linked.id).status, 'dismissed');
  assert.ok(!JSON.stringify(items).includes(endpoint));
  assert.equal(restarted.claim(guide.id).status, 'claimed');
  assert.equal(restarted.dismiss(normal.id).status, 'dismissed');
  assert.equal(restarted.add(article).status, 'pending');
  assert.ok(!fs.readFileSync(dirs.file, 'utf8').includes(endpoint));
  assert.throws(() => restarted.add({ ...article, content: '新正文 ' + endpoint }), { statusCode: 400 });
});

test('容量保留释放槽位、最近记录和未处理投递，自动淘汰过期忽略项', t => {
  const { dataDir, file } = scratch(t);
  let time = 0;
  const store = createInboxStore({ dataDir, now: () => ++time });
  const ids = Array.from({ length: 30 }, () => store.add(article).id);
  const claim = store.claim(ids[0]);
  assert.throws(() => store.add(article), { statusCode: 409, code: 'INBOX_FULL' });
  assert.equal(store.release(ids[0], claim.claimToken).status, 'pending');
  assert.throws(() => store.add(article), { statusCode: 409, code: 'INBOX_FULL' });
  assert.equal(store.dismiss(ids[0]).status, 'dismissed');
  store.add(article);
  assert.equal(store.list().items.length, 30);
  assert.equal(store.list().items.some(item => item.id === ids[0]), false);
  store.dismiss(ids[1]);
  time += 8 * 86400000;
  assert.equal(store.list().items.some(item => item.id === ids[1]), false);
  store.add(article);
  assert.ok(!JSON.parse(fs.readFileSync(file)).items.some(item => item.id === ids[1]));
});

test('认领、过期与重启使用新令牌，原子写失败保留旧文件和可操作状态', t => {
  const { dataDir, file } = scratch(t);
  let time = Date.now();
  const store = createInboxStore({ dataDir, now: () => time });
  const { id } = store.add(article);
  const bytes = fs.readFileSync(file);
  const failure = t.mock.method(fs, 'renameSync', () => { throw new Error('模拟磁盘写入失败'); });
  assert.throws(() => store.claim(id), /模拟磁盘写入失败/);
  failure.mock.restore();
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(fs.readdirSync(dataDir), ['inbox.json']);
  const { claimToken } = store.claim(id);
  assert.throws(() => store.claim(id), { statusCode: 409 });
  assert.throws(() => store.release(id, 'wrong'), { statusCode: 409 });
  assert.throws(() => store.dismiss(id), { statusCode: 409 });
  assert.throws(() => store.bind(id, id, claimToken), { statusCode: 409 });
  assert.ok(!fs.readFileSync(file, 'utf8').includes(claimToken));
  assert.ok(!JSON.stringify(store.list()).includes(claimToken));
  time += 60001;
  assert.equal(store.list().items[0].status, 'pending');
  const newClaim = store.claim(id);
  assert.notEqual(newClaim.claimToken, claimToken);
  assert.throws(() => store.release(id, claimToken), { statusCode: 409 });
  const restarted = createInboxStore({ dataDir, now: () => time });
  assert.equal(restarted.list().items[0].status, 'pending');
  assert.ok(restarted.claim(id).claimToken);
});

test('已配对手机可投递、查询，有效会话轮换即撤销，管理权限留在主端', async t => {
  const dirs = scratch(t);
  const port = await server(t, dirs, { isLoopbackRequest: req => !req.get('x-test-remote') });
  const remote = { 'x-test-remote': 'true' };
  const admin = { ...remote, 'x-admin-token': adminToken };
  const { data } = await request(port, '/api/lan-companion/start', 'POST', {});
  const phone = data.port;
  for (const method of ['GET', 'POST']) {
    assert.equal((await request(phone, '/api/inbox', method, method === 'POST' ? article : undefined)).status, 401);
    assert.equal((await request(port, '/api/inbox', method, method === 'POST' ? article : undefined, remote)).status, 403);
  }
  const paired = await request(phone, '/listen' + new URL(data.url).search);
  const auth = { cookie: paired.headers.get('set-cookie').split(';')[0] };
  assert.equal((await request(phone, '/publicModel.js')).status, 200);
  assert.equal((await request(port, '/api/inbox', 'POST', article, { ...auth, ...remote })).status, 403);
  assert.equal((await request(phone, '/api/inbox', 'POST', article, { ...auth, origin: 'https://outside.invalid' })).status, 403);
  assert.equal((await request(phone, '/api/inbox', 'POST', { ...article, content: new URL(data.url).searchParams.get('t') }, auth)).status, 400);
  const created = await request(phone, '/api/inbox', 'POST', article, auth);
  assert.equal(created.status, 201);
  const { id } = created.data;
  const path = '/api/inbox/' + id;
  const list = await request(phone, '/api/inbox', 'GET', undefined, auth);
  assert.equal(list.data.items[0].id, id);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await request(port, '/api/inbox')).data, list.data);
  for (const [method, route] of [['POST', path + '/claim'], ['POST', path + '/bind'], ['POST', path + '/release'],
    ['DELETE', path], ['POST', '/api/tasks'], ['DELETE', '/api/podcasts/ep']]) {
    assert.equal((await request(phone, route, method, {}, { ...auth, ...admin })).status, 405);
  }
  for (const [method, route] of [['POST', path + '/claim'], ['POST', path + '/bind'], ['POST', path + '/release'],
    ['DELETE', path], ['POST', '/api/tasks'], ['DELETE', '/api/podcasts/ep']]) {
    assert.equal((await request(port, route, method, { inboxId: id }, { ...auth, ...remote })).status, 403);
  }
  const claims = await Promise.all([1, 2].map(() => request(port, path + '/claim', 'POST', {}, admin)));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 409]);
  const { claimToken } = claims.find(r => r.status === 200).data;
  assert.equal((await request(port, path + '/release', 'POST', { claimToken }, admin)).data.status, 'pending');
  assert.equal((await request(port, path, 'DELETE', undefined, admin)).data.status, 'dismissed');
  await request(port, '/api/lan-companion/rotate', 'POST', {});
  assert.equal((await request(phone, '/api/inbox', 'GET', undefined, auth)).status, 401);
  assert.equal((await request(phone, '/api/inbox', 'POST', article, auth)).status, 401);
});

test('接力遵循原条目，重复创建与绑定只生成一个任务，轮询显示真实排队、完成和失败状态', async t => {
  const dirs = scratch(t);
  const gate = Promise.withResolvers();
  const seen = [];
  const recommended = [];
  const port = await server(t, dirs, {
    queueCapacity: 2,
    extractor: async ({ url }, { publicOnly }) => {
      assert.equal(url, articleUrl);
      assert.equal(publicOnly, true);
      return { title: '来自链接', content: '离线抓取的正文' };
    },
    llmRequest: async (_url, { body }) => {
      const source = JSON.parse(JSON.parse(body).messages[1].content);
      recommended.push(source);
      return response(completion(JSON.stringify({ style: source.title === article.title ? 'dialogue' : 'debate' })));
    },
    scriptGenerator: async ({ title, content, podcastStyle }) => {
      seen.push({ title, content, podcastStyle });
      if (title === '来自链接') throw new Error('合成故障 ' + dirs.dataDir + ' ' + credentials.apiKey);
      await gate.promise;
      return { podcastTitle: '合成节目', dialogue: [{ speaker: '阿泽', text: '合成句子' }] };
    },
    ttsSynthesizer: async dialogue => ({ dialogue, totalDuration: 1 }),
    audioMerger: async (_files, target) => fs.writeFileSync(target, 'offline audio'),
  });
  t.after(() => gate.resolve());
  const { data: lan } = await request(port, '/api/lan-companion/start', 'POST', {});
  const phone = lan.port;
  const paired = await request(phone, '/listen' + new URL(lan.url).search);
  const auth = { cookie: paired.headers.get('set-cookie').split(';')[0] };
  const mobileInbox = async () => (await request(phone, '/api/inbox', 'GET', undefined, auth)).data.items;
  async function submit(body) {
    const posted = await request(phone, '/api/inbox', 'POST', body, auth);
    assert.equal(posted.status, 201);
    const id = posted.data.id;
    const claimed = await request(port, '/api/inbox/' + id + '/claim', 'POST', {});
    assert.equal(claimed.data.podcastStyle, body.podcastStyle ?? 'deep_dive');
    return { inboxId: id, claimToken: claimed.data.claimToken };
  }
  const first = await submit({ ...article, podcastStyle: 'auto' });
  const second = await submit({ mode: 'url', url: articleUrl, podcastStyle: 'auto' });
  const make = (item, extra = {}) => request(port, '/api/tasks', 'POST', { ...item, ...credentials, ...extra });
  const control = (item, action, body) => request(port, '/api/inbox/' + item.inboxId + '/' + action, 'POST', {
    claimToken: item.claimToken, ...body,
  });
  assert.equal((await make({ ...first, claimToken: 'stale-token' })).status, 409);
  const pair = await Promise.all([1, 2].map(() => make(first, { mode: 'url', url: 'https://wrong.invalid', podcastStyle: 'debate' })));
  assert.deepEqual(pair.map(r => [r.status, r.data.id]), [[202, first.inboxId], [202, first.inboxId]]);
  assert.equal((await make(second, { mode: 'text', content: '无关替代正文' })).data.id, second.inboxId);
  assert.equal((await control(first, 'release')).data.status, 'queued');
  assert.equal((await control(first, 'bind', { taskId: second.inboxId })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await control(first, 'bind', { taskId: first.inboxId })).data.status, 'queued');
  assert.deepEqual(seen, [{ title: article.title, content: article.content, podcastStyle: 'dialogue' }]);

  const third = await submit(article);
  const full = await make(third);
  assert.deepEqual([full.status, full.code], [409, 'QUEUE_FULL']);
  assert.equal((await control(third, 'release')).data.status, 'pending');
  const waiting = await mobileInbox();
  assert.equal(waiting.find(row => row.id === first.inboxId).taskStatus, 'running');
  assert.equal(waiting.find(row => row.id === first.inboxId).stage, 'script');
  assert.equal(waiting.find(row => row.id === second.inboxId).queuePosition, 1);
  assert.equal(waiting.find(row => row.id === second.inboxId).taskStatus, 'queued');
  assert.equal(waiting.find(row => row.id === second.inboxId).podcastStyle, 'auto');
  gate.resolve();
  let finished;
  const deadline = Date.now() + 5000;
  do {
    finished = await mobileInbox();
    if (finished.find(row => row.id === second.inboxId).taskStatus === 'failed') break;
    await delay(5);
  } while (Date.now() < deadline);
  const complete = finished.find(row => row.id === first.inboxId);
  assert.deepEqual([complete.taskStatus, complete.stage, complete.stageLabel, complete.podcastId, complete.podcastTitle],
    ['completed', 'done', '生成完成', first.inboxId, '合成节目']);
  assert.equal((await request(phone, '/podcasts/' + complete.podcastId + '/full_podcast.mp3', 'GET', undefined, auth)).status, 200);
  assert.equal((await request(port, '/api/podcasts/' + complete.podcastId)).data.podcastStyle, 'dialogue');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { title: '来自链接', content: '离线抓取的正文', podcastStyle: 'debate' });
  assert.deepEqual(recommended, seen.map(({ title, content }) => ({ title, content })));
  assert.match(finished.find(row => row.id === second.inboxId).errorMessage, /合成故障/);

  const sorted = fs.readdirSync(path.join(dirs.dataDir, 'tasks')).sort();
  assert.deepEqual(sorted, [first.inboxId + '.json', second.inboxId + '.json'].sort());
  for (const material of [JSON.stringify(finished), fs.readFileSync(dirs.file, 'utf8'),
    ...sorted.map(name => fs.readFileSync(path.join(dirs.dataDir, 'tasks', name), 'utf8'))]) {
    for (const value of [credentials.apiKey, credentials.baseURL, first.claimToken, dirs.dataDir, adminToken]) {
      assert.ok(!material.includes(value));
    }
  }
  fs.unlinkSync(path.join(dirs.dataDir, 'tasks', second.inboxId + '.json'));
  const missing = (await mobileInbox()).find(row => row.id === second.inboxId);
  assert.deepEqual([missing.status, missing.taskStatus, missing.podcastId], ['queued', null, null]);
});

test('手机链接在重启后断点续跑时仍执行公网抓取规则', async t => {
  const dirs = scratch(t);
  const policies = [];
  const options = { ...dirs, host: '127.0.0.1', port: 0, extractor(_source, { publicOnly }) {
    policies.push(publicOnly);
    throw new Error('离线抓取暂停');
  } };
  const first = await startServer(options);
  t.after(() => first.close());
  const { data: item } = await request(first.port, '/api/inbox', 'POST', { mode: 'url', url: articleUrl });
  const { data: claim } = await request(first.port, '/api/inbox/' + item.id + '/claim', 'POST', {});
  assert.equal((await request(first.port, '/api/tasks', 'POST', { ...credentials, inboxId: item.id, claimToken: claim.claimToken })).status, 202);
  await first.close();
  const next = await startServer(options);
  t.after(() => next.close());
  assert.equal((await request(next.port, '/api/tasks/' + item.id + '/resume', 'POST', credentials)).status, 202);
  await next.close();
  assert.deepEqual(policies, [true, true]);
});

test('跨文件写入中断按既有检查点恢复；冷启动只读汇总不修改检查点；收件箱受实例目录锁保护', async t => {
  const dirs = scratch(t);
  const seeded = createInboxStore({ dataDir: dirs.dataDir });
  const item = seeded.add(article);
  const claim = seeded.claim(item.id);
  const checkpoint = path.join(dirs.dataDir, 'tasks', item.id + '.json');
  fs.mkdirSync(path.dirname(checkpoint));
  const historicalKey = 'synthetic-historical-credential';
  const checkpointBytes = JSON.stringify({
    id: item.id, status: 'running', stage: 'script', input: { mode: 'text' }, sourceContent: article.content,
    apiKey: historicalKey, progress: { stageLabel: '阶段 ' + historicalKey },
    error: { message: '文件 ' + dirs.dataDir + ' ' + historicalKey },
  });
  fs.writeFileSync(checkpoint, checkpointBytes);
  const inboxBytes = fs.readFileSync(dirs.file);
  const app = createApp({ ...dirs });
  const httpServer = app.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  t.after(() => new Promise(resolve => httpServer.close(resolve)));
  const port = httpServer.address().port;
  const listed = await request(port, '/api/inbox');
  const row = listed.data.items[0];
  assert.deepEqual([row.status, row.taskId, row.stage, row.taskStatus], ['queued', item.id, 'script', 'running']);
  assert.equal(JSON.stringify(row).includes(historicalKey), false);
  assert.equal(JSON.stringify(row).includes(dirs.dataDir), false);
  assert.deepEqual(fs.readFileSync(dirs.file), inboxBytes);
  assert.equal(fs.readFileSync(checkpoint, 'utf8'), checkpointBytes);
  const rebound = await request(port, '/api/inbox/' + item.id + '/bind', 'POST', { claimToken: claim.claimToken, taskId: item.id });
  assert.equal(rebound.data.status, 'queued');
  assert.equal(JSON.parse(fs.readFileSync(dirs.file)).items[0].taskId, item.id);
  const restarted = await server(t, dirs);
  const observed = await request(restarted, '/api/inbox');
  assert.equal(observed.data.items[0].taskStatus, 'failed');
  const afterStartup = fs.readFileSync(checkpoint, 'utf8');
  for (const [method, route, body] of [['GET', '/api/inbox'], ['POST', '/api/inbox', article], ['DELETE', '/api/inbox/' + item.id]]) {
    const denied = await request(port, route, method, body);
    assert.deepEqual([denied.status, denied.code], [409, 'DATA_DIR_LOCKED']);
  }
  assert.equal(fs.readFileSync(checkpoint, 'utf8'), afterStartup);
});

test('任务已持久化但绑定写入失败，工作台重试或释放均不会再次生成', async t => {
  const dirs = scratch(t);
  let attempts = 0;
  const port = await server(t, dirs, { scriptGenerator() { attempts++; throw new Error('离线终止'); } });
  const { data: item } = await request(port, '/api/inbox', 'POST', article);
  const route = '/api/inbox/' + item.id;
  const { data: { claimToken } } = await request(port, route + '/claim', 'POST', {});
  const params = { inboxId: item.id, claimToken, ...credentials };
  const rename = fs.renameSync;
  let failNext = true;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === dirs.file && failNext) {
      failNext = false;
      throw new Error('模拟收件箱写入失败');
    }
    return rename(from, to);
  });
  assert.equal((await request(port, '/api/tasks', 'POST', params)).status, 500);
  assert.equal(JSON.parse(fs.readFileSync(dirs.file)).items[0].status, 'claimed');
  assert.equal((await request(port, '/api/inbox')).data.items[0].status, 'queued');
  assert.equal((await request(port, route + '/release', 'POST', { claimToken })).data.status, 'queued');
  assert.equal((await request(port, '/api/tasks', 'POST', params)).data.id, item.id);
  assert.equal((await request(port, route + '/bind', 'POST', { taskId: item.id, claimToken })).status, 200);
  assert.equal((await request(port, route + '/claim', 'POST', {})).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(dirs.file)).items[0].taskId, item.id);
  assert.equal(attempts, 1);
});

test('缺模型凭据时接力失败可立即释放回待处理，未建立任务', async t => {
  const dirs = scratch(t);
  const original = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (original !== undefined) process.env.DEEPSEEK_API_KEY = original;
  });
  const port = await server(t, dirs);
  const { id } = (await request(port, '/api/inbox', 'POST', article)).data;
  const route = '/api/inbox/' + id;
  const { claimToken } = (await request(port, route + '/claim', 'POST', {})).data;
  const failed = await request(port, '/api/tasks', 'POST', { inboxId: id, claimToken });
  assert.equal(failed.status, 400);
  assert.equal((await request(port, route + '/release', 'POST', { claimToken })).data.status, 'pending');
  assert.equal(fs.existsSync(path.join(dirs.dataDir, 'tasks', id + '.json')), false);
  assert.notEqual((await request(port, route + '/claim', 'POST', {})).data.claimToken, claimToken);
});
