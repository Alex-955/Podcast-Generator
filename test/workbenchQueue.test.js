const { articleUrl, extractRedirectedArticle } = require('./helpers/wechatVerification');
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
const rowAction = (row, label) => row.children[1].children.find(button => button.textContent === label);
const stamp = new Date().toISOString();
const queued = (id, position) => ({ id, status: position ? 'queued' : 'running', queuePosition: position,
  updatedAt: stamp, stage: 'script', input: { title: id }, podcastStyle: 'deep_dive', progress: {} });

async function openWorkbench(items, post, { read, storage, desktop } = {}) {
  const calls = [];
  const timers = new Map();
  const page = browserFixture('index', { storage, desktop, fetchData(url, options = {}) {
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
  assert.ok(submitted.every(b => b.mode === 'url' && b.tts && b.podcastStyle === 'auto'));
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
  await rowAction(list.children[1], '取消').fire('click');
  assert.equal(rowAction(list.children[0], '删除'), undefined);
  await flush();
  await rowAction(list.children[1], '重新排队').fire('click');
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

test('带参数文章一键续跑，工作台上另一篇文章的草稿保留', async () => {
  const article = { ...queued('article', null), status: 'failed', input: { url: 'https://article.example/s?mid=42' } };
  const items = [article];
  let body;
  const page = await openWorkbench(items, (_url, data) => {
    body = data;
    items[0] = { ...article, status: 'running' };
    return items[0];
  });
  const draft = page.id('inputUrl');
  draft.value = 'https://next.example';
  const row = page.id('queueList').children[0];
  await rowAction(row, '重新排队').fire('click');
  assert.equal(Object.hasOwn(body, 'url'), false);
  assert.ok(body.tts);
  assert.equal(draft.value, 'https://next.example');
});

test('连续微调读取最新剧本与音色，版本冲突保留草稿与播放位置', async () => {
  const items = [];
  let version = 'first';
  const posts = [];
  const page = await openWorkbench(items, (_url, body) => {
    posts.push(body);
    if (posts.length > 1) throw Object.assign(new Error('剧本有更新'), { status: 409, code: 'PODCAST_VERSION_CONFLICT' });
    const task = { ...queued('edit-1', 1), targetPodcastId: 'episode' };
    items.push(task);
    return task;
  }, { read(url) {
    if (url === '/api/podcasts') return { items: [{ id: 'episode', podcastTitle: '离线播客' }] };
    if (url === '/api/podcasts/episode') return { id: 'episode', audioVersion: version,
      podcastTitle: '离线播客', ttsProvider: 'edge', speechSpeed: version === 'first' ? 'relaxed' : 'standard',
      fullAudioUrl: '/podcasts/episode/audio.mp3?v=' + version, totalDuration: 90,
      sentences: [{ speaker: '阿泽', text: '台词 ' + version, startTime: 0, endTime: 90 }] };
  } });
  const player = page.id('mainAudioPlayer');
  const playingUrl = player.src;
  player.currentTime = 42;
  player.paused = false;
  let loads = 0;
  player.load = () => { loads++; player.currentTime = 0; player.paused = true; };
  const subtitles = page.id('subtitlesList');
  async function edit(text) {
    await page.id('btnEditScript').fire('click');
    const row = subtitles.children.at(-1).children[0];
    const field = row.children[1];
    assert.equal(field.value, '台词 ' + version);
    subtitles.contains = node => row.children.includes(node);
    field.closest = selector => selector === '.subtitle-item' ? row : field;
    field.value = text;
    await subtitles.fire('input', field);
    return field;
  }
  await edit('第一轮修改');
  await page.id('btnResynthesizeScript').fire('click');
  assert.equal(posts[0].baseVersion, 'first');
  version = 'second';
  items[0].status = 'completed';
  await flush();
  await page.tick();
  const field = await edit('第二轮草稿');
  version = 'third';
  await page.id('btnResynthesizeScript').fire('click');
  assert.equal(posts[1].baseVersion, 'second');
  assert.equal(posts[1].tts.speechSpeed, 'standard');
  assert.equal(posts[1].dialogue[0].text, '第二轮草稿');
  assert.equal(field.value, '第二轮草稿');
  assert.ok(!page.id('scriptEditorBar').classList.contains('hidden'));
  assert.equal(page.id('btnResynthesizeScript').disabled, false);
  assert.match(page.id('toastStack').children.at(-1).textContent, /当前修改已保留/);
  assert.equal(loads, 0);
  assert.equal(player.currentTime, 42);
  assert.equal(player.paused, false);
  assert.equal(player.src, playingUrl);
  await page.id('btnCancelScriptEdit').fire('click');
  await edit('基于最新版继续');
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
  await rowAction(row, '断点继续').fire('click');
  assert.equal(body.tts.apiKey, apiKey);
  assert.ok(!Object.hasOwn(body, 'apiKey'));
});

test('批量指定风格独立于单篇选择，推荐失败给出手动提示并沿用单篇风格', async () => {
  const storage = new Map([['ai_podcast_script_style', 'dialogue']]);
  const submitted = [];
  const page = await openWorkbench([], (_url, body) => {
    submitted.push(body);
    return queued('生成' + submitted.length, null);
  }, { storage, read(url) {
    if (url === '/api/recommend-style') throw new Error('upstream fixture detail');
  } });
  assert.equal(page.find('#batchStyle option')[0].value, 'auto');
  page.id('inputUrl').value = 'https://a.example\nhttps://b.example';
  await page.id('inputUrl').fire('input');
  const batch = page.id('batchStyle');
  batch.value = 'debate';
  await batch.fire('change');
  await page.id('btnBatchGenerate').fire('click');
  assert.deepEqual(submitted.map(b => b.podcastStyle), ['debate', 'debate']);

  await page.id('tabBtnText').fire('click');
  page.id('inputText').value = '一篇独立的短文';
  await page.id('btnPreviewText').fire('click');
  await flush();
  assert.match(page.id('confirmStyleDesc').textContent, /自动推荐暂不可用，可手动切换/);
  assert.doesNotMatch(page.id('confirmStyleDesc').textContent, /upstream/);
  await page.id('btnStartGenerate').fire('click');
  assert.equal(submitted.at(-1).podcastStyle, 'dialogue');
  assert.equal(storage.get('inkcast_batch_style'), 'debate');
});

test('批量清理只针对面板中的失败和取消项，部分失败可单独再删', async () => {
  const items = ['failed', 'cancelled', 'running', 'queued', 'completed'].map(status =>
    ({ ...queued(status, 1), status }));
  let refuse = true;
  const page = await openWorkbench(items, undefined, { read(url, options) {
    if (options.method !== 'DELETE') return;
    const id = url.split('/').at(-1);
    if (id === 'cancelled' && refuse) throw new Error('任务状态已变化');
    items.splice(items.findIndex(t => t.id === id), 1);
    return { id, deleted: true };
  } });
  const bulk = page.id('clearFailedTasks');
  const player = page.id('mainAudioPlayer');
  player.currentTime = 42;
  player.paused = false;
  assert.ok(!bulk.classList.contains('hidden'));
  await bulk.fire('click');
  assert.deepEqual(items.map(t => t.id), ['cancelled', 'running', 'queued', 'completed']);
  assert.match(page.id('toastStack').children.at(-1).textContent, /1 条未删除/);
  assert.ok(bulk.classList.contains('hidden'));
  refuse = false;
  await rowAction(page.id('queueList').children.at(-1), '删除').fire('click');
  assert.deepEqual(page.calls.filter(c => c.method === 'DELETE').map(c => c.url),
    ['/api/tasks/failed', '/api/tasks/cancelled', '/api/tasks/cancelled']);
  assert.deepEqual(items.map(t => t.id), ['running', 'queued', 'completed']);
  assert.equal(player.currentTime, 42);
  assert.equal(player.paused, false);
});

test('手机删除失败记录后，空闲的桌面队列也会收起', async () => {
  const items = [{ ...queued('mobile', null), status: 'failed' }];
  const page = await openWorkbench(items);
  const timer = [...page.timers.values()].find(t => t.ms === 12000);
  assert.ok(timer);
  items.pop();
  await timer.fn();
  assert.ok(page.id('queuePanel').classList.contains('hidden'));
});

test('微信解析中断后由用户逐篇导入，确认卡复用正文，便携版保留改贴入口', async () => {
  const url = articleUrl;
  let imports = 0;
  const desktop = { async importWechatArticle(target) {
    assert.equal(target, url);
    imports++;
    return { title: '手动导入标题', content: '用户确认的单篇正文' };
  } };
  const read = route => {
    if (route === '/api/extract-article') return extractRedirectedArticle({ url });
  };
  for (const bridge of [undefined, desktop]) {
    const page = await openWorkbench([], () => queued('new', 1), { desktop: bridge, read });
    page.id('inputUrl').value = url;
    await page.id('btnFetchUrl').fire('click');
    const manual = page.id('btnImportWechat');
    assert.equal(imports, 0);
    assert.equal(manual.classList.contains('hidden'), !bridge);
    assert.equal(page.id('btnSwitchToTextFromParse').classList.contains('hidden'), false);
    if (!bridge) continue;
    await manual.fire('click');
    assert.equal(imports, 1);
    assert.equal(page.id('confirmTitle').textContent, '手动导入标题');
    await page.id('btnStartGenerate').fire('click');
    assert.equal(page.calls.find(c => c.url === '/api/tasks').body.content, '用户确认的单篇正文');
  }
});

test('队列中的微信人工导入沿用原任务和本机配置，保留工作台当前草稿', async () => {
  const item = { ...queued('wechat', null), status: 'failed', stage: 'extract', error: { code: 'WECHAT_NO_CONTENT' },
    input: { url: 'https://mp.weixin.qq.com/s?mid=42' } };
  const page = await openWorkbench([item], () => queued(item.id, 1), { desktop: {
    importWechatArticle: async url => {
      assert.equal(url, item.input.url);
      return { title: '离线文章', content: '已核对的正文' };
    },
  } });
  page.id('inputUrl').value = '草稿';
  await rowAction(page.id('queueList').children[0], '手动导入并续跑').fire('click');
  const { body } = page.calls.find(c => c.url === '/api/tasks/wechat/resume');
  assert.equal(body.content, '已核对的正文');
  assert.ok(body.tts);
  assert.equal(page.id('inputUrl').value, '草稿');
});

test('导入中编辑链接会关闭验证窗口，迟到的正文不会替换新输入', async () => {
  let closed = 0;
  const gate = Promise.withResolvers();
  const page = await openWorkbench([], () => {}, { desktop: {
    importWechatArticle: () => gate.promise, cancelWechatImport: async () => { closed++; },
  } });
  page.id('inputUrl').value = 'https://mp.weixin.qq.com/s/first';
  const importing = page.id('btnImportWechat').fire('click');
  page.id('inputUrl').value = 'https://example.org/next';
  await page.id('inputUrl').fire('input');
  assert.equal(closed, 1);
  gate.resolve({ title: '旧文章', content: '旧正文' });
  await importing;
  assert.ok(page.id('confirmCard').classList.contains('hidden'));
});
