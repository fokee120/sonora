import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import ipaddr from 'ipaddr.js';

const maxEpisodeBytes = 384 * 1024 * 1024;
const globalIPv6 = ipaddr.IPv6.parse('2000::');

async function openAudio(value: string, signal: AbortSignal): Promise<IncomingMessage> {
  let url = new URL(value);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hostname.startsWith('[') || isIP(url.hostname)) {
      throw new Error('Invalid podcast audio origin.');
    }
    const addresses = (await lookup(url.hostname, { all: true })).filter(({ address }) => {
      const ip = ipaddr.parse(address);
      return ip.range() === 'unicast' && (ip instanceof ipaddr.IPv4 || ip.match(globalIPv6, 3));
    });
    signal.throwIfAborted();
    if (!addresses.length) throw new Error('Podcast audio origin is unavailable.');

    // Connect to the vetted DNS answers while retaining the publisher's TLS hostname.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = get(url, {
        signal, agent: false,
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, addresses[0].family);
        },
        headers: { Accept: 'audio/*, application/octet-stream', 'Accept-Encoding': 'identity' },
      }, resolve);
      request.on('error', reject);
      request.setTimeout(20_000, () => request.destroy(new Error('Podcast audio host timed out.')));
    });
    if (response.statusCode === 200) return response;
    response.destroy();
    if (!response.statusCode || ![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) break;
    url = new URL(response.headers.location, url);
  }
  throw new Error('Podcast audio could not be fetched.');
}

export async function transferPodcastAudio(url: string, res: Response, signal: AbortSignal) {
  const upstream = await openAudio(url, signal);
  const contentType = (upstream.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const length = Number(upstream.headers['content-length']);
  if (!/^(audio\/[^/]+|application\/(octet-stream|mp4|ogg)|video\/mp4)$/i.test(contentType) || length > maxEpisodeBytes) {
    upstream.destroy();
    throw new Error('This podcast audio file is unsupported or too large.');
  }
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', 'attachment');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (length > 0) res.setHeader('Content-Length', length);
  await pipeline(upstream, async function* (chunks) {
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > maxEpisodeBytes) throw new Error('Podcast audio exceeds the download limit.');
      yield chunk;
    }
  }, res, { signal });
}
