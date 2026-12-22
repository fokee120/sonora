/**
 * Synced library records are trusted blindly by the UI (playlist.title.slice,
 * track.cloudKey.startsWith, trackIds.map, ...). One legacy/malformed record
 * arriving from the server — or resurrected by the first-connect union merge —
 * throws during render and, with no error boundary, blanks the whole app a
 * few seconds after boot when sync lands. Normalize at ingress so bad records
 * degrade to placeholders instead of killing the app. Sanitized records also
 * diff against the server baseline, so the fix self-heals back upstream.
 */

type Collections = Record<string, Record<string, any>>;

const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback);
const num = (value: unknown, fallback = 0) => (Number.isFinite(value) ? Number(value) : fallback);

export function sanitizeTrack(value: unknown, fallbackId = ''): Record<string, any> | null {
  if (!isRecord(value)) return null;
  const track = { ...value };
  track.id = str(track.id, fallbackId);
  if (!track.id) return null;
  track.title = str(track.title, 'Unknown title');
  track.artist = str(track.artist, 'Unknown artist');
  track.album = str(track.album);
  track.cloudKey = str(track.cloudKey);
  track.duration = num(track.duration);
  if (typeof track.artworkUrl !== 'string') delete track.artworkUrl;
  return track;
}

function sanitizePlaylist(value: unknown, fallbackId: string): Record<string, any> | null {
  if (!isRecord(value)) return null;
  const playlist = { ...value };
  playlist.id = str(playlist.id, fallbackId);
  if (!playlist.id) return null;
  // Legacy/imported records may carry `name` instead of `title`.
  playlist.title = str(playlist.title) || str(playlist.name) || 'Untitled playlist';
  playlist.trackIds = Array.isArray(playlist.trackIds)
    ? playlist.trackIds.filter((id: unknown) => typeof id === 'string')
    : [];
  playlist.createdAt = num(playlist.createdAt);
  playlist.updatedAt = num(playlist.updatedAt);
  if (typeof playlist.artworkUrl !== 'string') delete playlist.artworkUrl;
  if (playlist.description !== undefined && typeof playlist.description !== 'string') delete playlist.description;
  return playlist;
}

function sanitizeHistory(value: unknown, fallbackId: string): Record<string, any> | null {
  if (!isRecord(value)) return null;
  const entry = { ...value };
  entry.id = str(entry.id, fallbackId);
  entry.trackId = str(entry.trackId);
  entry.playedAt = num(entry.playedAt);
  if (entry.track !== undefined) {
    const track = sanitizeTrack(entry.track, entry.trackId);
    if (track) entry.track = track;
    else delete entry.track;
  }
  return entry;
}

function sanitizeAlbum(value: unknown, fallbackId: string): Record<string, any> | null {
  if (!isRecord(value)) return null;
  const album = { ...value };
  album.id = str(album.id, fallbackId);
  if (!album.id) return null;
  album.title = str(album.title) || str(album.name) || 'Unknown album';
  album.artist = str(album.artist, 'Unknown artist');
  album.trackCount = num(album.trackCount);
  album.duration = num(album.duration);
  if (typeof album.artworkUrl !== 'string') delete album.artworkUrl;
  if (album.tracks !== undefined) {
    album.tracks = Array.isArray(album.tracks)
      ? album.tracks.map((track: unknown) => sanitizeTrack(track)).filter(Boolean)
      : [];
  }
  return album;
}

function sanitizeArtist(value: unknown, fallbackId: string): Record<string, any> | null {
  if (!isRecord(value)) return null;
  const artist = { ...value };
  artist.id = str(artist.id, fallbackId);
  if (!artist.id) return null;
  artist.name = str(artist.name) || str(artist.title) || 'Unknown artist';
  artist.trackCount = num(artist.trackCount);
  artist.albumCount = num(artist.albumCount);
  if (typeof artist.artworkUrl !== 'string') delete artist.artworkUrl;
  return artist;
}

const sanitizers: Record<string, (value: unknown, id: string) => Record<string, any> | null> = {
  tracks: sanitizeTrack,
  playlists: sanitizePlaylist,
  history: sanitizeHistory,
  albums: sanitizeAlbum,
  artists: sanitizeArtist,
  favorites: (value, id) => (isRecord(value)
    ? { ...value, trackId: str(value.trackId, id), addedAt: num(value.addedAt) }
    : null),
};

/** Return a copy of `collections` with every record made render-safe. */
export function sanitizeCollections(collections: Collections | null | undefined): Collections {
  if (!isRecord(collections)) return {};
  const result: Collections = {};
  for (const [collection, rows] of Object.entries(collections)) {
    if (collection === 'preferences') {
      const listening = isRecord(rows) && isRecord(rows.listening) ? rows.listening : null;
      result.preferences = listening
        ? {
            listening: {
              discovery: 'balanced',
              ...listening,
              favouriteGenres: Array.isArray(listening.favouriteGenres) ? listening.favouriteGenres : [],
              favouriteArtists: Array.isArray(listening.favouriteArtists) ? listening.favouriteArtists : [],
              vibes: Array.isArray(listening.vibes) ? listening.vibes : [],
            },
          }
        : {};
      continue;
    }
    const sanitize = sanitizers[collection];
    if (!sanitize || !isRecord(rows)) {
      result[collection] = isRecord(rows) ? rows : {};
      continue;
    }
    const clean: Record<string, any> = {};
    for (const [id, value] of Object.entries(rows)) {
      const record = sanitize(value, id);
      if (record) clean[id] = record;
    }
    result[collection] = clean;
  }
  return result;
}
