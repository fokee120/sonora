import React, { useEffect, useState } from 'react';
import { ImageIcon, Share2, X } from 'lucide-react';
import { useCloudAccount } from '../../lib/cloudAccount.js';
import { getProfileResource, loadProfileResource, profileSummaryResource } from '../../lib/profileCache.js';
import { Overlay } from '../common/Overlay.js';
import {
  defaultAfterDarkColor, loadRecapStoryArtwork, renderRecapStory,
  type RecapStoryRanks, type RecapStoryStyle,
} from '../../lib/recapStory.js';
import './recap-share.css';

type Props = {
  ranks: RecapStoryRanks;
  period: 'daily' | 'weekly';
  ownerName?: string;
  onClose: () => void;
};

function RecapShareEditor({ ranks, period, ownerName, onClose }: Props) {
  const { profile, authenticated } = useCloudAccount();
  const uid = profile?.uid;
  const accountName = profile?.displayName;
  const [style, setStyle] = useState<RecapStoryStyle>('after-dark');
  const [color, setColor] = useState(defaultAfterDarkColor);
  const [story, setStory] = useState<{ artwork: Awaited<ReturnType<typeof loadRecapStoryArtwork>>; name?: string }>();
  const [image, setImage] = useState<{ key: string; file: File; url: string }>();
  const [error, setError] = useState('');
  const [sharing, setSharing] = useState(false);
  const key = JSON.stringify([style, style === 'after-dark' ? color : '', story?.name, period]);
  const preview = image?.key === key ? image : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const resolveName = async () => {
      if (ownerName || !uid) return ownerName || accountName;
      const resource = profileSummaryResource(uid);
      type Identity = { name?: string };
      const summary = authenticated
        ? await loadProfileResource<Identity>(uid, resource).catch(() => undefined)
        : getProfileResource<Identity>(uid, resource);
      return summary?.name?.trim() || accountName;
    };
    void Promise.all([loadRecapStoryArtwork(ranks, controller.signal), resolveName()]).then(([artwork, name]) => {
      if (!controller.signal.aborted) setStory({ artwork, name });
    }).catch(() => {
      if (!controller.signal.aborted) setError('Couldn’t load your recap artwork. Close the preview and try again.');
    });
    return () => controller.abort();
  }, [ranks, uid, authenticated, accountName, ownerName]);

  useEffect(() => {
    if (!story) return;
    let active = true;
    setError('');
    void renderRecapStory(story.artwork, story.name, period, style, color).then(file => {
      if (active) setImage({ key, url: URL.createObjectURL(file), file });
    }).catch(() => {
      if (active) setError('Couldn’t make the image. Try switching the design.');
    });
    return () => { active = false; };
  }, [story, period, style, color, key]);

  useEffect(() => () => {
    if (image) URL.revokeObjectURL(image.url);
  }, [image]);

  const canShare = !!preview && typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [preview.file] });
  const share = async () => {
    if (!preview || !canShare) return;
    setSharing(true);
    setError('');
    try {
      await navigator.share({ files: [preview.file] });
    } catch (reason) {
      if ((reason as Error).name !== 'AbortError') setError('Sharing couldn’t open. Touch and hold the image to save it.');
    } finally {
      setSharing(false);
    }
  };

  return <div className="recap-share">
    <header className="recap-share-heading">
      <h2>Share recap</h2>
      <button type="button" className="player-icon" aria-label="Close recap preview" onClick={onClose}><X size={21}/></button>
    </header>
    <div className="recap-share-styles" role="group" aria-label="Story design">
      <button type="button" className="action-button" aria-pressed={style === 'after-dark'} disabled={sharing} onClick={() => setStyle('after-dark')}>After Dark</button>
      <button type="button" className="action-button" aria-pressed={style === 'aero-radio'} disabled={sharing} onClick={() => setStyle('aero-radio')}>Aero Radio</button>
    </div>
    {style === 'after-dark' && <label className="recap-share-color">
      <span>After Dark color</span>
      <input type="color" value={color} disabled={sharing} onChange={event => setColor(event.target.value)}/>
    </label>}
    <div className="recap-share-preview" aria-busy={!preview && !error}>
      {preview ? <img src={preview.url} alt={(style === 'aero-radio' ? 'Aero Radio' : 'After Dark') + ' ' + period + ' recap story'}/>
        : <p role="status"><ImageIcon size={21}/>{error ? 'Preview unavailable' : 'Making your recap…'}</p>}
    </div>
    {error && <p role="alert">{error}</p>}
    {preview && <footer className="recap-share-actions">
      {canShare ? <button type="button" className="action-button" disabled={sharing} onClick={() => void share()}>
        <Share2 size={17}/>{sharing ? 'Opening sharing…' : 'Share photo'}
      </button> : <>
        <a className="action-button recap-share-save" href={preview.url} download={preview.file.name}>Save photo</a>
        <small className="recap-share-touch-hint">Touch and hold the image to save it.</small>
      </>}
    </footer>}
  </div>;
}

export function RecapShareDialog({ ranks, onClose, ...props }: Omit<Props, 'ranks'> & { ranks: RecapStoryRanks | null }) {
  return <Overlay isOpen={!!ranks} onClose={onClose} label="Share recap" id="recap-share-dialog">
    {ranks && <RecapShareEditor {...props} ranks={ranks} onClose={onClose}/>}
  </Overlay>;
}
