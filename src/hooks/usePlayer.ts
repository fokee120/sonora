import { useServerOnline } from './useNetworkState.js';
import {useRemotePlayback,remotePlaybackCommand} from '../lib/sharedPlayback.js';
import { useState, useEffect, useRef } from 'react';
import { PlayerState, QueueItem, Track, QueueSource } from '../types/index.js';
import { playerEngine } from '../lib/audio/PlayerEngine.js';
import { offlineManager } from '../lib/offline/OfflineManager.js';
import { selectNextQueueItem } from '../lib/audio/playbackQueue.js';


// These commands do not need a playback subscription for callers that only start songs.
export async function playTrack(track: Track, tracksQueue?: Track[], shuffle?: boolean) {
  if (!remotePlaybackCommand({ action: 'track', track, queue: tracksQueue ?? [track], shuffle })) {
    await playerEngine.playTrack(track, tracksQueue, shuffle);
  }
}

export async function playPlaylist(id: string, tracks: Track[], shuffle: boolean, startTrack?: Track, profileId?: string) {
  if (!remotePlaybackCommand({ action: 'playlist', id, tracks, shuffle, startTrack, profileId })) {
    await playerEngine.playPlaylist(id, tracks, shuffle, startTrack, profileId);
  }
}

export function setPlaybackQueue(tracks: Track[], activeTrack?: Track) {
  if (!remotePlaybackCommand({ action: 'setQueue', tracks, activeTrack })) playerEngine.setQueue(tracks, activeTrack);
}

export function usePlayer({progress=true, subscribeQueue=true}:{progress?:boolean;subscribeQueue?:boolean}={}) {
  const [state, setState] = useState<PlayerState>(() => playerEngine.getState());
  const [queue, setQueue] = useState<QueueItem[]>(() => subscribeQueue ? playerEngine.getQueue() : []);

  const lastState = useRef(state);
  useEffect(() => {
    const unsubState = playerEngine.subscribe(newState => {
      const previous = lastState.current;
      if ((Object.keys(newState) as (keyof PlayerState)[]).every(key =>
        (!progress && (key === 'currentTime' || key === 'bufferedTime')) || Object.is(previous[key], newState[key]))) return;
      lastState.current = newState;
      setState(newState);
    });
    const unsubQueue = subscribeQueue ? playerEngine.subscribeQueue(setQueue) : undefined;
    return () => {
      unsubState();
      unsubQueue?.();
    };
  }, [progress, subscribeQueue]);

  const online = useServerOnline();
  const snapshot = useRemotePlayback(progress);
  const remote = online && snapshot;
  const visible:PlayerState=remote?{...state,currentTrack:remote.track,isPlaying:remote.playing,isLoading:!!remote.loading,error:remote.error,currentTime:remote.position,duration:remote.duration||remote.track?.duration||0,playlistId:remote.playlistId,playlistProfileId:remote.playlistProfileId,shuffle:remote.shuffle??state.shuffle,repeatMode:remote.repeatMode||state.repeatMode}:state;
  const visibleQueue: QueueItem[] = remote && subscribeQueue
    ? (remote.items || (remote.queue || []).map((track: Track) => ({ track, queueId: track.id }))) : queue;
  return {
    ...visible,
    queue:visibleQueue,
    currentQueueIndex: remote?remote.queueIndex||0:playerEngine.getQueueIndex(),
    peekSkip: (direction: -1 | 1, restart: boolean) => {
      if (!remote && restart && direction === -1 && playerEngine.getState().currentTime > 3) return;
      const items = remote
        ? remote.items || (remote.queue || []).map(track => ({ track, queueId: track.id }))
        : playerEngine.getQueue();
      const cursor = remote ? remote.queueIndex ?? 0 : playerEngine.getQueueIndex();
      const wrap = visible.repeatMode === 'all';
      const canPlay = (track: Track) => online || offlineManager.isTrackDownloaded(track.id);
      if (direction === 1) return selectNextQueueItem(items, cursor, wrap, visible.shuffle, canPlay)?.item.track;
      let index = cursor - 1;
      for (let count = 0; count < items.length; count++, index--) {
        if (index < 0 || index >= items.length) {
          if (!wrap) return;
          index = items.length - 1;
        }
        const track = items[index]?.track;
        if (track && canPlay(track)) return track;
      }
    },
    playQueueItem: (queueId: string) => {const track=visibleQueue.find(q=>q.queueId===queueId)?.track;if(track&&remotePlaybackCommand({action:'track',track,queue:visibleQueue.map(q=>q.track)}))return;playerEngine.playQueueItem(queueId);},
    playTrack,
    playPlaylist,
    setQueue: setPlaybackQueue,
    play: () => {if(!remotePlaybackCommand({action:'play'}))void playerEngine.play();},
    pause: () => {if(!remotePlaybackCommand({action:'pause'}))playerEngine.pause();},
    togglePlay: () => {if(!remotePlaybackCommand({action:(visible.isLoading||visible.isPlaying)?'pause':'play'}))playerEngine.togglePlay();},
    next: () => {if(!remotePlaybackCommand({action:'next'}))playerEngine.next();},
    previous: () => {if(!remotePlaybackCommand({action:'previous'}))playerEngine.previous();},
    previousSong: () => {if(!remotePlaybackCommand({action:'previous',skipCurrent:true}))playerEngine.previous(true);},
    beginScrub: () => remote ? undefined : playerEngine.beginScrub(),
    seek: (time: number) => {if(!remotePlaybackCommand({action:'seek',position:time}))playerEngine.seek(time);},
    setVolume: (vol: number) => playerEngine.setVolume(vol),
    toggleMute: () => playerEngine.toggleMute(),
    setRepeatMode: (mode: any) => {if(!remotePlaybackCommand({action:'repeatMode',mode}))playerEngine.setRepeatMode(mode);},
    cycleRepeatMode: () => {if(!remotePlaybackCommand({action:'repeat'}))playerEngine.cycleRepeatMode();},
    toggleShuffle: () => {if(!remotePlaybackCommand({action:'shuffle'}))playerEngine.toggleShuffle();},
    playNext: (track: Track,source?:QueueSource) => {if(!remotePlaybackCommand({action:'queue',track,source,next:true}))playerEngine.playNext(track,source);},
    addToQueue: (track: Track,source?:QueueSource) => remotePlaybackCommand({action:'queue',track,source})||playerEngine.addToQueue(track,source),
    removeFromQueue: (queueId: string) => {if(!remotePlaybackCommand({action:'removeQueue',queueId}))playerEngine.removeFromQueue(queueId);},
    clearQueue: () => {if(!remotePlaybackCommand({action:'clearQueue'}))playerEngine.clearQueue();},
  };
}
