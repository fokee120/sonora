import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeDataUrl, httpRequest } from '../src/lib/innertube/transport.js';

// Regression: synced profile/playlist covers are data:image/...;base64 URLs.
// Sending one through CapacitorHttp aborted the iOS app (URLSession returns a
// plain URLResponse for data:, Capacitor force-casts to HTTPURLResponse).
// httpRequest must decode data: locally and never hand it to native HTTP.

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

test('decodeDataUrl parses base64 image data URLs', () => {
  const decoded = decodeDataUrl(PNG_1PX);
  assert.ok(decoded);
  assert.equal(decoded.contentType, 'image/png');
  assert.ok(decoded.bytes.byteLength > 0);
  assert.deepEqual([...decoded.bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('decodeDataUrl returns null for http URLs and decodes plain text', () => {
  assert.equal(decodeDataUrl('https://example.com/a.png'), null);
  const decoded = decodeDataUrl('data:text/plain,hello%20world');
  assert.equal(new TextDecoder().decode(decoded!.bytes), 'hello world');
});

test('httpRequest serves data: artwork as a Blob without native HTTP', async () => {
  const result = await httpRequest<Blob>({ url: PNG_1PX, responseType: 'blob' });
  assert.equal(result.status, 200);
  assert.equal(result.headers['content-type'], 'image/png');
  assert.ok(result.data instanceof Blob);
  assert.equal(result.data.type, 'image/png');
  assert.ok(result.data.size > 0);
});

test('httpRequest serves data: text and json', async () => {
  const text = await httpRequest<string>({ url: 'data:text/plain,hi', responseType: 'text' });
  assert.equal(text.data, 'hi');
  const json = await httpRequest<any>({ url: 'data:application/json,{"a":1}', responseType: 'json' });
  assert.deepEqual(json.data, { a: 1 });
});
