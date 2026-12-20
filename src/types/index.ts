export type TrackSource = 'gdrive' | 'ytmusic' | 'podcast';

export interface Track {
  artistId?: string;
  albumId?: string;
  id: string;
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  trackNumber?: number;
  discNumber?: number;
  duration: number; // in seconds
  metadataKey?: string;
  year?: number;
  genre?: string;
  artworkUrl?: string;
  cloudKey: string;
  lyrics?: string;
  sizeBytes?: number;
  format?: string;
  /** Which backend this track streams/downloads from. */
  source?: TrackSource;
  /** YouTube video ID when source === 'ytmusic'. */
  sourceId?: string;
  /** HTTPS audio enclosure published by the podcast provider. */
  mediaUrl?: string;
  podcastShowId?: string;
  releasedAt?: string;
}

export interface PodcastShow {
  id: string;
  title: string;
  publisher: string;
  artworkUrl?: string;
  url?: string;
}

export interface Album {
  savedAt?: number;
  artistId?: string;
  id: string;
  title: string;
  artist: string;
  year?: number;
  genre?: string;
  artworkUrl?: string;
  trackCount: number;
  duration: number;
  tracks?: Track[];
}

export interface Artist {
  followedAt?: number;
  id: string;
  name: string;
  artworkUrl?: string;
  trackCount: number;
  albumCount: number;
}

export interface EstimatedMatch {
  title: string;
  artist: string;
  artworkUrl?: string;
  trackId: string;
  added: boolean;
}

export type PlaylistSort = 'custom'|'date-new'|'date-old'|'artist'|'album'|'title';
export type FollowedPlaylistSource = {
  profileId: string;
  playlistId: string;
  ownerName?: string;
  snapshotAt?: number;
  unavailable?: boolean;
};
export interface Playlist {
  customOrder?:string[];
  savedFrom?: FollowedPlaylistSource;
  playback?: {shuffle?:boolean;sort?:PlaylistSort};
  keepDownloaded?: boolean;
  estimatedMatches?: EstimatedMatch[];
  pinnedAt?: number;
  lastPlayedAt?: number;
  source?: { type: 'ytmusic' | 'youtube' | 'spotify' | 'file'; id: string; syncedAt?: number; spotifyTrackKeys?: string[] };
  id: string;
  title: string;
  description?: string;
  artworkUrl?: string;
  trackIds: string[];
  createdAt: number;
  updatedAt: number;
}

export type DownloadStatus = 'idle' | 'queued' | 'downloading' | 'completed' | 'failed';

export interface DownloadState {
  trackId: string;
  status: DownloadStatus;
  progress: number; // 0 - 100
  phase?: 'preparing' | 'recording' | 'fetching' | 'finalizing' | 'waiting_transfer' | 'transferring' | 'validating';
  sourceBytesDownloaded?: number;
  sourceTotalBytes?: number;
  recordedSeconds?: number;
  sourceDuration?: number;
  bytesDownloaded: number;
  totalBytes: number;
  error?: string;
  downloadedAt?: number;
  savedSeparately?: boolean;
  networkDownloadAllowed?: boolean;
  playlistRetentionUntil?: number;
}

export interface AudioBlobRecord {
  trackId: string;
  blob: Blob;
  mimeType: string;
  size: number;
  cachedAt: number;
}

export interface ArtworkRecord {
  id: string; // url or trackId
  blob?: Blob;
  bytes?: ArrayBuffer;
  sourceUrl?: string;
  mimeType: string;
  cachedAt: number;
}

export interface QueueSource {playlistId:string;tracks:Track[];shuffle:boolean;}
export interface QueueItem {
  queueSource?:QueueSource;
  originPlaylistId?:string;
  originShuffle?:boolean;
  track: Track;
  queueId: string;
  manual?: boolean;
  contextIndex?: number;
}

export type RepeatMode = 'off' | 'all' | 'one';

export interface PlayerState {
  playlistProfileId?:string|null;
  playlistId?: string | null;
  currentTrack: Track | null;
  isPlaying: boolean;
  playbackSource: 'cloud' | 'local';
  volume: number;
  isMuted: boolean;
  shuffle: boolean;
  repeatMode: RepeatMode;
  currentTime: number;
  duration: number;
  bufferedTime: number;
  isLoading: boolean;
  isPreview?: boolean;
  error?: string | null;
}

export interface StorageQuotaInfo {
  usage: number; // bytes
  quota: number; // bytes
  usageMB: number;
  quotaMB: number;
  percentUsed: number;
  persisted: boolean;
  trackCount: number;
  downloadSizeMB: number;
}

export type SettingsSection = 'general' | 'playback' | 'appearance' | 'experimental' | 'downloads';

export type CatalogRoute =
  | { type: 'artist'; id: string; name?: string; returnTo?: CatalogBackRoute }
  | { type: 'album'; id: string; artistId?: string; title?: string; artist?: string; sourceArtworkUrl?: string; fromLibrary?: boolean; returnTo?: CatalogBackRoute; reveal?: { trackId: string } };

export type LibraryTab = 'playlists' | 'songs' | 'albums' | 'podcasts' | 'artists';

export type CatalogBackRoute = { type: 'search'; query?: string; category?: 'podcasts' | 'artists' } | { type: 'library'; tab?: LibraryTab | 'downloads' } | { type: 'home'; section?: 'recents' } | { type: 'playlist'; id: string; profileId?: string; reveal?: { trackId: string } } | { type: 'following-artists' } | { type: 'suggested-artist-albums' } | CatalogRoute;

export type ViewRoute =
  | { type: 'home'; section?: 'recents' }
  | { type: 'search'; query?: string; category?: 'podcasts' | 'artists' }
  | { type: 'recap'; tab?: 'friends' | 'mine' }
  | { type: 'library'; tab?: LibraryTab | 'downloads' }
  | { type: 'artists' }
  | { type: 'following-artists' }
  | { type: 'suggested-artist-albums' }
  | CatalogRoute
  | { type: 'albums' }
  | { type: 'playlists' }
  | { type: 'playlist'; id: string; profileId?: string; reveal?: { trackId: string } }
  | { type: 'liked' }
  | { type: 'podcast'; id: string; show: PodcastShow; from: 'library' | 'search' }
  | { type: 'chat'; playlistId?: string }
  | { type: 'shared-song'; id: string }
  | { type: 'downloads' }
  | { type: 'profile'; id?: string; fromRecap?: boolean }
  | { type: 'profile-listening'; id: string; section: 'recap'|'history' }
  | { type: 'settings'; section?: SettingsSection };
