const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { redactCollectionText } = require('./collectionStore');
const { atomicWrite } = require('./atomicWrite');
const { extractArticle, assertValidUrl, assertSafeFetchTarget } = require('./extractor');
const { generatePodcastScript, normalizePodcastStyle, PODCAST_STYLES } = require('./scriptEngine');
const { recommendPodcastStyle } = require('./styleRecommender');
const { synthesizeDialogueScript, DEFAULT_VOICES, sentenceFileName, TTS_CHECKPOINT_FILENAME } = require('./ttsService');
const { getCredentials, llmSecrets, validateLlmSettings } = require('./llmCredentials');
const { redactProviderDetail } = require('./providerHttp');
const { getTtsCredentials, resolveVoiceMapping } = require('./ttsCredentials');
const { isMimoVoice } = require('./mimoTtsProvider');
const { getTtsProvider, DEFAULT_PROVIDER_ID, resolveSpeechRate } = require('./ttsProvider');
const { SPEECH_SPEEDS, normalizeSpeechSpeed } = require('./speechNormalize');
const { createTtsCache, speechAccountHash } = require('./ttsCache');
const { concatenateAudioFiles } = require('./audioMerger');
const { InputError, MAX_DIALOGUE_LINES, SAFE_ID, checkId, validateEditedDialogue, validateScriptRequest, filterSensitivePath, redactSecrets, ttsSecrets } = require('./validation');

const { isSafeVersion, assertPodcastVersion, publishEditedPodcast, reconcilePendingPublications, verifyOriginals } = require('./podcastPublication');

const MANUAL_IMPORT_ERRORS = new Set(['WECHAT_ANTISPAM', 'WECHAT_NO_CONTENT']);
const SOURCE_TYPES = new Set(['url', 'text', 'image']);
const STAGES = {
  extract: [1, '抓取正文'], script: [2, '剧本重构'], tts: [3, '语音合成'],
  merge: [4, '音频拼接'], done: [4, '生成完成'],
};
const now = () => new Date().toISOString();
const httpError = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });

function readDirectory(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true });
}

function realPathIfExists(file) {
  try { return fs.realpathSync.native(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function sameFileSystemResource(a, b) {
  const left = fs.lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = fs.lstatSync(b, { bigint: true, throwIfNoEntry: false });
  if (!left || !right) return false;
  if (left.ino !== 0n && left.dev === right.dev && left.ino === right.ino) return true;
  const realLeft = realPathIfExists(a);
  return Boolean(realLeft && realLeft === realPathIfExists(b));
}

function readValidPodcastFiles(dir) {
  const audio = fs.lstatSync(path.join(dir, 'full_podcast.mp3'), { throwIfNoEntry: false });
  const metaFile = path.join(dir, 'meta.json');
  if (!audio?.isFile() || !audio.size || !fs.lstatSync(metaFile, { throwIfNoEntry: false })?.isFile()) return;
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta && typeof meta === 'object' && !Array.isArray(meta) &&
        (meta.sentences === undefined || (Array.isArray(meta.sentences) &&
          meta.sentences.every(item => item && typeof item === 'object' && !Array.isArray(item))))) return meta;
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
  }
}

function hasPreparedTransaction(dir) {
  return readDirectory(dir).some(entry =>
    entry.isDirectory() && entry.name.startsWith('.tmp-publish-') &&
    fs.lstatSync(path.join(dir, entry.name, 'prepared'), { throwIfNoEntry: false }) !== undefined);
}

function publicationsCommitted(dir, current) {
  const prefix = '.tmp-publish-';
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.name.startsWith(prefix)) continue;
      const taskId = entry.name.slice(prefix.length);
      if (!entry.isDirectory() || !SAFE_ID.test(taskId)) return false;
      const marker = path.join(dir, entry.name, 'prepared');
      const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) return false;
      const info = JSON.parse(fs.readFileSync(marker, 'utf8'));
      verifyOriginals(path.join(dir, entry.name, 'originals'), info?.originals);
      if (info?.taskId !== taskId || !isSafeVersion(info.targetVersion) ||
          (info.previousVersion !== null && !isSafeVersion(info.previousVersion))) return false;
      if (!Number.isSafeInteger(info.dialogueCount) || info.dialogueCount < 1 || info.dialogueCount > MAX_DIALOGUE_LINES) return false;
      // Metadata is committed last. A later publication also supersedes this marker.
      if (!isSafeVersion(current) || (current !== info.targetVersion && current === info.previousVersion)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readPodcastMetadata(dir, resolveTaskStatus, { reconcile = true } = {}) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const baseMeta = readValidPodcastFiles(dir);
  if (!reconcile) {
    if (baseMeta && publicationsCommitted(dir, baseMeta.audioVersion ?? null)) return baseMeta;
    return;
  }
  if (!baseMeta && !hasPreparedTransaction(dir)) return;
  reconcilePendingPublications(dir, resolveTaskStatus);
  return readValidPodcastFiles(dir);
}

function assertNotRawUrl(content) {
  if (typeof content === 'string' && /^https?:\/\/\S+$/i.test(content.trim())) {
    throw new InputError('正文内容不能是一个链接，请先解析文章或直接粘贴文章正文');
  }
}

function inferSourceType(mode) {
  return mode === 'url' ? 'url' : 'text';
}

function resolveSourceType({ mode, sourceType }) {
  if (sourceType === undefined) return inferSourceType(mode);
  if (typeof sourceType === 'string') {
    const type = sourceType.trim();
    if (SOURCE_TYPES.has(type)) return type;
  }
  throw new InputError('来源类型仅支持 url、text 或 image');
}

function getInput(payload) {
  if (payload.mode === 'url') {
    if (typeof payload.url !== 'string') throw new InputError('请输入文章链接');
    const url = assertValidUrl(payload.url);
    assertSafeFetchTarget(url);
    if (!URL.canParse(url)) throw new InputError('文章链接格式不正确');
    const { username, password } = new URL(url);
    if (username || password) throw new InputError('请使用不带登录凭据的文章链接');
    return { input: { mode: 'url', url, title: '', contentLength: 0, sourceTruncated: false }, sourceContent: '' };
  }
  if (payload.mode !== 'text') throw new InputError('mode 必须是 url 或 text');
  assertNotRawUrl(payload.content);
  const { title, content, truncated } = validateScriptRequest({ title: payload.title, content: payload.content });
  return { input: { mode: 'text', title, contentLength: content.length, sourceTruncated: truncated || payload.sourceTruncated === true }, sourceContent: content };
}

function stageProgress(stage) {
  const [stageIndex, stageLabel] = STAGES[stage];
  return { stageIndex, totalStages: 4, stageLabel, message: stageLabel, currentSpeaker: null, stageStartedAt: now() };
}

function validTaskRecord(task, id) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const hasText = value => typeof value === 'string' && value.trim().length > 0;
  if (!object(task) || task.id !== id || !object(task.input) || !object(task.progress)) return false;
  if (task.targetPodcastId !== undefined &&
      (typeof task.targetPodcastId !== 'string' || !SAFE_ID.test(task.targetPodcastId) || !task.script)) return false;
  if (task.voiceMapping != null && !object(task.voiceMapping)) return false;
  if (!['queued', 'running', 'failed', 'cancelled', 'completed'].includes(task.status)) return false;
  if (typeof task.stage !== 'string' || !Object.hasOwn(STAGES, task.stage)) return false;
  if (!['text', 'url'].includes(task.input.mode)) return false;
  if (task.script != null) {
    const lines = task.script.dialogue;
    return Array.isArray(lines) && lines.length > 0 && lines.every(line => hasText(line?.text));
  }
  return hasText(task.sourceContent) || (task.input.mode === 'url' && hasText(task.input.url));
}

function isPending(task) {
  return task.status === 'queued' || task.status === 'running';
}

function containsSecrets(secrets, ...fields) {
  const activeSecrets = secrets.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean);
  if (!activeSecrets.length) return false;
  function contains(value) {
    if (typeof value === 'string') return activeSecrets.some(secret => value.includes(secret));
    if (value && typeof value === 'object') return Object.values(value).some(contains);
    return false;
  }
  return fields.some(contains);
}

function clearAudio(dir) {
  if (!fs.existsSync(dir)) return;
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('任务音频目录无效');
  for (const entry of readDirectory(dir)) {
    if (!entry.isDirectory() && (/^sentence_.*\.mp3$/.test(entry.name) || entry.name === 'full_podcast.mp3' ||
        entry.name === TTS_CHECKPOINT_FILENAME)) {
      fs.unlinkSync(path.join(dir, entry.name));
    }
  }
}

function redactScriptField(value, sensitive) {
  return typeof value === 'string' ? redactProviderDetail(value, sensitive) : undefined;
}

function finiteNumber(value) {
  return Number.isFinite(value) ? value : undefined;
}

function publicDate(value, sensitive) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    redactScriptField(value, sensitive) === value ? value : null;
}

function publicIdentifier(value, pattern, sensitive) {
  if (typeof value === 'string' && pattern.test(value) && redactScriptField(value, sensitive) === value) return value;
}

function metadataSecrets(record, baseSecrets) {
  const options = { includeDefaultBase: false };
  return [...new Set([
    ...baseSecrets, ...llmSecrets(record, {}, options), ...llmSecrets(record?.llm || {}, {}, options),
    ...ttsSecrets(record), ...ttsSecrets(record?.tts || {}),
  ].filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean))];
}

function sanitizeScript({ podcastTitle, summary, dialogue, leadSpeaker }, sensitive) {
  return {
    leadSpeaker: publicIdentifier(leadSpeaker, /^(阿泽|小晓)$/u, sensitive),
    podcastTitle: redactScriptField(podcastTitle, sensitive),
    summary: redactScriptField(summary, sensitive),
    dialogue: dialogue.map(({ speaker, text, emotion, rate, pitch }) => {
      const safeText = redactScriptField(text, sensitive);
      if (!safeText?.trim()) throw new Error('模型返回内容包含敏感路径或凭据，已拦截并中止保存');
      return { speaker, text: safeText, emotion: redactScriptField(emotion, sensitive), rate, pitch };
    }),
  };
}

function sanitizeTaskScript(task, sensitive) {
  if (!task.script) return false;
  const original = task.script.dialogue;
  const sanitized = sanitizeScript(task.script, sensitive);
  const changed = sanitized.dialogue.some(({ text, emotion }, index) =>
    text !== original[index].text || emotion !== original[index].emotion);
  task.script = sanitized;
  return changed;
}

// Only expose public dialogue fields, including when reading older metadata.
function publicSentences(id, sentences, sensitive, query = '') {
  return sentences.map(({ index, speaker, text, emotion, startTime, endTime, duration, fileName }) => {
    const basename = typeof fileName === 'string' && /^[a-zA-Z0-9_.-]+\.mp3$/.test(fileName) && !fileName.startsWith('.')
      ? fileName : null;
    return {
      index: finiteNumber(index), speaker: redactScriptField(speaker, sensitive), text: redactScriptField(text, sensitive),
      emotion: redactScriptField(emotion, sensitive), startTime: finiteNumber(startTime),
      endTime: finiteNumber(endTime), duration: finiteNumber(duration),
      ...(basename && redactScriptField(basename, sensitive) === basename && {
        fileName: basename, audioUrl: `/podcasts/${id}/${encodeURIComponent(basename)}${query}`,
      }),
    };
  });
}

function publicTtsSummary(meta, sensitive) {
  const ttsProvider = publicIdentifier(meta.ttsProvider, SAFE_ID, sensitive);
  const ttsModel = publicIdentifier(meta.ttsModel, /^[a-zA-Z0-9_.:-]{1,120}$/, sensitive);
  const speechSpeed = SPEECH_SPEEDS.includes(meta.speechSpeed) ? meta.speechSpeed : 'standard';
  const voiceMapping = Object.fromEntries(Object.keys(DEFAULT_VOICES)
    .map(role => {
      const voice = meta.voiceMapping?.[role];
      if (ttsProvider === 'mimo') return [role, isMimoVoice(voice) && redactScriptField(voice, sensitive) === voice ? voice : undefined];
      return [role, publicIdentifier(voice, /^[a-zA-Z0-9_() .:-]{1,120}$/, sensitive)];
    })
    .filter(([, voice]) => voice?.trim()));
  return {
    ...(ttsProvider && { ttsProvider }), ...(ttsModel && { ttsModel }), speechSpeed,
    ...(Object.keys(voiceMapping).length && { voiceMapping }),
  };
}

function createPodcastCatalog({ podcastsDir, collectionStore, adminToken, extraSecrets = [] }) {
  const storedSecrets = [
    ...llmSecrets({}, {}, { includeDefaultBase: false }),
    adminToken,
    filterSensitivePath(podcastsDir),
    ...extraSecrets,
  ].filter(Boolean);

  function podcastDTO(id, meta) {
    const metaSensitive = metadataSecrets(meta, storedSecrets);
    const { podcastTitle, summary = '' } = meta;
    const audioVersion = isSafeVersion(meta.audioVersion) && redactScriptField(meta.audioVersion, metaSensitive) === meta.audioVersion
      ? meta.audioVersion : undefined;
    const query = audioVersion ? '?v=' + audioVersion : '';
    const podcastStyle = PODCAST_STYLES.includes(meta.podcastStyle) ? meta.podcastStyle : 'dialogue';
    const sourceType = SOURCE_TYPES.has(meta.sourceType) ? meta.sourceType : null;
    return {
      collectionId: collectionStore?.getPodcastCollectionId(id) ?? null,
      highlightCount: collectionStore?.getPodcastHighlightCount(id) ?? 0,
      id, podcastTitle: redactScriptField(podcastTitle, metaSensitive), summary: redactScriptField(summary, metaSensitive),
      podcastStyle, sourceType, sourceTruncated: Boolean(meta.sourceTruncated),
      leadSpeaker: publicIdentifier(meta.leadSpeaker, /^(阿泽|小晓)$/u, metaSensitive),
      createAt: publicDate(meta.createAt, metaSensitive), totalDuration: finiteNumber(meta.totalDuration),
      sentenceGap: finiteNumber(meta.sentenceGap), measurement: publicIdentifier(meta.measurement, /^[a-zA-Z0-9_-]{1,60}$/, metaSensitive),
      ...publicTtsSummary(meta, metaSensitive),
      ...(audioVersion && { audioVersion, updatedAt: publicDate(meta.updatedAt, metaSensitive) }),
      fullAudioUrl: `/podcasts/${id}/full_podcast.mp3${query}`, sentences: publicSentences(id, meta.sentences || [], metaSensitive, query),
    };
  }

  function getPodcast(id) {
    checkId(id);
    const dir = path.join(podcastsDir, id);
    const missing = () => httpError(404, '播客不存在或尚未生成完成');
    try {
      const meta = readPodcastMetadata(dir, undefined, { reconcile: false });
      if (!meta) throw missing();
      return podcastDTO(path.basename(fs.realpathSync.native(dir)), meta);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError || error instanceof TypeError) throw missing();
      throw error;
    }
  }

  function listPodcasts() {
    const items = [];
    for (const entry of readDirectory(podcastsDir)) {
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
      try {
        const { id, collectionId, highlightCount, podcastTitle, summary, podcastStyle, sourceType, createAt, totalDuration, sentences, fullAudioUrl,
          ttsProvider, ttsModel, voiceMapping, speechSpeed } = getPodcast(entry.name);
        items.push({ id, collectionId, highlightCount, podcastTitle, summary, podcastStyle, sourceType, createAt, totalDuration, sentenceCount: sentences.length, fullAudioUrl,
          ...(ttsProvider && { ttsProvider }), ...(ttsModel && { ttsModel }), ...(voiceMapping && { voiceMapping }), speechSpeed });
      } catch (error) {
        if (error.statusCode === 404 || (error.statusCode === 503 && error.code === 'PODCAST_RECOVERY_FAILED')) continue;
        throw error;
      }
    }
    return { items: items.sort((a, b) => (Date.parse(b.createAt) || 0) - (Date.parse(a.createAt) || 0)) };
  }

  return { listPodcasts, getPodcast, podcastDTO };
}

function storedTask(tasksDir, id, optional = false) {
  checkId(id);
  const file = path.join(tasksDir, id + '.json');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    if (optional) return;
    throw httpError(404, '任务不存在');
  }
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const task = JSON.parse(raw);
    if (validTaskRecord(task, id)) return task;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!optional) throw new Error('任务记录无效');
}

// Inbox polling must never run checkpoint or publication recovery.
function readInboxTaskSummary(tasksDir, id, sensitive, queuePosition = null) {
  const task = storedTask(tasksDir, id, true);
  if (!task) return null;
  const secrets = metadataSecrets(task, sensitive);
  const text = value => typeof value === 'string' ? redactCollectionText(value, secrets) : null;
  return {
    taskStatus: task.status, stage: task.stage, stageLabel: text(task.progress.stageLabel),
    queuePosition: task.status === 'queued' ? queuePosition : null,
    podcastId: publicIdentifier(task.podcastId, SAFE_ID, secrets) ?? null,
    podcastTitle: text(task.script?.podcastTitle), errorMessage: text(task.error?.message),
  };
}

function createTaskManager({
  tasksDir, podcastsDir, cacheDir, extractor = extractArticle, scriptGenerator = generatePodcastScript,
  llmRequest, lookup, ttsSynthesizer = synthesizeDialogueScript, audioMerger = concatenateAudioFiles,
  collectionStore, adminToken, ttsProvider, getTtsProviderById = getTtsProvider, queueCapacity = 20,
}) {
  if (!Number.isInteger(queueCapacity) || queueCapacity < 1 || queueCapacity > 20) {
    throw new RangeError('任务队列容量须为 1 到 20 的整数');
  }
  const cache = createTtsCache(cacheDir);
  const storedSecrets = [
    ...llmSecrets({}, {}, { includeDefaultBase: false }),
    adminToken,
    ...[podcastsDir, cacheDir, tasksDir].map(filterSensitivePath),
  ].filter(Boolean);
  const catalog = createPodcastCatalog({
    podcastsDir, collectionStore, adminToken, extraSecrets: [cacheDir, tasksDir].map(filterSensitivePath),
  });
  let active = null;
  let draining;
  const queue = [];
  // Index checkpoint times only. Polling the list need not read every archived script.
  const checkpointTimes = new Map();
  let closing;

  function resolveSpeech(payload, creds, task) {
    const tts = payload.tts ?? {};
    if (typeof tts !== 'object' || Array.isArray(tts)) throw new InputError('语音配置格式无效');
    const previousSpeed = task && normalizeSpeechSpeed(task.speechSpeed, 'standard');
    const speechSpeed = normalizeSpeechSpeed(tts.speechSpeed, previousSpeed ?? 'relaxed');
    const previousId = task && (task.ttsProvider || DEFAULT_PROVIDER_ID);
    const id = tts.provider ?? previousId ?? (process.env.TTS_PROVIDER?.trim() || ttsProvider?.id || DEFAULT_PROVIDER_ID);
    let provider;
    try { provider = id === ttsProvider?.id ? ttsProvider : getTtsProviderById(id); }
    catch { throw new InputError('未注册的 TTS Provider'); }
    if (!provider) throw new InputError('未注册的 TTS Provider');
    const sameProvider = id === previousId;
    const adapterOptions = getTtsCredentials(provider, tts, sameProvider && task.ttsModel);
    const defaults = provider.defaultVoices || DEFAULT_VOICES;
    const previousMapping = sameProvider ? task.voiceMapping : undefined;
    let inherited = previousMapping;
    if (inherited && provider.defaultVoicesForModel && adapterOptions.model !== task.ttsModel) {
      const oldDefaults = provider.defaultVoicesForModel(task.ttsModel);
      inherited = Object.fromEntries(Object.entries(inherited).filter(([role, voice]) => voice !== oldDefaults[role]));
    }
    const voiceMapping = resolveVoiceMapping(provider, adapterOptions.model, tts.voiceMapping ?? payload.voiceMapping ?? inherited, adapterOptions);
    const scopeHash = provider.getScopeHash?.(Object.values(voiceMapping), adapterOptions);
    const accountHash = (provider.requiresAuth || provider.getScopeHash) ? speechAccountHash(adapterOptions) : undefined;
    const settings = { ttsProvider: provider.id, ttsModel: adapterOptions.model, voiceMapping, speechSpeed };
    const llmSensitive = llmSecrets(payload, creds, { includeDefaultBase: false });
    const secrets = [...llmSensitive, adminToken,
      ...ttsSecrets(tts), adapterOptions.apiKey, adapterOptions.accessKey, adapterOptions.appId, adapterOptions.endpoint]
      .filter(value => typeof value === 'string' && value.trim()).map(value => value.trim());
    if (containsSecrets(secrets, settings, payload.title, payload.content, payload.url, task?.sourceContent, task?.input, task?.script, task?.targetPodcastId, task?.baseVersion)) {
      throw new InputError('输入内容包含敏感凭据，已拦截并中止保存');
    }
    const changed = task && (!sameProvider || previousSpeed !== speechSpeed ||
      task.ttsAccountHash !== accountHash || task.ttsScopeHash !== scopeHash || (task.ttsModel || provider.model) !== settings.ttsModel ||
      Object.keys(voiceMapping).some(name => (previousMapping?.[name] || defaults[name]) !== voiceMapping[name]));
    return { provider, adapterOptions, secrets, settings, changed, scopeHash, accountHash, rate: resolveSpeechRate(provider.id, speechSpeed) };
  }

  function save(task, publishedPodcast) {
    task.updatedAt = now();
    const sensitive = metadataSecrets(task, storedSecrets);
    const dto = toDTO(task, { sensitive, publishedPodcast });
    const { mode, url } = task.input;
    const input = { ...dto.input, mode };
    // Restarting the extractor requires the original article URL, including any article signature.
    if (mode === 'url' && typeof url === 'string' && /^https?:\/\//i.test(url) && !containsSecrets(sensitive, url)) input.url = url;
    const record = { ...dto, input, ...(task.publicFetchOnly && { publicFetchOnly: true }),
      ...(task.autoStyleResolved && { autoStyleResolved: true }),
      ...(task.targetPodcastId && { mode: 'resynthesize', baseVersion: task.baseVersion }),
      ttsScopeHash: task.ttsScopeHash, ttsAccountHash: task.ttsAccountHash, sourceContent: task.sourceContent,
      script: task.script, ...(task.clearPending && { clearPending: true }) };
    atomicWrite(path.join(tasksDir, task.id + '.json'), JSON.stringify(record));
    checkpointTimes.set(task.id, Date.parse(task.updatedAt));
  }

  function resolvePublicationTask(taskId, podcastId) {
    const task = storedTask(tasksDir, taskId, true);
    if (task?.targetPodcastId === podcastId) return task;
  }

  function readTask(id, { startup = false, optional = false } = {}) {
    const task = storedTask(tasksDir, id, optional);
    if (!task) return;
    const legacyStyle = task.script ? 'dialogue' : 'deep_dive';
    task.podcastStyle = normalizePodcastStyle(task.podcastStyle === undefined ? legacyStyle : task.podcastStyle, { allowAuto: !task.script });
    if (!SOURCE_TYPES.has(task.sourceType)) task.sourceType = task.targetPodcastId ? null : inferSourceType(task.input.mode);
    if (isPending(task) && !scheduledTasks().some(item => item.id === id)) {
      task.status = 'failed';
      task.error = {
        stage: task.stage, retryable: true, failedSegmentIndex: null,
        message: startup ? '服务已重启，上次生成被中断，可点击「从断点继续生成」恢复'
          : '上次生成已中断，可点击「从断点继续生成」恢复',
      };
      try {
        // Keep the invalidation flag with the sanitized checkpoint across restarts.
        if (sanitizeTaskScript(task, metadataSecrets(task, storedSecrets))) task.clearPending = true;
        save(task);
      } catch {
        // The checkpoint stays readable on a read-only volume. A later read or resume retries the write.
      }
    }
    return task;
  }

  for (const entry of readDirectory(podcastsDir)) {
    if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
    try {
      reconcilePodcast(entry.name);
    } catch {
      console.warn('启动恢复时跳过了一期无法恢复的播客');
    }
  }
  for (const entry of readDirectory(tasksDir)) {
    const id = path.basename(entry.name, '.json');
    if (!entry.isFile() || !entry.name.endsWith('.json') || !SAFE_ID.test(id)) continue;
    try {
      const task = readTask(id, { startup: true });
      checkpointTimes.set(id, Date.parse(task.updatedAt || task.createdAt) || 0);
    } catch {
      console.warn('启动恢复时跳过了一条无法读取的任务记录');
    }
  }

  function reconcilePodcast(id) {
    checkId(id);
    const dir = path.join(podcastsDir, id);
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    if (!readValidPodcastFiles(dir) && !hasPreparedTransaction(dir)) return;
    reconcilePendingPublications(dir, resolvePublicationTask);
  }

  function getPodcast(id, { reconcile = true } = {}) {
    if (!reconcile) return catalog.getPodcast(id);
    checkId(id);
    const dir = path.join(podcastsDir, id);
    const missing = () => httpError(404, '播客不存在或尚未生成完成');
    try {
      const meta = readPodcastMetadata(dir, resolvePublicationTask, { reconcile });
      if (!meta) throw missing();
      return catalog.podcastDTO(path.basename(fs.realpathSync.native(dir)), meta);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError || error instanceof TypeError) throw missing();
      throw error;
    }
  }

  function listPodcasts({ reconcile = true } = {}) {
    if (!reconcile) return catalog.listPodcasts();
    const items = [];
    for (const entry of readDirectory(podcastsDir)) {
      if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
      try {
        const { id, collectionId, highlightCount, podcastTitle, summary, podcastStyle, sourceType, createAt, totalDuration, sentences, fullAudioUrl,
          ttsProvider, ttsModel, voiceMapping, speechSpeed } = getPodcast(entry.name, { reconcile });
        items.push({ id, collectionId, highlightCount, podcastTitle, summary, podcastStyle, sourceType, createAt, totalDuration, sentenceCount: sentences.length, fullAudioUrl,
          ...(ttsProvider && { ttsProvider }), ...(ttsModel && { ttsModel }), ...(voiceMapping && { voiceMapping }), speechSpeed });
      } catch (error) {
        if (error.statusCode === 404 || (error.statusCode === 503 && error.code === 'PODCAST_RECOVERY_FAILED')) continue;
        throw error;
      }
    }
    return { items: items.sort((a, b) => (Date.parse(b.createAt) || 0) - (Date.parse(a.createAt) || 0)) };
  }

  function podcastDTO(id, meta) {
    return catalog.podcastDTO(id, meta);
  }

  function realDirectory(dir) {
    return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && realPathIfExists(dir);
  }

  function canRemoveDirectory(realDir) {
    return realDir && ![tasksDir, cacheDir].some(storage => {
      const location = realPathIfExists(storage);
      return location && (location === realDir || location.startsWith(realDir + path.sep) || realDir.startsWith(location + path.sep));
    });
  }

  function taskForRemoval(id, allowMissing) {
    checkId(id);
    const busy = () => httpError(409, '任务仍在队列中或正在收尾，请稍后再试', 'TASK_ALREADY_RUNNING');
    if (scheduledTasks().some(task => task.id === id)) throw busy();
    if (allowMissing && !fs.lstatSync(path.join(tasksDir, id + '.json'), { throwIfNoEntry: false })) return;
    const task = storedTask(tasksDir, id);
    if (isPending(task)) throw busy();
    return task;
  }

  function deleteTask(id, { allowMissing = false } = {}) {
    const task = taskForRemoval(id, allowMissing);
    if (task) {
      // An ordinary task publishes into its own work directory. Its checkpoint
      // can still say failed if saving the final task status was interrupted.
      if (task.targetPodcastId && fs.existsSync(path.join(podcastsDir, task.targetPodcastId, '.tmp-publish-' + id))) {
        reconcilePodcast(task.targetPodcastId);
      }
      const dir = workingDirectory(task);
      if ((task.targetPodcastId || task.status !== 'completed') && canRemoveDirectory(realDirectory(dir)) &&
          !fs.lstatSync(path.join(dir, 'meta.json'), { throwIfNoEntry: false }) &&
          !hasPreparedTransaction(dir)) {
        fs.rmSync(dir, { recursive: true });
      }
      fs.unlinkSync(path.join(tasksDir, id + '.json'));
    }
    checkpointTimes.delete(id);
    return { id, deleted: true };
  }

  function deletePodcast(id) {
    checkId(id);
    const dir = path.join(podcastsDir, id);
    const taskFile = path.join(tasksDir, id + '.json');
    for (const { id: taskId, podcastId, targetPodcastId } of scheduledTasks()) {
      if (taskId === id || podcastId === id || targetPodcastId === id ||
          (targetPodcastId && sameFileSystemResource(dir, path.join(podcastsDir, targetPodcastId))) ||
          sameFileSystemResource(dir, path.join(podcastsDir, taskId)) ||
          sameFileSystemResource(taskFile, path.join(tasksDir, taskId + '.json')) ||
          (typeof podcastId === 'string' && SAFE_ID.test(podcastId) &&
            sameFileSystemResource(dir, path.join(podcastsDir, podcastId)))) {
        throw httpError(409, '当前播客正在生成中，请先取消后再删除');
      }
    }
    collectionStore?.assertWritable?.();
    const realDir = realDirectory(dir);
    const directory = canRemoveDirectory(realDir);
    const hasBaseFiles = directory && Boolean(readValidPodcastFiles(dir));
    const hasPendingPrepared = directory && hasPreparedTransaction(dir);
    const hasValidPodcast = directory && (hasBaseFiles || hasPendingPrepared) &&
      Boolean(readPodcastMetadata(dir, resolvePublicationTask));
    let hasValidTask = false;
    if (fs.lstatSync(taskFile, { throwIfNoEntry: false })?.isFile()) {
      try {
        const parsed = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
        hasValidTask = typeof parsed?.id === 'string' && SAFE_ID.test(parsed.id) && validTaskRecord(parsed, parsed.id) &&
          sameFileSystemResource(path.join(tasksDir, parsed.id + '.json'), taskFile);
      } catch (error) {
        if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
      }
    }
    const collectionPodcastId = realDir ? path.basename(realDir) : id;
    const hasCollectionData = Boolean(collectionStore?.hasPodcastData?.(collectionPodcastId));
    if (!hasValidPodcast && !hasValidTask && !hasCollectionData) throw httpError(404, '播客不存在');
    if (directory && (hasValidPodcast || hasValidTask)) fs.rmSync(dir, { recursive: true });
    if (hasValidTask) {
      fs.unlinkSync(taskFile);
      checkpointTimes.delete(id);
    }
    collectionStore?.removePodcast(collectionPodcastId);
    return { id, deleted: true };
  }

  function toDTO(task, { sensitive = metadataSecrets(task, storedSecrets), publishedPodcast, summary = false } = {}) {
    const { id, status, stage, input, progress, script, error } = task;
    const podcastId = publicIdentifier(task.podcastId, SAFE_ID, sensitive) ?? null;
    return {
      ...(task.targetPodcastId && { targetPodcastId: publicIdentifier(task.targetPodcastId, SAFE_ID, sensitive) }),
      id, status, stage, podcastStyle: task.podcastStyle, sourceType: task.sourceType,
      ...publicTtsSummary(task, sensitive),
      input: {
        mode: redactScriptField(input.mode, sensitive), url: redactScriptField(input.url, sensitive),
        title: redactScriptField(input.title, sensitive), contentLength: finiteNumber(input.contentLength),
        sourceTruncated: Boolean(input.sourceTruncated),
      },
      progress: {
        stageIndex: finiteNumber(progress.stageIndex), totalStages: finiteNumber(progress.totalStages),
        completedSegments: finiteNumber(progress.completedSegments), totalSegments: finiteNumber(progress.totalSegments),
        cachedSegments: finiteNumber(progress.cachedSegments), stageLabel: redactScriptField(progress.stageLabel, sensitive),
        message: redactScriptField(progress.message, sensitive), currentSpeaker: redactScriptField(progress.currentSpeaker, sensitive) ?? null,
        stageStartedAt: publicDate(progress.stageStartedAt, sensitive),
      },
      hasScript: Boolean(script),
      podcastTitle: redactScriptField(script?.podcastTitle, sensitive) || '',
      summary: redactScriptField(script?.summary, sensitive) || '', podcastId,
      podcast: !summary && status === 'completed' && podcastId ? (publishedPodcast ?? getPodcast(podcastId)) : null,
      error: error && typeof error === 'object' && !Array.isArray(error) ? {
        stage: typeof error.stage === 'string' && Object.hasOwn(STAGES, error.stage) ? error.stage : undefined,
        ...(MANUAL_IMPORT_ERRORS.has(error.code) && { code: error.code }),
        message: redactScriptField(error.message, sensitive), retryable: Boolean(error.retryable),
        failedSegmentIndex: Number.isInteger(error.failedSegmentIndex) ? error.failedSegmentIndex : null,
      } : null,
      createdAt: publicDate(task.createdAt, sensitive), updatedAt: publicDate(task.updatedAt, sensitive),
    };
  }

  function scheduledTasks() {
    const waiting = queue.map(entry => entry.task);
    return active ? [active.task, ...waiting] : waiting;
  }

  function assertCapacity() {
    if ((active ? 1 : 0) + queue.length >= queueCapacity) {
      throw httpError(409, '任务队列已满，请等一篇完成后再添加', 'QUEUE_FULL');
    }
  }

  function assertNoScheduledEdit(id) {
    const dir = path.join(podcastsDir, id);
    for (const task of scheduledTasks()) {
      if (task.targetPodcastId && isPending(task) &&
          (task.targetPodcastId === id || sameFileSystemResource(dir, path.join(podcastsDir, task.targetPodcastId)))) {
        throw httpError(409, '这期播客已有微调任务，请等待完成或先取消任务', 'TASK_ALREADY_RUNNING');
      }
    }
  }

  function taskDTO(task, { summary = false } = {}) {
    const index = task.status === 'queued' ? queue.findIndex(entry => entry.task.id === task.id) : -1;
    return { ...toDTO(task, { summary }), queuePosition: index < 0 ? null : index + 1 };
  }

  function listTasks({ limit = 20 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new InputError('limit 必须为正整数');
    const live = scheduledTasks().filter(isPending);
    const items = live.slice(0, limit).map(task => taskDTO(task, { summary: true }));
    if (items.length < limit) {
      const liveIds = new Set(live.map(task => task.id));
      const recent = [...checkpointTimes].sort((a, b) => b[1] - a[1]);
      for (const [id] of recent) {
        if (liveIds.has(id)) continue;
        const task = readTask(id, { optional: true });
        if (task) items.push(taskDTO(task, { summary: true }));
        if (items.length === limit) break;
      }
    }
    return { items };
  }

  function assertAcceptingTasks() {
    if (closing) throw httpError(503, '服务正在关闭，暂不接收新任务', 'SERVER_SHUTTING_DOWN');
  }

  function workingDirectory(task) {
    return path.join(podcastsDir, task.targetPodcastId ? '.resynth-' + task.id : task.id);
  }

  function targetMetadata(id) {
    checkId(id);
    const meta = readPodcastMetadata(path.join(podcastsDir, id), resolvePublicationTask);
    if (!meta) throw httpError(404, '播客不存在或尚未生成完成');
    return meta;
  }

  function archiveLookup(id, meta, speech) {
    const settings = speech.settings;
    if (meta.ttsProvider !== settings.ttsProvider || meta.ttsModel !== settings.ttsModel ||
        meta.speechSpeed !== settings.speechSpeed ||
        Object.keys(settings.voiceMapping).some(role => meta.voiceMapping?.[role] !== settings.voiceMapping[role])) return;
    const keys = meta.cacheKeys;
    let original;
    const needsAccount = speech.provider.requiresAuth || speech.provider.getScopeHash;
    if (keys === undefined || needsAccount) {
      // A later edit may have been published by a different account than the initial task.
      try { original = storedTask(tasksDir, meta.audioVersion == null ? id : meta.publicationTaskId); } catch { /* Imported archive. */ }
      if (needsAccount && (!speech.accountHash || original?.ttsAccountHash !== speech.accountHash ||
          original.status !== 'completed' || original.podcastId !== id ||
          (original.podcast?.audioVersion ?? null) !== (meta.audioVersion ?? null))) return;
      if (keys === undefined && (speech.provider.getScopeHash || speech.provider.toneVersion) &&
          (!speech.scopeHash || original?.ttsScopeHash !== speech.scopeHash)) return;
    }
    const identity = line => JSON.stringify([line.speaker, line.text, line.emotion || '']);
    const byLine = new Map();
    for (const [index, sentence] of (meta.sentences || []).entries()) {
      if (sentence.fileName !== sentenceFileName(index)) continue;
      const oldLine = original?.script?.dialogue?.[index];
      if (oldLine && (identity(oldLine) !== identity(sentence) || oldLine.rate || oldLine.pitch)) continue;
      byLine.set(identity(sentence), { index, file: path.join(podcastsDir, id, sentence.fileName) });
    }
    return (line, key) => {
      const match = byLine.get(identity(line));
      if (match && (keys === undefined || keys?.[match.index] === key)) return match.file;
    };
  }

  async function runPipeline(task, creds, speech, signal) {
    const workDir = workingDirectory(task);
    const podcastId = task.targetPodcastId || task.id;
    const scriptSecrets = [...speech.secrets, creds.baseURL, ...[workDir, cacheDir, tasksDir].map(filterSensitivePath)].filter(Boolean);
    function enter(stage, publishedPodcast) {
      signal.throwIfAborted();
      task.stage = stage;
      Object.assign(task.progress, stageProgress(stage));
      save(task, publishedPodcast);
    }
    try {
      signal.throwIfAborted();
      task.status = 'running';
      task.progress.message = STAGES[task.stage][1];
      const previous = task.targetPodcastId && targetMetadata(podcastId);
      if (previous) assertPodcastVersion(previous.audioVersion, task.baseVersion);
      if (task.clearPending) {
        clearAudio(workDir);
        delete task.clearPending;
      }
      if (!task.sourceContent && !task.script) {
        enter('extract');
        const article = await extractor({ url: task.input.url }, { signal, publicOnly: task.publicFetchOnly === true });
        signal.throwIfAborted();
        if (containsSecrets(speech.secrets, article.title, article.content)) {
          throw new Error('抓取内容包含敏感凭据，已拦截并中止保存');
        }
        const source = validateScriptRequest(article);
        task.sourceContent = source.content;
        Object.assign(task.input, {
          title: source.title, contentLength: source.content.length, sourceTruncated: Boolean(article.truncated || source.truncated),
        });
      }
      if (!task.script) {
        enter('script');
        const article = { title: task.input.title, content: task.sourceContent, ...creds };
        if (task.podcastStyle === 'auto') {
          let style = 'deep_dive';
          try {
            const recommendation = await recommendPodcastStyle(article, { signal, llmRequest, lookup });
            style = recommendation.style;
          } catch {
            // Recommendation is optional. The script still uses the full article.
          }
          signal.throwIfAborted();
          task.podcastStyle = style;
          task.autoStyleResolved = true;
          save(task);
        }
        const script = await scriptGenerator({
          ...article, podcastStyle: task.podcastStyle, signal, llmRequest, lookup,
        });
        signal.throwIfAborted();
        if (containsSecrets(speech.secrets, script)) throw new Error('模型返回内容包含敏感凭据，已拦截并中止保存');
        task.script = sanitizeScript(script, scriptSecrets);
      }

      Object.assign(task.progress, { completedSegments: 0, totalSegments: task.script.dialogue.length, cachedSegments: 0 });
      enter('tts');
      fs.mkdirSync(workDir, { recursive: true });
      if (!fs.lstatSync(workDir).isDirectory()) throw new Error('任务音频目录无效');
      const result = await ttsSynthesizer(task.script.dialogue, workDir, task.voiceMapping, {
        archivedSegment: previous && archiveLookup(podcastId, previous, speech),
        provider: speech.provider, ttsModel: task.ttsModel, adapterOptions: speech.adapterOptions, rate: speech.rate, cache, signal,
        onProgress({ index, completedSegments, totalSegments, cachedSegments, speaker, retrying, attempt, maxAttempts, delayMs, rateLimited }) {
          signal.throwIfAborted();
          const action = completedSegments > index ? '已完成' : '正在合成';
          const segment = `第 ${index + 1}/${totalSegments} 句`;
          let message = `${action}${segment}（${speaker}）`;
          if (retrying) {
            const retry = `第 ${attempt}/${maxAttempts} 次`;
            message = rateLimited
              ? `${segment}触发频率限制，约 ${Math.max(1, Math.round(delayMs / 1000))} 秒后自动重试（${retry}）…`
              : `${segment}合成波动，正在${retry}重试…`;
          }
          Object.assign(task.progress, {
            completedSegments, totalSegments, cachedSegments, currentSpeaker: speaker,
            message,
          });
          save(task);
        },
      });

      enter('merge');
      const tempAudio = path.join(workDir, `.tmp-${randomUUID()}.mp3`);
      try {
        await audioMerger(result.dialogue.map(sentence => sentence.filePath), tempAudio, result.mergeOptions);
        signal.throwIfAborted();
        const audioStat = fs.lstatSync(tempAudio);
        if (!audioStat.isFile() || !audioStat.size) throw new Error('拼接音频文件无效');
        fs.renameSync(tempAudio, path.join(workDir, 'full_podcast.mp3'));
      } finally {
        fs.rmSync(tempAudio, { force: true });
      }
      const meta = {
        ...speech.settings, id: podcastId, podcastTitle: task.script.podcastTitle, summary: task.script.summary,
        leadSpeaker: task.script.leadSpeaker,
        podcastStyle: task.podcastStyle, sourceType: task.sourceType, sourceTruncated: task.input.sourceTruncated,
        createAt: previous ? publicDate(previous.createAt, metadataSecrets(previous, scriptSecrets)) : now(),
        ...(previous && { updatedAt: now(), publicationTaskId: task.id, audioVersion: randomUUID().replaceAll('-', '') }),
        cacheKeys: result.cacheKeys,
        totalDuration: result.totalDuration,
        measurement: result.measurement, sentenceGap: result.sentenceGap,
        fullAudioUrl: `/podcasts/${podcastId}/full_podcast.mp3`, sentences: publicSentences(podcastId, result.dialogue, scriptSecrets),
      };
      const finish = () => {
        task.status = 'completed';
        task.podcastId = podcastId;
        enter('done', podcastDTO(podcastId, meta));
      };
      if (previous) {
        publishEditedPodcast(path.join(podcastsDir, podcastId), workDir, task.baseVersion, meta, task.id, finish, resolvePublicationTask);
        try { fs.rmSync(workDir, { recursive: true }); }
        catch { console.warn('无法清理微调剧本暂存目录'); }
      } else {
        atomicWrite(path.join(workDir, 'meta.json'), JSON.stringify(meta));
        fs.rmSync(path.join(workDir, TTS_CHECKPOINT_FILENAME), { force: true });
        finish();
      }
    } catch (error) {
      // Cancel and shutdown already checkpointed this run. A queued resume may own its ID now.
      if (signal.aborted) return;
      if (task.targetPodcastId && task.stage === 'done') {
        task.stage = 'merge';
        task.podcastId = null;
        Object.assign(task.progress, stageProgress('merge'));
      }
      if (error.name === 'AbortError') {
        task.status = 'cancelled';
        task.error = null;
      } else {
        task.status = 'failed';
        task.error = {
          ...(task.stage === 'extract' && MANUAL_IMPORT_ERRORS.has(error.code) && { code: error.code }),
          stage: task.stage, message: redactProviderDetail(error.path ? '本地文件读写失败' : error.message, scriptSecrets),
          retryable: error.retryable !== false && error.code !== 'PODCAST_VERSION_CONFLICT', failedSegmentIndex: error.segmentIndex ?? null,
        };
      }
      save(task);
    }
  }

  function claimSlot(entry) {
    return { task: entry.task, controller: new AbortController() };
  }

  async function drainQueue(entry) {
    while (entry) {
      try {
        await runPipeline(entry.task, entry.creds, entry.speech, active.controller.signal);
      } catch {
        console.error('任务状态写入失败，请检查数据目录');
      }
      entry = queue.shift();
      active = entry ? claimSlot(entry) : null;
    }
  }

  function schedule(task, creds, speech) {
    task.status = active ? 'queued' : 'running';
    task.error = null;
    task.progress.message = active ? '排队中，等待前面的任务完成' : STAGES[task.stage][1];
    save(task);
    const entry = { task, creds, speech };
    if (active) queue.push(entry);
    else {
      active = claimSlot(entry);
      draining = Promise.resolve().then(() => drainQueue(entry));
    }
    return taskDTO(task);
  }

  function createTask(payload = {}, { inboxTaskId } = {}) {
    if (inboxTaskId !== undefined) {
      checkId(inboxTaskId);
      if (fs.lstatSync(path.join(tasksDir, inboxTaskId + '.json'), { throwIfNoEntry: false })) {
        throw httpError(409, '投递记录已有任务', 'INBOX_ALREADY_QUEUED');
      }
    }
    assertAcceptingTasks();
    const podcastStyle = normalizePodcastStyle(payload.podcastStyle, { allowAuto: true });
    const sourceType = resolveSourceType(payload);
    assertCapacity();
    const creds = getCredentials(payload);
    if (!creds.apiKey) throw new InputError('缺少 API Key，请先配置后再生成');
    validateLlmSettings(payload, creds);
    const speech = resolveSpeech(payload, creds);
    const source = getInput(payload);
    const task = {
      id: inboxTaskId ?? randomUUID(), stage: 'extract', podcastStyle, sourceType, ...source, ...speech.settings,
      ...(inboxTaskId && source.input.mode === 'url' && { publicFetchOnly: true }),
      ttsAccountHash: speech.accountHash, ttsScopeHash: speech.scopeHash, script: null,
      progress: { ...stageProgress('extract'), completedSegments: 0, totalSegments: 0, cachedSegments: 0 },
      createdAt: now(), podcastId: null,
    };
    return schedule(task, creds, speech);
  }

  function resynthesizePodcast(podcastId, payload = {}) {
    assertAcceptingTasks();
    checkId(podcastId);
    if (payload?.baseVersion === undefined) {
      throw new InputError('缺少播客版本号，请刷新最新剧本后再微调');
    }
    if (payload.baseVersion !== null && !isSafeVersion(payload.baseVersion)) throw new InputError('无效的播客版本号');
    const dialogue = validateEditedDialogue(payload.dialogue);
    const previous = targetMetadata(podcastId);
    const source = podcastDTO(podcastId, previous);
    assertPodcastVersion(source.audioVersion, payload.baseVersion);
    assertNoScheduledEdit(podcastId);
    assertCapacity();
    const creds = {};
    const speech = resolveSpeech(payload, creds, previous);
    const sensitive = metadataSecrets(previous, [...storedSecrets, ...speech.secrets]);
    if (!publicIdentifier(podcastId, SAFE_ID, sensitive) || containsSecrets(sensitive, dialogue, speech.settings, source.audioVersion) ||
        dialogue.some(({ text, emotion }) => [text, emotion].some(value => value && redactSecrets(value) !== value))) {
      throw new InputError('输入内容包含敏感凭据，已拦截并中止保存');
    }
    const script = sanitizeScript({ ...source, dialogue }, sensitive);
    const task = {
      id: randomUUID(), stage: 'tts', targetPodcastId: podcastId, baseVersion: source.audioVersion ?? null,
      script, podcastStyle: source.podcastStyle, sourceType: source.sourceType, ...speech.settings,
      ttsAccountHash: speech.accountHash, ttsScopeHash: speech.scopeHash,
      input: { mode: 'text', title: script.podcastTitle, contentLength: dialogue.reduce((sum, line) => sum + line.text.length, 0),
        sourceTruncated: source.sourceTruncated },
      progress: { ...stageProgress('tts'), totalSegments: dialogue.length, completedSegments: 0, cachedSegments: 0 },
      createdAt: now(), podcastId: null,
    };
    return schedule(task, creds, speech);
  }

  function cancelTask(id) {
    const task = readTask(id);
    if (!isPending(task)) throw httpError(409, '任务已结束');
    const index = queue.findIndex(entry => entry.task.id === id);
    task.status = 'cancelled';
    task.error = null;
    task.progress.message = '任务已取消';
    save(task);
    if (index >= 0) queue.splice(index, 1);
    else {
      active.task.status = 'cancelled';
      active.controller.abort();
    }
    return taskDTO(task);
  }

  function resumeTask(id, payload = {}) {
    assertAcceptingTasks();
    const requestedStyle = payload.podcastStyle === undefined ? undefined : normalizePodcastStyle(payload.podcastStyle, { allowAuto: true });
    const task = readTask(id);
    if (!['failed', 'cancelled'].includes(task.status)) throw httpError(409, '当前任务状态无法续跑');
    const reuseAutoStyle = requestedStyle === 'auto' && (task.autoStyleResolved || task.targetPodcastId);
    const podcastStyle = reuseAutoStyle ? task.podcastStyle : requestedStyle ?? task.podcastStyle;
    const styleChanged = podcastStyle !== task.podcastStyle;
    if (task.targetPodcastId) {
      const previous = getPodcast(task.targetPodcastId);
      assertPodcastVersion(previous.audioVersion, task.baseVersion);
      assertNoScheduledEdit(task.targetPodcastId);
      if (styleChanged) throw new InputError('微调剧本时不能切换节目风格');
    }
    assertCapacity();
    const needsScript = !task.script || styleChanged;
    if (styleChanged && !validTaskRecord({ ...task, script: null }, id)) {
      throw new InputError('任务缺少可重新生成的原文，无法切换节目风格');
    }
    const creds = task.targetPodcastId ? {} : getCredentials(payload);
    if (needsScript && !creds.apiKey) throw new InputError('尚未生成剧本，请先配置 API Key 后再继续');
    const hasLlmSettings = [payload.apiKey, payload.baseURL, payload.model, payload.visionModel].some(value => value != null);
    if (needsScript || (!task.targetPodcastId && hasLlmSettings)) {
      validateLlmSettings(payload, creds);
    }
    const speech = resolveSpeech(payload, creds, task);
    if (payload.manualWechatImport === true) {
      if (task.status !== 'failed' || task.input.mode !== 'url' || task.script || task.sourceContent ||
          !MANUAL_IMPORT_ERRORS.has(task.error?.code)) throw httpError(409, '当前任务不接受手动导入正文');
      const article = getInput({ mode: 'text', title: payload.title, content: payload.content });
      task.sourceContent = article.sourceContent;
      Object.assign(task.input, { title: article.input.title, contentLength: article.input.contentLength,
        sourceTruncated: article.input.sourceTruncated || payload.sourceTruncated === true });
    }
    const workDir = workingDirectory(task);
    if (styleChanged) {
      task.script = null;
      delete task.autoStyleResolved;
    }
    const scriptChanged = !styleChanged && sanitizeTaskScript(task,
      metadataSecrets(task, [...speech.secrets, creds.baseURL, ...[workDir, cacheDir, tasksDir].map(filterSensitivePath)]));
    if (styleChanged || scriptChanged || speech.changed || task.clearPending) {
      // Wait for a draining adapter before invalidating its files. Keep this flag across restarts.
      task.clearPending = Boolean(active);
      if (!task.clearPending) clearAudio(workDir);
    }
    Object.assign(task, speech.settings, { ttsAccountHash: speech.accountHash, ttsScopeHash: speech.scopeHash, podcastStyle });
    return schedule(task, creds, speech);
  }

  function shutdown({ timeoutMs = 5000 } = {}) {
    if (closing) return closing;
    const run = active;
    if (!run) return (closing = Promise.resolve());
    const wait = new AbortController();
    closing = Promise.race([draining, delay(timeoutMs, undefined, { ref: false, signal: wait.signal })])
      .finally(() => wait.abort());
    for (const { task: pending } of [run, ...queue.splice(0)]) {
      if (!isPending(pending)) continue;
      pending.status = 'failed';
      pending.error = {
        stage: pending.stage, retryable: true, failedSegmentIndex: null,
        message: '服务已关闭，上次生成被中断，可点击「从断点继续生成」恢复',
      };
      pending.progress.message = pending.error.message;
      try {
        save(pending);
      } catch {
        console.error('关闭时未能保存任务状态，请检查数据目录');
      }
    }
    run.controller.abort();
    return closing;
  }

  return {
    createTask, resynthesizePodcast, isPodcastEdit: id => Boolean(readTask(id).targetPodcastId),
    getTask: id => taskDTO(readTask(id)), listTasks, cancelTask, resumeTask, listPodcasts, getPodcast,
    getInboxTaskSummary(id, sensitive) {
      const index = queue.findIndex(entry => entry.task.id === id);
      return readInboxTaskSummary(tasksDir, id, sensitive, index < 0 ? null : index + 1);
    },
    listPodcastsReadOnly: () => listPodcasts({ reconcile: false }),
    getPodcastReadOnly: id => getPodcast(id, { reconcile: false }),
    getRemovableTaskStatus: id => taskForRemoval(id, true)?.status,
    reconcilePodcast, deletePodcast, deleteTask, shutdown,
  };
}

module.exports = { createTaskManager, createPodcastCatalog, readInboxTaskSummary };
