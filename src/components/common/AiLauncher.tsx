import { useEffect, useId, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useApp } from '../../context/AppContext.js';
import { AiChatView } from '../../views/AiChatView.js';

export function AiLauncher({ playlistId }: { playlistId?: string }) {
  const { route } = useApp();
  const id = useId();
  const [popover, setPopover] = useState<{ top: number; right: number; open: boolean } | null>(null);
  const inScope = playlistId ? route.type === 'playlist' && route.id === playlistId && !route.profileId : route.type === 'library';
  useEffect(() => { if (!inScope) setPopover(null); }, [inScope]);
  const open = Boolean(popover?.open && inScope);
  const close = () => setPopover(value => value && { ...value, open: false });

  return <>
    <button type="button" className="player-icon ai-launcher" aria-label="Ask AI" title="Ask AI"
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        setPopover({ top: rect.bottom, right: window.innerWidth - rect.right, open: true });
      }}><Sparkles size={22} aria-hidden="true"/></button>
    {popover && inScope && <AiChatView active={open} playlistId={playlistId} popover={{ id, anchor: popover, onClose: close }}/>}
  </>;
}
