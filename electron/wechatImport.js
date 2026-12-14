'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { isWorkbenchEvent } = require('./navigationGuard');
const { redactSecrets } = require('../src/services/publicModel');
const { MAX_TITLE_LENGTH, MAX_CONTENT_LENGTH } = require('../src/services/validation');

const toolbar = path.join(__dirname, 'wechatImport.html');
const toolbarUrl = pathToFileURL(toolbar).href;
const articleHost = 'mp.weixin.qq.com';
const verificationPaths = new Set(['/mp/wappoc_appmsgcaptcha', '/mp/verifycode']);
const captchaHosts = new Set(['t.captcha.qq.com', 'turing.captcha.qcloud.com', 'turing.captcha.gtimg.com']);
const resourceHosts = new Set([articleHost, ...captchaHosts, 'res.wx.qq.com', 'res2.wx.qq.com',
  'mmbiz.qpic.cn', 'mmbiz.qlogo.cn', 'captcha.gtimg.com']);
const frameHosts = [...captchaHosts, articleHost].map(host => 'https://' + host).join(' ');
const resourceTypes = new Set(['stylesheet', 'script', 'image', 'font', 'xhr', 'media']);
const minContent = 200;
const messages = {
  denied: '仅可从拾声集工作台导入文章。',
  link: '请使用有效的微信公众号 HTTPS 文章链接。',
  busy: '已有文章正在导入，请先完成或关闭导入窗口。',
  cancel: '已取消微信文章导入。',
  timeout: '微信文章导入已超过 90 秒，请重新打开。',
  unavailable: '暂时无法打开微信文章，请重试或粘贴正文。',
  invalid: '当前页面没有可导入的正文，请确认微信验证已完成且文章可见，或直接粘贴正文。',
};

function secureUrl(raw) {
  if (typeof raw !== 'string' || /[\s\\]/u.test(raw) || !/^https:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    return !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

function isArticle(url) {
  return url?.hostname === articleHost && (
    /^\/s\/[\w-]+$/.test(url.pathname) || (url.pathname === '/s' && url.search.length > 1)
  );
}

// Short links identify an article by slug. Long links identify it by account,
// message and item number. For other signed forms preserve the complete query.
function articleKey(url) {
  if (!isArticle(url)) return null;
  if (url.pathname !== '/s') return url.pathname;
  const ids = ['__biz', 'mid', 'idx'].map(name => url.searchParams.getAll(name));
  if (ids.every(values => values.length === 1 && values[0])) return JSON.stringify(ids);
  const params = new URLSearchParams(url.search);
  params.sort();
  return '/s?' + params;
}

function allowRequest(raw, type, requestedKey) {
  const url = secureUrl(raw);
  if (!url) return false;
  const verification = url.hostname === articleHost && verificationPaths.has(url.pathname);
  if (type === 'mainFrame') return verification || (isArticle(url) && articleKey(url) === requestedKey);
  if (type === 'subFrame') return verification || captchaHosts.has(url.hostname);
  return resourceTypes.has(type) && resourceHosts.has(url.hostname);
}

// Runs only after a toolbar click, in a world with pristine DOM prototypes.
function displayedArticle(maxTitle, maxContent, minLength) {
  function visible(element) {
    return element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      element.getBoundingClientRect().height > 0;
  }
  const body = document.querySelector('#js_content');
  const heading = document.querySelector('#activity-name, h1.rich_media_title');
  if (!visible(body) || !visible(heading)) return null;
  // A verification overlay can cover an article that is already in the DOM.
  for (const frame of document.querySelectorAll('iframe[src]')) {
    if (visible(frame) && /captcha|verifycode/i.test(frame.src)) return null;
  }
  const notices = document.querySelectorAll('.weui-msg__title, .weui-msg__desc, .page_msg .text_area, .weui-dialog, [role="dialog"]');
  for (const notice of notices) {
    if (!body.contains(notice) && visible(notice) && /验证|环境异常|频繁|已删除|已过期|无法查看|参数错误/.test(notice.innerText)) return null;
  }
  const title = heading.innerText.trim().replace(/\s+/g, ' ').slice(0, maxTitle);
  const text = body.innerText.trim().replace(/[^\S\n]+/g, ' ').replace(/ *\n+ */g, '\n\n');
  return title && text.length >= minLength
    ? { title, content: text.slice(0, maxContent), truncated: text.length > maxContent }
    : null;
}

function restrictSession(ses, requestedKey) {
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on('will-download', event => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, respond) => {
    respond({ cancel: !allowRequest(details.url, details.resourceType, requestedKey) });
  });
  ses.webRequest.onHeadersReceived((details, respond) => {
    if (!['mainFrame', 'subFrame'].includes(details.resourceType)) return respond({});
    const headers = { ...details.responseHeaders };
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'content-security-policy') || 'Content-Security-Policy';
    headers[key] = [...(headers[key] || []), "object-src 'none'; worker-src 'none'; frame-src " + frameHosts];
    respond({ responseHeaders: headers });
  });
}

function registerWechatImport({ ipcMain, BrowserWindow, WebContentsView, session, getWindow }) {
  let cancelActive;
  function cancel() { cancelActive?.(); }

  ipcMain.handle('wechat:cancel', event => {
    if (isWorkbenchEvent(event, getWindow()?.webContents)) cancel();
  });
  ipcMain.handle('wechat:import', (event, raw) => {
    const owner = getWindow();
    const workbench = owner?.webContents;
    if (!isWorkbenchEvent(event, workbench)) return { error: messages.denied };
    const url = typeof raw === 'string' && raw.length <= 8192 && secureUrl(raw);
    if (!isArticle(url)) return { error: messages.link };
    if (cancelActive) return { error: messages.busy };
    const requestedKey = articleKey(url);

    return new Promise(resolve => {
      let win, contents, ses, timer, settled = false, reading = false, navigation = 0;
      function finish(error, article) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelActive = null;
        owner.removeListener('closed', cancelled);
        workbench.removeListener('did-start-navigation', ownerNavigation);
        workbench.removeListener('render-process-gone', cancelled);
        if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
        if (win && !win.isDestroyed()) win.destroy();
        if (ses) {
          ses.webRequest.onBeforeRequest((_request, respond) => respond({ cancel: true }));
          void Promise.allSettled([ses.closeAllConnections(), ses.clearData()]);
        }
        resolve(error ? { error } : article);
      }
      function cancelled() { finish(messages.cancel); }
      function ownerNavigation(event) {
        if (event.isMainFrame && !event.isSameDocument) cancelled();
      }
      function showNotice(message) {
        if (!settled) win.webContents.send('wechat:notice', message);
      }
      async function confirm() {
        if (reading || settled) return;
        reading = true;
        try {
          const current = contents.getURL();
          const generation = navigation;
          if (articleKey(secureUrl(current)) !== requestedKey || contents.isLoadingMainFrame()) return showNotice(messages.invalid);
          const code = '(' + displayedArticle.toString() + ')(' + [MAX_TITLE_LENGTH, MAX_CONTENT_LENGTH, minContent].join(',') + ')';
          const result = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
          if (settled) return;
          if (navigation !== generation || current !== contents.getURL() || !result ||
              typeof result.title !== 'string' || typeof result.content !== 'string' ||
              result.title.length > MAX_TITLE_LENGTH || result.content.length > MAX_CONTENT_LENGTH ||
              !result.title.trim() || result.content.trim().length < minContent || typeof result.truncated !== 'boolean') {
            return showNotice(messages.invalid);
          }
          const content = redactSecrets(result.content);
          finish(null, {
            title: redactSecrets(result.title).slice(0, MAX_TITLE_LENGTH),
            content: content.slice(0, MAX_CONTENT_LENGTH),
            truncated: result.truncated || content.length > MAX_CONTENT_LENGTH,
          });
        } catch { showNotice(messages.invalid); }
        finally { reading = false; }
      }

      try {
        cancelActive = cancelled;
        owner.once('closed', cancelled);
        workbench.on('did-start-navigation', ownerNavigation);
        workbench.once('render-process-gone', cancelled);
        timer = setTimeout(() => finish(messages.timeout), 90_000);
        const prefs = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
          devTools: false, disableDialogs: true, navigateOnDragDrop: false, spellcheck: false };
        ses = session.fromPartition('wechat-' + randomUUID(), { cache: false });
        restrictSession(ses, requestedKey);
        win = new BrowserWindow({ parent: owner, show: false, width: 850, height: 700, minWidth: 440,
          minHeight: 320, fullscreenable: false, title: '拾声集 · 导入微信文章',
          webPreferences: { ...prefs, partition: 'wechat-controls', preload: path.join(__dirname, 'wechatImportPreload.js') } });
        if (process.platform !== 'darwin') win.setMenu(null);
        win.once('closed', cancelled);
        const controls = win.webContents;
        controls.on('will-frame-navigate', event => event.preventDefault());
        controls.setWindowOpenHandler(() => ({ action: 'deny' }));
        controls.once('render-process-gone', cancelled);
        controls.ipc.on('wechat:action', (event, action) => {
          if (event.senderFrame !== controls.mainFrame || event.senderFrame?.url !== toolbarUrl || !win.isVisible()) return;
          if (action === 'cancel') cancelled();
          if (action === 'import') void confirm();
        });

        const view = new WebContentsView({ webPreferences: { ...prefs, session: ses } });
        contents = view.webContents;
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-attach-webview', event => event.preventDefault());
        for (const name of ['will-frame-navigate', 'will-redirect']) {
          contents.on(name, event => {
            if (!allowRequest(event.url, event.isMainFrame ? 'mainFrame' : 'subFrame', requestedKey)) {
              event.preventDefault();
              if (event.isMainFrame) showNotice('本次仅能导入最初打开的文章。');
            }
          });
        }
        contents.on('did-start-navigation', event => { if (event.isMainFrame) navigation++; });
        contents.on('did-navigate', (_event, _url, status) => { if (status >= 400) finish(messages.unavailable); });
        contents.on('did-fail-load', (_event, code, _description, _url, main) => {
          if (main && code !== -3) finish(messages.unavailable);
        });
        contents.once('render-process-gone', () => finish(messages.unavailable));
        win.contentView.addChildView(view);
        function layout() {
          const [width, height] = win.getContentSize();
          view.setBounds({ x: 0, y: 88, width, height: Math.max(0, height - 88) });
        }
        layout();
        win.on('resize', layout);
        void win.loadFile(toolbar).then(() => {
          if (settled) return;
          win.show();
          return contents.loadURL(url.href);
        }).catch(error => {
          // A user navigation may supersede the initial request before it finishes.
          if (error?.code !== 'ERR_ABORTED') finish(messages.unavailable);
        });
      } catch { finish(messages.unavailable); }
    });
  });
  return cancel;
}

module.exports = { registerWechatImport, allowRequest, articleKey };
