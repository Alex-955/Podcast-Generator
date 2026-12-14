'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { registerWechatImport, allowRequest, articleKey } = require('../electron/wechatImport');

const articleUrl = 'https://mp.weixin.qq.com/s/An_article-1';
const challengeUrl = 'https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha';
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'inkcast-wechat-'));
  t.after(() => fs.rmSync(scratch, { force: true, recursive: true }));
  const handlers = {}, sessions = [];
  const owner = new EventEmitter(), workbench = new EventEmitter();
  owner.webContents = workbench;
  workbench.mainFrame = { url: 'inkcast://app/' };
  const event = { sender: workbench, senderFrame: workbench.mainFrame };
  const state = { reads: 0, sessions, event, handlers, owner, scratch };
  const session = {
    fromPartition(partition, options) {
      assert.ok(!partition.startsWith('persist:'));
      assert.deepEqual(options, { cache: false });
      const ses = Object.assign(new EventEmitter(), {
        partition, webRequest: {
          onBeforeRequest(fn) { ses.filter = fn; },
          onHeadersReceived(fn) { ses.headers = fn; },
        },
        setPermissionCheckHandler(fn) { ses.check = fn; },
        setPermissionRequestHandler(fn) { ses.request = fn; },
        setDevicePermissionHandler(fn) { ses.device = fn; },
        setDisplayMediaRequestHandler(fn) { ses.display = fn; },
        async clearData() { ses.cleared = true; },
        async closeAllConnections() { ses.disconnected = true; },
      });
      sessions.push(ses);
      return ses;
    },
  };
  class Window extends EventEmitter {
    constructor(options) {
      super();
      state.win = this;
      assert.equal(options.parent, owner);
      assert.equal(options.show, false);
      this.contentView = { addChildView(view) { state.view = view; } };
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, ipc: new EventEmitter(), send(_name, message) { state.notice = message; }, setWindowOpenHandler(fn) { this.popup = fn; },
      });
    }
    setMenu() {}
    getContentSize() { return [680, 560]; }
    async loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
    isVisible() { return !!this.visible; }
    show() { this.visible = true; }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  class View {
    constructor({ webPreferences }) {
      state.prefs = webPreferences;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(fn) { this.popup = fn; },
        isDestroyed() { return !!this.destroyed; },
        close() { this.destroyed = true; },
        getURL() { return this.url; },
        isLoadingMainFrame() { return false; },
        async loadURL(url) {
          assert.ok(state.win.isVisible());
          this.url = url;
        },
        async executeJavaScriptInIsolatedWorld(world, [{ code }]) {
          assert.ok(world > 999);
          state.reads++;
          if (state.delayed) await state.delayed;
          return vm.runInNewContext(code, { document: state.document });
        },
      });
      state.remote = this.webContents;
    }
    setBounds(bounds) { this.bounds = bounds; }
  }
  function element(innerText) {
    return { innerText, checkVisibility: () => true, getBoundingClientRect: () => ({ height: 20 }), contains: () => false };
  }
  state.title = element('  本周\n 文章 ');
  state.body = element('甲'.repeat(160) + '\n乙'.repeat(60));
  state.notices = [];
  state.document = {
    querySelector: selector => selector === '#js_content' ? state.body : state.title,
    querySelectorAll: selector => selector === 'iframe[src]' ? (state.frames || []) : state.notices,
  };
  const quit = registerWechatImport({ ipcMain: { handle(k, fn) { handlers[k] = fn; } }, BrowserWindow: Window,
    WebContentsView: View, session, getWindow: () => owner });
  t.after(quit);
  state.open = (url = articleUrl, source = event) => handlers['wechat:import'](source, url);
  state.action = (action, senderFrame = state.win.webContents.mainFrame) =>
    state.win.webContents.ipc.emit('wechat:action', { senderFrame }, action);
  return state;
}

test('微信只允许文章与验证导航，外部站点、协议、端口及后台连接均被拦截', () => {
  const originalKey = articleKey(new URL(articleUrl));
  assert.ok(allowRequest(articleUrl, 'mainFrame', originalKey));
  assert.ok(!allowRequest('https://mp.weixin.qq.com/s/another', 'mainFrame', originalKey));
  const long = 'https://mp.weixin.qq.com/s?__biz=fixture&mid=123&idx=1';
  const longKey = articleKey(new URL(long));
  assert.ok(allowRequest(long + '&from=share', 'mainFrame', longKey));
  assert.ok(!allowRequest(long.replace('idx=1', 'idx=2'), 'mainFrame', longKey));
  assert.ok(allowRequest(challengeUrl, 'mainFrame'));
  assert.ok(allowRequest('https://t.captcha.qq.com/frame', 'subFrame'));
  assert.ok(allowRequest('https://res.wx.qq.com/script.js', 'script'));
  for (const [url, type] of [
    ['https://mp.weixin.qq.com/s', 'mainFrame'], ['https://mp.weixin.qq.com/mp/login', 'mainFrame'],
    ['https://res.wx.qq.com/doc', 'mainFrame'], ['https://res.wx.qq.com/doc', 'subFrame'],
    [articleUrl, 'subFrame'], ['https://mp.weixin.qq.com:8080/s/1', 'mainFrame'],
    ['https://name:fixture@mp.weixin.qq.com/s/1', 'mainFrame'],
    ['https://mp.weixin.qq.com.invalid/s/1', 'mainFrame'], ['https://127.0.0.1/x', 'image'],
    ['http://mp.weixin.qq.com/s/abc', 'mainFrame'], ['file:///fixture', 'image'],
    ['data:text/html,foo', 'mainFrame'], ['inkcast://app/', 'script'],
    ['https://example.invalid/image', 'image'], [articleUrl, 'ping'], [articleUrl, 'webSocket'],
  ]) assert.equal(allowRequest(url, type), false, type + ' ' + url);
});

test('只接受主工作台主框架来源；每次显式确认只读取一次，下一篇采用全新的临时会话', async t => {
  const f = fixture(t);
  for (const source of [{}, { ...f.event, senderFrame: { url: 'inkcast://app/' } }]) {
    assert.match((await f.open(articleUrl, source)).error, /工作台/);
  }
  f.event.senderFrame.url = 'inkcast://app/mobile.html';
  assert.match((await f.open()).error, /工作台/);
  f.event.senderFrame.url = 'inkcast://app/index.html';
  assert.match((await f.open(challengeUrl)).error, /链接/);
  assert.equal(f.sessions.length, 0);
  const pending = f.open();
  await tick();
  assert.equal(f.reads, 0);
  assert.match((await f.open()).error, /已有文章/);
  const [ses] = f.sessions;
  assert.equal(f.prefs.session, ses);
  assert.equal(f.prefs.preload, undefined);
  assert.ok(f.prefs.sandbox && f.prefs.webSecurity && f.prefs.contextIsolation && !f.prefs.nodeIntegration);
  assert.deepEqual(f.view.bounds, { x: 0, y: 88, width: 680, height: 472 });
  assert.equal(ses.check(), false);
  ses.request(null, 'media', result => assert.equal(result, false));
  assert.equal(ses.device(), false);
  ses.filter({ url: 'https://example.invalid/p.png', resourceType: 'image' }, r => assert.deepEqual(r, { cancel: true }));
  assert.deepEqual(f.remote.popup(), { action: 'deny' });
  f.remote.emit('did-navigate', {}, articleUrl, 200);
  f.action('import', { url: articleUrl });
  await f.handlers['wechat:cancel']({});
  assert.equal(f.reads, 0);
  f.title.innerText += '标'.repeat(300);
  f.body.innerText += '字'.repeat(13000);
  f.action('import');
  f.action('import');
  const { title, content, truncated } = await pending;
  assert.equal(truncated, true);
  assert.equal(title.length, 200);
  assert.equal(content.length, 12000);
  assert.ok(content.includes('甲\n\n乙'));
  assert.equal(f.reads, 1);
  assert.ok(f.win.destroyed && f.remote.destroyed && ses.cleared && ses.disconnected);
  const next = f.open();
  await tick();
  assert.notEqual(f.sessions[1].partition, ses.partition);
  f.action('cancel');
  assert.match((await next).error, /取消/);
  assert.equal(f.reads, 1);
});

test('取消、关闭、工作台重新载入、超时和加载失败均释放窗口并返回固定中文错误', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [action, expected] of [
    [() => f.handlers['wechat:cancel'](f.event), /取消/],
    [() => f.win.destroy(), /取消/],
    [() => f.owner.emit('closed'), /取消/],
    [() => f.owner.webContents.emit('did-start-navigation', { isMainFrame: true }), /取消/],
    [() => t.mock.timers.tick(90000), /90 秒/],
    [() => f.remote.emit('did-fail-load', {}, -2, 'PRIVATE', articleUrl, true), /无法打开/],
    [() => f.remote.emit('did-navigate', {}, articleUrl, 403), /无法打开/],
  ]) {
    const pending = f.open();
    await tick();
    action();
    const { error } = await pending;
    assert.match(error, expected);
    assert.doesNotMatch(error, /https|PRIVATE/);
    assert.ok(f.win.destroyed && f.remote.destroyed && f.sessions.at(-1).cleared);
    assert.equal(f.owner.listenerCount('closed'), 0);
    assert.equal(f.reads, 0);
  }
});

test('拒绝验证页、隐藏正文、过短内容和确认期间切换的页面', async t => {
  const f = fixture(t);
  for (const invalid of [
    () => { f.remote.url = challengeUrl; },
    () => { f.remote.url = 'https://mp.weixin.qq.com/s/other'; },
    () => { f.body.checkVisibility = () => false; },
    () => { f.notices = [{ ...f.title, innerText: '当前环境异常，请验证' }]; },
    () => { f.frames = [{ ...f.title, src: 'https://t.captcha.qq.com/captcha' }]; },
    () => { f.body.innerText = '短文'; },
  ]) {
    const pending = f.open();
    await tick();
    const original = { ...f.body };
    invalid();
    f.action('import');
    await tick();
    assert.match(f.notice, /没有可导入的正文/);
    assert.ok(!f.win.destroyed);
    f.action('cancel');
    assert.match((await pending).error, /取消/);
    f.body = original;
    f.notices = [];
    f.frames = [];
  }
  let resume;
  f.delayed = new Promise(resolve => { resume = resolve; });
  const pending = f.open();
  await tick();
  f.action('import');
  f.remote.emit('did-start-navigation', { isMainFrame: true });
  resume();
  await tick();
  assert.match(f.notice, /没有可导入的正文/);
  f.body.innerText += '\n原文链接 https://example.org/a/b?from=share 文档目录 /docs/guide/index.html';
  f.action('import');
  const article = await pending;
  assert.equal(article.truncated, false);
  assert.ok(article.content.endsWith('\n\n原文链接 https://example.org/a/b?from=share 文档目录 /docs/guide/index.html'));
});

test('工作台桥接验证用户手势，确认工具栏仅转发用户真实的按钮点击', async t => {
  const f = fixture(t);
  function preload(name, globals, electron) {
    const file = path.join(__dirname, '..', 'electron', name);
    const copy = path.join(f.scratch, name);
    fs.copyFileSync(file, copy);
    vm.runInNewContext(fs.readFileSync(copy, 'utf8'), { ...globals, require: () => electron });
  }
  let api, calls = [];
  const activation = { isActive: false };
  preload('preload.js', { navigator: { userActivation: activation }, process: { argv: [] } }, {
    contextBridge: { exposeInMainWorld(_name, exposed) { api = exposed; } },
    ipcRenderer: { async invoke(channel) { calls.push(channel); return { error: '已取消微信文章导入。' }; } },
  });
  await assert.rejects(api.importWechatArticle(articleUrl), /点击工作台/);
  assert.deepEqual(calls, []);
  activation.isActive = true;
  await assert.rejects(api.importWechatArticle(articleUrl), /已取消/);
  await api.cancelWechatImport();
  assert.deepEqual(calls, ['wechat:import', 'wechat:cancel']);
  const clicks = {};
  calls = [];
  preload('wechatImportPreload.js', {
    window: { addEventListener(_name, init) { init(); } },
    document: { getElementById(id) { return { addEventListener(_name, cb) { clicks[id] = cb; } }; } },
  }, { ipcRenderer: { on() {}, send(...args) { calls.push(args); } } });
  clicks.import({ isTrusted: false });
  assert.deepEqual(calls, []);
  clicks.import({ isTrusted: true });
  clicks.cancel({ isTrusted: true });
  assert.deepEqual(calls, [['wechat:action', 'import'], ['wechat:action', 'cancel']]);
});
