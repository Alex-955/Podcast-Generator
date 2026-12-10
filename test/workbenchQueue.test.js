const test = require('node:test');
const assert = require('node:assert/strict');
const { parseUrlLines, classifyQueue, generateLabel } = require('../public/app');
const { browserFixture } = require('./helpers/browserFixture');

test('多行链接忽略空白行，保留原顺序和非法行供汇总', () => {
  const rows = parseUrlLines('  https://one.example/a?b=1  \r\n\n错行\rHTTP://two.example/文章\n');
  assert.deepEqual(rows.map(r => r.line), ['https://one.example/a?b=1', '错行', 'HTTP://two.example/文章']);
  assert.deepEqual(rows.map(r => r.valid), [true, false, true]);
  for (const line of ['ftp://x', 'http://', 'https:///other', 'https://u:p@example.org', 'https://a b', 'https://a\\b']) {
    assert.equal(parseUrlLines(line)[0].valid, false);
  }
  assert.deepEqual(parseUrlLines(' \r\n '), []);
});

test('队列仅保留进行中及一天内的失败和取消项，提交文案随输入和队列变化', () => {
  const now = Date.now();
  const tasks = ['running', 'queued', 'completed', 'failed', 'cancelled', 'failed'].map((status, i) =>
    ({ id: i, status, updatedAt: new Date(i === 5 ? now - 86400001 : now).toISOString() }));
  const queue = classifyQueue(tasks, now);
  assert.equal(queue.running.id, 0);
  assert.equal(queue.busy, true);
  assert.deepEqual(queue.rows.map(t => t.id), [0, 1, 3, 4]);
  assert.equal(classifyQueue(tasks.slice(2), now).busy, false);
  assert.deepEqual([generateLabel(1, false), generateLabel(1, true), generateLabel(3, true)],
    ['开始生成双人播客', '加入生成队列', '批量加入队列（3 篇）']);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const stamp = new Date().toISOString();
const queued = (id, position) => ({ id, status: position ? 'queued' : 'running', queuePosition: position,
  updatedAt: stamp, stage: 'script', input: { title: id }, podcastStyle: 'deep_dive', progress: {} });

async function openWorkbench(items, post, { read, storage } = {}) {
  const calls = [];
  const timers = new Map();
  const page = browserFixture('index', { storage, fetchData(url, options = {}) {
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) });
    const reply = read?.(url, options);
    if (reply !== undefined) return reply;
    if (url.startsWith('/api/tasks?')) return { items: items.map(t => ({ ...t })) };
    if (options.method === 'POST' && (url.startsWith('/api/tasks') || url.endsWith('resynthesize'))) {
      return post(url, calls.at(-1).body);
    }
    return { items: [] };
  } });
  let seq = 0;
  page.window.setTimeout = (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; };
  page.window.clearTimeout = id => timers.delete(id);
  await page.start();
  async function tick() {
    const next = [...timers].find(([, t]) => t.ms === 1000);
    assert.ok(next, '队列应安排下一次轮询');
    timers.delete(next[0]);
    await next[1].fn();
  }
  return { ...page, calls, tick, timers };
}

test('批量提交逐条等待，部分失败保留待重试链接；满额后仍处理后续行', async () => {
  const items = [queued('制作中', null)];
  const first = Promise.withResolvers();
  const submitted = [];
  const page = await openWorkbench(items, async (_url, body) => {
    submitted.push(body);
    if (submitted.length === 1) await first.promise;
    if (body.url.includes('full')) throw Object.assign(new Error('满额'), { status: 409, code: 'QUEUE_FULL' });
    const task = queued('task-' + submitted.length, items.length);
    items.push(task);
    return task;
  });
  const input = page.id('inputUrl');
  input.value = 'https://a.example\n无效行\nhttps://full.example\nhttps://b.example';
  await input.fire('input');
  const button = page.id('btnBatchGenerate');
  assert.equal(button.textContent, '批量加入队列（4 篇）');
  assert.ok(page.id('btnFetchUrl').classList.contains('hidden'));
  const submitting = button.fire('click');
  await button.fire('click');
  assert.equal(submitted.length, 1);
  first.resolve();
  await submitting;
  assert.deepEqual(submitted.map(b => b.url), ['https://a.example', 'https://full.example', 'https://b.example']);
  assert.ok(submitted.every(b => b.mode === 'url' && b.tts && b.podcastStyle === 'deep_dive'));
  assert.equal(input.value, '无效行\nhttps://full.example');
  assert.match(page.id('toastStack').children.at(-1).textContent, /成功 2 篇，失败 2 篇.*最多 20 篇/);
});

test('运行中仍可确认并提交正文，提交返回时保留后来编辑的新草稿', async () => {
  const items = [queued('上一期', null)];
  let gate;
  const page = await openWorkbench(items, (_url, body) => {
    assert.equal(body.mode, 'text');
    const task = queued('新增', 1);
    items.push(task);
    return gate ? gate.promise.then(() => task) : task;
  });
  await page.id('tabBtnText').fire('click');
  const field = page.id('inputText');
  const preview = page.id('btnPreviewText');
  const generate = page.id('btnStartGenerate');
  field.value = '第一篇正文';
  await preview.fire('click');
  assert.equal(generate.disabled, false);
  assert.equal(generate.querySelector('span').textContent, '加入生成队列');
  await generate.fire('click');
  assert.equal(field.value, '');
  assert.ok(page.id('confirmCard').classList.contains('hidden'));
  field.value = '第二篇正文';
  await preview.fire('click');
  gate = Promise.withResolvers();
  const pending = generate.fire('click');
  field.value = '下一篇正在编辑';
  await field.fire('input');
  gate.resolve();
  await pending;
  assert.equal(field.value, '下一篇正在编辑');
});

test('刷新恢复队列，取消和续跑针对选中行；完成刷新历史并保持播放位置', async () => {
  const items = [queued('first', null), queued('second', 1)];
  const mutations = [];
  const page = await openWorkbench(items, (url, body) => {
    mutations.push([url, body]);
    const task = items[1];
    task.status = url.endsWith('cancel') ? 'cancelled' : 'queued';
    return { ...task };
  });
  const list = page.id('queueList');
  assert.equal(list.children.length, 2);
  await list.children[1].children[1].fire('click');
  await flush();
  assert.equal(list.children[1].children[1].textContent, '重新排队');
  await list.children[1].children[1].fire('click');
  await flush();
  assert.deepEqual(mutations.map(m => m[0]), ['/api/tasks/second/cancel', '/api/tasks/second/resume']);
  assert.ok(mutations[1][1].tts);
  const historyCalls = () => page.calls.filter(r => r.url === '/api/podcasts').length;
  const before = historyCalls();
  const player = page.id('mainAudioPlayer');
  player.src = '/podcasts/listening/full_podcast.mp3';
  player.currentTime = 42;
  player.paused = false;
  items.forEach(t => { t.status = 'completed'; });
  await page.tick();
  assert.equal(historyCalls(), before + 1);
  assert.equal(player.src, '/podcasts/listening/full_podcast.mp3');
  assert.equal(player.currentTime, 42);
  assert.equal(player.paused, false);
  assert.ok(page.id('queuePanel').classList.contains('hidden'));
  assert.ok(![...page.timers.values()].some(t => t.ms === 1000));
});

test('单链接仍先解析、推荐风格并预览，满额时保留预览以便重试', async () => {
  const page = await openWorkbench([], () => {
    throw Object.assign(new Error('满额'), { status: 409, code: 'QUEUE_FULL' });
  }, { read(url) {
    if (url === '/api/extract-article') return { title: '单篇', content: '离线文章', length: 4 };
    if (url === '/api/recommend-style') return { style: 'dialogue', reason: '离线推荐' };
  } });
  const field = page.id('inputUrl');
  field.value = 'https://example.org/one';
  await field.fire('input');
  assert.ok(page.id('batchControls').classList.contains('hidden'));
  assert.ok(!page.id('btnFetchUrl').classList.contains('hidden'));
  await page.id('btnFetchUrl').fire('click');
  await flush();
  assert.ok(!page.id('confirmCard').classList.contains('hidden'));
  assert.equal(page.id('confirmTitle').textContent, '单篇');
  await page.id('btnStartGenerate').fire('click');
  const body = page.calls.find(c => c.url === '/api/tasks').body;
  assert.equal(body.sourceType, 'url');
  assert.equal(body.content, '离线文章');
  assert.equal(body.podcastStyle, 'dialogue');
  assert.match(page.id('toastStack').children.at(-1).textContent, /最多 20 篇/);
  assert.equal(field.value, 'https://example.org/one');
  assert.ok(!page.id('confirmCard').classList.contains('hidden'));
});

test('排队恢复使用本机凭据，任务列表只显示域名并遮盖错误中回显的凭据', async () => {
  const apiKey = 'fixture-voice-credential';
  const tts = { provider: 'minimax', minimax: { apiKey } };
  const storage = new Map([['ai_podcast_tts_config', JSON.stringify(tts)]]);
  const items = [{ ...queued('edit', null), status: 'failed', targetPodcastId: 'episode',
    input: { url: 'https://source.example/private?token=signed-link' }, error: { message: '失败 ' + apiKey },
    ttsProvider: 'minimax', hasScript: true }];
  let body;
  const page = await openWorkbench(items, (_url, submitted) => {
    body = submitted;
    return { ...items[0], status: 'running' };
  }, { storage });
  const row = page.id('queueList').children[0];
  const [title, , error] = row.children[0].children;
  assert.equal(title.textContent, 'source.example');
  assert.equal(error.textContent, '失败 ***');
  assert.equal(row.children[1].textContent, '断点继续');
  await row.children[1].fire('click');
  assert.equal(body.tts.apiKey, apiKey);
  assert.ok(!Object.hasOwn(body, 'apiKey'));
});
