'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { browserFixture } = require('./helpers/browserFixture');

const summaryIds = ['settingsModelLabel', 'activeLlmSummary'];

test('顶栏允许长模型名换行，窄屏也不使用单行省略号', () => {
  const css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');
  const rules = Array.from(css.matchAll(/#settingsModelLabel\s*\{([^}]+)\}/g), match => match[1]).join('\n');
  assert.doesNotMatch(rules, /text-overflow:\s*ellipsis|white-space:\s*nowrap/);
  assert.match(rules, /overflow-wrap:\s*anywhere/);
});

test('手机顶栏的按钮保持同排，带前缀的短模型名可用设置按钮的整行宽度', () => {
  const css = fs.readFileSync(path.join(__dirname, '../public/style.css'), 'utf8');
  const phone = (css.match(/@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\n\}/g) || []).join('\n');
  assert.doesNotMatch(phone, /\.topbar\s*\{[^}]*flex-wrap:\s*wrap\b/);
  assert.doesNotMatch(phone, /\.topbar-meta\s*\{[^}]*display:\s*contents/);
  assert.match(phone, /\.topbar-meta\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(phone, /\.btn-settings\s*\{[^}]*display:\s*grid/);
  const label = phone.match(/\.btn-settings > span:not\(\.status-dot\)\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(label, /grid-row:\s*2\b/);
  assert.match(label, /grid-column:\s*1\s*\/\s*-1/);
  const badge = phone.match(/\.btn-update-badge\s*\{([^}]+)\}/)?.[1] || '';
  assert.match(badge, /flex:\s*0 0 5em/);
  assert.match(badge, /white-space:\s*normal/);
});

function configuredModelStatus(url) {
  return url === '/api/llm/config-status' ? { serverConfigured: false, modelValid: true } : { items: [] };
}

async function openModelSettings(storage, fetchData = configuredModelStatus) {
  const page = browserFixture('index', { storage, fetchData });
  await page.start();
  await page.id('btnSettings').fire('click');
  return page;
}

async function enterSetting(page, id, value) {
  const field = page.id(id);
  field.value = value;
  await field.fire('input');
}

test('Kimi 空 Key 保存后，两处摘要能区分尚未配置和服务端配置', async () => {
  const storage = new Map();
  let serverEndpoint = null;
  const fetchData = (url, opts) => {
    if (url === '/api/llm/config-status') {
      const { baseURL } = JSON.parse(opts.body);
      return { serverConfigured: serverEndpoint === baseURL, modelValid: true };
    }
    return { items: [] };
  };
  const page = await openModelSettings(storage, fetchData);
  await page.find('[data-llm-preset="kimi"]')[0].fire('click');
  assert.equal(page.id('settingApiKey').value, '');
  await page.id('settingsForm').fire('submit');
  assert.equal(page.id('settingsModal').classList.contains('hidden'), true);

  for (const id of summaryIds) {
    assert.match(page.id(id).textContent, /Kimi/);
    assert.match(page.id(id).textContent, /尚未配置/);
  }
  assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), false);

  serverEndpoint = page.id('settingBaseUrl').value;
  const reopened = await openModelSettings(storage, fetchData);
  assert.equal(reopened.id('settingBaseUrl').value, serverEndpoint);
  for (const id of summaryIds) {
    assert.match(reopened.id(id).textContent, /服务端配置/);
    assert.doesNotMatch(reopened.id(id).textContent, /尚未配置/);
  }
  assert.equal(reopened.id('apiKeyStatusDot').classList.contains('is-configured'), true);
});

test('迟到的模型名和 Key 确认不会覆盖新保存的空 Key Kimi', async () => {
  const oldBase = 'https://old-gateway.invalid/v1';
  const storage = new Map(Object.entries({ ai_podcast_baseurl: oldBase, ai_podcast_model: 'old-model' }));
  const late = Promise.withResolvers();
  const page = await openModelSettings(storage, (url, opts) => {
    if (url === '/api/llm/config-status' && JSON.parse(opts.body).baseURL === oldBase) return late.promise;
    return configuredModelStatus(url);
  });
  await page.find('[data-llm-preset="kimi"]')[0].fire('click');
  await page.id('settingsForm').fire('submit');
  late.resolve({ serverConfigured: true, modelValid: true });
  await new Promise(resolve => setImmediate(resolve));
  for (const id of summaryIds) assert.match(page.id(id).textContent, /尚未配置 · Kimi API/);
  assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), false);
});

test('同域名不同路径的自定义接口使用相同模型时，两处摘要可区分且不暴露私有配置', async () => {
  const storage = new Map();
  const paths = ['private-alpha', 'private-beta'];
  const apiKey = 'offline-fixture-key';
  const model = 'shared-model';
  async function saveEndpoint(path, fillCredentials) {
    const page = await openModelSettings(storage);
    await enterSetting(page, 'settingBaseUrl', 'https://gateway.invalid/' + path + '/v1');
    if (fillCredentials) {
      await enterSetting(page, 'settingApiKey', apiKey);
      await enterSetting(page, 'settingModel', model);
    }
    assert.equal(page.id('settingApiKey').value, apiKey);
    assert.equal(page.id('settingModel').value, model);
    await page.id('settingsForm').fire('submit');
    assert.equal(page.id('settingsModal').classList.contains('hidden'), true);
    return summaryIds.map(id => {
      const summary = page.id(id).textContent;
      assert.match(summary, /自定义/);
      assert.ok(summary.includes(model));
      for (const privateText of ['gateway.invalid', ...paths, apiKey]) {
        assert.ok(!summary.includes(privateText), id + ' 泄露了私有接口配置');
      }
      return summary;
    });
  }

  const first = await saveEndpoint(paths[0], true);
  const second = await saveEndpoint(paths[1], true);
  const restored = await saveEndpoint(paths[0], false);
  for (const [index, id] of summaryIds.entries()) {
    assert.notEqual(first[index], second[index], id + ' 应区分两个接口');
    assert.equal(restored[index], first[index], id + ' 切回同一接口后标识应稳定');
  }
});

test('自定义接口的敏感值误填为模型时，所有摘要提示模型名称无效且状态点不亮', async t => {
  const apiKey = 'offline-summary-fixture-key';
  const baseURL = 'https://gateway.invalid/private-tenant/v1';

  function assertInvalidSummary(page) {
    const button = page.id('btnSettings');
    const displays = summaryIds.map(id => [id, page.id(id).textContent]);
    displays.push(['title', button.title], ['aria-label', button.getAttribute('aria-label')]);
    for (const [name, text] of displays) {
      for (const sensitive of [apiKey, 'gateway.invalid', 'private-tenant']) {
        assert.ok(!text.includes(sensitive), name + ' 泄露了私有配置');
      }
      assert.match(text, /模型名称无效/, name);
    }
    assert.equal(page.id('apiKeyStatusDot').classList.contains('is-configured'), false);
  }

  async function assertRestoredSummary(storage) {
    const page = browserFixture('index', { storage, fetchData: () => ({ items: [] }) });
    await page.start();
    assertInvalidSummary(page);
    await page.id('btnSettings').fire('click');
    assert.equal(page.id('settingsModal').classList.contains('hidden'), false);
    assertInvalidSummary(page);
  }

  for (const [label, model] of [['API Key', apiKey], ['完整接口地址', baseURL]]) {
    await t.test(label + ' 误填后保存并重开', async () => {
      const storage = new Map();
      const page = await openModelSettings(storage);
      await enterSetting(page, 'settingBaseUrl', baseURL);
      await enterSetting(page, 'settingApiKey', apiKey);
      await enterSetting(page, 'settingModel', model);
      await page.id('settingsForm').fire('submit');
      assert.equal(page.id('settingsModal').classList.contains('hidden'), true);
      assertInvalidSummary(page);
      await assertRestoredSummary(storage);
    });

    await t.test(label + ' 从旧配置恢复', async () => {
      const storage = new Map(Object.entries({
        ai_podcast_apikey: apiKey, ai_podcast_baseurl: baseURL, ai_podcast_model: model,
      }));
      await assertRestoredSummary(storage);
    });
  }
});

test('旧配置迁移后切换厂商、取消、迟到的模型列表和重启均保留正确的 Key 与模型', async () => {
  const storage = new Map(Object.entries({ ai_podcast_apikey: 'offline-a', ai_podcast_baseurl: 'https://api.deepseek.com',
    ai_podcast_model: 'model-a' }));
  let encryptedStore;
  const desktop = { isDesktop: true, readLlmProfiles: async () => encryptedStore,
    saveLlmProfiles: async text => { encryptedStore = text; } };
  const pending = Promise.withResolvers();
  const fetchData = (url, opts) => {
    if (url === '/api/llm/models') {
      assert.equal(JSON.parse(opts.body).apiKey, 'offline-a');
      return pending.promise;
    }
    return configuredModelStatus(url);
  };
  const open = async () => {
    const page = browserFixture('index', { storage, desktop, fetchData });
    await page.start();
    await page.id('btnSettings').fire('click');
    return page;
  };
  let page = await open();
  const changeProvider = name => page.find('[data-llm-preset="' + name + '"]')[0].fire('click');
  const fill = async (id, value) => { page.id(id).value = value; await page.id(id).fire('input'); };
  assert.equal(storage.has('ai_podcast_apikey'), false);
  assert.equal(page.id('settingApiKey').value, 'offline-a');
  const loading = page.id('btnFetchLlmModels').fire('click');
  await changeProvider('kimi');
  assert.equal(page.id('settingApiKey').value, '');
  assert.equal(page.id('settingModel').value, '');
  pending.resolve({ supported: true, count: 1, models: [{ id: 'late-model' }] });
  await loading;
  assert.equal(page.id('settingModel').value, '');
  await fill('settingApiKey', 'offline-b');
  await fill('settingModel', 'model-b');
  await changeProvider('deepseek');
  assert.equal(page.id('settingModel').value, 'model-a');
  await changeProvider('kimi');
  assert.equal(page.id('settingApiKey').value, 'offline-b');
  await page.id('settingsForm').fire('submit');
  page = await open();
  assert.equal(page.id('activeLlmSummary').textContent, '当前使用：Kimi API · model-b');
  await changeProvider('deepseek');
  await fill('settingApiKey', 'unsaved');
  await page.id('btnCancelSettings').fire('click');
  await page.id('btnSettings').fire('click');
  assert.equal(page.id('settingApiKey').value, 'offline-b');
  await changeProvider('deepseek');
  assert.equal(page.id('settingApiKey').value, 'offline-a');
  await fill('settingBaseUrl', 'https://custom.example/v1');
  assert.equal(page.id('settingApiKey').value, '');
  assert.equal(page.id('settingModel').value, '');
});

test('节目单点击在详情返回之前直接播放，快速换集时旧详情不会切页或覆盖新集', async () => {
  const episodes = ['a', 'b'].map(id => ({ id, podcastTitle: id, fullAudioUrl: '/podcasts/' + id + '/full_podcast.mp3' }));
  const details = new Map();
  const page = browserFixture('mobile', { search: '?t=fixture', fetchData(url) {
    if (url.endsWith('/collections')) return { items: [] };
    if (url.endsWith('/podcasts')) return { items: episodes };
    const id = url.split('/').at(-1);
    return details.get(id)?.promise || episodes.find(ep => ep.id === id);
  } });
  await page.start();
  const audio = page.id('mAudio');
  assert.equal(audio.playCalls, undefined);
  const list = page.id('mEpisodeList');
  const choose = id => list.fire('click', list.children.find(card => card.dataset.podcastId === id));
  details.set('b', Promise.withResolvers());
  await choose('b');
  assert.equal(audio.playCalls, 1);
  assert.equal(audio.src, episodes[1].fullAudioUrl);
  assert.equal(page.id('mViewPlayer').classList.contains('hidden'), true);
  await choose('a');
  details.get('b').resolve({ ...episodes[1], podcastTitle: 'late' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.id('mDockTitle').textContent, 'a');
  await page.id('mTabPlayer').fire('click');
  assert.equal(page.id('mViewLibrary').classList.contains('hidden'), true);
});

test('浏览器版新建合集可用短主题推荐、手动采用和保存，关闭后的旧响应无效', async () => {
  const storage = new Map();
  const pending = Promise.withResolvers();
  const requests = [];
  let slow = false;
  const fetchData = (url, opts) => {
    if (opts?.method === 'POST' && url !== '/api/llm/config-status') {
      const body = JSON.parse(opts.body);
      requests.push({ url, body });
      if (url.endsWith('/suggest')) return slow ? pending.promise : { suggestedName: '书与生活', reason: '读书笔记' };
    }
    return { items: [] };
  };
  const page = browserFixture('index', { storage, fetchData });
  await page.start();
  await page.id('btnNewCollection').fire('click');
  page.id('collectionNameInput').value = '书';
  await page.id('btnSuggestNewName').fire('click');
  assert.equal(requests[0].body.topic, '书');
  assert.equal(page.id('collectionNameInput').value, '书');
  assert.equal(requests.length, 1);
  await page.id('btnUseNewName').fire('click');
  assert.equal(page.id('collectionNameInput').value, '书与生活');
  await page.id('collectionForm').fire('submit');
  assert.equal(requests[1].url, '/api/collections');
  assert.equal(requests[1].body.name, '书与生活');
  await page.id('btnNewCollection').fire('click');
  slow = true;
  const previous = page.id('btnSuggestNewName').fire('click');
  await page.id('btnCancelCollectionModal').fire('click');
  await page.id('btnNewCollection').fire('click');
  pending.resolve({ suggestedName: '旧请求' });
  await previous;
  assert.equal(page.id('btnUseNewName').classList.contains('hidden'), true);
});

test('复制剧本和手机链接在剪贴板写入失败时降级，并检查复制结果', async () => {
  const url = 'http://192.0.2.1/mobile?t=fixture';
  const podcast = { id: 'episode', podcastTitle: '测试节目', sentences: [
    { speaker: 'Host', startTime: 0, text: '第一句' }, { speaker: 'Guest', startTime: 2, text: '第二句' },
  ] };
  const markdown = '# 测试节目\n\n**阿泽**（00:00）：第一句\n**小晓**（00:02）：第二句';
  const navigator = { clipboard: {} };
  const page = browserFixture('index', { navigator, fetchData(path) {
    if (path === '/api/podcasts') return { items: [podcast] };
    if (path === '/api/podcasts/episode') return podcast;
    if (path === '/api/lan-companion/status') return { running: true, url };
    return { items: [] };
  } });
  await page.start();

  assert.deepEqual(page.id('toastStack').children, []);
  let selected, removed = 0;
  const doc = page.document;
  const create = doc.createElement;
  doc.createElement = tag => {
    const el = create(tag);
    if (tag === 'textarea') {
      el.select = () => { selected = el.value; };
      el.remove = () => { removed++; };
    }
    return el;
  };
  const copied = [];
  doc.execCommand = command => {
    assert.equal(command, 'copy');
    copied.push(selected);
    return true;
  };
  const copy = async id => {
    await page.id(id).fire('click');
    return page.id('toastStack').children.at(-1).textContent;
  };
  navigator.clipboard.writeText = async () => { throw new Error('write rejected'); };
  assert.equal(await copy('btnCopyMarkdown'), '已复制 2 句 Markdown 剧本');
  assert.deepEqual(copied, [markdown]);
  navigator.clipboard.writeText = () => { throw new Error('write threw'); };
  assert.equal(await copy('btnCopyLanCompanionUrl'), '已复制手机随身听链接');
  assert.deepEqual(copied, [markdown, url]);
  assert.equal(removed, 2);

  doc.execCommand = () => false;
  assert.match(await copy('btnCopyMarkdown'), /复制剧本失败/);
  assert.equal(removed, 3);
  let linkSelected = false;
  page.id('lanCompanionUrlInput').select = () => { linkSelected = true; };
  doc.execCommand = () => { throw new Error('copy failed'); };
  assert.match(await copy('btnCopyLanCompanionUrl'), /复制上方链接/);
  assert.equal(linkSelected, true);
  assert.equal(removed, 4);
  navigator.clipboard.writeText = async text => { copied.push(text); };
  assert.equal(await copy('btnCopyMarkdown'), '已复制 2 句 Markdown 剧本');
  assert.deepEqual(copied, [markdown, url, markdown]);
  assert.equal(removed, 4);
});
