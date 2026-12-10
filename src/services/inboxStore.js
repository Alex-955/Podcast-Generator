'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { atomicWrite } = require('./atomicWrite');
const { redactCollectionText } = require('./collectionStore');
const { assertValidUrl, assertSafeFetchTarget } = require('./extractor');
const { llmSecrets } = require('./llmCredentials');
const { checkEndpoint } = require('./providerHttp');
const { normalizePodcastStyle } = require('./scriptEngine');
const { InputError, MAX_CONTENT_LENGTH, validateScriptRequest } = require('./validation');

const LIMIT = 30;
const CLAIM_MS = 60_000;
const DISMISSED_MS = 7 * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EMPTY_SUMMARY = { taskStatus: null, stage: null, stageLabel: null, queuePosition: null,
  podcastId: null, podcastTitle: null, errorMessage: null };
const error = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const conflict = () => error(409, 'INBOX_CONFLICT', '这条投递的状态已变更，请刷新收件箱');
const privateInput = () => new InputError('投递内容包含凭据或本机路径，请移除后重新投递');

function checkSourcePrivacy(value, secrets) {
  const containsSecret = text => secrets.some(secret => text.includes(secret));
  if (containsSecret(value) || /sk-[A-Za-z0-9_-]{6,}/.test(value)) throw privateInput();
  // Article signatures and query tokens can be required to open a public link.
  // Check their decoded values without treating every query parameter name as a credential.
  const prose = value.replace(/https?:\/\/[^\s<>"'，。；）】]+/giu, link => {
    const url = URL.parse(link);
    if (!url) return link;
    if (url.username || url.password) throw privateInput();
    let decoded;
    try { decoded = decodeURIComponent(url.pathname + url.hash); }
    catch { decoded = url.pathname + url.hash; }
    if (containsSecret(decoded)) throw privateInput();
    for (const param of url.searchParams.values()) {
      if (containsSecret(param) || /^(?:file:|~[\\/]|\.{1,2}[\\/]|\\\\|[a-z]:[\\/]|\/(?:Users|home|tmp|private|etc|var|opt|mnt|Volumes)(?:\/|$))/i.test(param) ||
          /sk-[A-Za-z0-9_-]{6,}/.test(param)) throw privateInput();
    }
    return ' ';
  });
  if (redactCollectionText(prose, secrets) !== prose) throw privateInput();
}

function sourceFields(payload, secrets) {
  if (!payload || !['url', 'text'].includes(payload.mode)) throw new InputError('投递方式须为链接或正文');
  const podcastStyle = normalizePodcastStyle(payload.podcastStyle);
  if (payload.mode === 'url') {
    if (typeof payload.url !== 'string') throw new InputError('请输入文章链接');
    const url = assertValidUrl(payload.url);
    if (url.length > 8192) throw new InputError('文章链接过长');
    if (/\s/.test(url)) throw new InputError('每次请投递一个完整链接');
    assertSafeFetchTarget(url);
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password) throw new InputError('请输入不带登录凭据的有效文章链接');
    // Public submissions keep a stricter literal-host check even if the local
    // extractor has been explicitly configured to allow private sources.
    parsed.hash = '';
    checkEndpoint(parsed.href, false);
    checkSourcePrivacy(url, secrets);
    return { mode: 'url', url, title: '', content: '', podcastStyle };
  }
  const { title, content, truncated } = validateScriptRequest(payload);
  if (truncated) throw new InputError('文章正文最多可投递 ' + MAX_CONTENT_LENGTH + ' 字');
  if (content.split(/\s+/).every(word => /^https?:\/\//i.test(word))) throw new InputError('请投递文章正文，链接请使用链接模式');
  checkSourcePrivacy(title, secrets);
  checkSourcePrivacy(content, secrets);
  return { mode: 'text', url: '', title, content, podcastStyle };
}

function createInboxStore({ dataDir, sensitive = [], readTaskSummary = () => null, now = Date.now }) {
  const file = path.join(dataDir, 'inbox.json');
  const leases = new Map();
  const secretsFor = extra => [...llmSecrets({}, {}, { includeDefaultBase: false }), ...sensitive, ...extra]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  const stamp = () => new Date(now()).toISOString();

  function retain(items) {
    const fresh = items.filter(item => item.status !== 'dismissed' || now() - Date.parse(item.updatedAt) < DISMISSED_MS);
    return fresh.filter((item, index) => index < LIMIT || item.status === 'pending' || item.status === 'claimed' ||
      (item.status === 'queued' && ['queued', 'running'].includes(readTaskSummary(item.taskId)?.taskStatus)));
  }

  function read(recovered) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    const corrupt = () => error(503, 'INBOX_DATA_CORRUPTED', '投递记录文件损坏，已暂停读写');
    if (!stat.isFile()) throw corrupt();
    const bytes = fs.readFileSync(file, 'utf8');
    let rows;
    const secrets = secretsFor([]);
    try {
      const raw = JSON.parse(bytes);
      if (raw.version !== 1 || !Array.isArray(raw.items)) throw corrupt();
      rows = raw.items.map(({ id, mode, url, title, content, podcastStyle, status, taskId, createdAt, updatedAt }) => {
        if (typeof id !== 'string' || !UUID.test(id) || !['pending', 'claimed', 'queued', 'dismissed'].includes(status) ||
            (taskId !== null && taskId !== id) || (status === 'queued' && !taskId) ||
            ![createdAt, updatedAt].every(date => typeof date === 'string' && Number.isFinite(Date.parse(date)))) throw corrupt();
        return { id, ...sourceFields({ mode, url, title, content, podcastStyle }, secrets), status, taskId, createdAt, updatedAt };
      });
    } catch { throw corrupt(); }

    const time = now();
    for (const [id, lease] of leases) if (lease.expires <= time) leases.delete(id);
    for (const item of rows) {
      if (item.status !== 'claimed') continue;
      // A checkpoint can exist if the process stopped between the two atomic writes.
      if (readTaskSummary(item.id)) Object.assign(item, { status: 'queued', taskId: item.id });
      else if (!leases.has(item.id)) item.status = 'pending';
      if (item.status !== 'claimed') recovered?.add(item.id);
    }
    return retain(rows);
  }

  function save(items) {
    atomicWrite(file, JSON.stringify({ version: 1, items: retain(items) }), 0o600);
  }

  function locate(id) {
    const changed = new Set();
    const items = read(changed);
    const item = items.find(row => row.id === id);
    if (!item) throw error(404, 'INBOX_NOT_FOUND', '投递记录不存在');
    return { items, item, recovered: changed.has(id) };
  }

  function setStatus(items, item, status, taskId = null) {
    Object.assign(item, { status, taskId, updatedAt: stamp() });
    save(items);
    return item;
  }

  function assertReceipt(id, token) {
    const live = leases.get(id);
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || (live && live.token !== token)) throw conflict();
  }

  function assertOwner(item, token) {
    if (item.status !== 'claimed' || !token || leases.get(item.id)?.token !== token) throw conflict();
  }

  function list() {
    const items = read().map(item => ({
      ...item, ...EMPTY_SUMMARY, ...(item.taskId && item.status === 'queued' ? readTaskSummary(item.taskId) : null),
    }));
    return { items };
  }

  function add(payload, extra = []) {
    const items = read();
    const tokens = [...leases.values()].map(lease => lease.token);
    const fields = sourceFields(payload, secretsFor([...llmSecrets(payload || {}, {}), ...extra, ...tokens]));
    // A live claim reserves its pending slot until it is bound or released.
    if (items.filter(item => ['pending', 'claimed'].includes(item.status)).length >= LIMIT) {
      throw error(409, 'INBOX_FULL', '收件箱已有 30 条待处理投递，请先在电脑上处理');
    }
    const time = stamp();
    const item = { id: randomUUID(), ...fields, status: 'pending', taskId: null, createdAt: time, updatedAt: time };
    save([item, ...items]);
    return item;
  }

  function claim(id) {
    const { items, item } = locate(id);
    if (item.status !== 'pending') throw conflict();
    const token = randomBytes(32).toString('hex');
    setStatus(items, item, 'claimed');
    leases.set(id, { token, expires: now() + CLAIM_MS });
    return { ...item, claimToken: token };
  }

  function enqueue(id, token, manager, settings) {
    const { items, item, recovered } = locate(id);
    assertReceipt(id, token);
    if (item.status === 'queued') {
      if (recovered) save(items);
      return manager.getTask(item.taskId);
    }
    assertOwner(item, token);
    const { mode, url, title, content, podcastStyle } = item;
    const task = manager.createTask({ ...settings, mode, url, title, content, podcastStyle, sourceType: mode }, { inboxTaskId: id });
    setStatus(items, item, 'queued', task.id);
    return task;
  }

  function bind(id, taskId, token) {
    const { items, item, recovered } = locate(id);
    assertReceipt(id, token);
    if (taskId !== id) throw conflict();
    if (item.status !== 'queued' || item.taskId !== taskId) throw conflict();
    if (recovered) save(items);
    return item;
  }

  function release(id, token) {
    const { items, item, recovered } = locate(id);
    assertReceipt(id, token);
    if (item.status === 'queued') {
      if (recovered) save(items);
      return item;
    }
    if (item.status === 'pending') {
      if (recovered) save(items);
      return item;
    }
    assertOwner(item, token);
    setStatus(items, item, 'pending');
    leases.delete(id);
    return item;
  }

  function dismiss(id) {
    const { items, item } = locate(id);
    if (item.status === 'claimed') throw conflict();
    if (item.status === 'dismissed') return item;
    return setStatus(items, item, 'dismissed', item.taskId);
  }

  return { list, add, claim, enqueue, bind, release, dismiss };
}

module.exports = { createInboxStore };
