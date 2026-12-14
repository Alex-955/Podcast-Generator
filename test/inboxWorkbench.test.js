'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { browserFixture } = require('./helpers/browserFixture');
const { parseUrlLines, inboxStatus } = require('../src/services/publicModel');
const flush = () => new Promise(resolve => setImmediate(resolve));

function pageTimers(page) {
  const timers = new Map();
  let id = 0;
  page.window.setTimeout = (fn, ms) => { timers.set(++id, { fn, ms }); return id; };
  page.window.clearTimeout = key => timers.delete(key);
  return {
    has: ms => [...timers.values()].some(timer => timer.ms === ms),
    async tick(ms) {
      const next = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(next, '缺少轮询定时器 ' + ms);
      timers.delete(next[0]);
      await next[1].fn();
      await flush();
    },
  };
}

test('多行链接保留查询参数与逐行校验结果，投递状态覆盖接单到播放', () => {
  assert.deepEqual(parseUrlLines(' https://article.example/s?mid=1&sn=A \r\n\n坏行\nhttp://x:y@article.example/'), [
    { line: 'https://article.example/s?mid=1&sn=A', valid: true }, { line: '坏行', valid: false },
    { line: 'http://x:y@article.example/', valid: false },
  ]);
  assert.deepEqual(['pending', 'claimed', 'dismissed', 'queued'].map(status => inboxStatus({ status })),
    ['待电脑接单', '电脑正在接单', '已忽略', '任务记录不可用']);
  assert.deepEqual(['queued', 'running', 'failed', 'completed', 'cancelled'].map(taskStatus =>
    inboxStatus({ status: 'queued', taskStatus, queuePosition: 2, stageLabel: '语音合成' })),
    ['排队第 2 位', '生成中 · 语音合成', '生成失败', '已完成', '已取消']);
});

test('手机批量链接部分失败仍投递后续行，正文无需配置；完成项可直接收听', async () => {
  const items = [];
  const posts = [];
  const page = browserFixture('mobile', { storage: new Map([['ai_podcast_apikey', 'fixture-desktop-secret']]),
    fetchData(url, options) {
      if (url === '/api/inbox' && options.method === 'POST') {
        const payload = JSON.parse(options.body);
        posts.push(payload);
        if (payload.url?.includes('reject')) throw new Error('收件箱暂满');
        items.push({ ...payload, id: String(items.length), status: 'pending' });
      }
      if (url === '/api/inbox') return { items };
      return { items: [] };
    },
  });
  const timers = pageTimers(page);
  await page.start();
  await page.id('mTabInbox').fire('click');
  await flush();
  const urls = page.id('mInboxUrls');
  urls.value = 'https://a.example/s?mid=1\n坏行\nhttps://reject.example\nhttps://b.example';
  await page.id('mInboxForm').fire('submit');
  assert.equal(page.find('#mInboxStyle option')[0].value, 'auto');
  assert.ok(posts.every(p => p.podcastStyle === 'auto'));
  assert.deepEqual(posts.map(p => p.url), ['https://a.example/s?mid=1', 'https://reject.example', 'https://b.example']);
  assert.match(page.id('mInboxResult').textContent, /成功 2 篇，失败 2 篇/);
  assert.equal(urls.value, '坏行\nhttps://reject.example');
  await page.id('mModeText').fire('click');
  page.id('mInboxTitle').value = '<标题>';
  page.id('mInboxContent').value = '离线正文';
  page.id('mInboxStyle').value = 'debate';
  await page.id('mInboxForm').fire('submit');
  assert.deepEqual(posts.at(-1), { mode: 'text', title: '<标题>', content: '离线正文', podcastStyle: 'debate' });
  assert.ok(posts.every(body => !('tts' in body || 'apiKey' in body || 'baseURL' in body)));
  assert.equal(page.id('mInboxContent').value, '');
  items.splice(0, items.length, { id: 'a', status: 'queued', taskStatus: 'completed', podcastId: 'new-episode', podcastTitle: '<新播客>' });
  await timers.tick(4000);
  assert.equal(timers.has(4000), false);
  const record = page.id('mInboxRecords').children[0];
  assert.equal(record.children[0].children[0].textContent, '<新播客>');
  await record.children[1].children.find(button => button.textContent === '收听').fire('click');
  assert.equal(page.id('mAudio').playCalls, 1);
  assert.match(page.id('mAudio').src, /new-episode/);
});

async function desktop({ local = false, server = false, auto = true, submit, items } = {}) {
  const pending = items || [{ id: 'article', mode: 'url', url: 'https://example.org/s?mid=2', status: 'pending', podcastStyle: 'dialogue' }];
  const calls = [];
  const tasks = [];
  const storage = new Map();
  if (local) {
    storage.set('ai_podcast_apikey', 'fixture-local-key');
    storage.set('ai_podcast_baseurl', 'https://llm.example');
  }
  if (!auto) storage.set('inkcast_inbox_auto', '0');
  const page = browserFixture('index', { storage, fetchData(url, options = {}) {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body, method: options.method });
    if (url === '/api/llm/config-status') return { serverConfigured: server, modelValid: true };
    if (url.startsWith('/api/tasks?')) return { items: tasks.map(t => ({ ...t })) };
    if (url === '/api/inbox') return { items: pending.map(p => ({ ...p })) };
    if (url.endsWith('/claim')) return { claimToken: 'fixture-lease' };
    if (url === '/api/tasks') {
      submit?.();
      return { id: 'task', status: 'queued', queuePosition: 1, input: {}, progress: {} };
    }
    if (url.endsWith('/bind') || url.endsWith('/dismiss')) {
      const index = pending.findIndex(item => item.id === url.split('/')[3]);
      if (index !== -1) pending.splice(index, 1);
    }
    return { items: [] };
  } });
  const timers = pageTimers(page);
  await page.start();
  await flush();
  return { page, timers, tasks, calls, storage };
}

test('缺 Key 时只读收件箱，可手动忽略并保存自动接单开关', async () => {
  const { page, timers, calls, storage } = await desktop();
  assert.equal(page.id('inboxAuto').checked, true);
  await timers.tick(5000);
  assert.match(page.id('inboxHint').textContent, /请先配置模型与语音/);
  assert.ok(!calls.some(c => c.url.endsWith('/claim')));
  page.id('inboxAuto').checked = false;
  await page.id('inboxAuto').fire('change');
  assert.equal(storage.get('inkcast_inbox_auto'), '0');
  await page.id('inboxList').children[0].children[1].children[1].fire('click');
  assert.ok(calls.some(c => c.method === 'POST' && c.url === '/api/inbox/article/dismiss'));
});

test('后台标签页暂停检查，恢复可见后可按投递先后全部入队', async () => {
  const items = ['new', 'old'].map(id => ({
    id, status: 'pending', mode: 'text', title: id, content: '文章正文', podcastStyle: 'deep_dive',
  }));
  const { page, calls, timers } = await desktop({ server: true, auto: false, items });
  assert.equal(page.id('inboxList').children.length, 2);
  page.document.hidden = true;
  await page.document.fire('visibilitychange');
  assert.equal(timers.has(5000), false);
  await page.id('inboxAddAll').fire('click');
  assert.ok(!calls.some(c => c.url.endsWith('/claim')));
  page.document.hidden = false;
  await page.document.fire('visibilitychange');
  await flush();
  assert.ok(timers.has(5000));
  await page.id('inboxAddAll').fire('click');
  assert.deepEqual(calls.filter(c => c.url === '/api/tasks').map(c => c.body.inboxId), ['old', 'new']);
});

for (const local of [false, true]) test('桌面接单使用' + (local ? '本机 Key' : '服务端配置') + '，先 claim 再创建和绑定', async () => {
  const { calls, page } = await desktop({ local, server: !local });
  const writes = calls.filter(c => c.url.endsWith('/claim') || c.url === '/api/tasks' || c.url.endsWith('/bind'));
  assert.deepEqual(writes.map(c => c.url), ['/api/inbox/article/claim', '/api/tasks', '/api/inbox/article/bind']);
  assert.deepEqual(writes[0].body, {});
  assert.deepEqual(writes[2].body, { claimToken: 'fixture-lease', taskId: 'task' });
  assert.equal(writes[1].body.inboxId, 'article');
  assert.equal(writes[1].body.url, 'https://example.org/s?mid=2');
  assert.equal(writes[1].body.apiKey, local ? 'fixture-local-key' : undefined);
  assert.ok(writes[1].body.tts);
  assert.equal(page.id('inboxList').children.length, 0);
});

test('创建请求断连后释放，轮询不会连续抢占；自动关闭后支持手动重试', async () => {
  let fails = true;
  const { calls, page, timers } = await desktop({ server: true, submit() { if (fails) throw new Error('网络中断'); } });
  assert.ok(calls.some(c => c.url.endsWith('/release') && c.body.claimToken === 'fixture-lease'));
  await timers.tick(5000);
  assert.equal(calls.filter(c => c.url.endsWith('/claim')).length, 1);
  page.id('inboxAuto').checked = false;
  await page.id('inboxAuto').fire('change');
  fails = false;
  await page.id('inboxAddAll').fire('click');
  assert.equal(calls.filter(c => c.url.endsWith('/bind')).length, 1);
});

test('满额后暂停自动接力，队列出现空位才重新接单', async () => {
  let full = true;
  const { calls, tasks, timers, page } = await desktop({ server: true, auto: false, submit() {
    if (full) throw Object.assign(new Error('已满'), { status: 409, code: 'QUEUE_FULL' });
  } });
  for (let i = 0; i < 20; i++) tasks.push({ id: String(i), status: 'queued', input: {}, progress: {} });
  page.id('inboxAuto').checked = true;
  await page.id('inboxAuto').fire('change');
  await flush();
  assert.ok(calls.some(c => c.url.endsWith('/release')));
  await timers.tick(5000);
  assert.equal(calls.filter(c => c.url.endsWith('/claim')).length, 1);
  tasks.pop();
  full = false;
  await timers.tick(1000);
  await timers.tick(5000);
  assert.equal(calls.filter(c => c.url.endsWith('/bind')).length, 1);
});

test('手机按状态提供重试、删除和改贴正文，成品收听与未提交草稿保留', async () => {
  const items = [
    { id: 'failed', taskStatus: 'failed', errorMessage: '抓取失败，需要验证' },
    { id: 'cancelled', taskStatus: 'cancelled' },
    { id: 'completed', taskStatus: 'completed', podcastId: 'published' },
    { id: 'pending', status: 'pending' }, { id: 'claimed', status: 'claimed' },
    { id: 'queued', taskStatus: 'queued' }, { id: 'running', taskStatus: 'running' },
    { id: 'dismissed', status: 'dismissed' }, { id: 'missing', taskStatus: null },
  ].map(item => ({ status: 'queued', mode: 'url', podcastStyle: 'auto', ...item }));
  const writes = [];
  const gate = Promise.withResolvers();
  const page = browserFixture('mobile', { storage: new Map([['ai_podcast_apikey', 'local-fixture-only']]),
    async fetchData(url, opts) {
      if (url === '/api/inbox') return { items: items.map(item => ({ ...item })) };
      if (url.startsWith('/api/inbox/')) {
        writes.push([url, opts]);
        const id = url.split('/')[3];
        const index = items.findIndex(item => item.id === id);
        if (url.endsWith('/retry')) {
          await gate.promise;
          items[index] = { ...items[index], status: 'pending', taskStatus: null, errorMessage: null };
          return items[index];
        }
        items.splice(index, 1);
        return { id, deleted: true };
      }
      return { items: [] };
    },
  });
  await page.start();
  await page.id('mTabInbox').fire('click');
  await flush();
  const records = page.id('mInboxRecords');
  const buttons = index => records.children[index].children[1]?.children || [];
  assert.deepEqual(items.map((_, i) => buttons(i).map(button => button.textContent)), [
    ['重试', '改贴正文', '删除'], ['重试', '删除'], ['收听', '删除'], ['删除'], [], [], [], ['删除'], ['删除'],
  ]);
  const content = page.id('mInboxContent');
  content.value = '我还在编辑这段正文';
  let focused = false;
  content.focus = () => { focused = true; };
  await buttons(0)[1].fire('click');
  assert.equal(page.id('mModeText').getAttribute('aria-pressed'), 'true');
  assert.equal(content.value, '我还在编辑这段正文');
  assert.ok(focused);
  assert.equal(writes.length, 0);
  const first = buttons(0)[0];
  const inflight = first.fire('click');
  await first.fire('click');
  assert.ok(buttons(0).every(button => button.disabled));
  gate.resolve();
  await inflight;
  assert.deepEqual(buttons(0).map(button => button.textContent), ['删除']);
  await buttons(1).at(-1).fire('click');
  assert.deepEqual(writes.map(([url, opts]) => [url, opts.method]), [
    ['/api/inbox/failed/retry', 'POST'], ['/api/inbox/cancelled', 'DELETE'],
  ]);
  assert.ok(writes.every(([, opts]) => opts.credentials === 'same-origin' && !opts.body && !opts.headers));
  assert.deepEqual(items.map(item => item.id), ['failed', 'completed', 'pending', 'claimed', 'queued', 'running', 'dismissed', 'missing']);
});

test('桌面清理后手机的终态记录随轮询消失，内容相同时保留按钮焦点', async () => {
  const items = [{ id: 'terminal', mode: 'text', title: '一次失败的投递', status: 'queued', taskStatus: 'failed' }];
  const page = browserFixture('mobile', { fetchData(url) {
    return { items: url === '/api/inbox' ? items.map(item => ({ ...item })) : [] };
  } });
  const timers = pageTimers(page);
  await page.start();
  await page.id('mTabInbox').fire('click');
  await flush();
  const records = page.id('mInboxRecords');
  const button = records.children[0].children[1].children[0];
  await timers.tick(12000);
  assert.equal(records.children[0].children[1].children[0], button);
  items.pop();
  await timers.tick(12000);
  assert.equal(records.children.length, 0);
  assert.equal(page.id('mInboxEmpty').textContent, '暂无投递记录');
  assert.equal(timers.has(12000), false);
});
