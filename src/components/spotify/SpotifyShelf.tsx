import React, { type ReactNode } from 'react';

export function SpotifyShelf({ title, compact, action, children }: {
  title: string; compact?: boolean; action?: ReactNode; children: ReactNode;
}) {
  return <section className="spotify-shelf" data-compact={compact || undefined} aria-label={title}>
    <div className="spotify-section-heading"><h2>{title}</h2>{action}</div>
    <div className="spotify-shelf-cards" data-native-swipe>{children}</div>
  </section>;
}

export function SpotifyCard({ artwork, title, caption, type, onClick, disabled }: {
  key?: string; artwork: ReactNode; title: string; caption?: string; type?: string; onClick: () => void; disabled?: boolean;
}) {
  return <button className="spotify-shelf-card" onClick={onClick} disabled={disabled}>
    <span className="spotify-shelf-art">{artwork}</span>
    {type && <small>{type}</small>}
    <strong>{title}</strong>{caption && <small>{caption}</small>}
  </button>;
}

