import React, { useEffect, useRef, useContext, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useMotionValue, animate, useReducedMotion } from 'motion/react';
import { useSwipeGesture } from '../../hooks/useSwipeGesture.js';
import { PlayerMotionContext } from '../player/PlayerMotionContext.js';
let openOverlays = 0;
let returnFocus: HTMLElement | null = null;
function Surface({ onClose, label, children, variant, id, keyboardAware, anchor }: Omit<Props, 'isOpen'>) {
  const ref = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const previousFocus = useRef(document.activeElement as HTMLElement | null);
  const reduced = useReducedMotion();
  const sheetY = useMotionValue(0);
  const gesture = useContext(PlayerMotionContext);
  const isPlayer = variant === 'player';
  const isLyrics = variant === 'lyrics';
  const isSide = variant === 'side';
  const isDrawer = variant === 'drawer';
  const slidesHorizontally = isSide || isDrawer;
  const sheetX = useMotionValue(0);
  const playerGestures = useSwipeGesture({
    touchTarget: isPlayer || slidesHorizontally ? ref : undefined,
    onDrag: slidesHorizontally ? offset => {
      if (reduced) return;
      if (offset === 0) void animate(sheetX, 0, { type: 'spring', stiffness: 390, damping: 36 });
      else { sheetX.stop(); sheetX.set(isSide ? Math.min(0, offset) : Math.max(0, offset)); }
    } : gesture?.drag,
    onHorizontalStart: isPlayer ? gesture?.begin : undefined,
    onHorizontalRelease: slidesHorizontally ? direction => {
      if (direction === (isSide ? 1 : -1)) onClose();
      else if (!reduced) void animate(sheetX, 0, { type: 'spring', stiffness: 390, damping: 36 });
    } : gesture?.release,
    maxDrag: slidesHorizontally || gesture ? Infinity : undefined,
    disabled: !isPlayer && !slidesHorizontally, onDown: isPlayer ? onClose : undefined,
    onDragY: offset => { if (reduced) return; if (offset === 0) void animate(sheetY, 0, { type: 'spring', stiffness: 390, damping: 36 }); else { sheetY.stop(); sheetY.set(offset > 0 ? offset : offset * .12); } },
    exclude: isPlayer ? '.player-lyrics,button:not([data-player-cover-link]),a,[data-title-scroll]' : undefined,
  });
  useEffect(() => {
    const root = document.getElementById('root');
    if (++openOverlays === 1) { returnFocus = previousFocus.current; root?.setAttribute('inert', ''); }
    // Opening a sheet should not summon the iPhone keyboard unexpectedly.
    const initialFocus = ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? ref.current;
    initialFocus?.focus({ preventScroll: true });
    const escapeOutside = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || ref.current?.contains(event.target as Node)) return;
      const dialogs = document.querySelectorAll('[data-sonora-overlay] [role="dialog"]');
      if (dialogs[dialogs.length - 1] !== ref.current) return;
      event.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', escapeOutside);
    return () => {
      document.removeEventListener('keydown', escapeOutside);
      if (--openOverlays === 0) { root?.removeAttribute('inert'); if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true }); returnFocus = null; }
    };
  }, []);
  const isPicker = variant === 'picker';
  const isComments = variant === 'comments';
  const aeroPlayer = isPlayer && document.documentElement.dataset.style === 'aero';
  const isAiPopover = variant === 'ai-popover';
  return <motion.div className={'overlay-backdrop overlay-' + variant} data-sonora-overlay data-keyboard-aware={keyboardAware || undefined}
    style={anchor ? { '--ai-anchor-top': anchor.top + 'px', '--ai-anchor-right': anchor.right + 'px' } as CSSProperties : undefined}
    initial={{ opacity: isPlayer ? 1 : 0 }} animate={{ opacity: 1 }} exit={{ opacity: isPlayer ? 1 : 0 }}
    transition={{ duration: reduced ? 0.05 : isComments ? .16 : .2 }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    {isPlayer&&<motion.div className="player-backdrop-shade" aria-hidden="true" initial={{opacity:0}} animate={{opacity:1}} exit={{opacity:0}} transition={{duration:reduced?.05:.22}}/>}
    <motion.section {...playerGestures} ref={ref} id={id} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
      style={isPlayer ? { y: sheetY, transformOrigin: aeroPlayer ? 'center bottom' : undefined } : slidesHorizontally ? { x: sheetX } : undefined}
      className={'overlay-surface ' + (isLyrics ? 'lyrics-screen' : isAiPopover ? 'ai-popover-sheet' : isPlayer ? 'player-sheet' : variant === 'drawer' ? 'queue-sheet' : isSide ? 'spotify-drawer-sheet' : 'dialog-sheet')}
      initial={reduced ? { opacity: 0 } : isAiPopover ? { scaleX: .8, scaleY: .67, y: -8, opacity: 0 }
        : isLyrics ? { y: 18, opacity: 0 } : isSide ? { x: '-100%' } : variant === 'drawer' ? { x: '100%' } : isPlayer ? (aeroPlayer ? { y: '100%', scale: .97, opacity: .75 } : { y: '100%', opacity: 0 }) : isPicker ? { y: '100%' } : isComments ? { y: 18, opacity: 0 } : { scale: .97, opacity: 0 }}
      animate={isAiPopover ? { y: 0, scaleX: 1, scaleY: 1, opacity: 1 } : { x: 0, y: 0, scale: 1, opacity: 1 }}
      exit={reduced ? { opacity: 0 } : isAiPopover ? { y: -7, scaleX: .92, scaleY: .9, opacity: 0, transition: { duration: .15 } }
        : isSide ? { x: '-100%' } : variant === 'drawer' ? { x: '100%' } : { y: isPlayer || isPicker ? '100%' : 24, opacity: isPlayer ? 1 : 0 }}
      transition={reduced ? { duration: .05 } : isAiPopover ? { type: 'spring', stiffness: 395, damping: 23, mass: .75, opacity: { duration: .16 } }
        : isPlayer ? {type:'tween',duration: aeroPlayer ? .34 : .26, ease: aeroPlayer ? [.18,.89,.28,1] : [.22,1,.36,1]} : isComments || isLyrics ? { type: 'tween', duration: .19, ease: [.2,.7,.25,1] } : { type: 'spring', stiffness: 370, damping: 39 }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); onClose(); }
        if (event.key !== 'Tab') return;
        const elements = (Array.from(ref.current?.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex="0"]') || []) as HTMLElement[]).filter(el => el.getClientRects().length > 0);
        const first = elements[0], last = elements.at(-1);
        if (!first) { event.preventDefault(); return; }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === ref.current)) { event.preventDefault(); first.focus(); }
      }}>
      {isPlayer && <div className="player-drag-zone" aria-hidden="true"><span /></div>}
      {children}
    </motion.section>
  </motion.div>;
}
type Props = { isOpen: boolean; onClose: () => void; label: string; children: ReactNode; variant?: 'player' | 'drawer' | 'side' | 'immersive' | 'lyrics' | 'dialog' | 'picker' | 'ai-popover' | 'comments'; id?: string; keyboardAware?: boolean; anchor?: { top: number; right: number } };
export function Overlay({ isOpen, variant = 'dialog', ...props }: Props) { return createPortal(<AnimatePresence>{isOpen && <Surface variant={variant} {...props} />}</AnimatePresence>, document.body); }
