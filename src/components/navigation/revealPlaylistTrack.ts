import './playlist-track-reveal.css';

const cancelEvent = 'sonora:cancel-playlist-track-reveal';

export function cancelPlaylistTrackReveal(row: HTMLElement) {
  row.dispatchEvent(new Event(cancelEvent, { bubbles: true }));
}

export function revealPlaylistTrack(pane: HTMLElement, trackId: string) {
  const selector = '.track-row-slot[data-track-id="' + CSS.escape(trackId) + '"]';
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let frame = 0;
  let cancelled = false;
  let highlighted: HTMLElement | undefined;
  let hideHighlight: ReturnType<typeof setTimeout> | undefined;

  const observer = new MutationObserver(schedule);
  observer.observe(pane, { childList: true, subtree: true });
  observer.observe(document.body, { childList: true });

  function cancel() {
    if (cancelled) return;
    cancelled = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    if (hideHighlight !== undefined) clearTimeout(hideHighlight);
    highlighted?.removeAttribute('data-playlist-reveal');
    pane.removeEventListener(cancelEvent, cancel);
    pane.removeEventListener('pointerdown', cancel);
    pane.removeEventListener('wheel', cancel);
  }

  function schedule() {
    if (!cancelled && !frame) frame = requestAnimationFrame(startWhenReady);
  }

  function scrollToRow(row: HTMLElement) {
    const centerOnRow = () => {
      const rect = row.getBoundingClientRect();
      const center = pane.getBoundingClientRect().top + pane.clientHeight * .43;
      return Math.max(0, Math.min(pane.scrollHeight - pane.clientHeight, pane.scrollTop + rect.top + rect.height / 2 - center));
    };
    const highlight = () => {
      highlighted = row;
      row.setAttribute('data-playlist-reveal', '');
      hideHighlight = setTimeout(cancel, 800);
    };
    const scroll = (start: number, end: number, duration: number, complete: () => void) => {
      if (reducedMotion || Math.abs(end - start) <= 2) {
        pane.scrollTop = end;
        complete();
        return;
      }
      const began = performance.now();
      const step = (now: number) => {
        if (cancelled || !row.isConnected) return;
        const progress = Math.min(1, (now - began) / duration);
        const eased = progress < .5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
        pane.scrollTop = start + (end - start) * eased;
        if (progress < 1) frame = requestAnimationFrame(step);
        else complete();
      };
      frame = requestAnimationFrame(step);
    };

    const target = centerOnRow();
    const duration = Math.min(640, 300 + Math.sqrt(Math.abs(target - pane.scrollTop)) * 4);
    // Virtual rows can change height once they enter the viewport.
    scroll(pane.scrollTop, target, duration, () => {
      frame = requestAnimationFrame(() => {
        if (cancelled || !row.isConnected) return;
        scroll(pane.scrollTop, centerOnRow(), 160, highlight);
      });
    });
  }

  function startWhenReady() {
    frame = 0;
    const row = pane.querySelector<HTMLElement>(selector);
    if (!row || document.getElementById('expanded-player-modal')) return;
    observer.disconnect();
    const content = pane.querySelector('.route-content');
    const animations = [...pane.getAnimations(), ...(content?.getAnimations() ?? [])]
      .filter(animation => animation.pending || animation.playState === 'running');
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled && row.isConnected) scrollToRow(row);
    });
  }

  pane.addEventListener(cancelEvent, cancel);
  pane.addEventListener('pointerdown', cancel, { passive: true });
  pane.addEventListener('wheel', cancel, { passive: true });
  schedule();
  return cancel;
}
