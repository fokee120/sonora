import { readArtwork } from './artwork.js';
import type { rankPlays } from './recap.js';
import { recapArtistPhoto } from './recapArtistPhoto.js';

export type RecapStoryStyle = 'after-dark' | 'aero-radio';
export type RecapStoryRanks = {
  artists: ReturnType<typeof rankPlays>;
  songs: ReturnType<typeof rankPlays>;
};
type StoryItem = { name: string; count: number; image: HTMLImageElement | null };
type StoryArtwork = { artists: StoryItem[]; songs: StoryItem[]; water: HTMLImageElement | null };

const width = 1080;
const height = 1920;
const sans = 'system-ui, sans-serif';
const serif = 'Georgia, serif';
export const defaultAfterDarkColor = '#ee846e';

async function storyImage(url: string | undefined, signal: AbortSignal, id?: string) {
  let objectUrl: string | undefined;
  try {
    let blob = id ? await readArtwork(id).catch(() => null) : null;
    signal.throwIfAborted();
    if (!blob && url) {
      const source = new URL(url, location.href);
      const trusted = /^((?:lh\d+|yt3)\.googleusercontent\.com|yt3\.ggpht\.com|i\.ytimg\.com)$/.test(source.hostname);
      const response = await fetch(trusted ? '/api/artwork?url=' + encodeURIComponent(source.href) : source.href, { signal });
      if (response.ok && response.headers.get('content-type')?.startsWith('image/')) blob = await response.blob();
    }
    if (!blob) return null;
    objectUrl = URL.createObjectURL(blob);
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    return image;
  } catch {
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export async function loadRecapStoryArtwork(ranks: RecapStoryRanks, signal: AbortSignal): Promise<StoryArtwork> {
  const imageSignal = AbortSignal.any([signal, AbortSignal.timeout(6500)]);
  const [artists, songs, water] = await Promise.all([
    Promise.all(ranks.artists.map(async ({ name, count, track }) => {
      const photo = track ? await recapArtistPhoto(track, imageSignal).catch(() => null) : null;
      return { name, count, image: photo ? await storyImage(photo.url, imageSignal, 'artist:' + photo.id) : null };
    })),
    Promise.all(ranks.songs.map(async ({ name, count, track }) => ({
      name, count, image: await storyImage(track?.artworkUrl, imageSignal, track?.id),
    }))),
    storyImage('/themes/aero/underwater.webp', imageSignal),
  ]);
  return { artists, songs, water };
}

type DrawingContext = CanvasRenderingContext2D;

function cover(ctx: DrawingContext, image: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight);
  const drawWidth = image.naturalWidth * scale;
  const drawHeight = image.naturalHeight * scale;
  ctx.drawImage(image, x + (w - drawWidth) / 2, y + (h - drawHeight) / 2, drawWidth, drawHeight);
}

function glow(ctx: DrawingContext, x: number, y: number, radius: number, color: string) {
  const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
  gradient.addColorStop(0, color);
  gradient.addColorStop(1, 'transparent');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, width, height);
}

function drawAeroBackground(ctx: DrawingContext, water: HTMLImageElement | null) {
  ctx.fillStyle = '#063552';
  ctx.fillRect(0, 0, width, height);
  if (water) {
    ctx.drawImage(water, 0, 0, width, height);
    const light = document.createElement('canvas');
    light.width = width;
    light.height = 560;
    const surface = light.getContext('2d');
    if (surface) {
      const sampleHeight = water.naturalHeight * .44;
      surface.drawImage(water, 0, 0, water.naturalWidth, sampleHeight, 0, 0, width, light.height);
      const fade = surface.createLinearGradient(0, 0, 0, light.height);
      fade.addColorStop(0, '#000c');
      fade.addColorStop(.44, '#0007');
      fade.addColorStop(1, 'transparent');
      surface.globalCompositeOperation = 'destination-in';
      surface.fillStyle = fade;
      surface.fillRect(0, 0, width, light.height);
      ctx.save();
      ctx.translate(width, height);
      ctx.rotate(Math.PI);
      ctx.drawImage(light, 0, 0);
      ctx.restore();
    }
  } else {
    glow(ctx, 1080, 160, 1230, '#1fb8ca');
    glow(ctx, 30, 1900, 780, '#087d9e');
  }
  const depth = ctx.createLinearGradient(0, 0, width, height);
  depth.addColorStop(0, 'rgba(0,63,92,.08)');
  depth.addColorStop(.45, 'rgba(0,31,65,.54)');
  depth.addColorStop(1, 'rgba(0,30,68,.26)');
  ctx.fillStyle = depth;
  ctx.fillRect(0, 0, width, height);

  for (const [x, y, radius] of [[952, 65, 21], [38, 1835, 22], [1038, 1550, 12]]) {
    const light = ctx.createRadialGradient(x - radius * .4, y - radius * .45, 0, x, y, radius);
    light.addColorStop(0, '#e6fcff');
    light.addColorStop(.23, '#7de8ff70');
    light.addColorStop(.7, '#61d7ff08');
    light.addColorStop(1, '#a1eaff91');
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = light;
    ctx.fill();
  }

  // Sample the water before painting the panel so only the glass softens it.
  const diffusion = document.createElement('canvas');
  diffusion.width = 46;
  diffusion.height = 82;
  const sample = diffusion.getContext('2d');
  if (sample) {
    sample.imageSmoothingQuality = 'high';
    sample.drawImage(ctx.canvas, 0, 0, diffusion.width, diffusion.height);
  }

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(62, 121, 956, 1728, 140);
  ctx.clip();
  if (sample) {
    ctx.globalAlpha = .79;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(diffusion, 0, 0, width, height);
    ctx.globalAlpha = 1;
  }

  const tint = ctx.createLinearGradient(62, 121, 1018, 1849);
  tint.addColorStop(0, '#63cecd32');
  tint.addColorStop(.27, '#03436372');
  tint.addColorStop(.67, '#022e5588');
  tint.addColorStop(1, '#42e6d644');
  ctx.fillStyle = tint;
  ctx.fillRect(62, 121, 956, 1728);
  glow(ctx, 130, 178, 414, '#a7fff75b');
  glow(ctx, 1000, 1835, 405, '#83ffed51');

  // A broad, curved reflection across the upper-left corner gives the glass
  // depth. Its opacity fades into the middle of the panel.
  const reflection = ctx.createLinearGradient(132, 119, 576, 306);
  reflection.addColorStop(0, '#d8fffa93');
  reflection.addColorStop(.4, '#80fff34e');
  reflection.addColorStop(1, 'transparent');
  ctx.beginPath();
  ctx.moveTo(48, 120);
  ctx.lineTo(643, 120);
  ctx.bezierCurveTo(409, 129, 203, 205, 79, 333);
  ctx.quadraticCurveTo(58, 358, 48, 397);
  ctx.closePath();
  ctx.fillStyle = reflection;
  ctx.fill();
  ctx.restore();

  const rim = ctx.createLinearGradient(62, 121, 1018, 1849);
  rim.addColorStop(0, '#eefffa77');
  rim.addColorStop(.19, '#c4fcf630');
  rim.addColorStop(.58, '#b6efff10');
  rim.addColorStop(1, '#b5ffee4d');
  ctx.beginPath();
  ctx.roundRect(62, 121, 956, 1728, 140);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rim;
  ctx.stroke();
}

function drawAfterDarkBackground(ctx: DrawingContext, color: string) {
  ctx.fillStyle = '#160f18';
  ctx.fillRect(0, 0, width, height);
  glow(ctx, 939, 105, 780, color + '67');
  glow(ctx, 25, 1860, 930, color + '4c');
  glow(ctx, 440, 850, 1100, color + '17');

  // A small repeating grain tile keeps the broad pools of color from feeling flat.
  const tile = document.createElement('canvas');
  tile.width = tile.height = 96;
  const ink = tile.getContext('2d');
  if (!ink) return;
  const pixels = ink.createImageData(tile.width, tile.height);
  let noise = 613;
  for (let i = 0; i < pixels.data.length; i += 4) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    const tone = noise >>> 24;
    pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = tone > 127 ? 242 : 5;
    pixels.data[i + 3] = (tone % 11) + 1;
  }
  ink.putImageData(pixels, 0, 0);
  const pattern = ctx.createPattern(tile, 'repeat');
  if (pattern) {
    ctx.fillStyle = pattern;
    ctx.fillRect(0, 0, width, height);
  }
}

function label(ctx: DrawingContext, text: string, x: number, y: number, size: number, maxWidth: number, font: string, weight: number, minSize = size) {
  ctx.font = weight + ' ' + size + 'px ' + font;
  const measured = ctx.measureText(text).width;
  if (measured > maxWidth) {
    ctx.font = weight + ' ' + Math.max(minSize, Math.floor(size * maxWidth / measured)) + 'px ' + font;
    if (ctx.measureText(text).width > maxWidth) {
      const characters = Array.from(text);
      let end = Math.floor(characters.length * maxWidth / ctx.measureText(text).width);
      while (end > 0 && ctx.measureText(characters.slice(0, end).join('').trimEnd() + '…').width > maxWidth) end--;
      text = characters.slice(0, end).join('').trimEnd() + '…';
    }
  }
  ctx.fillText(text, x, y);
}

function picture(ctx: DrawingContext, item: StoryItem, x: number, y: number, size: number, round: boolean, aero: boolean) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x - size / 2, y, size, size, round ? size / 2 : 10);
  if (aero) {
    ctx.strokeStyle = round ? '#a3efffe0' : '#9ceaff78';
    ctx.lineWidth = 3;
    ctx.shadowColor = '#69deffab';
    ctx.shadowBlur = round ? 20 : 7;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }
  ctx.clip();
  if (item.image) cover(ctx, item.image, x - size / 2, y, size, size);
  else {
    const matte = ctx.createLinearGradient(x - size / 2, y, x + size / 2, y + size);
    matte.addColorStop(0, aero ? '#277f99' : '#644052');
    matte.addColorStop(1, aero ? '#103e66' : '#292032');
    ctx.fillStyle = matte;
    ctx.fillRect(x - size / 2, y, size, size);
    ctx.fillStyle = '#fffbef';
    const symbol = round ? item.name.split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0]).join('').toLocaleUpperCase() : '♫';
    label(ctx, symbol, x, y + size / 2, 58, size - 20, sans, 600, 30);
  }
  ctx.restore();
}

export async function renderRecapStory(artwork: StoryArtwork, name: string | undefined, period: 'daily' | 'weekly', style: RecapStoryStyle, color: string) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw Error('Image rendering is unavailable.');
  const aero = style === 'aero-radio';
  const accent = /^#[\da-f]{6}$/i.test(color) ? color : defaultAfterDarkColor;
  if (aero) drawAeroBackground(ctx, artwork.water);
  else drawAfterDarkBackground(ctx, accent);

  const ink = aero ? '#f1fdff' : '#fff1e2';
  const subdued = aero ? '#d2f3fb' : '#ebd7ca';
  const heading = aero ? '#ebfaff' : '#fff0df';
  const font = aero ? sans : serif;
  const displayName = name?.trim();
  const title = displayName ? displayName + '’s ' + period + ' recap' : 'Your ' + period + ' recap';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = ink;
  label(ctx, 'sonora', 540, 190, 46, 500, sans, 700);
  label(ctx, title, 540, 285, 76, 850, sans, 700, 42);

  function section(text: string, y: number) {
    // Blend in a little warm white to keep dark custom colors legible.
    ctx.fillStyle = aero ? heading : 'rgb(' + [255, 224, 209].map((channel, i) =>
      Math.round(channel * .32 + parseInt(accent.slice(1 + i * 2, 3 + i * 2), 16) * .68)).join(',') + ')';
    label(ctx, text, 540, y, 51, 850, font, 700);
  }

  function tile(item: StoryItem, x: number, y: number, artist: boolean) {
    const size = artist ? 212 : 184;
    picture(ctx, item, x, y, size, artist, aero);
    ctx.fillStyle = ink;
    label(ctx, item.name, x, y + size + 32, artist ? 39 : 38, artist ? 260 : 395, font, 650, 27);
    ctx.fillStyle = subdued;
    const unit = artist ? 'play' : 'repeat';
    label(ctx, item.count.toLocaleString() + ' ' + unit + (item.count === 1 ? '' : 's'), x, y + size + 73, 30, 255, sans, 500, 20);
  }

  if (artwork.artists.length) {
    section('Top artists', 398);
    artwork.artists.forEach((item, index) => tile(item, 540 + (index - (artwork.artists.length - 1) / 2) * 284, 460, true));
  }
  const songHeader = artwork.artists.length ? 829 : 445;
  section('Top songs', songHeader);
  artwork.songs.forEach((item, index) => {
    const lastSingle = artwork.songs.length % 2 === 1 && index === artwork.songs.length - 1;
    tile(item, lastSingle ? 540 : index % 2 === 0 ? 330 : 750, songHeader + 62 + Math.floor(index / 2) * 288, false);
  });

  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value =>
    value ? resolve(value) : reject(Error('Couldn’t create the recap image.')), 'image/png'));
  return new File([blob], 'sonora-' + period + '-recap.png', { type: 'image/png' });
}
