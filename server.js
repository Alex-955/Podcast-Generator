require('dotenv').config();
if (process.env.ALLOW_INSECURE_TLS === '1') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  console.warn('⚠️  [security] ALLOW_INSECURE_TLS=1 已开启，当前进程跳过 TLS 证书校验（仅限本地代理调试）');
}

const express = require('express');
const cors = require('cors');
const nacl = require('tweetnacl');
const path = require('node:path');
const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');
const { version: APP_VERSION } = require('./package.json');
const { extractArticle } = require('./src/services/extractor');
const { extractTextFromImages } = require('./src/services/imageExtractor');
const { fetchLlmModels } = require('./src/services/llmModels');
const { polishArticleText } = require('./src/services/textPolisher');
const { recommendPodcastStyle } = require('./src/services/styleRecommender');
const { acquireInstanceLock, withDataDirLock } = require('./src/services/instanceLock');
const { createCollectionStore } = require('./src/services/collectionStore');
const { createInboxStore } = require('./src/services/inboxStore');
const { createLanCompanion } = require('./src/services/lanCompanion');
const { suggestCollection } = require('./src/services/collectionSuggester');
const { DEFAULT_MODEL, getCredentials, isPublicModel, llmSecrets, normalizeBaseURL } = require('./src/services/llmCredentials');
const { createTaskManager, createPodcastCatalog, readInboxTaskSummary } = require('./src/services/taskManager');
const { checkId, filterSensitivePath, InputError, ttsSecrets } = require('./src/services/validation');
const { createUpdateChecker, offlineResult } = require('./src/services/updateChecker');
const { redactProviderDetail } = require('./src/services/providerHttp');

const { getPublicTtsProviders, resolveDefaultProviderId } = require('./src/services/ttsProvider');

const { testLlmConnection, testTtsConnection, previewVoice } = require('./src/services/connectionTests');

const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_PORT = 3456;
const DEFAULT_PORT_FALLBACK_MAX = 3475;
const FRONTEND_FILES = new Set(['/index.html', '/style.css', '/app.js', '/inputSource.js', '/audioEngine.js', '/icon.png']);

function parsePort(value) {
  if (value == null) return DEFAULT_PORT;
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    if (!text) return DEFAULT_PORT;
    const port = Number(text);
    if (/^\d+$/.test(text) && port <= 65535) return port;
  }
  throw new RangeError('PORT 必须是 0 至 65535 的整数');
}

function isLoopbackAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function bearerToken(req) {
  return req.get?.('authorization')?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

function tokenDigest(token) {
  return createHash('sha256').update(token, 'utf8').digest();
}

const appStartup = new WeakMap();

function resolveDataDir(directory) {
  return path.resolve(directory || process.env.DATA_DIR || path.join(__dirname, 'data'));
}

function createApp({ desktopSessionToken, ...options } = {}, ownerToken) {
  const app = express();
  const { adminToken = process.env.ADMIN_TOKEN?.trim() || '',
    isLoopbackRequest = req => isLoopbackAddress(req.socket?.remoteAddress) } = options;
  const adminDigest = adminToken && tokenDigest(adminToken);
  const publicDir = path.resolve(options.publicDir || PUBLIC_DIR);
  const dataDir = resolveDataDir(options.dataDir);
  const podcastsDir = path.resolve(options.podcastsDir || process.env.PODCASTS_DIR || path.join(publicDir, 'podcasts'));
  const updateChecker = options.updateChecker || createUpdateChecker({ fetcher: options.updateFetcher });
  const extractor = options.extractor || extractArticle;
  const { taskManager } = options;
  const collectionStore = options.collectionStore || createCollectionStore({ dataDir, podcastsDir, adminToken, desktopSessionToken });
  let manager = taskManager;
  function initializeManager(token = ownerToken) {
    ownerToken = token;
    manager ??= createTaskManager({
      ...options, collectionStore, adminToken, extractor, podcastsDir, tasksDir: path.join(dataDir, 'tasks'), cacheDir: path.join(dataDir, 'tts-cache'),
    });
    if (inbox.hasCleanup()) inbox.recoverCleanup(manager);
    return manager;
  }
  const inboxSecrets = [filterSensitivePath(dataDir), filterSensitivePath(podcastsDir), desktopSessionToken, adminToken];
  const inbox = createInboxStore({
    dataDir, sensitive: inboxSecrets,
    readTaskSummary(id) {
      const sensitive = [...inboxSecrets, ...llmSecrets({}, {}, { includeDefaultBase: false })];
      return manager?.getInboxTaskSummary ? manager.getInboxTaskSummary(id, sensitive) :
        readInboxTaskSummary(path.join(dataDir, 'tasks'), id, sensitive);
    },
  });
  const inboxAccess = action => withDataDirLock(dataDir, ownerToken, () => {
    if (inbox.hasCleanup()) initializeManager();
    return action();
  });
  const inboxApi = {
    add: (payload, sensitive) => inboxAccess(() => inbox.add(payload, sensitive)),
    list: () => inboxAccess(() => inbox.list()),
    retry: id => inboxAccess(() => inbox.retry(id, initializeManager())),
    remove: id => inboxAccess(() => inbox.remove(id, initializeManager())),
  };
  const companionCatalog = createPodcastCatalog({
    podcastsDir, collectionStore, adminToken, extraSecrets: [desktopSessionToken, dataDir].filter(Boolean).map(String),
  });
  const lanCompanion = options.lanCompanion || createLanCompanion({
    manager: taskManager || companionCatalog, collectionStore, publicDir, podcastsDir, inboxApi,
    getLanInterfaces: options.getLanInterfaces,
    sensitive: [desktopSessionToken, adminToken, dataDir, podcastsDir],
  });
  appStartup.set(app, { dataDir, initializeManager });
  const requests = new Set();
  let shutdown;
  function unavailable(req, res) {
    res.set('Connection', 'close').status(503);
    if ((req.baseUrl + req.path).toLowerCase().replace(/\/$/, '') === '/api/health') {
      return res.json({ status: 'shutting_down', app: 'ai-podcast-generator', version: APP_VERSION });
    }
    return res.json({ success: false, error: '服务正在关闭，暂不接收新请求', code: 'SERVER_SHUTTING_DOWN' });
  }
  app.shutdown = opts => {
    if (shutdown) return shutdown;
    shutdown = Promise.all([lanCompanion.stop(), Promise.resolve().then(() => manager?.shutdown?.(opts))]).then(() => {});
    for (const controller of requests) controller.abort();
    return shutdown;
  };
  function checkAvailable(req, res, next) {
    if (shutdown) return unavailable(req, res);
    next();
  }

  function authorizePodcastWrite(req, res, next) {
    if (isLoopbackRequest(req)) return next();
    const deletion = req.route.path === '/api/podcasts/:id' && req.method === 'DELETE';
    if (!adminDigest) {
      return res.status(403).json({ success: false, error: deletion ? '为保护本地播客，局域网设备默认禁止删除历史播客，请在启动服务的电脑本机删除' : '请在本机操作，或配置管理令牌' });
    }
    const candidates = [req.get('x-admin-token'), bearerToken(req)];
    if (candidates.some(token => token && timingSafeEqual(adminDigest, tokenDigest(token)))) return next();
    return res.status(403).json({ success: false, error: deletion ? '局域网客户端无权删除本地播客，请在本机操作或提供有效管理令牌' : '此操作需要有效管理令牌' });
  }

  if (desktopSessionToken !== undefined) {
    if (!desktopSessionToken || typeof desktopSessionToken !== 'string') throw new Error('桌面会话令牌无效');
    const digest = tokenDigest(desktopSessionToken);
    app.use((req, res, next) => {
      const localHost = '127.0.0.1:' + req.socket.localPort;
      const trusted = value => {
        if (value === undefined) return true;
        try {
          const url = new URL(value);
          if (url.username || url.password) return false;
          return (url.protocol === 'http:' && url.host === localHost) ||
            (url.protocol === 'inkcast:' && url.host === 'app');
        } catch { return false; }
      };
      if (req.get('host') === localHost && trusted(req.get('origin')) && trusted(req.get('referer')) &&
          timingSafeEqual(digest, tokenDigest(req.get('x-desktop-session') || ''))) return next();
      res.status(403).json({ success: false, error: '仅允许通过拾声集桌面应用访问本地接口', code: 'DESKTOP_AUTH_REQUIRED' });
    });
  }
  const origins = process.env.CORS_ORIGIN?.split(',').map(origin => origin.trim()).filter(Boolean);
  if (origins?.length) {
    app.use(cors({ origin: origins, preflightContinue: true }));
  }
  function withManagerAccess(req, res, next) {
    if (taskManager) return next();
    withDataDirLock(dataDir, ownerToken, () => {
      initializeManager();
      next();
    });
  }
  app.use('/api', checkAvailable);
  if (origins?.length) app.options(/^\/api\//, withManagerAccess, (req, res) => res.sendStatus(204));
  app.get('/api/update-check', async (req, res) => {
    const force = req.query?.force === '1' || req.query?.force === 'true';
    let data;
    try {
      data = typeof updateChecker === 'function'
        ? await updateChecker({ force })
        : await updateChecker.checkForUpdates({ force });
    } catch {
      data = offlineResult();
    }
    res.set('Cache-Control', 'no-store').json({ success: true, data });
  });
  const cancelOnDisconnect = (handler, send = (res, data) => res.json({ success: true, data })) => async (req, res) => {
    if (res.destroyed) return;
    if (shutdown) return unavailable(req, res);
    const controller = new AbortController();
    requests.add(controller);
    const cancel = () => {
      requests.delete(controller);
      controller.abort();
    };
    res.once('close', cancel);
    try {
      const data = await handler(req.body || {}, { ...options, signal: controller.signal }, req);
      if (!controller.signal.aborted) send(res, data);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      requests.delete(controller);
      res.removeListener('close', cancel);
      if (shutdown && !res.destroyed && !res.headersSent) unavailable(req, res);
    }
  };
  app.post('/api/extract-image', express.json({ limit: '25mb' }), withManagerAccess, cancelOnDisconnect((payload, opts) => {
    try {
      return extractTextFromImages(payload, opts);
    } finally {
      delete payload.images;
    }
  }));
  app.use('/api', express.json({ limit: '10mb' }), checkAvailable);

  function isLocalPage(req) {
    const host = req.hostname?.toLowerCase();
    const origin = req.get('origin');
    return ['localhost', '127.0.0.1', '[::1]', req.socket.localAddress].includes(host) &&
      (!origin || origin === req.protocol + '://' + req.get('host')) && req.get('sec-fetch-site') !== 'cross-site';
  }

  function localInbox(req, res, next) {
    if (isLoopbackRequest(req) && (desktopSessionToken || isLocalPage(req))) return next();
    res.status(403).json({ success: false, error: '请在电脑本机访问，手机请通过随身听扫码配对' });
  }
  function inboxControl(req, res, next) {
    if (isLoopbackRequest(req)) return localInbox(req, res, next);
    return authorizePodcastWrite(req, res, next);
  }
  const inboxResponse = (action, status = 200) => (req, res) => {
    const data = inboxAccess(() => action(req));
    res.set('Cache-Control', 'no-store').status(status).json({ success: true, data });
  };
  app.get('/api/inbox', localInbox, inboxResponse(() => inbox.list()));
  app.post('/api/inbox', localInbox, inboxResponse(req => inbox.add(req.body, requestSecrets(req)), 201));
  app.post('/api/inbox/:id/claim', inboxControl, inboxResponse(req => inbox.claim(req.params.id)));
  app.post('/api/inbox/:id/bind', inboxControl, inboxResponse(req => inbox.bind(req.params.id, req.body?.taskId, req.body?.claimToken)));
  app.post('/api/inbox/:id/release', inboxControl, inboxResponse(req => inbox.release(req.params.id, req.body?.claimToken)));
  app.post('/api/inbox/:id/dismiss', inboxControl, inboxResponse(req => inbox.dismiss(req.params.id)));
  app.post('/api/inbox/:id/retry', inboxControl, inboxResponse(req => inbox.retry(req.params.id, initializeManager())));
  app.delete('/api/inbox/:id', inboxControl, inboxResponse(req => inbox.remove(req.params.id, initializeManager())));
  app.post('/api/tasks', (req, res, next) => {
    if (!Object.hasOwn(req.body || {}, 'inboxId')) return next('route');
    return inboxControl(req, res, next);
  }, inboxResponse(req => {
    initializeManager();
    const { inboxId, claimToken, ...settings } = req.body;
    return inbox.enqueue(inboxId, claimToken, manager, settings);
  }, 202));
  app.delete('/api/tasks/:id', authorizePodcastWrite, inboxResponse(req => inbox.removeTask(req.params.id, initializeManager())));
  app.use('/api', withManagerAccess);

  const companionControl = action => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!desktopSessionToken && isLoopbackRequest(req) && !isLocalPage(req)) {
      return res.status(403).json({ success: false, error: '请通过本机拾声集页面操作' });
    }
    res.json({ success: true, data: await action(req.body || {}) });
  };
  app.get('/api/lan-companion/status', authorizePodcastWrite, companionControl(() => lanCompanion.status()));
  app.post('/api/lan-companion/start', authorizePodcastWrite, companionControl(({ host }) => lanCompanion.start({ host })));
  app.post('/api/lan-companion/stop', authorizePodcastWrite, companionControl(() => lanCompanion.stop()));
  app.post('/api/lan-companion/rotate', authorizePodcastWrite, companionControl(() => lanCompanion.rotate()));
  app.post('/api/lan-companion/select-host', authorizePodcastWrite, companionControl(({ host }) => lanCompanion.selectHost(host)));

  // A LAN page can use NaCl box with getRandomValues even on plain HTTP.
  // The receiver key is per server instance and is never written to disk.
  let summaryKeys;
  app.get('/api/llm/summary-public-key', (req, res) => {
    summaryKeys ??= nacl.box.keyPair();
    const publicKey = Buffer.from(summaryKeys.publicKey).toString('base64');
    res.set('Cache-Control', 'no-store').json({ success: true, data: { publicKey } });
  });

  function openLanSummary({ sender, nonce, box }) {
    // Bound public-key decryption work. The message contains a model ID and (optionally) its endpoint.
    if (!summaryKeys || typeof sender !== 'string' || sender.length !== 44 ||
        typeof nonce !== 'string' || nonce.length !== 32 || typeof box !== 'string' || box.length > 16384) return;
    try {
      const plaintext = nacl.box.open(Buffer.from(box, 'base64'), Buffer.from(nonce, 'base64'),
        Buffer.from(sender, 'base64'), summaryKeys.secretKey);
      if (!plaintext) return;
      const input = JSON.parse(Buffer.from(plaintext).toString('utf8'));
      if (typeof input.model !== 'string' || typeof input.baseURL !== 'string') return;
      return { model: input.model, baseURL: input.baseURL };
    } catch {
      return;
    }
  }

  const modelStatus = lan => (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const localPage = desktopSessionToken || (isLoopbackRequest(req) && isLocalPage(req));
    const origin = req.get('origin');
    const sameOrigin = origin === req.protocol + '://' + req.get('host') && req.get('sec-fetch-site') !== 'cross-site';
    if ((body.model !== undefined && body.model !== '' && (!localPage || lan)) || (lan && !sameOrigin)) {
      return res.status(403).json({ success: false, error: '请通过同一拾声集页面确认模型名称' });
    }
    const payload = lan ? openLanSummary(body) : body;
    if (!payload) return res.json({ success: true, data: { serverConfigured: false, modelValid: false } });
    const { baseURL, model = '' } = payload;
    let serverConfigured = false;
    try {
      const credentials = getCredentials({ baseURL });
      serverConfigured = Boolean(credentials.apiKey && normalizeBaseURL(credentials.baseURL));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
    const serverCredentials = getCredentials({});
    const effectiveModel = model === '' ? serverCredentials.model || DEFAULT_MODEL : model;
    const sensitive = llmSecrets(localPage || lan ? payload : {}, serverCredentials);
    const modelValid = isPublicModel(effectiveModel, sensitive);
    res.json({ success: true, data: { serverConfigured, modelValid } });
  };
  app.post('/api/llm/config-status', modelStatus(false));
  app.post('/api/llm/config-status/lan', modelStatus(true));
  app.post('/api/llm/test', cancelOnDisconnect(testLlmConnection));
  app.post('/api/llm/models', cancelOnDisconnect(fetchLlmModels));
  app.post('/api/polish-text', cancelOnDisconnect(polishArticleText));
  app.post('/api/recommend-style', cancelOnDisconnect(recommendPodcastStyle));
  app.post('/api/tts/test', cancelOnDisconnect(testTtsConnection));
  app.post('/api/tts/preview', cancelOnDisconnect(previewVoice, (res, audio) => {
    res.set('Cache-Control', 'no-store').type('audio/mpeg').send(audio);
  }));
  app.get('/api/tts/providers', (req, res) => res.json({
    success: true, data: { items: getPublicTtsProviders(), defaultProvider: resolveDefaultProviderId() },
  }));
  app.get('/api/health', (req, res) => res.json({
    status: 'ok', app: 'ai-podcast-generator', version: APP_VERSION, time: new Date(),
  }));
  app.post('/api/extract-article', cancelOnDisconnect(async ({ url, rawText }, { signal }) => {
    if (url !== undefined && typeof url !== 'string') throw new InputError('url 必须是文本');
    if (rawText !== undefined && typeof rawText !== 'string') throw new InputError('rawText 必须是文本');
    const { title, content, length, truncated } = await extractor({ url, rawText }, { signal });
    if (!content?.trim()) throw new InputError('未能提取到文章正文，请直接粘贴文章正文');
    return { title, content, length, truncated };
  }));
  app.post('/api/tasks', (req, res) => res.status(202).json({ success: true, data: manager.createTask(req.body || {}) }));
  app.get('/api/tasks', (req, res) => {
    const value = req.query.limit;
    if (value !== undefined && (typeof value !== 'string' || !/^\d+$/.test(value))) throw new InputError('limit 必须为正整数');
    const data = manager.listTasks({ limit: value === undefined ? undefined : Number(value) });
    res.set('Cache-Control', 'no-store').json({ success: true, data });
  });
  app.get('/api/tasks/:id', (req, res) => res.json({ success: true, data: manager.getTask(req.params.id) }));
  app.post('/api/tasks/:id/cancel', authorizePodcastWrite, (req, res) => res.json({ success: true, data: manager.cancelTask(req.params.id) }));
  app.post('/api/tasks/:id/resume', authorizePodcastWrite, (req, res) => res.status(202).json({
    success: true, data: manager.resumeTask(req.params.id, req.body || {}),
  }));
  function requestSecrets(req) {
    return [...llmSecrets(req.body || {}, {}), req.get('x-admin-token'), bearerToken(req), req.get('x-desktop-session')];
  }
  app.get('/api/collections', (req, res) => res.json({
    success: true, data: collectionStore.listCollections(manager.listPodcasts().items),
  }));
  app.get('/api/collections/:id', (req, res) => res.json({
    success: true, data: collectionStore.getCollection(req.params.id, manager.listPodcasts().items),
  }));
  app.post('/api/collections', authorizePodcastWrite, (req, res) => res.status(201).json({
    success: true, data: collectionStore.createCollection(req.body || {}, requestSecrets(req)),
  }));
  app.patch('/api/collections/:id', authorizePodcastWrite, (req, res) => res.json({
    success: true, data: collectionStore.updateCollection(req.params.id, req.body || {}, requestSecrets(req)),
  }));
  app.delete('/api/collections/:id', authorizePodcastWrite, (req, res) => res.json({
    success: true, data: collectionStore.deleteCollection(req.params.id),
  }));
  app.post('/api/collections/suggest', authorizePodcastWrite, cancelOnDisconnect((payload, opts, req) =>
    suggestCollection(payload, { ...opts, collectionStore, manager,
      sensitive: [dataDir, podcastsDir, desktopSessionToken, adminToken, ...requestSecrets(req)] })));
  app.patch('/api/podcasts/:id/collection', authorizePodcastWrite, (req, res) => {
    checkId(req.params.id);
    const podcast = manager.getPodcast(req.params.id);
    if (!podcast) throw Object.assign(new Error('播客不存在'), { statusCode: 404 });
    res.json({ success: true, data: collectionStore.setPodcastCollection(podcast.id, req.body?.collectionId) });
  });
  app.get('/api/podcasts', (req, res) => res.json({ success: true, data: manager.listPodcasts() }));
  app.get('/api/podcasts/:id', (req, res) => res.json({ success: true, data: manager.getPodcast(req.params.id) }));
  app.post('/api/podcasts/:id/resynthesize', authorizePodcastWrite, (req, res) => res.status(202).json({
    success: true, data: manager.resynthesizePodcast(req.params.id, req.body || {}),
  }));
  app.delete('/api/podcasts/:id', authorizePodcastWrite,
    (req, res) => res.json({ success: true, data: manager.deletePodcast(req.params.id) }));

  // Only audio is public here. Historical raw meta.json files can contain local paths.
  app.use('/podcasts', withManagerAccess, (req, res, next) => {
    const match = /^\/([a-zA-Z0-9_-]+)\/(?!\.)[^/\\]+\.mp3$/i.exec(decodeURIComponent(req.path));
    if (!match) return res.sendStatus(404);
    manager.reconcilePodcast?.(match[1]);
    next();
  }, express.static(podcastsDir, { fallthrough: false }));
  app.get('/model-box.js', (req, res) => res.sendFile(require.resolve('tweetnacl/nacl-fast.min.js')));
  app.get('/publicModel.js', (req, res) => res.sendFile(require.resolve('./src/services/publicModel')));
  app.use((req, res, next) => {
    const file = req.path === '/' ? '/index.html' : req.path;
    if (!['GET', 'HEAD'].includes(req.method) || !FRONTEND_FILES.has(file)) return next();
    res.sendFile(file.slice(1), { root: publicDir });
  });
  app.use('/api', (req, res) => res.status(404).json({ success: false, error: '接口不存在' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (shutdown && /^\/api(?:\/|$)/i.test(req.path)) return unavailable(req, res);
    const status = err.statusCode || err.status || (err instanceof URIError ? 400 : 500);
    let detail = err.message;
    if (status === 500 || err.path) detail = '本地服务未能完成请求';
    if (err.type === 'entity.parse.failed') detail = '请求体必须是有效 JSON';
    const sensitive = [req.body?.apiKey, req.body?.baseURL, process.env.DEEPSEEK_API_KEY, process.env.LLM_BASE_URL,
      req.body?.visionApiKey, req.body?.visionBaseURL, process.env.VISION_API_KEY, process.env.VISION_BASE_URL,
      ...ttsSecrets(req.body?.tts ?? {}), desktopSessionToken, req.get?.('x-desktop-session'), adminToken, req.get?.('x-admin-token'), bearerToken(req), dataDir, podcastsDir];
    const error = redactProviderDetail(detail, sensitive);
    const code = typeof err.code === 'string' ? redactProviderDetail(err.code, sensitive) : undefined;
    res.status(status).json({ success: false, error, code });
  });
  return app;
}

function listen(app, host, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

async function startServer({
  app, host = '127.0.0.1', port, allowPortFallback = port == null || String(port).trim() === '',
  maxFallbackPort = DEFAULT_PORT_FALLBACK_MAX, allowEphemeralFallback = true, ...createAppOptions
} = {}) {
  if (app && createAppOptions.desktopSessionToken !== undefined) throw new Error('请在 createApp 时配置桌面会话令牌');
  const preferredPort = parsePort(port);
  const lastPort = Math.min(65535, Math.floor(maxFallbackPort));
  let candidate = preferredPort;
  let server;
  const dataDir = appStartup.get(app)?.dataDir ?? resolveDataDir(createAppOptions.dataDir);
  const release = await acquireInstanceLock(dataDir);
  try {
    app ??= createApp({ ...createAppOptions, dataDir });
    appStartup.get(app)?.initializeManager(release);
    for (;;) {
      try {
        server = await listen(app, host, candidate);
        break;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || !allowPortFallback || candidate === 0) throw error;
        if (candidate < lastPort) candidate++;
        else if (allowEphemeralFallback !== false) candidate = 0;
        else throw error;
      }
    }
  } catch (error) {
    release();
    throw error;
  }

  const actualPort = server.address().port;
  let closing;
  async function drain(timeoutMs) {
    let appClosed;
    try {
      appClosed = app.shutdown?.({ timeoutMs });
    } catch (error) {
      appClosed = Promise.reject(error);
    }
    const serverClosed = new Promise(resolve => server.close(resolve));
    server.closeIdleConnections?.();
    let timer, drained = false;
    try {
      await Promise.race([
        Promise.all([appClosed, serverClosed]).then(() => { drained = true; }),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
      if (!drained) server.closeAllConnections?.();
      await serverClosed;
    }
  }

  function close({ timeoutMs = 5000 } = {}) {
    if (closing) return closing;
    const completion = Promise.withResolvers();
    closing = completion.promise;
    drain(timeoutMs).finally(release).then(completion.resolve, completion.reject);
    return closing;
  }
  return { app, server, host, port: actualPort, preferredPort, fellBack: preferredPort !== 0 && actualPort !== preferredPort, close };
}

module.exports = { createApp, startServer, parsePort, isLoopbackAddress, DEFAULT_PORT, DEFAULT_PORT_FALLBACK_MAX };

async function main() {
  const host = process.env.HOST || '127.0.0.1';
  const explicitPort = Boolean(process.env.PORT?.trim());
  const portable = process.send && process.argv[2]?.startsWith('--portable-instance=');
  try {
    const { port, preferredPort, fellBack, close } = await startServer({
      host, port: process.env.PORT, allowPortFallback: !explicitPort,
    });
    async function stop() {
      try {
        await close();
      } catch {
        console.error('拾声集未能完整关闭');
        process.exitCode = 1;
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (portable && process.connected) process.send({ port }, () => {});
    if (fellBack) console.log(`首选端口 ${preferredPort} 已被占用，当前监听端口为 ${port}`);
    console.log(`拾声集播客服务已启动 http://${host.includes(':') ? '[' + host + ']' : host}:${port}`);
    console.log('局域网手机试听可使用 HOST=0.0.0.0 npm start');
  } catch (error) {
    const code = error.code || 'LISTEN_ERROR';
    if (portable && process.connected) process.send({ error: code }, () => {});
    if (code === 'DATA_DIR_LOCKED') console.error(error.message);
    else console.error('拾声集无法启动（%s）', code);
    process.exitCode = 1;
  }
}

if (require.main === module) main();
