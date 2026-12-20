import {test} from 'node:test';import assert from 'node:assert/strict';import {parseYoutubeResults} from '../src/server/ytmusic/youtubeSearch.js';import {sortPlaylistTracks} from '../src/lib/playlistOrder.js';
import { cachedSearchYoutubeMusic } from '../src/lib/ytmusic/youtubeMusic.js';
test('YouTube parses uploads, preserves title punctuation and excludes ads, live streams and duplicates',()=>{const video={videoId:'abcdefghijk',title:{runs:[{text:'A } midnight "song"'}]},ownerText:{runs:[{text:'The channel'}]},lengthText:{simpleText:'1:02:03'},thumbnail:{thumbnails:[{url:'https://example.com/small'},{url:'https://example.com/large'}]}};const data={contents:{twoColumnSearchResultsRenderer:{primaryContents:{contents:[{videoRenderer:video},{videoRenderer:video},{videoRenderer:{...video,videoId:'livevideo00',lengthText:undefined}},{adSlotRenderer:{videoRenderer:{...video,videoId:'advertising'}}}]}}}};const songs=parseYoutubeResults('<script>var ytInitialData = '+JSON.stringify(data)+';</script>');assert.equal(songs.length,1);assert.equal(songs[0].durationSeconds,3723);assert.equal(songs[0].title,'A } midnight "song"');assert.equal(songs[0].artist,'The channel');assert.equal(songs[0].thumbnailUrl,'https://example.com/large');assert.throws(()=>parseYoutubeResults('<html>Consent</html>'),/did not return/);});
test('custom order appends newly added songs without changing date or alphabetical orders',()=>{const tracks=['b','c','a','d'].map((id,i)=>({id,title:id,artist:id,album:id,duration:1,cloudKey:id}));const custom=['a','b','c'];assert.deepEqual(sortPlaylistTracks(tracks,'custom',custom).map(t=>t.id),['a','b','c','d']);assert.deepEqual(sortPlaylistTracks(tracks,'date-old',custom).map(t=>t.id),['b','c','a','d']);assert.deepEqual(sortPlaylistTracks(tracks,'date-new',custom).map(t=>t.id),['d','a','c','b']);assert.deepEqual(sortPlaylistTracks(tracks,'title',custom).map(t=>t.id),['a','b','c','d']);assert.deepEqual(tracks.map(t=>t.id),['b','c','a','d']);});

function songResponse(title: string) {
  return Response.json({ songs: [{ videoId: 'abcdefghijk', title, artist: 'Fixture', durationSeconds: 30 }] });
}

test('matching searches share a request without sharing their cancellation', async t => {
  const requests: { signal?: AbortSignal | null; respond: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (_input: RequestInfo | URL, options?: RequestInit) =>
    new Promise<Response>(respond => requests.push({ signal: options?.signal, respond })));
  const cancelled = new AbortController();
  const first = cachedSearchYoutubeMusic('shared request fixture', 'songs', cancelled.signal);
  const firstRejected = assert.rejects(first, { name: 'AbortError' });
  const second = cachedSearchYoutubeMusic(' Shared request fixture ', 'songs', new AbortController().signal);
  const importSearch = cachedSearchYoutubeMusic('shared request fixture');
  cancelled.abort();
  for (const request of requests) request.respond(songResponse('Shared result'));
  await firstRejected;
  assert.equal((await second)[0].title, 'Shared result');
  assert.equal((await importSearch)[0].title, 'Shared result');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal?.aborted, false);
  await assert.rejects(cachedSearchYoutubeMusic('shared request fixture', 'songs', cancelled.signal), { name: 'AbortError' });
});

test('the last cancellation ends a search and a retry can start immediately', async t => {
  const requests: { signal?: AbortSignal | null; respond: (response: Response) => void }[] = [];
  t.mock.method(globalThis, 'fetch', (_input: RequestInfo | URL, options?: RequestInit) =>
    new Promise<Response>(respond => requests.push({ signal: options?.signal, respond })));
  const caller = new AbortController();
  const stopped = assert.rejects(cachedSearchYoutubeMusic('retry fixture', 'songs', caller.signal), { name: 'AbortError' });
  caller.abort();
  const retry = cachedSearchYoutubeMusic('retry fixture');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal?.aborted, true);
  requests[1].respond(songResponse('Latest result'));
  assert.equal((await retry)[0].title, 'Latest result');
  requests[0].respond(songResponse('Discarded result'));
  await stopped;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal((await cachedSearchYoutubeMusic('retry fixture'))[0].title, 'Latest result');
  assert.equal(requests.length, 2);
});
