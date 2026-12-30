'use strict';
/**
 * B0-5 时间轴回归：gap 帧量化（0.42s → 0.432s）与时间轴口径一致。
 * B0-5 验收：20 段时 totalDuration 与「逐段时长 + 逐段 gap」之和 0 漂移；
 * 3 / 20 / 100 段均单调且无漂移。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildSentenceTimeline, synthesizeDialogueScript, SENTENCE_GAP_SECONDS } = require('../src/services/ttsService');
const { makeMp3, HEADER_24K, HEADER_48K, FRAME_SIZE_48K, FRAME_SIZE_24K } = require('./helpers/mp3Fixtures');
const { scanMp3Format, parseFrameHeader, xingOffset, computeGap, buildSilenceFrames, analyzeMp3, isValidMp3 } = require('../src/services/mp3Utils');
const { concatenateAudioFiles } = require('../src/services/audioMerger');

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `期望 ${expected}，实际 ${actual}（差 ${actual - expected}）`
  );
}

function writeEntry(dir, index, frames, { header = HEADER_24K, frameSize = FRAME_SIZE_24K } = {}) {
  const fileName = `sentence_${String(index).padStart(3, '0')}.mp3`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, makeMp3(frames, { header, frameSize }));
  return { filePath, fileName, speaker: index % 2 === 0 ? '阿泽' : '小晓', text: `第${index}句台词` };
}

function setupEntries(t, frameCounts, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    entries: frameCounts.map((frames, i) => writeEntry(dir, i, frames, options)),
  };
}

function timelineWithoutIntro(entries) {
  const dir = path.dirname(entries[0].filePath);
  return buildSentenceTimeline(entries, { introPath: path.join(dir, 'missing-intro.mp3') });
}

test('B0-5：0.42s gap 量化为 18 帧 / 0.432s，时间轴与合并器同口径', t => {
  const { entries } = setupEntries(t, [50, 25, 125]); // 1.2s / 0.6s / 3.0s
  const timeline = timelineWithoutIntro(entries);

  assert.strictEqual(timeline.measurement, 'mp3-frame-count');
  assert.strictEqual(timeline.sentenceGapFrames, 18); // ceil(0.42*24000/576)
  approx(timeline.sentenceGap, 0.432);
  // 修复目标：不再按 0.42s 累计造成漂移
  assert.ok(Math.abs(timeline.sentenceGap - 0.42) > 0.005);

  const [s0, s1, s2] = timeline.sentences;
  approx(s0.startTime, 0);
  approx(s0.endTime, 1.2);
  approx(s1.startTime, 1.632); // 1.2 + 0.432
  approx(s1.endTime, 2.232);
  approx(s2.startTime, 2.664); // 2.232 + 0.432
  approx(s2.endTime, 5.664);
  approx(timeline.totalDuration, 5.664);

  // 静音帧生成（audioMerger 使用）与时间轴 gap 用同一个 computeGap 结果
  const format = scanMp3Format(fs.readFileSync(entries[0].filePath));
  const gap = computeGap(format, SENTENCE_GAP_SECONDS);
  assert.strictEqual(gap.frameCount, 18);
  const silence = buildSilenceFrames(format, SENTENCE_GAP_SECONDS);
  assert.strictEqual(silence.length, 18 * FRAME_SIZE_24K);
});

test('B0-5：20 段时间轴单调无漂移', t => {
  const { entries } = setupEntries(t, Array.from({ length: 20 }, () => 10)); // 每段 0.24s
  const timeline = timelineWithoutIntro(entries);

  assert.strictEqual(timeline.sentences.length, 20);
  approx(timeline.sentenceGap, 0.432);

  let sumDurations = 0;
  timeline.sentences.forEach((sentence, i) => {
    approx(sentence.startTime, i * (0.24 + 0.432));
    approx(sentence.endTime, sentence.startTime + 0.24);
    approx(sentence.duration, 0.24);
    if (i > 0) {
      approx(sentence.startTime - timeline.sentences[i - 1].endTime, timeline.sentenceGap);
    }
    sumDurations += sentence.duration;
  });

  // 验收口径：总时长 = 逐段时长之和 + 逐段 gap 之和，0 漂移
  approx(timeline.totalDuration, sumDurations + 19 * timeline.sentenceGap);
  approx(timeline.totalDuration, 20 * 0.24 + 19 * 0.432);
});

test('B0-5：100 段时间轴单调无漂移', t => {
  const { entries } = setupEntries(t, Array.from({ length: 100 }, () => 10));
  const timeline = timelineWithoutIntro(entries);

  assert.strictEqual(timeline.sentences.length, 100);
  let sumDurations = 0;
  let prevEnd = 0;
  timeline.sentences.forEach((sentence) => {
    assert.ok(sentence.startTime >= prevEnd - 1e-9, '时间轴必须单调');
    prevEnd = sentence.endTime;
    sumDurations += sentence.duration;
  });
  approx(timeline.totalDuration, sumDurations + 99 * timeline.sentenceGap);
});

test('音频片段编码不一致时拒绝生成时间轴', t => {
  const { entries } = setupEntries(t, [10, 10]);
  fs.writeFileSync(entries[1].filePath, makeMp3(10, { header: HEADER_48K, frameSize: FRAME_SIZE_48K }));
  entries[1].fileName = 'sentence_001.mp3';
  assert.throws(() => buildSentenceTimeline(entries), /编码格式与其他片段不一致/);
});

test('非 MP3 片段拒绝生成时间轴', t => {
  const { entries } = setupEntries(t, [10]);
  fs.writeFileSync(entries[0].filePath, '这不是 MP3 数据');
  assert.throws(() => buildSentenceTimeline(entries), /不是有效 MP3/);
});

test('空列表拒绝生成时间轴', () => {
  assert.throws(() => buildSentenceTimeline([]), /没有可合成的台词/);
});

test('单独调用拼接器时拒绝尾帧被截断的片段，已有成品保持原样', t => {
  const { dir, entries } = setupEntries(t, [4, 3]);
  const files = entries.map(entry => entry.filePath);
  const output = path.join(dir, 'full_podcast.mp3');
  concatenateAudioFiles(files, output);
  const original = fs.readFileSync(output);
  fs.truncateSync(files[1], fs.statSync(files[1]).size - 1);
  assert.throws(() => concatenateAudioFiles(files, output), /不是有效 MP3/);
  assert.deepStrictEqual(fs.readFileSync(output), original);
});

test('多段带 ID3v2 头、ID3v1 尾的 CBR 音频可跨缓冲区拼接，字幕与成品时长一致', t => {
  const counts = [510, 15, 20];
  const { entries, dir } = setupEntries(t, counts);
  // 4096 字节元数据体超过旧时间轴从原始文件扫描首帧的范围。
  const header = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 32, 0]), Buffer.alloc(4096)]);
  const tail = Buffer.concat([Buffer.from('TAG'), Buffer.alloc(125)]);
  for (const { filePath } of entries) {
    fs.writeFileSync(filePath, Buffer.concat([header, fs.readFileSync(filePath), tail]));
  }
  const timeline = timelineWithoutIntro(entries);
  const file = path.join(dir, 'full_podcast.mp3');
  concatenateAudioFiles(entries.map(entry => entry.filePath), file);
  const combined = fs.readFileSync(file);
  const expectedFrames = 510 + 15 + 20 + 2 * 18;
  assert.strictEqual(isValidMp3(combined), true);
  assert.strictEqual(analyzeMp3(combined).frameCount, expectedFrames);
  assert.deepEqual(combined, makeMp3(expectedFrames));
  approx(timeline.totalDuration, analyzeMp3(combined).durationSeconds);
});

test('同采样率的不同码率片段保留逐字节的 Xing Seek Table，与时间轴一致', t => {
  const { dir, entries } = setupEntries(t, [5]);
  entries.push(writeEntry(dir, 1, 7, { header: Buffer.from([0xff, 0xf3, 0x84, 0xc0]), frameSize: 192 }));
  const timeline = timelineWithoutIntro(entries);
  const file = path.join(dir, 'full_podcast.mp3');
  const merged = concatenateAudioFiles(entries.map(e => e.filePath), file);
  const bytes = fs.readFileSync(file);
  const analysis = analyzeMp3(bytes);
  assert.equal(analysis.ok, true);
  assert.equal(bytes.toString('ascii', 13, 17), 'Xing');
  assert.equal(bytes.readUInt32BE(21), analysis.frameCount);
  assert.equal(bytes.readUInt32BE(25), bytes.length);
  const tagBytes = 480;
  const frameSizes = [...Array(5 + 18).fill(144), ...Array(7).fill(192)];
  const expectedTag = Buffer.alloc(tagBytes);
  Buffer.from([0xff, 0xf3, 0xe4, 0xc0]).copy(expectedTag);
  expectedTag.write('Xing', 13);
  expectedTag.writeUInt32BE(7, 17);
  expectedTag.writeUInt32BE(frameSizes.length, 21);
  expectedTag.writeUInt32BE(bytes.length, 25);
  for (let i = 1; i < 100; i++) {
    const offset = frameSizes.slice(0, Math.floor(frameSizes.length * i / 100)).reduce((sum, length) => sum + length, tagBytes);
    expectedTag[29 + i] = Math.floor(256 * offset / bytes.length);
  }
  assert.equal(merged.fileSize, bytes.length);
  assert.deepEqual(bytes.subarray(0, tagBytes), expectedTag);
  assert.deepEqual(bytes.subarray(tagBytes), Buffer.concat([makeMp3(23), fs.readFileSync(entries[1].filePath)]));
  assert.equal(analysis.frameCount, 12 + timeline.sentenceGapFrames);
  approx(analysis.durationSeconds, timeline.totalDuration);
});

test('Xing、Info 和 VBRI 单段统计不计入字幕与完整节目时长', t => {
  const { dir, entries } = setupEntries(t, [7, 9, 10]);
  const tags = ['Xing', 'Info', 'VBRI'];
  for (const [index, entry] of entries.entries()) {
    const tag = makeMp3(1);
    const pos = index === 2 ? 36 : 13;
    tag.write(tags[index], pos);
    tag.writeUInt32BE(7, pos + 4);
    tag.writeUInt32BE(999999, pos + 8);
    fs.writeFileSync(entry.filePath, Buffer.concat([tag, fs.readFileSync(entry.filePath)]));
  }
  const timeline = timelineWithoutIntro(entries);
  const out = path.join(dir, 'full.mp3');
  concatenateAudioFiles(entries.map(e => e.filePath), out);
  const bytes = fs.readFileSync(out);
  for (const tag of tags) assert.equal(bytes.indexOf(tag), -1);
  const analysis = analyzeMp3(bytes);
  assert.equal(analysis.frameCount, 26 + 2 * timeline.sentenceGapFrames);
  approx(timeline.totalDuration, analysis.durationSeconds);
});

test('拼接器对缺失、无效或编码不兼容的片段抛出原有错误并且不创建产物', t => {
  const { dir, entries } = setupEntries(t, [2]);
  const missing = path.join(dir, 'missing.mp3');
  const bad = path.join(dir, 'invalid.mp3');
  const incompatible = writeEntry(dir, 1, 2, { header: HEADER_48K, frameSize: FRAME_SIZE_48K });
  fs.writeFileSync(bad, '无效片段');
  const out = path.join(dir, 'full.mp3');
  const before = fs.readdirSync(dir);
  for (const [file, message] of [
    [missing, '音频片段缺失，拒绝拼接：missing.mp3'],
    [bad, '音频片段不是有效 MP3，拒绝拼接：invalid.mp3'],
    [incompatible.filePath, '音频片段编码格式与其他片段不一致，拒绝拼接：sentence_001.mp3'],
  ]) {
    assert.throws(() => concatenateAudioFiles([entries[0].filePath, file], out), { message });
    assert.deepEqual(fs.readdirSync(dir), before);
  }
});

test('拼接器循环处理短写，写失败后清理临时文件并保留已有成品', t => {
  const { dir, entries } = setupEntries(t, [5, 7]);
  const out = path.join(dir, 'full.mp3');
  const files = entries.map(entry => entry.filePath);
  const write = fs.writeSync;
  const shortWrite = t.mock.method(fs, 'writeSync', (fd, buffer, offset, length) =>
    write(fd, buffer, offset, Math.min(length, 200)));
  concatenateAudioFiles(files, out);
  shortWrite.mock.restore();
  const complete = fs.readFileSync(out);
  assert.deepEqual(complete, makeMp3(30));

  const before = fs.readdirSync(dir);
  let calls = 0;
  const error = new Error('模拟音频写失败');
  const failedWrite = t.mock.method(fs, 'writeSync', (...args) => {
    if (++calls === 2) throw error;
    return write(...args);
  });
  try {
    assert.throws(() => concatenateAudioFiles(files, out), error);
  } finally {
    failedWrite.mock.restore();
  }
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.deepEqual(fs.readFileSync(out), complete);
});

for (const change of ['替换', '修改']) {
  test('两遍拼接之间' + change + '同长度片段时保留原成品', t => {
    const { dir, entries } = setupEntries(t, [10]);
    const input = entries[0].filePath;
    const output = path.join(dir, 'output.mp3');
    fs.writeFileSync(output, 'previous');
    const data = fs.readFileSync(input);
    const previous = fs.statSync(input);
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
      if (flags === 'wx' && path.basename(file).startsWith('.tmp-')) {
        if (change === '替换') {
          fs.writeFileSync(input + '.next', data);
          fs.utimesSync(input + '.next', previous.atime, previous.mtime);
          fs.renameSync(input + '.next', input);
        } else {
          fs.writeFileSync(input, data);
          fs.utimesSync(input, 1, 1);
        }
      }
      return open(file, flags, ...rest);
    });
    assert.throws(() => concatenateAudioFiles([input], output), /片段在拼接时已改变/);
    assert.strictEqual(fs.readFileSync(output, 'utf8'), 'previous');
    assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('.tmp-')));
  });
}

test('无片头时用三种停顿拼接，相邻字幕界限落在对应的实际帧上', t => {
  const { dir, entries } = setupEntries(t, [7, 3, 9, 4, 6]);
  const texts = ['书里记的数目靠谱吗？', '它来自附录里的清单。', '还有读者关心保存的方法——', '换个角度，看纸张留下的痕迹。', '为什么会这样？'];
  const speech = entries.map((entry, i) => {
    entry.text = texts[i];
    const bytes = fs.readFileSync(entry.filePath);
    bytes[bytes.length - 1] = i + 1;
    fs.writeFileSync(entry.filePath, bytes);
    return bytes;
  });
  const timeline = buildSentenceTimeline(entries);
  const output = path.join(dir, 'full.mp3');
  concatenateAudioFiles(entries.map(entry => entry.filePath), output, timeline.mergeOptions);
  const gapFrames = [0, 8, 18, 23, 18];
  const expected = Buffer.concat(speech.flatMap((bytes, i) => [makeMp3(gapFrames[i]), bytes]));
  assert.deepEqual(fs.readFileSync(output), expected);
  assert.equal(timeline.sentenceGap, undefined);
  for (const [index, sentence] of timeline.sentences.entries()) {
    const previousEnd = index ? timeline.sentences[index - 1].endTime : 0;
    approx(sentence.startTime, previousEnd + gapFrames[index] * 0.024);
  }
  approx(timeline.totalDuration, analyzeMp3(expected).durationSeconds);
});

test('2.4 秒片头在第一句前直接拼入，Xing 帧数、定位表和字幕计入同一片头与停顿', t => {
  const { dir, entries } = setupEntries(t, [5, 7, 4]);
  entries[0].text = '那是什么？';
  const introPath = path.join(dir, 'intro.mp3');
  const intro = makeMp3(100, { header: Buffer.from([0xff, 0xf3, 0x84, 0xc0]), frameSize: 192 });
  const introTag = makeMp3(1);
  introTag.write('Info', 13);
  fs.writeFileSync(introPath, Buffer.concat([introTag, intro]));
  const timeline = buildSentenceTimeline(entries, { introPath });
  fs.unlinkSync(introPath);
  const output = path.join(dir, 'full.mp3');
  concatenateAudioFiles(entries.map(entry => entry.filePath), output, timeline.mergeOptions);
  const bytes = fs.readFileSync(output);
  const analysis = analyzeMp3(bytes);
  assert.equal(bytes.toString('ascii', 13, 17), 'Xing');
  assert.equal(bytes.readUInt32BE(21), 100 + 5 + 8 + 7 + 18 + 4);
  assert.equal(bytes.readUInt32BE(21), analysis.frameCount);
  assert.equal(bytes.readUInt32BE(25), bytes.length);
  const seekHeaderLength = analysis.format.frameOffset;
  assert.deepEqual(bytes.subarray(seekHeaderLength), Buffer.concat([intro, makeMp3(42)]));
  for (let percent = 1; percent < 100; percent++) {
    const frame = Math.floor(analysis.frameCount * percent / 100);
    const offset = seekHeaderLength + Math.min(frame, 100) * 192 + Math.max(frame - 100, 0) * 144;
    assert.equal(bytes[29 + percent], Math.floor(256 * offset / bytes.length));
  }
  approx(timeline.sentences[0].startTime, 2.4);
  approx(timeline.sentences[1].startTime, (100 + 5 + 8) * 0.024);
  approx(timeline.sentences[2].startTime, (100 + 5 + 8 + 7 + 18) * 0.024);
  approx(timeline.totalDuration, analysis.durationSeconds);
});

test('可选片头缺失、无效、超出时长或与 TTS 格式不兼容时从人声开始', t => {
  const { dir, entries } = setupEntries(t, [2]);
  const introPath = path.join(dir, 'intro.mp3');
  const out = path.join(dir, 'full.mp3');
  const speech = fs.readFileSync(entries[0].filePath);
  for (const intro of [null, Buffer.from('bad'), makeMp3(83), makeMp3(126),
    makeMp3(100, { header: HEADER_48K, frameSize: FRAME_SIZE_48K })]) {
    if (intro) fs.writeFileSync(introPath, intro);
    const timeline = buildSentenceTimeline(entries, { introPath });
    concatenateAudioFiles(entries.map(entry => entry.filePath), out, timeline.mergeOptions);
    assert.equal(timeline.sentences[0].startTime, 0);
    assert.deepEqual(fs.readFileSync(out), speech);
  }
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === introPath) fs.unlinkSync(file);
    return read(file, ...args);
  });
  assert.equal(buildSentenceTimeline(entries, { introPath }).sentences[0].startTime, 0);
});

const introDir = path.resolve(__dirname, '../assets/audio');
const introProfiles = [
  { name: 'intro.mp3', sampleRate: 24000, channels: 1, bitrate: 48000, header: HEADER_24K },
  { name: 'intro-32k-mono.mp3', sampleRate: 32000, channels: 1, bitrate: 128000, header: Buffer.from([0xff, 0xfb, 0x98, 0xc0]) },
  { name: 'intro-24k-stereo.mp3', sampleRate: 24000, channels: 2, bitrate: 128000, header: Buffer.from([0xff, 0xf3, 0xc4, 0x00]) },
];

for (const { name, sampleRate, channels, bitrate, header } of introProfiles) {
  test(name + ' 是无标签的纯 MP3，开启片头后按规格选入成品并按帧顺延两句字幕', t => {
    const asset = path.join(introDir, name);
    const stat = fs.lstatSync(asset);
    assert.ok(stat.isFile() && stat.size <= 256 * 1024);
    const intro = fs.readFileSync(asset);
    const analysis = analyzeMp3(intro);
    assert.equal(analysis.ok, true);
    assert.equal(analysis.format.frameOffset, 0, '开头不能有 Xing、Info 或 VBRI 定位帧');
    let offset = 0;
    for (let i = 0; i < analysis.frameCount; i++) {
      const frame = parseFrameHeader(intro, offset);
      assert.ok(frame, '必须从第一个字节起连续包含完整音频帧');
      assert.equal(frame.sampleRate, sampleRate);
      assert.equal(frame.bitrate, bitrate);
      const header = intro.subarray(offset, offset + 4);
      assert.equal((header[3] >> 6) === 3 ? 1 : 2, channels);
      const tag = offset + xingOffset(header, frame.versionBits);
      for (const pos of header[1] & 1 ? [tag] : [tag, tag + 2]) {
        assert.doesNotMatch(intro.toString('latin1', pos, pos + 4), /^(Xing|Info)$/);
      }
      assert.notEqual(intro.toString('latin1', offset + 36, offset + 40), 'VBRI');
      offset += frame.frameLength;
    }
    assert.equal(offset, intro.length, '最后一帧后不能有 ID3 或其他数据');
    const frameSeconds = analysis.format.samplesPerFrame / sampleRate;
    const introSeconds = analysis.frameCount * frameSeconds;
    assert.ok(introSeconds >= 2 && introSeconds <= 3);

    const speech = { header, frameSize: parseFrameHeader(header, 0).frameLength };
    const { dir, entries } = setupEntries(t, [7, 11], speech);
    const timeline = buildSentenceTimeline(entries, { includeIntro: true });
    const file = path.join(dir, 'full.mp3');
    concatenateAudioFiles(entries.map(entry => entry.filePath), file, timeline.mergeOptions);
    const merged = fs.readFileSync(file);
    const gapFrames = Math.ceil(SENTENCE_GAP_SECONDS / frameSeconds);
    assert.deepEqual(merged, Buffer.concat([intro, makeMp3(7 + gapFrames + 11, speech)]));
    const [first, second] = timeline.sentences;
    approx(first.startTime, introSeconds);
    approx(first.endTime, introSeconds + 7 * frameSeconds);
    approx(second.startTime, first.endTime + gapFrames * frameSeconds);
    approx(second.endTime, second.startTime + 11 * frameSeconds);
    approx(second.endTime, timeline.totalDuration);
    approx(timeline.totalDuration, analyzeMp3(merged).durationSeconds);
  });
}

test('逐句合成默认从人声开始，显式开启片头才顺延首句', async t => {
  const { dir } = setupEntries(t, []);
  const audio = makeMp3(5);
  const provider = { id: 'offline', model: 'fixture', synthesizeToFile({ outputPath }) {
    fs.writeFileSync(outputPath, audio);
    return { bytes: audio.length, duration: 0.12 };
  } };
  const lines = [{ speaker: '小晓', text: '我们从这里说起。' }];
  for (const options of [{}, { includeIntro: true }]) {
    const result = await synthesizeDialogueScript(lines, dir, undefined, { provider, ...options });
    const output = path.join(dir, 'full.mp3');
    concatenateAudioFiles(result.dialogue.map(line => line.filePath), output, result.mergeOptions);
    const intro = options.includeIntro ? fs.readFileSync(path.join(introDir, 'intro.mp3')) : Buffer.alloc(0);
    assert.deepEqual(fs.readFileSync(output), Buffer.concat([intro, audio]));
    approx(result.dialogue[0].startTime, options.includeIntro ? analyzeMp3(intro).durationSeconds : 0);
  }
});

test('未覆盖的格式从人声开始，已有预置片头也不覆盖显式路径', t => {
  const { entries, dir } = setupEntries(t, [4], { header: HEADER_48K, frameSize: FRAME_SIZE_48K });
  const output = path.join(dir, 'full.mp3');
  const checkSpeechOnly = options => {
    const timeline = buildSentenceTimeline(entries, options);
    assert.equal(timeline.sentences[0].startTime, 0);
    concatenateAudioFiles([entries[0].filePath], output, timeline.mergeOptions);
    assert.deepEqual(fs.readFileSync(output), fs.readFileSync(entries[0].filePath));
  };
  checkSpeechOnly({ includeIntro: true });
  const speech = { header: introProfiles[1].header, frameSize: 576 };
  fs.writeFileSync(entries[0].filePath, makeMp3(4, speech));
  const introPath = path.join(dir, 'custom.mp3');
  checkSpeechOnly({ introPath });
  fs.writeFileSync(introPath, makeMp3(100)); // 24 kHz 与当前人声不兼容
  checkSpeechOnly({ introPath });
  const custom = makeMp3(63, speech);
  fs.writeFileSync(introPath, custom);
  checkSpeechOnly({ includeIntro: false, introPath });
  const timeline = buildSentenceTimeline(entries, { introPath });
  assert.deepEqual(timeline.mergeOptions.introAudio, custom);
  approx(timeline.sentences[0].startTime, 63 * 1152 / 32000);
});

test('旧安装仅有 intro.mp3 时继续校验实际格式，兼容才拼入', t => {
  const speech = { header: introProfiles[1].header, frameSize: 576 };
  const { dir, entries } = setupEntries(t, [5], speech);
  // 在临时目录模拟旧资源树，仓库内的三个片头保持只读。
  for (const method of ['lstatSync', 'readFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) => original(
      path.dirname(file) === introDir ? path.join(dir, path.basename(file)) : file, ...args));
  }
  const legacy = path.join(dir, 'intro.mp3');
  fs.writeFileSync(legacy, makeMp3(100));
  assert.equal(buildSentenceTimeline(entries, { includeIntro: true }).sentences[0].startTime, 0);
  const compatible = makeMp3(64, speech);
  fs.writeFileSync(legacy, compatible);
  const timeline = buildSentenceTimeline(entries, { includeIntro: true });
  assert.deepEqual(timeline.mergeOptions.introAudio, compatible);
  approx(timeline.sentences[0].startTime, 64 * 1152 / 32000);
});

test('MPEG-1、2、2.5 Layer III 逐帧计时，无兼容片头时从零开始', t => {
  for (const [header, frameSize, seconds] of [
    [HEADER_48K, FRAME_SIZE_48K, 1152 / 48000],
    [Buffer.from([0xff, 0xf3, 0x68, 0xc0]), 216, 576 / 16000],
    [Buffer.from([0xff, 0xe3, 0x64, 0xc0]), 288, 576 / 12000],
  ]) {
    const { entries } = setupEntries(t, [5, 6], { header, frameSize });
    const timeline = buildSentenceTimeline(entries, { includeIntro: true });
    assert.equal(timeline.mergeOptions.introAudio, undefined);
    assert.equal(timeline.sentences[0].startTime, 0);
    approx(timeline.totalDuration, 11 * seconds + timeline.sentenceGap);
  }
});
