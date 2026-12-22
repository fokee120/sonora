import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeCollections, sanitizeTrack } from '../src/lib/librarySanitize.js';

// Regression: a synced playlist record without `title` (legacy `name` shape)
// threw in PlaylistCover (playlist.title.slice) during render and, with no
// error boundary, blanked the whole app seconds after boot when sync landed.
test('playlist without title is normalized instead of crashing render', () => {
  const clean = sanitizeCollections({
    playlists: {
      legacy: { id: 'legacy', name: 'Old Mix', trackIds: ['ytm:abc'] },
      bare: { id: 'bare' },
      broken: 'nope',
    },
  });
  assert.equal(clean.playlists.legacy.title, 'Old Mix');
  assert.deepEqual(clean.playlists.legacy.trackIds, ['ytm:abc']);
  assert.equal(clean.playlists.bare.title, 'Untitled playlist');
  assert.deepEqual(clean.playlists.bare.trackIds, []);
  assert.equal(clean.playlists.broken, undefined);
});

test('tracks/history/albums/artists/favorites are made render-safe', () => {
  const clean = sanitizeCollections({
    tracks: {
      'ytm:abc': { id: 'ytm:abc', source: 'ytmusic' },
      junk: 42,
    },
    history: { h1: { id: 'h1', track: { id: 'ytm:abc' } } },
    albums: { a1: { id: 'a1', name: 'Alb', tracks: [{ id: 'ytm:abc' }, null] } },
    artists: { r1: { id: 'r1', title: 'Singer' } },
    favorites: { 'ytm:abc': {} },
    preferences: { listening: { favouriteGenres: 'indie' } },
  });
  assert.equal(clean.tracks['ytm:abc'].title, 'Unknown title');
  assert.equal(clean.tracks['ytm:abc'].cloudKey, '');
  assert.equal(clean.tracks.junk, undefined);
  assert.equal(clean.history.h1.playedAt, 0);
  assert.equal(clean.history.h1.track.title, 'Unknown title');
  assert.equal(clean.albums.a1.title, 'Alb');
  assert.equal(clean.albums.a1.tracks.length, 1);
  assert.equal(clean.artists.r1.name, 'Singer');
  assert.equal(clean.favorites['ytm:abc'].trackId, 'ytm:abc');
  assert.deepEqual(clean.preferences.listening.favouriteGenres, []);
  assert.deepEqual(clean.preferences.listening.vibes, []);
});

test('well-formed records pass through unchanged', () => {
  const track = {
    id: 'ytm:dQw4w9WgXcQ', title: 'Song', artist: 'Artist', album: 'Album',
    duration: 213, cloudKey: 'ytmusic://dQw4w9WgXcQ', source: 'ytmusic',
    sourceId: 'dQw4w9WgXcQ', artworkUrl: 'https://i.ytimg.com/vi/x/hq.jpg',
  };
  assert.deepEqual(sanitizeTrack(track), track);
  assert.deepEqual(sanitizeCollections(null), {});
  assert.deepEqual(sanitizeCollections(undefined), {});
});
