import { GothamScene } from '../common/Gotham.js';
import React from 'react';
import type { ThemeStyle } from '../../lib/appearance.js';

export const ListeningEnvironment = React.memo(function ListeningEnvironment({ theme }: { theme: ThemeStyle }) {
  return <>
    <div className="listening-environment" aria-hidden="true">
      {theme === 'classic' && <><i className="listening-glass"/><i className="listening-glass"/></>}
      {theme === 'notebook' && <i className="listening-paper"/>}
      {theme === 'pink' && <><i className="listening-ribbon"/><i className="listening-ribbon"/></>}
      {theme === 'gotham' && <GothamScene venue="vinyl" portrait="penthouse" eager/>}
    </div>
    {theme === 'gotham' && <div className="listening-foreground" aria-hidden="true">
      <div className="gotham-rain"><i/></div>
    </div>}
    {theme === 'retro' && <div className="listening-foreground" aria-hidden="true"/>}
  </>;
});

export function ListeningFrame({ theme, children }: { theme: ThemeStyle; children: React.ReactNode }) {
  return <div className="listening-art"><div className="listening-frame">
    {children}
    {theme === 'retro' && <>
      <img className="listening-retro-stars" alt="" src="/mood-overlays/retro-sprites/05_green_star.png"/>
      <img className="listening-retro-robot" alt="" src="/mood-overlays/retro-sprites/02_pink_floating_robot.png"/>
    </>}
    {theme === 'pink' && <>
      <i className="listening-spark" aria-hidden="true"/><i className="listening-spark" aria-hidden="true"/>
      <img className="listening-cat" alt="" src="/mood-overlays/pink-v3.webp"/>
    </>}
  </div></div>;
}
