'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const script = readFileSync(require.resolve('../public/audioEngine.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

function player(firstSentenceStart, { render = async () => ({}), resume = async ctx => { ctx.state = 'running'; } } = {}) {
  let context;
  const sources = [];
  const timers = new Map();
  let timerId = 0;
  function param() {
    return {
      value: 0, ramps: [],
      setValueAtTime(value) { this.value = value; },
      linearRampToValueAtTime(value, time) { this.ramps.push([value, time]); },
      exponentialRampToValueAtTime() {}, setTargetAtTime() {},
      cancelScheduledValues(time) { this.ramps = this.ramps.filter(([, at]) => at < time); },
    };
  }
  function node(extra = {}) {
    return { connect() {}, disconnect() {}, ...extra };
  }
  class Graph {
    createGain() { return node({ gain: param() }); }
    createBiquadFilter() { return node({ frequency: param(), Q: param(), gain: param() }); }
  }
  class LiveGraph extends Graph {
    constructor() { super(); context = this; }
    state = 'running';
    currentTime = 0;
    resume() { return resume(this); }
    async suspend() { this.state = 'suspended'; }
    async close() { this.state = 'closed'; }
    createMediaElementSource() { return node(); }
    createDynamicsCompressor() {
      return node({ threshold: param(), knee: param(), ratio: param(), attack: param(), release: param() });
    }
    createBufferSource() {
      return node({
        connect(target) { this.gain = target.gain; },
        start() { sources.push(this); },
        stop() { this.stopped = true; },
      });
    }
  }
  class OfflineGraph extends Graph {
    createOscillator() { return node({ frequency: param(), detune: param(), start() {}, stop() {} }); }
    createStereoPanner() { return node({ pan: param() }); }
    startRendering() { return render(); }
  }
  const window = {
    AudioContext: LiveGraph, OfflineAudioContext: OfflineGraph,
    setTimeout(fn, delay) { timers.set(++timerId, { fn, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(script, { window, localStorage: { getItem() {}, setItem() {} } });
  const media = {
    src: 'fixture.mp3', currentTime: 0, paused: true, ended: false,
    async play() {
      if (!this.paused) return;
      this.paused = false;
      engine.handleAudioPlay();
    },
    pause() { this.paused = true; engine.handleAudioPause(); },
  };
  const engine = window.PodcastAudioEngine.createAudioEngine(media);
  engine.loadPodcast({ sentences: [{ startTime: firstSentenceStart, endTime: 20 }] });
  function tick(seconds) {
    media.currentTime = seconds;
    engine.syncTime(seconds);
  }
  function fireTimer(delay) {
    const timer = [...timers].find(([, value]) => value.delay === delay);
    assert.ok(timer, 'expected timer at ' + delay + ' ms');
    timers.delete(timer[0]);
    timer[1].fn();
  }
  return { engine, media, sources, timers, tick, fireTimer, get context() { return context; } };
}

test('录制片头独奏，切换配乐或暂停恢复后仍按媒体时间在首句前淡入一次', async () => {
  const { engine, media, sources, timers, tick } = player(2.2);
  await engine.requestPlay();
  assert.equal(media.paused, false);
  assert.equal(timers.size, 0);
  tick(1);
  await engine.setBgmMode('airy');
  engine.requestPause();
  await engine.requestPlay();
  tick(1.79);
  await settle();
  assert.equal(sources.length, 0);
  tick(1.81);
  tick(2.2);
  await settle();
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0].gain.ramps, [[0.165, 0.6]]);
});

test('从正文起播、暂停后续播、从正文拖回片头并再快进时跟随播放位置', async () => {
  const { engine, media, sources, tick } = player(2.184);
  await engine.seekAndPlay(8);
  await settle();
  assert.equal(sources.length, 1);
  engine.requestPause();
  await engine.requestPlay();
  await settle();
  assert.equal(sources.length, 2);
  tick(0.4);
  assert.equal(sources[1].stopped, true);
  media.pause();
  await engine.seekAndPlay(0.7);
  await settle();
  assert.equal(sources.length, 2);
  tick(6);
  await settle();
  assert.equal(sources.length, 3);
});

test('异步渲染配乐期间回拖，过期的配乐不会在翻页声中响起', async () => {
  let finish;
  const { engine, sources, tick } = player(2.184, { render: () => new Promise(resolve => { finish = resolve; }) });
  await engine.seekAndPlay(5);
  await settle();
  tick(0.6);
  finish({});
  await settle();
  assert.equal(sources.length, 0);
  tick(2.3);
  await settle();
  assert.equal(sources.length, 1);
});

test('无录制片头时仍先播放 2.3 秒内置前奏，关闭配乐则直接播人声', async () => {
  const { engine, sources, media, fireTimer } = player(0);
  await engine.requestPlay();
  assert.equal(engine.getPhase(), 'intro');
  assert.equal(media.paused, true);
  assert.deepEqual(sources[0].gain.ramps, [[0.34, 0.45]]);
  fireTimer(1950);
  assert.deepEqual(sources[0].gain.ramps.at(-1), [0.165, 0.85]);
  fireTimer(2300);
  assert.equal(media.paused, false);
  assert.equal(engine.getPhase(), 'playing');
  const quiet = player(0);
  await quiet.engine.setBgmMode('off');
  await quiet.engine.requestPlay();
  assert.equal(quiet.media.paused, false);
  assert.equal(quiet.sources.length, 0);
  assert.equal(quiet.timers.size, 0);
});

test('尾奏期间点字幕回听会撤销尾奏淡出并恢复正文配乐音量', async () => {
  const { engine, media, sources, timers, tick } = player(2.184);
  await engine.seekAndPlay(8);
  await settle();
  media.ended = true;
  media.paused = true;
  engine.handleAudioEnded();
  const gain = sources[0].gain;
  assert.equal(engine.getPhase(), 'outro');
  assert.equal(gain.ramps.at(-1)[0], 0.0001);

  media.ended = false; // Seeking away from the end clears HTMLMediaElement.ended.
  await engine.seekAndPlay(4);
  await settle();
  assert.equal(engine.getPhase(), 'playing');
  assert.equal(timers.size, 0);
  assert.equal(sources.length, 1);
  assert.deepEqual(gain.ramps, [[0.165, 0.35]]);
  tick(5);
  assert.equal(gain.ramps.length, 1);
});

for (const firstReady of ['warm', 'airy']) {
  test('旧节目前奏准备期间切换风格，' + firstReady + ' 先就绪也会完整播放选中的前奏', async () => {
    const pending = [];
    const playerState = player(0, { render: () => new Promise(resolve => pending.push(resolve)) });
    const { engine, media, sources, timers, fireTimer } = playerState;
    const playing = engine.requestPlay();
    await settle();
    const switching = engine.setBgmMode('airy');
    await settle();
    assert.equal(pending.length, 2);
    const [warmReady, airyReady] = pending;
    if (firstReady === 'warm') warmReady({ style: 'warm' });
    else airyReady({ style: 'airy' });
    await settle();
    assert.equal(media.paused, true);
    if (firstReady === 'warm') airyReady({ style: 'airy' });
    else warmReady({ style: 'warm' });
    await Promise.all([playing, switching]);
    assert.equal(engine.getPhase(), 'intro');
    assert.equal(media.paused, true);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].buffer.style, 'airy');
    assert.equal(timers.size, 2);
    fireTimer(1950);
    assert.equal(media.paused, true);
    fireTimer(2300);
    assert.equal(engine.getPhase(), 'playing');
    assert.equal(media.paused, false);
  });
}

test('录制片头首次渲染配乐失败后，在后续媒体时间更新时重试', async () => {
  let attempts = 0;
  const { engine, tick, sources } = player(2.2, { render: async () => {
    if (++attempts === 1) throw new Error('fixture render unavailable');
    return {};
  } });
  await engine.requestPlay();
  tick(2);
  await settle();
  assert.equal(sources.length, 0);
  tick(2.3);
  tick(2.4);
  await settle();
  assert.equal(attempts, 2);
  assert.equal(sources.length, 1);
  assert.deepEqual(sources[0].gain.ramps, [[0.165, 0.6]]);
});

test('音频上下文中断时放弃未完成的底乐请求，恢复后只启动一次', async () => {
  const buffer = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let resumeCalls = 0;
  const p = player(2.2, { render: () => buffer.promise, resume: () => { resumeCalls++; return resume.promise; } });
  await p.engine.seekAndPlay(4);
  p.context.state = 'interrupted';
  p.tick(4.1);
  p.tick(4.2);
  buffer.resolve({});
  await settle();
  assert.equal(p.sources.length, 0);
  assert.equal(resumeCalls, 1);
  p.context.state = 'running';
  resume.resolve();
  p.tick(4.4);
  await settle();
  p.tick(4.6);
  assert.equal(p.sources.length, 1);
  assert.deepEqual(p.sources[0].gain.ramps, [[0.165, 0.6]]);
});

test('切换节目时旧的底乐请求不会覆盖新节目的淡入', async () => {
  const pending = Promise.withResolvers();
  const p = player(2.2, { render: () => pending.promise });
  await p.engine.seekAndPlay(7);
  p.engine.requestPause();
  p.engine.loadPodcast({ sentences: [{ startTime: 3, endTime: 25 }] });
  await p.engine.seekAndPlay(0.5);
  pending.resolve({});
  await settle();
  assert.equal(p.sources.length, 0);
  p.tick(2.7);
  await settle();
  assert.equal(p.sources.length, 1);
});
