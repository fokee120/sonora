import classic from '../../assets/paused/classic.png?no-inline';
import notebook from '../../assets/paused/notebook.png?no-inline';
import retro from '../../assets/paused/retro.png?no-inline';
import gotham from '../../assets/paused/gotham.png?no-inline';
import pink from '../../assets/paused/pink.png?no-inline';
import aero from '../../assets/paused/aero.png?no-inline';
import comics from '../../assets/paused/comics.png?no-inline';

const covers = new Map(Object.entries({ classic, notebook, retro, gotham, pink, aero, comics }));
const coverUrl = (theme: string) => covers.get(theme) ?? classic;
const prepared = new Map<string, string>();
const pending = new Map<string, Promise<string | undefined>>();

export function readPausedArtwork(theme: string): string | undefined {
  return prepared.get(coverUrl(theme));
}

export function preparePausedArtwork(theme: string): Promise<string | undefined> {
  const url = coverUrl(theme);
  const ready = prepared.get(url);
  if (ready) return Promise.resolve(ready);
  const existing = pending.get(url);
  if (existing) return existing;

  // The service worker precaches the PNG. Give the OS a self-contained image,
  // so it can display the cover even when the browser is suspended.
  const request = fetch(url).then(async response => {
    if (!response.ok) return undefined;
    const blob = await response.blob();
    if (!blob.type.startsWith('image/png')) return undefined;
    const data = await new Promise<string | undefined>(resolve => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
      reader.readAsDataURL(blob);
    });
    if (data) prepared.set(url, data);
    return data;
  }).catch(() => undefined).finally(() => pending.delete(url));

  pending.set(url, request);
  return request;
}
