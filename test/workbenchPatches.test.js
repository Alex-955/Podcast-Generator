'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { browserFixture } = require('./helpers/browserFixture');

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
    return { items: [] };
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
    if (opts?.method === 'POST') {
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
