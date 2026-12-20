export type SongRef = { id?: string; title?: string; artist?: string };
export const playbackCommands = ['play', 'pause', 'next', 'previous', 'shuffle', 'repeat_one', 'repeat_all', 'repeat_off'] as const;
export type PlaybackCommand = typeof playbackCommands[number];
export type AiAction =
  | { type: 'find_songs'; query: string }
  | { type: 'play_song' | 'queue_song' | 'play_next' | 'like_song'; song: SongRef }
  | { type: 'create_playlist'; title: string; songs: SongRef[] }
  | { type: 'add_to_playlist'; playlistId: string; songs: SongRef[] }
  | { type: 'play_playlist' | 'show_playlist'; playlistId: string }
  | { type: 'playback'; command: PlaybackCommand }
  | { type: 'remove_from_queue'; queueId: string }
  | { type: 'clear_queue' };
export type AiReply = { message: string; actions: AiAction[] };
const text = (value: unknown, limit = 150) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
function ref(value: any): SongRef | undefined {
  const id = text(value?.id, 250);
  const title = text(value?.title), artist = text(value?.artist);
  if (id || title && artist) return { id, title, artist };
}
function refs(value: unknown) {
  return Array.isArray(value) ? value.slice(0, 12).flatMap(item => ref(item) ?? []) : [];
}

export function parseAiReply(content: string): AiReply {
  const clean = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const start = clean.indexOf('{'), end = clean.lastIndexOf('}');
  let value: any;
  try { value = JSON.parse(clean.slice(start, end + 1)); }
  catch { return { message: text(clean, 4500) || 'The model returned an empty reply.', actions: [] }; }
  const actions: AiAction[] = [];
  for (const action of Array.isArray(value?.actions) ? value.actions.slice(0, 12) : []) {
    const type = action?.type;
    const playlistId = text(action?.playlistId, 250);
    const song = ref(action?.song);
    const songs = refs(action?.songs);
    switch (type) {
      case 'find_songs': { const query = text(action.query); if (query) actions.push({ type, query }); break; }
      case 'play_song': case 'queue_song': case 'play_next': case 'like_song':
        if (song) actions.push({ type, song }); break;
      case 'create_playlist': { const title = text(action.title, 90); if (title) actions.push({ type, title, songs }); break; }
      case 'add_to_playlist': if (playlistId && songs.length) actions.push({ type, playlistId, songs }); break;
      case 'play_playlist': case 'show_playlist': if (playlistId) actions.push({ type, playlistId }); break;
      case 'playback': if ((playbackCommands as readonly string[]).includes(action.command)) actions.push({ type, command: action.command }); break;
      case 'remove_from_queue': { const queueId = text(action.queueId, 250); if (queueId) actions.push({ type, queueId }); break; }
      case 'clear_queue': actions.push({ type }); break;
    }
  }
  return { message: text(value?.message, 4500) || (actions.length ? 'Here’s what I can do in Sonora.' : 'What would you like to listen to?'), actions };
}
