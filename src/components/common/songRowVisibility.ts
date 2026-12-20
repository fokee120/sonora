type Row = { inside: boolean; update: (inside: boolean) => void };

const windows = new Map<Element | null, ReturnType<typeof makeRowWindow>>();

function makeRowWindow(root: Element | null) {
  const rows = new Map<Element, Row>();
  const showing = () => !root || root.getAttribute('aria-hidden') !== 'true' || root.classList.contains('gesture-preview');
  let active = showing();
  let lastScroll: { top: number; time: number } | undefined;
  let fastUntil = 0;
  const scrollTarget = root ?? document;
  const onScroll = () => {
    const top = root?.scrollTop ?? window.scrollY;
    const time = performance.now();
    if (lastScroll && Math.abs(top - lastScroll.top) > Math.max(12, (time - lastScroll.time) * .65)) {
      fastUntil = time + 240;
    }
    lastScroll = { top, time };
  };

  const preload = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const row = rows.get(entry.target);
      if (!row) continue;
      row.inside = entry.isIntersecting;
      if (active) row.update(row.inside);
    }
  }, { root, rootMargin: '1200px 0px' });
  const onscreen = new IntersectionObserver(entries => {
    const animate = active && performance.now() < fastUntil && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const entry of entries) {
      if (!entry.isIntersecting) entry.target.classList.remove('track-row-arriving');
      else if (animate) entry.target.classList.add('track-row-arriving');
    }
  }, { root });

  const visibility = root && new MutationObserver(() => {
    const next = showing();
    if (active === next) return;
    active = next;
    if (active) for (const row of rows.values()) row.update(row.inside);
  });
  if (root && visibility) visibility.observe(root, { attributes: true, attributeFilter: ['aria-hidden', 'class'] });
  scrollTarget.addEventListener('scroll', onScroll, { passive: true });

  return {
    observe(element: HTMLElement, update: Row['update']) {
      rows.set(element, { inside: false, update });
      preload.observe(element);
      onscreen.observe(element);
    },
    unobserve(element: HTMLElement) {
      preload.unobserve(element);
      onscreen.unobserve(element);
      rows.delete(element);
      if (rows.size) return;
      preload.disconnect();
      onscreen.disconnect();
      visibility?.disconnect();
      scrollTarget.removeEventListener('scroll', onScroll);
      windows.delete(root);
    },
  };
}

export function observeSongRow(element: HTMLElement, update: Row['update']) {
  // Viewport root margins stop at a nested scrollport's clipping edge.
  const root = element.closest('.main-scroll');
  let rowWindow = windows.get(root);
  if (!rowWindow) {
    rowWindow = makeRowWindow(root);
    windows.set(root, rowWindow);
  }
  rowWindow.observe(element, update);
  const observedWindow = rowWindow;
  return () => observedWindow.unobserve(element);
}
