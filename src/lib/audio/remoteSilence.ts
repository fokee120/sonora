// Silent MPEG-2 Layer III frame encoded at 24 kHz, mono, 16 kbit/s without
// a bit reservoir. Identical frames can be joined without an encoder.
const frame = Uint8Array.from(atob('//MkxAAAAANIAAAAAExBTUUzLjEwMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), value => value.charCodeAt(0));
const secondsPerFrame = 576 / 24000;
const framesPerChunk = 250;
const chunk = new Uint8Array(frame.length * framesPerChunk);
for (let index = 0; index < framesPerChunk; index++) chunk.set(frame, index * frame.length);
const silentChunk = new Blob([chunk]);

export function remoteSilence(seconds: number) {
  const count = Math.ceil(seconds / secondsPerFrame);
  const parts: BlobPart[] = Array.from({ length: Math.floor(count / framesPerChunk) }, () => silentChunk);
  parts.push(chunk.subarray(0, (count % framesPerChunk) * frame.length));
  return new Blob(parts, { type: 'audio/mpeg' });
}
