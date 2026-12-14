'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { atomicWrite } = require('./atomicWrite');
const { assertValidUrl, assertPublicArticleTarget } = require('./extractor');
const { llmSecrets } = require('./llmCredentials');
const { redactSecrets } = require('./publicModel');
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

// Slashes between words are common in articles (设置/隐私). A standalone
// absolute path, an OS root, or an explicit file/drive prefix is different.
const PATH_PREFIX = /(?:\bfile:[\\/]|(?<![a-z0-9])[a-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|private|tmp|etc|var|opt|mnt|Volumes)\/)/iu;
const STANDALONE_PATH = /(?:^|[\s"'=([{，。：；（【])(?:\.{1,2}[\\/]|\/)\S/u;
const ARTICLE_LINK = /(https?:\/\/[^\s<>"'，。；）】]+)/giu;

function redactInboxSource(value, secrets) {
  const sensitive = text => secrets.some(secret => text.includes(secret)) || /sk-[A-Za-z0-9_-]{6,}/.test(text);
  return value.split(ARTICLE_LINK).map((part, index) => {
    if (index % 2 === 0) return PATH_PREFIX.test(part) || STANDALONE_PATH.test(part) ? '***' : redactSecrets(part, secrets);
    const url = URL.parse(part);
    if (!url || url.username || url.password || sensitive(part)) return '***';
    let decoded = url.pathname + url.hash;
    try { decoded = decodeURIComponent(decoded); } catch { /* Keep the literal text. */ }
    if (sensitive(decoded)) return '***';
    // Preserve ordinary article parameters, including public article signatures.
    for (const param of url.searchParams.values()) {
      if (sensitive(param) || PATH_PREFIX.test(param) || /^\.{1,2}[\\/]/.test(param)) return '***';
    }
    return part;
  }).join('');
}

function checkSourcePrivacy(value, secrets) {
  if (redactInboxSource(value, secrets) !== value) throw privateInput();
}

function sourceFields(payload, secrets) {
  if (!payload || !['url', 'text'].includes(payload.mode)) throw new InputError('投递方式须为链接或正文');
  const podcastStyle = normalizePodcastStyle(payload.podcastStyle, { allowAuto: true });
  if (payload.mode === 'url') {
    if (typeof payload.url !== 'string') throw new InputError('请输入文章链接');
    const url = assertValidUrl(payload.url);
    if (url.length > 8192) throw new InputError('文章链接过长');
    if (/\s/.test(url)) throw new InputError('每次请投递一个完整链接');
    assertPublicArticleTarget(url);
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
  const cleanupFile = path.join(dataDir, '.inbox-cleanup.json');
  const leases = new Map();
  const expectedTaskId = item => item.attemptId ?? item.id;
  const publicItem = ({ attemptId, ...item }) => item;
  const secretsFor = extra => [...llmSecrets({}, {}, { includeDefaultBase: false }), ...sensitive, ...extra]
    .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
  const stamp = () => new Date(now()).toISOString();

  function retain(items, keepId) {
    const kept = item => item.id === keepId || item.taskId === keepId;
    const fresh = items.filter(item => kept(item) || item.status !== 'dismissed' || now() - Date.parse(item.updatedAt) < DISMISSED_MS);
    return fresh.filter((item, index) => index < LIMIT || kept(item) || item.status === 'pending' || item.status === 'claimed' ||
      (item.status === 'queued' && ['queued', 'running'].includes(readTaskSummary(item.taskId)?.taskStatus)));
  }

  function read(recovered, keepId) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    const corrupt = () => error(503, 'INBOX_DATA_CORRUPTED', '投递记录文件损坏，已暂停读写');
    if (!stat.isFile()) throw corrupt();
    const bytes = fs.readFileSync(file, 'utf8');
    let rows;
    try {
      const raw = JSON.parse(bytes);
      if (raw.version !== 1 || !Array.isArray(raw.items)) throw corrupt();
      rows = raw.items.map(({ id, mode, url, title, content, podcastStyle, status, taskId, attemptId, createdAt, updatedAt }) => {
        if (typeof id !== 'string' || !UUID.test(id) || !['pending', 'claimed', 'queued', 'dismissed'].includes(status) ||
            !['url', 'text'].includes(mode) || ![url, title, content].every(value => typeof value === 'string') ||
            (attemptId !== undefined && (typeof attemptId !== 'string' || !UUID.test(attemptId))) ||
            (taskId !== null && taskId !== (attemptId ?? id)) || (status === 'queued' && !taskId) ||
            ![createdAt, updatedAt].every(date => typeof date === 'string' && Number.isFinite(Date.parse(date)))) throw corrupt();
        return { id, mode, url, title, content, podcastStyle: normalizePodcastStyle(podcastStyle, { allowAuto: true }), status, taskId, ...(attemptId && { attemptId }), createdAt, updatedAt };
      });
    } catch { throw corrupt(); }

    const time = now();
    for (const [id, lease] of leases) if (lease.expires <= time) leases.delete(id);
    for (const item of rows) {
      if (item.status !== 'claimed') continue;
      // A checkpoint can exist if the process stopped between the two atomic writes.
      const taskId = expectedTaskId(item);
      if (readTaskSummary(taskId)) Object.assign(item, { status: 'queued', taskId });
      else if (!leases.has(item.id)) item.status = 'pending';
      if (item.status !== 'claimed') recovered?.add(item.id);
    }
    // The stored schema is independent of today's provider settings. Apply
    // current privacy rules per item before displaying, handing off or saving.
    const secrets = secretsFor([]);
    for (const item of rows) {
      item.title = redactInboxSource(item.title, secrets);
      item.content = redactInboxSource(item.content, secrets);
      if (item.url && redactInboxSource(item.url, secrets) !== item.url) {
        item.url = '';
        item.title ||= '原链接含当前敏感配置，请重新投递';
        if (item.status === 'pending' || item.status === 'claimed') item.status = 'dismissed';
      }
    }
    return retain(rows, keepId);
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
    return publicItem(item);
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
      ...publicItem(item), ...EMPTY_SUMMARY, ...(item.taskId && item.status === 'queued' ? readTaskSummary(item.taskId) : null),
    }));
    return { items };
  }

  function assertPendingCapacity(items) {
    // A live claim reserves its pending slot until it is bound or released.
    if (items.filter(item => ['pending', 'claimed'].includes(item.status)).length >= LIMIT) {
      throw error(409, 'INBOX_FULL', '收件箱已有 30 条待处理投递，请先在电脑上处理');
    }
  }

  function add(payload, extra = []) {
    const items = read();
    const tokens = [...leases.values()].map(lease => lease.token);
    const fields = sourceFields(payload, secretsFor([...llmSecrets(payload || {}, {}), ...extra, ...tokens]));
    assertPendingCapacity(items);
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
    return { ...publicItem(item), claimToken: token };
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
    const task = manager.createTask({ ...settings, mode, url, title, content, podcastStyle, sourceType: mode }, { inboxTaskId: expectedTaskId(item) });
    setStatus(items, item, 'queued', task.id);
    return task;
  }

  function bind(id, taskId, token) {
    const { items, item, recovered } = locate(id);
    assertReceipt(id, token);
    if (item.status !== 'queued' || item.taskId !== taskId) throw conflict();
    if (recovered) save(items);
    return publicItem(item);
  }

  function release(id, token) {
    const { items, item, recovered } = locate(id);
    assertReceipt(id, token);
    if (item.status === 'queued') {
      if (recovered) save(items);
      return publicItem(item);
    }
    if (item.status === 'pending') {
      if (recovered) save(items);
      return publicItem(item);
    }
    assertOwner(item, token);
    setStatus(items, item, 'pending');
    leases.delete(id);
    return publicItem(item);
  }

  function dismiss(id) {
    const { items, item } = locate(id);
    if (item.status === 'claimed') throw conflict();
    if (item.status === 'dismissed') return publicItem(item);
    return setStatus(items, item, 'dismissed', item.taskId);
  }

  // Keep only IDs and the intended transition in the journal. A crash between
  // removing a task checkpoint and replacing inbox.json can replay either step.
  function finishCleanup(op, items, manager) {
    const item = items.find(row => row.id === op.id);
    if (op.nextAttemptId && !item) throw error(503, 'INBOX_DATA_CORRUPTED', '待重试的投递记录缺失');
    manager.deleteTask(op.taskId, { allowMissing: true });
    if (op.nextAttemptId) {
      item.attemptId = op.nextAttemptId;
      setStatus(items, item, 'pending');
    } else {
      save(items.filter(row => row.id !== op.id));
    }
    leases.delete(op.id);
    fs.unlinkSync(cleanupFile);
    return op.nextAttemptId ? { ...publicItem(item), ...EMPTY_SUMMARY } : { id: op.id, deleted: true };
  }

  function cleanup(items, item, manager, nextAttemptId) {
    const op = { id: item.id, taskId: item.taskId, nextAttemptId };
    atomicWrite(cleanupFile, JSON.stringify(op), 0o600);
    return finishCleanup(op, items, manager);
  }

  function hasCleanup() {
    return Boolean(fs.lstatSync(cleanupFile, { throwIfNoEntry: false }));
  }

  function recoverCleanup(manager) {
    let op;
    try {
      if (!fs.lstatSync(cleanupFile).isFile()) throw new Error();
      op = JSON.parse(fs.readFileSync(cleanupFile, 'utf8'));
      if (!UUID.test(op.id) || !UUID.test(op.taskId) ||
          (op.nextAttemptId !== undefined && !UUID.test(op.nextAttemptId))) throw new Error();
    } catch {
      throw error(503, 'INBOX_DATA_CORRUPTED', '投递清理记录损坏，已暂停读写');
    }
    finishCleanup(op, read(undefined, op.id), manager);
  }

  function retry(id, manager) {
    const { items, item } = locate(id);
    if (item.status !== 'queued' || !item.taskId ||
        !['failed', 'cancelled'].includes(manager.getRemovableTaskStatus(item.taskId))) throw conflict();
    assertPendingCapacity(items);
    // The stable inbox ID belongs to the article. Each retry reserves a fresh
    // task and audio directory, even if a failed checkpoint had published audio.
    return cleanup(items, item, manager, randomUUID());
  }

  function remove(id, manager) {
    const { items, item } = locate(id);
    if (item.status === 'claimed' || (item.status === 'dismissed' && !item.taskId)) throw conflict();
    const status = manager.getRemovableTaskStatus(expectedTaskId(item));
    if (item.taskId && (status === 'failed' || status === 'cancelled')) return cleanup(items, item, manager);
    save(items.filter(row => row.id !== id));
    leases.delete(id);
    return { id, deleted: true };
  }

  function removeTask(id, manager) {
    const items = read(undefined, id);
    const item = items.find(row => row.taskId === id);
    if (!item) return manager.deleteTask(id);
    manager.getRemovableTaskStatus(id);
    cleanup(items, item, manager);
    return { id, deleted: true };
  }

  return { list, add, claim, enqueue, bind, release, dismiss, retry, remove, removeTask, hasCleanup, recoverCleanup };
}

module.exports = { createInboxStore };
