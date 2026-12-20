import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ArrowUp, History, LibraryBig, ListMusic, Plus, Sparkles, Square, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useApp } from '../context/AppContext.js';
import { usePlayer } from '../hooks/usePlayer.js';
import { aiProviders, useAiSettings } from '../lib/aiSettings.js';
import { aiHistoryFor, newAiConversationId, type AiConversation, type AiTurn } from '../lib/aiHistory.js';
import { useCloudAccount } from '../lib/cloudAccount.js';
import type { AiAction, AiReply } from '../lib/aiActions.js';
import { buildMusicContext, describeMusicAction, findAssistantPlaylist, runMusicAction, type CardState } from '../lib/musicAssistant.js';
import { AiMusicCard } from '../components/common/AiMusicCard.js';
import { Overlay } from '../components/common/Overlay.js';
import { notify } from '../components/common/ToastHost.js';
import type { Track, ViewRoute } from '../types/index.js';
import './ai-chat.css';
import { LOCAL_ONLY } from '../lib/localOnly.js';

const chatDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const libraryPrompts = ['Find songs for a late-night drive', 'Make me a mellow playlist', 'What’s coming up in my queue?'];
const playlistPrompts = ['Find three songs that fit this playlist', 'Suggest an opening track', 'Play this playlist'];

type Popover = { id: string; anchor: { top: number; right: number }; onClose: () => void };
type Props = { active: boolean; playlistId?: string; popover?: Popover };

export function AiChatView(props: Props) {
  const { profile } = useCloudAccount();
  const scope = props.playlistId ? 'playlist:' + props.playlistId : props.popover ? 'library' : 'chat';
  const uid = profile?.uid ?? '';
  return <ChatSurface key={JSON.stringify([uid, scope])} {...props} store={aiHistoryFor(uid)}/>;
}

function ChatSurface({ active, playlistId, popover, store }: Props & { store: ReturnType<typeof aiHistoryFor>; key?: string }) {
  const library = useApp();
  const player = usePlayer({ progress: false });
  const settings = useAiSettings();
  const [chatId, setChatId] = useState(newAiConversationId);
  const history = useSyncExternalStore(store.subscribe, store.getHistory);
  const chat: AiConversation = history.find(item => item.id === chatId) ?? { id: chatId, turns: [], cards: {}, updatedAt: 0 };
  const { turns, cards, failure, retry } = chat;
  const waiting = chat.status === 'thinking';
  const applying = chat.status === 'applying';
  const [historyOpen, setHistoryOpen] = useState(false);
  const panelId = useId();
  const historyButton = useRef<HTMLButtonElement>(null);
  const historyPanel = useRef<HTMLElement>(null);
  const [draft, setDraft] = useState('');
  const log = useRef<HTMLDivElement>(null);
  const playlist = findAssistantPlaylist(library, playlistId);
  const popout = Boolean(popover);
  const onClose = popover?.onClose;
  const iris = !LOCAL_ONLY && settings.iris; // Iris bridge is server-only
  const ready = iris || Boolean(settings.key && settings.model);
  const discovered = Object.values<CardState>(cards).flatMap(card => card.result?.tracks || []).reverse();
  const byId = new Map<string, Track>([...library.tracks as Track[], ...discovered, ...player.queue.map(item => item.track)].map(track => [track.id, track]));
  if (player.currentTrack) byId.set(player.currentTrack.id, player.currentTrack);
  const current = useRef({ library, player, byId, chatId, active, onClose });
  useLayoutEffect(() => { current.current = { library, player, byId, chatId, active, onClose }; });
  useLayoutEffect(() => () => { current.current.active = false; }, []);

  function clear() {
    setChatId(newAiConversationId()); setDraft(''); setHistoryOpen(false);
  }

  useEffect(() => {
    const onAccount = (event: Event) => { if ((event as CustomEvent).detail?.phase === 'start') clear(); };
    window.addEventListener('sonora:account-transition', onAccount);
    return () => window.removeEventListener('sonora:account-transition', onAccount);
  }, []);
  useEffect(() => {
    if (active && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [active, chat.id, turns.length, waiting, failure]);

  useEffect(() => {
    if (!historyOpen || !active) return;
    historyPanel.current?.querySelector('button')?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !historyPanel.current?.contains(event.target) && !historyButton.current?.contains(event.target)) {
        setHistoryOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [active, historyOpen]);
  useEffect(() => { if (!active) setHistoryOpen(false); }, [active]);

  async function send(content: string, previous?: AiTurn) {
    const prompt = content.trim();
    if (!prompt || !ready || !library.isOnline) return;
    const controller = store.begin(chat.id);
    if (!controller) return;
    const { signal } = controller;
    setDraft('');
    const turn: AiTurn = previous || { id: (turns.at(-1)?.id ?? 0) + 1, role: 'user', content: prompt };
    const transcript = previous ? turns : [...turns, turn];
    const next = { ...chat, title: chat.title ?? prompt, turns: transcript, updatedAt: Date.now(), status: 'thinking' as const, failure: undefined, retry: undefined };
    store.update(next);
    try {
      const messages = transcript.slice(-10).map(({role, content}) => ({role, content: content.slice(0, 1800)}));
      const context = buildMusicContext(library, player, playlist?.id, prompt, discovered, popout && !playlistId);
      const askModel = async (): Promise<AiReply & { source: 'model' }> => {
        if (LOCAL_ONLY) {
          const { askAiModelDirect } = await import('../lib/innertube/providers.js');
          const reply = await askAiModelDirect({
            provider: settings.provider, model: settings.model, key: settings.key,
            messages, context, signal,
          });
          return { ...reply, source: 'model' };
        }
        const response = await fetch('/api/ai/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
          body: JSON.stringify({
            provider: settings.provider,
            model: settings.model, key: settings.key, autoApply: true, messages, context,
          }),
        });
        const reply: AiReply & { error?: string } = await response.json();
        if (!response.ok) throw new Error(reply.error || 'Sonora AI could not reply.');
        return { ...reply, source: 'model' };
      };
      // Iris answers through a file-queue bridge picked up by her scheduled
      // job, so a reply typically takes under a minute or two. Poll for it;
      // if she does not answer in time and a model key is saved, fall back
      // to the model and label the reply as the model's — never as Iris.
      const askIris = async (): Promise<AiReply & { source: 'iris' | 'model' }> => {
        const response = await fetch('/api/ai/iris/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
          body: JSON.stringify({ messages, context }),
        });
        let reply: AiReply & { error?: string; id?: string; status?: string } = await response.json();
        if (!response.ok && response.status !== 202) throw new Error(reply.error || 'Couldn’t reach Iris.');
        const deadline = Date.now() + 150_000;
        while (reply.status === 'pending' && reply.id && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 3000));
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const poll = await fetch('/api/ai/iris/chat/' + reply.id, { signal, cache: 'no-store' });
          if (poll.ok) reply = await poll.json();
        }
        if (reply.status === 'pending') {
          if (settings.key && settings.model) return askModel();
          throw new Error('Iris didn’t answer in time — she may be busy. Try again in a bit.');
        }
        return { message: reply.message, actions: reply.actions, source: 'iris' };
      };
      const reply = iris ? await askIris() : await askModel();
      if (signal.aborted) return;
      const answer: AiTurn = { id: turn.id + 1, role: 'assistant', content: reply.message, actions: reply.actions, source: reply.source };
      await applyActions({ ...next, turns: [...transcript, answer] }, reply.actions.map((action, index) => ({ action, id: answer.id + '-' + index })), signal);
    } catch (error) {
      if (!signal.aborted) {
        store.update({ ...next, status: undefined, failure: error instanceof Error ? error.message : 'Sonora AI could not reply.', retry: turn });
      }
    } finally {
      store.finish(chat.id, controller);
    }
  }

  async function applyActions(next: AiConversation, entries: { action: AiAction; id: string }[], signal: AbortSignal) {
    if (!entries.length) {
      store.save(next);
      return;
    }
    next = { ...next, status: 'applying', cards: { ...next.cards, ...Object.fromEntries(entries.map(({ id }) => [id, { pending: true }])) } };
    store.update(next);
    const found = new Map<string, Track>();
    let openPlaylist: string | undefined;
    for (const { action, id } of entries) {
      const latest = current.current;
      let state: CardState;
      try {
        const result = await runMusicAction(action, latest.library, latest.player, new Map([...byId, ...latest.byId, ...found]), signal);
        if (action.type === 'show_playlist') openPlaylist = result.playlist?.id;
        result.tracks?.forEach(track => found.set(track.id, track));
        state = { result };
      } catch (error) {
        state = { error: error instanceof Error ? error.message : 'Couldn’t apply this action.' };
      }
      if (signal.aborted) return;
      next = { ...next, cards: { ...next.cards, [id]: state } };
      store.update(next);
    }
    store.save(next);
    if (openPlaylist && current.current.active && current.current.chatId === next.id) {
      current.current.onClose?.();
      current.current.library.navigate({ type: 'playlist', id: openPlaylist });
    }
  }

  function restore(saved: AiConversation) {
    setChatId(saved.id); setDraft(''); setHistoryOpen(false);
    historyButton.current?.focus({ preventScroll: true });
  }

  async function retryAction(action: AiAction, id: string) {
    if (!cards[id]?.error) return;
    const controller = store.begin(chat.id);
    if (!controller) return;
    try {
      await applyActions({ ...chat, updatedAt: Date.now() }, [{ action, id }], controller.signal);
    } finally {
      store.finish(chat.id, controller);
    }
  }

  const openRoute = (route: ViewRoute) => { onClose?.(); library.navigate(route); };
  const setup = () => openRoute({ type: 'settings', section: 'experimental' });
  const submit = (event: FormEvent) => { event.preventDefault(); void send(draft); };
  const surface = <section id={popout ? undefined : 'ai-chat-view'} className={popout ? 'ai-chat ai-chat-popout' : 'ai-chat'}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !historyOpen) return;
      event.stopPropagation(); setHistoryOpen(false); historyButton.current?.focus({ preventScroll: true });
    }}>
    <header className="ai-chat-header"><div className="ai-symbol"><Sparkles size={21}/></div>
      <div><h1>{iris ? 'Iris' : 'Sonora AI'}</h1><p>{iris ? 'Your Muse agent · replies can take a minute' : aiProviders[settings.provider].name + (settings.model ? ' · ' + settings.model : '')}</p></div>
      <button className="player-icon" aria-label="New chat" title="New chat" onClick={clear} disabled={!turns.length}><Plus size={22}/></button>
      <button ref={historyButton} className="player-icon" aria-label="Chat history" title="Chat history" aria-expanded={historyOpen}
        aria-controls={historyOpen ? panelId : undefined} onClick={() => setHistoryOpen(open => !open)}><History size={21}/></button>
      {onClose && <button className="player-icon" aria-label="Close AI chat" title="Close AI chat" onClick={onClose}><X size={20}/></button>}
    </header>
    {popout ? <div className="ai-context ai-context-label">
      {playlist ? <ListMusic size={15}/> : <LibraryBig size={15}/>}<span>{playlist?.title ?? 'Your Library'}</span>
    </div> : playlist && <div className="ai-context"><ListMusic size={16}/><button onClick={() => library.navigate({type:'playlist',id:playlist.id})}>{playlist.title}</button>
      <button className="player-icon" aria-label="Remove playlist context" onClick={() => library.navigate({type:'chat'})}><X size={15}/></button></div>}
    <div className="ai-transcript" ref={log} role="log" aria-label="Sonora AI conversation" aria-live="polite">
      {!turns.length && <div className="ai-welcome">
        <div className="ai-welcome-symbol"><Sparkles size={32}/></div>
        <h2>What are you in the mood for?</h2>
        {!ready ? <><p>Connect OpenRouter or NVIDIA NIM with your own key, or turn on Iris in Settings, to start a chat.</p><button className="primary-button" onClick={setup}>Set up Sonora AI</button></>
          : <><p>{playlist ? 'Discover songs and shape this playlist.' : 'Find music, put together a playlist, or ask about what’s playing.'}</p>
            <div className="ai-starters">{(playlist ? playlistPrompts : libraryPrompts).slice(0, popout ? 2 : undefined).map(item =>
              <button className="action-button" key={item} disabled={!library.isOnline} onClick={() => void send(item)}>{item}</button>)}</div></>}
      </div>}
      {turns.map(turn => <article key={turn.id} className="ai-turn" data-role={turn.role}>
        {turn.role === 'assistant' && <div className="ai-avatar" aria-label={turn.source === 'iris' ? 'Iris' : 'Sonora AI'}><Sparkles size={15}/></div>}
        <div className="ai-turn-body"><p>{turn.content}</p>
          {turn.source && <small className="ai-turn-source">{turn.source === 'iris' ? 'Iris 💘' : 'Sonora AI model'}</small>}
          {turn.actions?.map((action, index) => {
            const id = turn.id + '-' + index;
            const collection = 'playlistId' in action ? findAssistantPlaylist(library, action.playlistId) : undefined;
            return <div key={id}><AiMusicCard action={action} label={describeMusicAction(action, library.displayPlaylists, byId)}
              track={'song' in action ? byId.get(action.song.id || '') : undefined} playlist={collection} state={cards[id]}
              disabled={waiting || applying || !ready} onRetry={() => void retryAction(action, id)}
              onOpen={id => openRoute({type:'playlist', id})}
              onPlay={track => { if (library.isOnline || library.isDownloaded(track.id)) void player.playTrack(track, [track]); }}
              onQueue={track => notify(player.addToQueue(track) ? 'Added to queue' : 'Already in queue')}/></div>;
          })}
        </div>
      </article>)}
      {waiting && <p className="ai-status" role="status">{iris ? 'Iris is thinking… replies can take a minute.' : 'Thinking…'}</p>}
      {failure && <div className="ai-status ai-action-error" role="alert">{failure} {retry && <button className="text-button" disabled={!library.isOnline} onClick={() => void send(retry.content, retry)}>Retry</button>}</div>}
    </div>
    <form className="ai-composer" onSubmit={submit}>
      <textarea rows={1} aria-label="Message Sonora AI" placeholder={library.isOnline ? 'Ask Sonora AI…' : 'Connect to use Sonora AI'}
        value={draft} onChange={event => setDraft(event.target.value)} maxLength={1400} disabled={!ready || !library.isOnline}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(draft); } }}/>
      {waiting ? <button className="ai-send" type="button" aria-label="Stop reply" onClick={() => store.stop(chat)}><Square size={16} fill="currentColor"/></button>
        : <button className="ai-send" aria-label="Send message" disabled={!draft.trim() || !ready || applying || !library.isOnline}><ArrowUp size={21}/></button>}
    </form>
    <AnimatePresence>{historyOpen && <motion.aside id={panelId} ref={historyPanel} className="ai-history-panel" aria-label="Chat history"
      initial={{ x: '100%', opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: '100%', opacity: 0 }}
      transition={{ duration: .22, ease: [.22, .8, .24, 1] }}>
      <header><h2>Chat history</h2><button className="player-icon" aria-label="Close chat history" onClick={() => { setHistoryOpen(false); historyButton.current?.focus({ preventScroll: true }); }}><X size={19}/></button></header>
      <div className="ai-history-list">
        {history.length ? history.map(saved => <button key={saved.id} className="ai-history-entry" aria-current={chat.id === saved.id || undefined}
            onClick={() => restore(saved)}>
            <strong>{saved.title || 'Chat'}</strong>
            <small>{chatDate.format(saved.updatedAt)}</small>
          </button>) : <p>No previous chats.</p>}
      </div>
    </motion.aside>}</AnimatePresence>
  </section>;
  return popover ? <Overlay isOpen={active} label="Sonora AI" variant="ai-popover" keyboardAware {...popover}>{surface}</Overlay> : surface;
}
