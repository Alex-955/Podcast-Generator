'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { browserFixture } = require('./helpers/browserFixture');

const storageKey = 'ai_podcast_tts_config';
const v3 = 'doubao-seed-tts-3.0';
const v2 = 'seed-tts-2.0';
const audio = () => new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'audio/mpeg' } });

async function settings(volcengine = {}, request = audio, catalog) {
  const storage = new Map([[storageKey, JSON.stringify({ provider: 'volcengine', volcengine })]]);
  if (volcengine === null) storage.clear();
  const requests = [];
  const players = [];
  const page = browserFixture('index', { storage, fetchData(url, options) {
    if (url === '/api/tts/providers' && catalog) return catalog;
    if (url !== '/api/tts/preview') return { items: [] };
    requests.push({ ...JSON.parse(options.body), signal: options.signal });
    return request();
  } });
  const create = page.document.createElement;
  page.document.createElement = tag => {
    const el = create(tag);
    if (tag === 'audio') players.push(el);
    return el;
  };
  await page.start();
  await page.id('btnSettings').fire('click');
  await page.id('settingsTabTts').fire('click');
  const [host, guest] = page.find('#ttsFieldsVolcengine .voice-preview');
  return { ...page, storage, requests, players, host, guest };
}

test('豆包新配置默认 3.0，按版本过滤音色，1.0 重置到 2.0，保留自定义复刻音色', async () => {
  const { id } = await settings();
  const model = id('settingVolcResource');
  const host = id('settingVolcVoiceHost');
  const guest = id('settingVolcVoiceGuest');
  assert.equal(model.value, v3);
  assert.deepEqual(model.options.map(x => x.value), [v3, v2]);
  assert.equal(host.options.filter(x => x.value.includes('_v3_')).length, 5);
  assert.equal(host.value, 'multi_male_taocheng_v3_uranus_bigtts');
  assert.equal(guest.value, 'multi_female_vv_v3_uranus_bigtts');
  model.value = v2;
  await model.fire('change');
  assert.equal(host.options.filter(x => x.value.includes('_v3_')).length, 0);
  assert.equal(host.value, 'zh_male_taocheng_uranus_bigtts');
  assert.equal(guest.value, 'zh_female_vv_uranus_bigtts');
  const old = await settings({ resourceId: 'seed-tts-1.0', voiceHost: 'S_old' });
  assert.equal(old.id('settingVolcResource').value, v2);
  assert.equal(old.id('settingVolcVoiceHost').value, host.value);
  const clone = await settings({ resourceId: 'seed-tts-3.0', voiceGuest: 'S_clone' });
  assert.equal(clone.id('settingVolcResource').value, v3);
  await clone.guest.fire('click');
  assert.equal(clone.requests[0].voiceId, 'S_clone');
});

test('试听使用未保存表单，切换人声、停止和关闭设置均中止播放；缓存区分密钥和模型', async () => {
  const { id, host, guest, storage, requests, players } = await settings();
  id('settingVolcApiKey').value = 'fixture-one';
  await host.fire('click');
  assert.equal(requests[0].role, '阿泽');
  assert.equal(requests[0].tts.apiKey, 'fixture-one');
  assert.equal(requests[0].tts.model, v3);
  assert.equal(players[0].paused, false);
  await guest.fire('click');
  assert.equal(players[0].paused, true);
  assert.equal(players[1].paused, false);
  await guest.fire('click');
  assert.equal(players[1].paused, true);
  await host.fire('click');
  assert.equal(requests.length, 2);
  assert.equal(players[2].src, players[0].src);
  id('settingVolcApiKey').value = 'fixture-two';
  await guest.fire('click');
  assert.equal(requests.length, 3);
  assert.doesNotMatch(storage.get(storageKey), /fixture/);
  const model = id('settingVolcResource');
  model.value = v2;
  await model.fire('change');
  await host.fire('click');
  assert.equal(requests[3].tts.model, v2);
  await id('btnCloseSettings').fire('click');
  assert.equal(players[4].paused, true);
});

test('关闭设置后忽略迟到的试听响应，接口错误只显示服务端提示', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const page = await settings({}, () => promise);
  const pending = page.host.fire('click');
  await page.id('btnCloseSettings').fire('click');
  assert.equal(page.requests[0].signal.aborted, true);
  resolve(audio());
  await pending;
  assert.equal(page.players.length, 0);
  const failed = await settings({}, () => Response.json({ error: '音色未授权' }, { status: 400 }));
  await failed.host.fire('click');
  assert.equal(failed.id('ttsTestStatus').textContent, '音色未授权');
  assert.equal(failed.host.textContent, '▶ 试听');
});

test('桌面试听直接解码 MP3，回放复用缓冲，保存 3.0 设置不写入 API Key', async () => {
  const { window, players, host, requests, storage, id } = await settings();
  const sources = [];
  window.inkcastDesktop = { isDesktop: true, async saveLlmProfiles() {} };
  window.AudioContext = class {
    async resume() {}
    async decodeAudioData(bytes) { return { bytes }; }
    createBufferSource() {
      const source = { connect() {}, start() {}, stop() { this.stopped = true; } };
      sources.push(source);
      return source;
    }
  };
  id('settingVolcApiKey').value = 'fixture-only';
  await host.fire('click');
  sources[0].onended();
  await host.fire('click');
  assert.equal(players.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(sources[0].buffer, sources[1].buffer);
  await id('settingsForm').fire('submit');
  assert.equal(sources[1].stopped, true);
  assert.equal(JSON.parse(storage.get(storageKey)).volcengine.apiKey, '');
});

test('未填写复刻音色时禁止扣费，3.0 切回 2.0 保存也不写入单 API Key', async () => {
  const { id, host, requests, storage } = await settings();
  id('settingVolcApiKey').value = 'fixture-only';
  id('settingVolcVoiceHost').value = 'custom';
  await host.fire('click');
  assert.equal(requests.length, 0);
  assert.match(id('ttsTestStatus').textContent, /复刻音色 ID/);
  id('settingVolcResource').value = v2;
  await id('settingVolcResource').fire('change');
  await id('settingsForm').fire('submit');
  const saved = JSON.parse(storage.get(storageKey)).volcengine;
  assert.equal(saved.resourceId, v2);
  assert.equal(saved.apiKey, '');
});

test('未保存版本时沿用服务端 2.0 及配套音色，本地明确选择优先', async () => {
  const { getPublicProviderInfo } = require('../src/services/ttsProvider');
  const volc = { ...getPublicProviderInfo('volcengine'), defaultModel: v2, serverConfigured: true };
  const catalog = { defaultProvider: 'volcengine', items: [volc] };
  const page = await settings(null, audio, catalog);
  assert.equal(page.id('settingVolcResource').value, v2);
  await page.host.fire('click');
  assert.equal(page.requests[0].tts.resourceId, v2);
  assert.equal(page.requests[0].voiceId, 'zh_male_taocheng_uranus_bigtts');
  const explicit = await settings({ resourceId: v3 }, audio, catalog);
  assert.equal(explicit.id('settingVolcResource').value, v3);
});

test('两位主播共用音色时缓存区分问候语，同一角色回放复用缓存', async () => {
  const page = await settings({ voiceHost: 'S_shared', voiceGuest: 'S_shared' });
  await page.host.fire('click');
  await page.guest.fire('click');
  await page.host.fire('click');
  assert.deepEqual(page.requests.map(r => r.role), ['阿泽', '小晓']);
  assert.notEqual(page.players[0].src, page.players[1].src);
  assert.equal(page.players[0].src, page.players[2].src);
});

test('四家语音服务切换互不串用，MiMo 连接与试听使用表单，密钥只在当前会话保留', async () => {
  const storage = new Map();
  const requests = [];
  const key = 'fixture-session-only';
  const endpoint = 'https://token-plan-cn.xiaomimimo.com/v1/chat/completions';
  async function open() {
    const page = browserFixture('index', { storage, fetchData(url, options) {
      if (url !== '/api/tts/test' && url !== '/api/tts/preview') return { items: [] };
      requests.push({ url, ...JSON.parse(options.body) });
      return url === '/api/tts/preview' ? audio() : { provider: 'mimo', latencyMs: 10 };
    } });
    await page.start();
    await page.id('btnSettings').fire('click');
    await page.id('settingsTabTts').fire('click');
    return page;
  }
  const { id, find } = await open();
  const buttons = find('[data-tts-provider]');
  assert.equal(buttons.length, 4);
  for (const [provider, panel] of Object.entries({ edge: 'Edge', minimax: 'Minimax', volcengine: 'Volcengine', mimo: 'Mimo' })) {
    await find(`[data-tts-provider="${provider}"]`)[0].fire('click');
    assert.deepEqual(buttons.filter(el => el.getAttribute('aria-checked') === 'true').map(el => el.dataset.ttsProvider), [provider]);
    const visible = find('.tts-provider-fields').filter(el => !el.classList.contains('hidden'));
    assert.equal(visible.length, 1);
    assert.equal(visible[0], id('ttsFields' + panel));
  }
  assert.equal(id('settingMimoModel').value, 'mimo-v2.5-tts');
  assert.equal(id('settingMimoVoiceHost').value, '苏打');
  assert.equal(id('settingMimoVoiceGuest').value, '茉莉');
  assert.deepEqual(new Set(id('settingMimoVoiceHost').options.map(el => el.value)),
    new Set(['苏打', '白桦', '茉莉', '冰糖', 'Mia', 'Chloe', 'Milo', 'Dean', 'mimo_default']));
  id('settingMimoKey').value = key;
  await id('btnToggleMimoKey').fire('click');
  assert.equal(id('settingMimoKey').type, 'text');
  id('settingMimoEndpoint').value = endpoint;
  id('settingMimoVoiceGuest').value = '冰糖';
  await id('btnTestTts').fire('click');
  const [host, guest] = find('#ttsFieldsMimo .voice-preview');
  await host.fire('click');
  await guest.fire('click');
  assert.deepEqual(requests.map(x => x.url), ['/api/tts/test', '/api/tts/preview', '/api/tts/preview']);
  assert.deepEqual(requests.slice(1).map(x => x.voiceId), ['苏打', '冰糖']);
  for (const { tts } of requests) {
    assert.equal(tts.provider, 'mimo');
    assert.equal(tts.model, 'mimo-v2.5-tts');
    assert.equal(tts.apiKey, key);
    assert.equal(tts.endpoint, endpoint);
  }
  await find('[data-tts-provider="edge"]')[0].fire('click');
  await find('#ttsFieldsEdge .voice-preview')[0].fire('click');
  assert.equal(requests.at(-1).tts.provider, 'edge');
  assert.equal(requests.at(-1).tts.apiKey, undefined);
  await find('[data-tts-provider="mimo"]')[0].fire('click');
  await id('settingsForm').fire('submit');
  assert.ok(!Array.from(storage.values()).join('').includes(key));
  await id('btnSettings').fire('click');
  assert.equal(id('settingMimoKey').type, 'password');
  assert.equal(id('settingMimoKey').value, key);
  const reopened = await open();
  assert.equal(reopened.id('settingMimoKey').value, '');
  assert.equal(reopened.id('settingMimoVoiceGuest').value, '冰糖');
  assert.equal(reopened.id('ttsFieldsMimo').classList.contains('hidden'), false);
});
