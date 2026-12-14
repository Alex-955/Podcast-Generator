'use strict';

const DESKTOP_ORIGIN = 'inkcast://app';

function isWorkbenchEvent(event, contents) {
  return Boolean(contents && event.sender === contents && event.senderFrame === contents.mainFrame &&
    [DESKTOP_ORIGIN + '/', DESKTOP_ORIGIN + '/index.html'].includes(event.senderFrame?.url));
}

function classify(raw, origin = DESKTOP_ORIGIN) {
  try {
    const url = new URL(raw);
    const allowed = new URL(origin);
    if (url.username || url.password) return 'deny';
    if (['inkcast:', 'https:', 'http:'].includes(url.protocol) &&
        url.protocol === allowed.protocol && url.host === allowed.host) return 'local';
    return ['http:', 'https:'].includes(url.protocol) ? 'external' : 'deny';
  } catch { return 'deny'; }
}

function guardNavigation(contents, origin, openExternal) {
  function openWeb(url) {
    if (classify(url, origin) === 'external') Promise.resolve(openExternal(url)).catch(() => {});
  }
  contents.setWindowOpenHandler(({ url }) => {
    openWeb(url);
    return { action: 'deny' };
  });
  function guard(event) {
    if (classify(event.url, origin) === 'local') return;
    event.preventDefault();
    if (event.isMainFrame) openWeb(event.url);
  }
  contents.on('will-frame-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-attach-webview', event => event.preventDefault());
}

function guardPermissions(session, getContents) {
  function allow(contents, permission, url, details) {
    return permission === 'clipboard-sanitized-write' && contents != null && contents === getContents() &&
      details?.isMainFrame === true && classify(url) === 'local';
  }

  session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    allow(contents, permission, requestingOrigin, details));
  session.setPermissionRequestHandler((contents, permission, respond, details) =>
    respond(allow(contents, permission, details?.requestingUrl, details)));
}

function allowDownload(urls, origin) {
  return urls.length > 0 && urls.every(url => classify(url, origin) === 'local') &&
    /^\/podcasts\/[\w-]+\/[^/]+\.mp3$/i.test(new URL(urls.at(-1)).pathname);
}

module.exports = { DESKTOP_ORIGIN, isWorkbenchEvent, classify, guardNavigation, guardPermissions, allowDownload };
