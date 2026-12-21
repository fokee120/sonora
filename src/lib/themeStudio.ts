import type { ThemeStyle } from './appearance.js';
import { LOCAL_ONLY } from './localOnly.js';
import { serverFeaturesEnabled } from './serverSync.js';

export type StudioViewport = 'all' | 'phone' | 'desktop';
export type StudioState = 'normal' | 'hover' | 'focus-visible' | 'active';
const bases = ['classic', 'spotify', 'notebook', 'retro', 'pink', 'aero', 'comics', 'gotham'] as const;
const viewports = ['all', 'phone', 'desktop'] as const;
const states = ['normal', 'hover', 'focus-visible', 'active'] as const;
export const studioKey = 'sonora:theme-studio:v1';
export const studioChange = 'sonora:theme-studio-changed';
export const studioPreview = 'sonora:theme-studio-preview';
export const publishedStudioKey = 'sonora:published-theme:v2';

export const studioIcons = {
  Heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"/>',
  Star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2L5.8 21 7 14.2 2 9.3l6.9-1Z"/>',
  Disc: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2"/><path d="M6 12a6 6 0 0 1 6-6m6 6a6 6 0 0 1-6 6"/>',
  Waveform: '<path d="M3 10v4m4-7v10m5-14v18m5-14v10m4-7v4"/>',
  Sparkles: '<path d="M10 2 8 8l-6 2 6 2 2 6 2-6 6-2-6-2L10 2Zm9 12v7m-3.5-3.5h7"/>',
  Play: '<path d="M7 4v16l13-8Z" fill="black"/>',
  Search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  House: '<path d="m3 11 9-8 9 8v9h-6v-6H9v6H3Z"/>',
  Library: '<path d="M3 4h3v16H3zm6 0h3v16H9zm6 1 3-1 4 15-3 1Z"/>',
  Plus: '<path d="M12 4v16M4 12h16"/>',
  Arrow: '<path d="M3 12h17m-6-6 6 6-6 6"/>',
  Bars: '<path d="M4 19v-5m5 5V9m6 10V5m5 14V2"/>',
} as const;

export const studioMotions = ['Fade', 'Rise', 'Slide', 'Pop', 'Pulse'] as const;
export type StudioIcon = keyof typeof studioIcons;
export type StudioMotion = typeof studioMotions[number];
export const studioActions = {
  home:'Open Home', search:'Open Search', library:'Open Library', settings:'Open Settings',
  downloads:'Open Downloads', recap:'Open Recap', 'new-playlist':'Open New Playlist',
  'toggle-play':'Play or pause', next:'Next song', previous:'Previous song',
} as const;
export type StudioAction = keyof typeof studioActions;
export const studioAction = (value: unknown): StudioAction | undefined =>
  typeof value === 'string' && Object.hasOwn(studioActions,value) ? value as StudioAction : undefined;
export type StudioRule = {
  selector: string;
  label: string;
  viewport: StudioViewport;
  state: StudioState;
  styles: Record<string, string>;
  icon?: StudioIcon;
  motion?: StudioMotion;
  action?: StudioAction;
};
export type StudioTheme = {
  id: string;
  name: string;
  base: ThemeStyle;
  accent: string;
  background: string;
  tokens: Record<string, string>;
  rules: StudioRule[];
};
export type StudioAiEdit = {
  id:string; themeId:string; themeName:string; prompt:string; provider:string; createdAt:number;
  before:StudioRule; after:StudioRule; revertedAt?:number;
};
type StudioLibrary = { themes: StudioTheme[]; active: string | null; applied: StudioTheme | null; aiEdits:StudioAiEdit[] };

export const studioTokens = [
  { name: 'Surfaces', property: '--surface', type: 'color' },
  { name: 'Raised surfaces', property: '--surface-raised', type: 'color' },
  { name: 'Active surfaces', property: '--surface-active', type: 'color' },
  { name: 'Primary text', property: '--text-primary', type: 'color' },
  { name: 'Secondary text', property: '--text-dim', type: 'color' },
  { name: 'Muted text', property: '--text-muted', type: 'color' },
  { name: 'Borders', property: '--border', type: 'color' },
  { name: 'Selection', property: '--selected', type: 'color' },
  { name: 'Player surface', property: '--player-surface', type: 'color' },
  { name: 'Body font', property: '--studio-font', type: 'font' },
  { name: 'Heading font', property: '--studio-heading-font', type: 'font' },
  { name: 'Small radius', property: '--radius-sm', type: 'length' },
  { name: 'Medium radius', property: '--radius-md', type: 'length' },
] as const;
const tokenNames = new Set<string>(studioTokens.map(token => token.property));

const isColor = (value: unknown): value is string => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function studioSelectorIsValid(selector: string) {
  if (selector.length > 360) return false;
  const simple = selector.replace(/\[(?:data-route-view|data-studio|aria-label)="[a-zA-Z0-9 _-]+"\]/g, '')
    .replace(/:nth-of-type\([1-9]\d{0,2}\)/g, '');
  return (selector === ':root' || /^[\w.# >-]+$/.test(simple))
    && (typeof CSS === 'undefined' || CSS.supports('selector(' + selector + ')'));
}

export function styleValueIsValid(property: string, value: string) {
  if (property === '--studio-recap-weekdays' || property === '--studio-recap-full-date') return value === 'block' || value === 'none';
  if (value.length > 240 || !value.trim()
    || /[\\;{}<>@\n\r]|(?:url|src|image-set|image|paint|expression)\s*\(|!\s*important/i.test(value)) return false;
  if (tokenNames.has(property)) {
    const token = studioTokens.find(entry => entry.property === property);
    const type = token?.type === 'color' ? 'color' : token?.type === 'font' ? 'font-family' : 'border-radius';
    return typeof CSS === 'undefined' || CSS.supports(type, value);
  }
  return /^-?[a-z][a-z-]{1,50}$/.test(property) && (typeof CSS === 'undefined' || CSS.supports(property, value));
}

export function readStudioTheme(input: unknown): StudioTheme | null {
  const row = record(input);
  const base = bases.find(item => item === row.base);
  if (!base || !isColor(row.accent) || !isColor(row.background)
    || typeof row.id !== 'string' || !/^[\w-]{1,80}$/.test(row.id)
    || typeof row.name !== 'string' || !row.name.trim()) return null;
  const styles = (input: unknown, tokens: boolean) => Object.fromEntries(
    Object.entries(record(input)).slice(0, 100).filter(([property, value]) => (
      (tokens === tokenNames.has(property)) && typeof value === 'string' && styleValueIsValid(property, value)
    )),
  ) as Record<string, string>;
  const rules = (Array.isArray(row.rules) ? row.rules.slice(0, 350) : []).flatMap(value => {
    const rule = record(value);
    const viewport = viewports.find(item => item === rule.viewport);
    const state = states.find(item => item === rule.state);
    if (typeof rule.selector !== 'string' || !studioSelectorIsValid(rule.selector) || !viewport || !state) return [];
    const icon = typeof rule.icon === 'string' && Object.hasOwn(studioIcons, rule.icon) ? rule.icon as StudioIcon : undefined;
    const motion = studioMotions.find(item => item === rule.motion);
    return [{
      selector: rule.selector, label: (typeof rule.label === 'string' ? rule.label : rule.selector).slice(0, 90), viewport, state,
      styles: styles(rule.styles, false), icon, motion,
      ...(state === 'normal' && studioAction(rule.action) ? {action:studioAction(rule.action)} : {}),
    }];
  });
  return { id: row.id, name: row.name.trim().slice(0, 64), base, accent: row.accent, background: row.background,
    tokens: styles(row.tokens, true), rules };
}

export function loadStudioLibrary(): StudioLibrary {
  try {
    const { themes, active, applied, aiEdits } = JSON.parse(localStorage.getItem(studioKey) || '{}');
    const loaded = Array.isArray(themes) ? themes.map(readStudioTheme).filter(Boolean) as StudioTheme[] : [];
    const selected = loaded.find(theme => theme.id === active);
    return { themes: loaded, active: selected?.id ?? null, applied: selected ? readStudioTheme(applied) ?? selected : null,
      aiEdits:Array.isArray(aiEdits)?aiEdits:[] };
  } catch { return { themes: [], active: null, applied: null, aiEdits:[] }; }
}

export function getAppliedStudioTheme() {
  return loadStudioLibrary().applied;
}

export type PublishedStudio = { themes: StudioTheme[]; revision: string | null; canPublish: boolean; canUseCodex?: boolean };

export function readPublishedStudioThemes(themes: unknown, legacy?: unknown): StudioTheme[] {
  const byBase = new Map<ThemeStyle, StudioTheme>();
  for (const value of Array.isArray(themes) ? themes.slice(0,bases.length) : [legacy]) {
    const theme = readStudioTheme(value);
    if (theme) byBase.set(theme.base, theme);
  }
  return [...byBase.values()];
}

export function getPublishedStudioTheme(base: ThemeStyle) {
  try {
    const raw = localStorage.getItem(publishedStudioKey);
    const themes = raw === null
      ? readPublishedStudioThemes(null,JSON.parse(localStorage.getItem('sonora:published-theme:v1') || 'null'))
      : readPublishedStudioThemes(JSON.parse(raw));
    return themes.find(theme => theme.base === base) ?? null;
  }
  catch { return null; }
}

export async function fetchPublishedStudio(method: 'GET' | 'PUT' | 'DELETE' = 'GET',
  value?: { theme?: StudioTheme; base?: ThemeStyle; revision: string | null }): Promise<PublishedStudio> {
  if (LOCAL_ONLY && !serverFeaturesEnabled()) {
    // No PC server connected: published themes already cache in
    // localStorage. Read the cache only, never fetch. When connected the
    // fetch below is rerouted to the PC server by the server-sync shim.
    let themes: StudioTheme[] = [];
    try { themes = readPublishedStudioThemes(JSON.parse(localStorage.getItem(publishedStudioKey) || 'null')); } catch { /* no cache */ }
    return { themes, revision: null, canPublish: false, canUseCodex: false };
  }
  const response = await fetch('/api/theme-studio/published', {
    method, cache: 'no-store', signal:AbortSignal.timeout(8000),
    ...(value && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'Couldn’t reach the server theme settings.');
  }
  const result = await response.json();
  if ((!Array.isArray(result.themes) && !Object.hasOwn(result,'theme')) || !Object.hasOwn(result, 'revision')) throw new Error('Server theme settings are unavailable.');
  const themes = readPublishedStudioThemes(result.themes,result.theme);
  try {
    const serialized = JSON.stringify(themes);
    if (localStorage.getItem(publishedStudioKey) !== serialized) {
      localStorage.setItem(publishedStudioKey, serialized);
      window.dispatchEvent(new Event(studioChange));
    }
  } catch {}
  return { themes, revision: typeof result.revision === 'string' ? result.revision : null, canPublish: result.canPublish === true,
    canUseCodex: result.canUseCodex === true };
}

export function saveStudioTheme(theme: StudioTheme, apply = false) {
  const valid = readStudioTheme(theme);
  if (!valid) throw new Error('The theme has invalid settings.');
  const library = loadStudioLibrary();
  const themes = library.themes.filter(item => item.id !== valid.id);
  writeStudioLibrary({ ...library, themes: [valid, ...themes], active: apply ? valid.id : library.active,
    applied: apply ? valid : library.applied });
}

function ruleIn(theme:StudioTheme, rule:StudioRule) {
  return theme.rules.findIndex(item=>item.selector===rule.selector && item.state===rule.state && item.viewport===rule.viewport);
}

function withRule(theme:StudioTheme, index:number, rule:StudioRule) {
  const rules = [...theme.rules];
  if (Object.keys(rule.styles).length || rule.motion || rule.action || rule.icon) {
    if (index<0) rules.push(rule);
    else rules[index] = rule;
  } else if (index>=0) rules.splice(index,1);
  const result = readStudioTheme({...theme,rules});
  if (!result || result.rules.length !== rules.length) throw new Error('The theme could not store these rules.');
  return result;
}

export function saveStudioAiEdit(theme:StudioTheme, target:StudioRule, edit:Partial<StudioRule>, metadata:Pick<StudioAiEdit,'id'|'prompt'|'provider'|'createdAt'>) {
  const library = loadStudioLibrary();
  const index = ruleIn(theme,target);
  const before = theme.rules[index] ?? target;
  const after = {...before,...edit,styles:{...before.styles,...edit.styles}};
  if (JSON.stringify(before) === JSON.stringify(after)) return null;
  const next = withRule(theme,index,after);
  const entry = {...metadata,themeId:theme.id,themeName:theme.name,before,after};
  writeStudioLibrary({...library,themes:[next,...library.themes.filter(item=>item.id!==theme.id)],aiEdits:[entry,...library.aiEdits]});
  return next;
}

export function revertStudioAiEdit(id:string, current?:StudioTheme) {
  const library = loadStudioLibrary();
  const entry = library.aiEdits.find(item=>item.id===id);
  if (!entry || entry.revertedAt) throw new Error('This edit has already been reverted.');
  const theme = current?.id===entry.themeId ? current : library.themes.find(item=>item.id===entry.themeId);
  if (!theme) throw new Error('This theme is unavailable.');
  const {before,after} = entry;
  function restore<T>(key:string, previous:T, applied:T, value:T):T {
    if (previous===applied || value===previous) return value;
    if (value!==applied) throw new Error('A newer edit changed '+key+'. Revert that edit first.');
    return previous;
  }
  function undoRule(target:StudioTheme) {
    const index = ruleIn(target,after);
    const rule = target.rules[index] ?? {...after,styles:{},motion:undefined,action:undefined,icon:undefined};
    const next = {...rule,styles:{...rule.styles}};
    for (const property of new Set([...Object.keys(before.styles),...Object.keys(after.styles)])) {
      const value = restore(property,before.styles[property],after.styles[property],rule.styles[property]);
      if (value===undefined) delete next.styles[property];
      else next.styles[property]=value;
    }
    next.motion = restore('animation',before.motion,after.motion,rule.motion);
    next.action = restore('button action',before.action,after.action,rule.action);
    return withRule(target,index,next);
  }
  const reverted = undoRule(theme);
  const applied = library.applied?.id===theme.id ? undoRule(library.applied) : library.applied;
  writeStudioLibrary({...library,
    themes:[reverted,...library.themes.filter(item=>item.id!==theme.id)],
    applied,
    aiEdits:library.aiEdits.map(item=>item.id===id?{...item,revertedAt:Date.now()}:item),
  });
  return reverted;
}

export function clearStudioTheme() {
  const library = loadStudioLibrary();
  if (library.active) writeStudioLibrary({ ...library, active: null, applied: null });
}

function writeStudioLibrary(library: StudioLibrary) {
  localStorage.setItem(studioKey, JSON.stringify(library));
  window.dispatchEvent(new Event(studioChange));
}

const declarations = (styles: Record<string, string>) =>
  Object.entries(styles).map(([key, value]) => key + ':' + value + ' !important;').join('');

function iconMask(icon: StudioIcon) {
  return 'url("data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + studioIcons[icon] + '</svg>',
  ) + '")';
}

const frames: Record<StudioMotion, string> = {
  Fade: 'from{opacity:0}to{opacity:1}',
  Rise: 'from{opacity:0;translate:0 14px}to{opacity:1;translate:0 0}',
  Slide: 'from{opacity:0;translate:20px 0}to{opacity:1;translate:0 0}',
  Pop: '0%{opacity:0;scale:.88}75%{opacity:1;scale:1.04}100%{opacity:1;scale:1}',
  Pulse: '0%,100%{scale:1}50%{scale:1.07}',
};

export function studioStylesheet(theme: StudioTheme, portable = false) {
  const scope = portable ? ':root[data-style="' + theme.base + '"][data-theme]' : ':root[data-sonora-studio-theme][data-style][data-theme]';
  const tokens = portable ? { '--bg': theme.background, '--accent': theme.accent, ...theme.tokens } : theme.tokens;
  const css = [
    scope + '{' + declarations(tokens) + '}',
    theme.tokens['--studio-font'] ? scope + ' :is(button,input,textarea,select,p,span,small,a,label,strong){font-family:var(--studio-font) !important;}' : '',
    theme.tokens['--studio-heading-font'] ? scope + ' :is(h1,h2,h3,h4){font-family:var(--studio-heading-font) !important;}' : '',
  ];
  const ordered = [...theme.rules].sort((a, b) => (a.viewport === 'all' ? 0 : 2) - (b.viewport === 'all' ? 0 : 2)
    || Number(a.state !== 'normal') - Number(b.state !== 'normal'));
  for (const rule of ordered) {
    const suffix = rule.state === 'normal' ? '' : portable ? ':' + rule.state
      : ':is(:' + rule.state + ',[data-sonora-studio-state="' + rule.state + '"])';
    const target = rule.selector === ':root' ? scope + suffix : scope + ' :is(' + rule.selector + ')' + suffix;
    let block = target + '{' + declarations(rule.styles) + '}';
    if (rule.icon) {
      const svg = /(?:^|[ >])svg(?:[.#][\w-]+)*$/.test(rule.selector) ? target : target + ' > svg:first-of-type';
      const mask = iconMask(rule.icon);
      block += svg + '{background-color:currentColor !important;mask:' + mask
        + ' center / contain no-repeat !important;-webkit-mask:' + mask + ' center / contain no-repeat !important;}'
        + svg + ' > *{visibility:hidden !important;}';
    }
    if (rule.motion) {
      const name = 'sonora-studio-' + rule.motion.toLowerCase();
      block += '@media(prefers-reduced-motion:no-preference){' + target + '{animation-name:' + name
        + ' !important;' + (rule.styles['animation-duration'] ? '' : 'animation-duration:360ms !important;')
        + (rule.styles['animation-timing-function'] ? '' : 'animation-timing-function:ease-out !important;') + '}}';
    }
    if (rule.viewport === 'phone') block = '@media(max-width:767px){' + block + '}';
    if (rule.viewport === 'desktop') block = '@media(min-width:768px){' + block + '}';
    css.push(block);
  }
  const motions = new Set(theme.rules.map(rule => rule.motion).filter((motion): motion is StudioMotion => !!motion));
  motions.forEach(motion => css.push('@keyframes sonora-studio-' + motion.toLowerCase() + '{' + frames[motion] + '}'));
  return css.join('\n');
}

let mountedTheme: StudioTheme | null = null;
export function getStudioButtonAction(button: Element) {
  if (!mountedTheme) return;
  const viewport = matchMedia('(max-width:767px)').matches ? 'phone' : 'desktop';
  const matches = (rule:StudioRule) => rule.action && rule.state === 'normal' && button.matches(rule.selector);
  const rules = mountedTheme.rules.slice().reverse();
  return rules.find(rule => rule.viewport === viewport && matches(rule))?.action
    ?? rules.find(rule => rule.viewport === 'all' && matches(rule))?.action;
}

export function mountStudioStyles(theme: StudioTheme | null) {
  mountedTheme = theme;
  const existing = document.getElementById('sonora-studio-styles');
  if (!theme) {
    existing?.remove();
    delete document.documentElement.dataset.sonoraStudioTheme;
    return;
  }
  const style = existing ?? document.createElement('style');
  style.id = 'sonora-studio-styles';
  style.textContent = studioStylesheet(theme);
  document.documentElement.dataset.sonoraStudioTheme = theme.id;
  if (!existing) document.head.append(style);
}
