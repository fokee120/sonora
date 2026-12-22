import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { TransferSlots } from '../ytmusic/transferSlots.js';
import { cachedProgressivePrefix, rememberProgressivePrefix, resolveProgressiveAudio } from './ProgressiveAudio.js';
import { extendAudioPrefix, indexedPrefixLength, readAudioIndexPrefix } from './AudioSegments.js';
import { warmNativeMp3Sections } from './NativeAudio.js';

const prefixSlots = new TransferSlots(4, 16);
const MAX_PREFIX = 768 * 1024;
export const audioCacheGeneration = randomUUID();

export async function sendAudioPrefix(req: Request, res: Response, video: string) {
  if (!/^[\w-]{11}$/.test(video)) return res.sendStatus(400);
  const requested = req.query.seconds;
  if (requested !== undefined && requested !== '5' && requested !== '15') return res.sendStatus(400);
  const seconds = requested === '5' ? 5 : 15;
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
  let release: (() => void) | undefined;
  try {
    release = await prefixSlots.acquire(signal);
    const source = await resolveProgressiveAudio(video, signal);
    const { size, duration } = source;
    if (source.format !== 'm4a' || !Number.isFinite(duration) || duration <= seconds || size < 2) return res.sendStatus(422);

    const receipt = (length: number, expires: number) => {
      res.set({
        'Cache-Control': 'no-store',
        'X-Audio-Asset': audioCacheGeneration + '.' + video,
        'X-Audio-Prefix-Bytes': String(length),
        'X-Audio-Expires': String(expires),
      }).sendStatus(204);
    };
    const cached = cachedProgressivePrefix(source);
    if (cached) {
      const length = indexedPrefixLength(cached.bytes, seconds);
      if (length && length <= cached.bytes.length) {
        // The source bytes are warm; make sure the encoded head is too.
        warmNativeMp3Sections(source);
        return receipt(length, cached.expires);
      }
    }

    const index = await readAudioIndexPrefix(source, signal);
    const length = indexedPrefixLength(index, seconds);
    if (!length || length > MAX_PREFIX || length >= size) return res.sendStatus(422);
    // Section 0 encodes ~6.4s of audio; fetching that span in this same
    // round trip keeps the background encode below from paying a second
    // upstream fetch for the tail of its input. The receipt still reports
    // only the requested prefix length.
    const warmLength = Math.min(MAX_PREFIX, indexedPrefixLength(index, 7) ?? length);
    const prefix = await extendAudioPrefix(source, index, Math.max(length, warmLength), signal);
    const { expires } = rememberProgressivePrefix(source, prefix);
    // Warming only the m4a head left the first play waiting on ffmpeg to
    // encode section 0. Encode it now, in the background, from the prefix
    // bytes just cached; the tap then starts from a ready section.
    warmNativeMp3Sections(source);
    receipt(length, expires);
  } catch (error) {
    if (!res.destroyed) res.sendStatus((error as { status?: number }).status === 503 ? 503 : 422);
  } finally {
    release?.();
  }
}
