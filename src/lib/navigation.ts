import type { CatalogBackRoute, CatalogRoute, ViewRoute } from '../types/index.js';

export function activeNavigationTab(route: ViewRoute) {
  switch (route.type) {
    case 'home': case 'search': case 'library': case 'chat': return route.type;
    case 'artist': case 'album': return route.returnTo ? activeNavigationTab(route.returnTo) : route.type === 'album' && route.fromLibrary ? 'library' : 'search';
    case 'artists': return 'search';
    case 'podcast': return route.from;
    case 'following-artists': case 'suggested-artist-albums': case 'albums': case 'playlist': case 'playlists': case 'liked': return 'library';
  }
}

export function podcastBackRoute(from: 'library' | 'search'): ViewRoute {
  return from === 'library' ? { type: 'library', tab: 'podcasts' } : { type: 'search', category: 'podcasts' };
}

export function catalogBackRoute(route: CatalogRoute): CatalogBackRoute {
  return route.returnTo ?? { type: route.type === 'album' && route.fromLibrary ? 'library' : 'search' };
}

export function catalogBackLabel(destination: CatalogBackRoute) {
  if (destination.type === 'album' || destination.type === 'artist') return `Back to ${destination.type}`;
  if (destination.type === 'following-artists') return 'Back to Following';
  if (destination.type === 'suggested-artist-albums') return 'Back to Suggested albums';
  if (destination.type === 'playlist') return 'Back to playlist';
  if (destination.type === 'home') return 'Back to Home';
  return destination.type === 'library' ? 'Back to Library' : 'Back to Search';
}

export function withCatalogOrigin(next: ViewRoute, previous: ViewRoute): ViewRoute {
  if ((next.type !== 'album' && next.type !== 'artist') || next.returnTo) return next;
  if (next.type === previous.type && next.id === previous.id) return previous;
  if (next.type === 'album' && (next.fromLibrary || previous.type === 'library')) {
    return { ...next, fromLibrary: true, returnTo: previous.type === 'library' && previous.tab ? previous : { type: 'library', tab: 'albums' } };
  }
  const returnTo: CatalogBackRoute = ['artist','album','playlist','home','search','library','following-artists','suggested-artist-albums'].includes(previous.type) ? previous as CatalogBackRoute : { type: 'search' };
  return { ...next, returnTo };
}
