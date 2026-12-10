const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const {
  extractMp3Body, parseFrameHeader, xingOffset,
  analyzeMp3,
  compatibleFrameFormat,
  buildSilenceFrameCount,
  planSentenceGaps,
  SENTENCE_GAP_SECONDS,
} = require('./mp3Utils');

// Give VBR players one seek table for the whole programme, including sentence gaps.
function buildSeekTable(format, frames, audioBytes, frameLengths) {
  const header = Buffer.from(format.rawHeader);
  header[1] |= 1; // no CRC
  header[2] = (14 << 4) | (header[2] & 0x0c); // a legal frame large enough for the TOC
  const tag = Buffer.alloc(parseFrameHeader(header, 0).frameLength);
  header.copy(tag);
  const pos = xingOffset(header, format.versionBits);
  tag.write('Xing', pos);
  tag.writeUInt32BE(7, pos + 4); // frames, bytes, TOC
  tag.writeUInt32BE(frames, pos + 8);
  const bytes = audioBytes + tag.length;
  tag.writeUInt32BE(bytes, pos + 12);
  let offset = 0, index = 0;
  for (let percent = 1; percent < 100; percent++) {
    const target = Math.floor(frames * percent / 100);
    while (index < target) {
      offset += frameLengths.next().value;
      index++;
    }
    tag[pos + 16 + percent] = Math.floor(256 * (tag.length + offset) / bytes);
  }
  return tag;
}

function* mergedFrameLengths(segments) {
  for (const segment of segments) {
    for (let i = 0; i < segment.gapFrames; i++) yield segment.silence.length / segment.gapFrames;
    yield* segment.frameLengths;
  }
}

function writeAll(fd, buffer, length = buffer.length) {
  for (let offset = 0; offset < length;) {
    const written = fs.writeSync(fd, buffer, offset, length - offset);
    if (!written) throw new Error('无法写入完整拼接音频');
    offset += written;
  }
}

function copySegment(segment, output, buffer) {
  const input = fs.openSync(segment.filePath, 'r');
  try {
    const verifySegment = () => {
      const current = fs.fstatSync(input, { bigint: true });
      if (['dev', 'ino', 'size', 'mtimeNs'].some(key => current[key] !== segment.stat[key])) {
        throw new Error(`音频片段在拼接时已改变：${path.basename(segment.filePath)}`);
      }
    };
    verifySegment();
    for (let offset = 0; offset < segment.bodyLength;) {
      const read = fs.readSync(input, buffer, 0, Math.min(buffer.length, segment.bodyLength - offset), segment.frameOffset + offset);
      if (!read) throw new Error(`音频片段在拼接时被截断：${path.basename(segment.filePath)}`);
      writeAll(output, buffer, read);
      offset += read;
    }
    verifySegment();
  } finally {
    fs.closeSync(input);
  }
}

function inspectSegment(raw, name) {
  const frameLengths = [];
  const { ok, format, variableBitrate } = analyzeMp3(raw, { onFrame: length => frameLengths.push(length) });
  if (!ok) throw new Error(`音频片段不是有效 MP3，拒绝拼接：${name}`);
  const body = extractMp3Body(raw).subarray(format.frameOffset);
  return { format, variableBitrate, frameLengths, frameOffset: body.byteOffset - raw.byteOffset, bodyLength: body.length };
}

function readSegment(filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`音频片段缺失，拒绝拼接：${path.basename(filePath)}`);
  const input = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(input, { bigint: true });
    return { filePath, stat, ...inspectSegment(fs.readFileSync(input), path.basename(filePath)) };
  } finally {
    fs.closeSync(input);
  }
}

/** Strip per-file tags and interleave speech with the same frame-quantized pauses used for captions. */
function concatenateAudioFiles(filePaths, outputFilePath, { gapSeconds = SENTENCE_GAP_SECONDS, pauses, introAudio } = {}) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error('没有可拼接的音频片段');
  }
  const segments = filePaths.map(readSegment);
  const format = segments[0].format;
  const timing = pauses ?? planSentenceGaps(format, Array(segments.length - 1).fill(gapSeconds), gapSeconds);
  if (timing.gaps.length !== segments.length - 1) throw new Error('句间停顿数量与台词不一致');
  for (const [index, segment] of segments.entries()) {
    segment.gapFrames = index === 0 ? 0 : timing.gaps[index - 1].frameCount;
  }
  if (introAudio) {
    const intro = inspectSegment(introAudio, 'intro.mp3');
    // Keep the exact intro measured for this timeline, even if the asset changes during synthesis.
    intro.audio = introAudio.subarray(intro.frameOffset, intro.frameOffset + intro.bodyLength);
    intro.gapFrames = 0;
    segments.unshift(intro);
  }

  let frames = 0, audioBytes = 0, variableBitrate = false;
  const silenceByFrames = new Map();
  for (const segment of segments) {
    if (!compatibleFrameFormat(segment.format, format)) {
      throw new Error(`音频片段编码格式与其他片段不一致，拒绝拼接：${path.basename(segment.filePath || 'intro.mp3')}`);
    }
    if (!silenceByFrames.has(segment.gapFrames)) {
      silenceByFrames.set(segment.gapFrames, buildSilenceFrameCount(format, segment.gapFrames));
    }
    segment.silence = silenceByFrames.get(segment.gapFrames);
    frames += segment.frameLengths.length + segment.gapFrames;
    audioBytes += segment.bodyLength + (segment.silence?.length ?? 0);
    if (segment.variableBitrate || format.bitrateIdx !== segment.format.bitrateIdx) variableBitrate = true;
  }
  const xing = variableBitrate ? buildSeekTable(format, frames, audioBytes, mergedFrameLengths(segments)) : null;

  // Publish only after every write succeeds, preserving any existing output on failure.
  const temp = path.join(path.dirname(outputFilePath), `.tmp-${randomUUID()}`);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const output = fs.openSync(temp, 'wx');
  try {
    try {
      if (xing) writeAll(output, xing);
      for (const segment of segments) {
        if (segment.silence) writeAll(output, segment.silence);
        if (segment.audio) writeAll(output, segment.audio);
        else copySegment(segment, output, buffer);
      }
    } finally {
      fs.closeSync(output);
    }
    fs.renameSync(temp, outputFilePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }

  return {
    success: true,
    filePath: outputFilePath,
    fileSize: audioBytes + (xing?.length ?? 0),
    skippedCount: 0,
    totalFiles: filePaths.length,
    sentenceGap: timing.sentenceGap,
    sentenceGapFrames: timing.sentenceGapFrames,
  };
}

module.exports = {
  concatenateAudioFiles,
};
