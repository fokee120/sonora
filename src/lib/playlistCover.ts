import type { Playlist } from '../types/index.js';
import {cropImage} from '../components/common/PhotoCropper.js';
/** Shared crop step for direct playlist cover selection and the playlist editor. */
export const readPlaylistCover=(file:File)=>cropImage(file);

export function playlistCoverId(playlist: Pick<Playlist, 'id' | 'savedFrom'>, profileId?: string) {
  return 'playlist-image:' + JSON.stringify([playlist.savedFrom?.profileId ?? profileId ?? '', playlist.savedFrom?.playlistId ?? playlist.id]);
}
