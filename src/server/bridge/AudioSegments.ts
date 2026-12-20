import { cachedProgressivePrefix, openAudioRange, readExactAudioRange, rememberProgressivePrefix, type ProgressiveAudioSource } from './ProgressiveAudio.js';

const INDEX_PROBE_BYTES = 8192;
const MAX_INDEX_BYTES = 192 * 1024;

function locateIndex(data: Buffer) {
  let hasFileType = false;
  let hasMovie = false;
  for (let begin = 0; begin + 8 <= data.length;) {
    const length = data.readUInt32BE(begin);
    if (length < 8) return;
    const end = begin + length;
    if (end > data.length) return { needed: end };
    const type = data.toString('ascii', begin + 4, begin + 8);
    if (type === 'sidx') return { begin, end, hasInitialization: hasFileType && hasMovie };
    if (type === 'ftyp') hasFileType = true;
    if (type === 'moov') hasMovie = true;
    if (type === 'moof' || type === 'mdat') return;
    begin = end;
  }
}

export function parseAudioIndex(data: Buffer) {
  const box = locateIndex(data);
  if (!box || !('begin' in box) || box.begin === undefined) return;
  const { begin, end } = box;
  const version = data[begin + 8];
  const wide = version === 1;
  const countAt = begin + (wide ? 38 : 30);
  if (version > 1 || countAt + 2 > end) return;
  const scale = data.readUInt32BE(begin + 16);
  if (!scale) return;
  const gap = wide ? Number(data.readBigUInt64BE(begin + 28)) : data.readUInt32BE(begin + 24);
  let offset = end + gap;
  let time = 0;
  const count = data.readUInt16BE(countAt);
  if (countAt + 2 + count * 12 > end) return;
  const segments: { offset: number; size: number; time: number; ticks: number }[] = [];
  for (let i = countAt + 2; i < countAt + 2 + count * 12; i += 12) {
    const size = data.readUInt32BE(i);
    const ticks = data.readUInt32BE(i + 4);
    if (!ticks || !size || size >= 0x80000000 || !Number.isSafeInteger(offset + size)) return;
    segments.push({ offset, size, time, ticks });
    offset += size;
    time += ticks;
  }
  return { scale, segments, initialization: box.hasInitialization ? data.subarray(0, begin) : undefined };
}

/** Estimate a timed cache prefix using the byte/time ratio of its last segment. */
export function indexedPrefixLength(data: Buffer, seconds = 15): number | undefined {
  const index = parseAudioIndex(data);
  if (!index) return;
  const time = seconds * index.scale;
  const segment = index.segments.find(part => time <= part.time + part.ticks);
  if (segment) return segment.offset + Math.ceil(segment.size * (time - segment.time) / segment.ticks);
}

export async function extendAudioPrefix(source: ProgressiveAudioSource, prefix: Buffer, length: number, signal: AbortSignal) {
  if (length <= prefix.length) return prefix;
  const extra = await openAudioRange(source.url, prefix.length, length - 1, signal, source.size);
  return Buffer.concat([prefix, await readExactAudioRange(extra.body, extra.length)]);
}

export async function readAudioIndexPrefix(source: ProgressiveAudioSource, signal: AbortSignal) {
  const cached = cachedProgressivePrefix(source)?.bytes;
  let prefix = await extendAudioPrefix(source, cached ?? Buffer.alloc(0), Math.min(source.size, INDEX_PROBE_BYTES), signal);
  const box = locateIndex(prefix);
  // Large indexes may extend past the initial probe.
  if (box?.needed && box.needed <= Math.min(source.size, MAX_INDEX_BYTES)) {
    prefix = await extendAudioPrefix(source, prefix, box.needed, signal);
  }
  if (prefix !== cached) rememberProgressivePrefix(source, prefix);
  return prefix;
}

/** Resume an indexed fragmented M4A with its headers and the chosen media fragment. */
export function indexedAudioStart(data: Buffer, size: number, seconds: number) {
  const index = parseAudioIndex(data);
  if (!index?.initialization) return;
  const time = seconds * index.scale;
  const segment = index.segments.find(part => time < part.time + part.ticks);
  // Reading from zero is cheaper when the target is in the first fragment.
  if (!segment || segment.time === 0 || segment.offset + segment.size > size) return;
  return { initialization: index.initialization, offset: segment.offset, time: segment.time / index.scale };
}
