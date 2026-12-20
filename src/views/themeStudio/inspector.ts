import { studioSelectorIsValid } from '../../lib/themeStudio.js';

export type Selection = { selector: string; label: string; element: Element };
export type Property = { name: string; key: string; type?: 'color' | 'font' | 'length' | 'number' | 'time'; options?: string[] };

export const fonts: Record<string, string> = {
  'System sans': 'system-ui, sans-serif',
  'Humanist sans': '"Trebuchet MS", sans-serif',
  'DIN-style sans': '"Arial Narrow", Arial, sans-serif',
  'Book serif': 'Georgia, serif',
  'Classic serif': '"Times New Roman", serif',
  'Monospace': '"Courier New", monospace',
  'Notebook': '"Sonora Hand", cursive',
  'Retro pixel': '"Sonora Pixel", monospace',
};

const css = (name: string, key: string, type?: Property['type'], options?: string[]): Property => ({ name, key, type, options });
export const propertyGroups: { name: string; fields: Property[] }[] = [
  { name: 'Appearance', fields: [
    css('Fill', 'background-color', 'color'), css('Text color', 'color', 'color'), css('Opacity', 'opacity', 'number'),
    css('Background', 'background'), css('Border color', 'border-color', 'color'),
    css('Border width', 'border-width', 'length'), css('Border style', 'border-style', undefined, ['none', 'solid', 'dashed', 'dotted', 'double']),
    css('Corners', 'border-radius', 'length'), css('Shadow', 'box-shadow'),
    css('Backdrop filter', 'backdrop-filter'), css('Filter', 'filter'),
    css('Blend mode', 'mix-blend-mode', undefined, ['normal', 'multiply', 'screen', 'overlay', 'lighten', 'darken', 'difference']),
  ] },
  { name: 'Typography', fields: [
    css('Font', 'font-family', 'font'), css('Size', 'font-size', 'length'),
    css('Weight', 'font-weight', undefined, ['300', '400', '500', '600', '700', '800', '900']),
    css('Line height', 'line-height'), css('Letter spacing', 'letter-spacing', 'length'),
    css('Alignment', 'text-align', undefined, ['left', 'center', 'right', 'justify']),
    css('Letter case', 'text-transform', undefined, ['none', 'uppercase', 'lowercase', 'capitalize']),
    css('Decoration', 'text-decoration-line', undefined, ['none', 'underline', 'overline', 'line-through']),
    css('Text shadow', 'text-shadow'),
  ] },
  { name: 'Layout', fields: [
    css('Display', 'display', undefined, ['block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'contents', 'none']),
    css('Direction', 'flex-direction', undefined, ['row', 'column', 'row-reverse', 'column-reverse']),
    css('Wrap', 'flex-wrap', undefined, ['nowrap', 'wrap', 'wrap-reverse']),
    css('Align items', 'align-items', undefined, ['stretch', 'start', 'center', 'end', 'baseline']),
    css('Justify content', 'justify-content', undefined, ['start', 'center', 'end', 'space-between', 'space-around', 'space-evenly']),
    css('Grid columns', 'grid-template-columns'), css('Grid rows', 'grid-template-rows'),
    css('Grid area', 'grid-area'), css('Order', 'order', 'number'), css('Grow', 'flex-grow', 'number'),
    css('Width', 'width', 'length'), css('Height', 'height', 'length'),
    css('Min width', 'min-width', 'length'), css('Max width', 'max-width', 'length'),
    css('Min height', 'min-height', 'length'), css('Max height', 'max-height', 'length'),
    css('Aspect ratio', 'aspect-ratio'), css('Fit image', 'object-fit', undefined, ['cover', 'contain', 'fill', 'none', 'scale-down']),
    css('Position', 'position', undefined, ['static', 'relative', 'absolute', 'fixed', 'sticky']),
    css('Insets', 'inset'), css('Stacking order', 'z-index', 'number'),
    css('Overflow', 'overflow', undefined, ['visible', 'hidden', 'auto', 'scroll', 'clip']),
  ] },
  { name: 'Spacing', fields: [
    css('Gap', 'gap', 'length'), css('Row gap', 'row-gap', 'length'), css('Column gap', 'column-gap', 'length'),
    css('Padding', 'padding', 'length'), css('Horizontal padding', 'padding-inline', 'length'),
    css('Vertical padding', 'padding-block', 'length'), css('Margin', 'margin', 'length'),
    css('Horizontal margin', 'margin-inline', 'length'), css('Vertical margin', 'margin-block', 'length'),
  ] },
  { name: 'Motion', fields: [
    css('Transform', 'transform'), css('Scale', 'scale', 'number'), css('Rotate', 'rotate'),
    css('Translate', 'translate'), css('Transition properties', 'transition-property'),
    css('Transition duration', 'transition-duration', 'time'), css('Transition delay', 'transition-delay', 'time'),
    css('Transition easing', 'transition-timing-function', undefined, ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear']),
    css('Animation duration', 'animation-duration', 'time'), css('Animation delay', 'animation-delay', 'time'),
    css('Animation repeats', 'animation-iteration-count'),
    css('Animation easing', 'animation-timing-function', undefined, ['ease', 'ease-in', 'ease-out', 'ease-in-out', 'linear']),
  ] },
];

const className = /^[a-z][\w-]*$/i;
const utility = /^(?:flex|grid|relative|absolute|fixed|static|sticky|hidden|block|inline|grow|shrink|truncate|pointer-events|whitespace|opacity|overflow|text|bg|border|rounded|gap|items|justify|aspect|min|max|z|p[trblxyse]?|m[trblxyse]?|w|h|top|right|bottom|left|inset|self|order)(?:-|$)/;
const stableId = (element: Element) => className.test(element.id) && element.id !== 'main-content-scroll' && element.id !== 'root';
const semanticClass = (element: Element) => [...element.classList].find(name =>
  className.test(name) && !utility.test(name) && !/^is-|^has-|^active$|^lucide$/.test(name));

function segment(element: Element, position = false) {
  if (stableId(element)) return '#' + element.id;
  const name = element.localName;
  const studio = element.getAttribute('data-studio');
  if (studio && className.test(studio)) return name + '[data-studio="' + studio + '"]';
  const named = semanticClass(element);
  const label = element.getAttribute('aria-label');
  if (label && /^[\w -]{2,45}$/.test(label) && /^(?:nav|button|input)$/.test(name) && !/^(?:Play|Open player for|Remove) /.test(label)) {
    return name + '[aria-label="' + label + '"]';
  }
  if (named) return name + '.' + named;
  if (!position || !element.parentElement) return name;
  const siblings = [...element.parentElement.children].filter(child => child.localName === name);
  return siblings.length > 1 ? name + ':nth-of-type(' + (siblings.indexOf(element) + 1) + ')' : name;
}

export function selectElement(element: Element): Selection {
  const date = element.closest('.recap-date-weekdays,.recap-date-full');
  if (date?.parentElement) element = date.parentElement;
  const icon = element.closest('svg');
  if (icon) element = icon;
  const parts = [segment(element, true)];
  if (!stableId(element)) {
    let parent = element.parentElement;
    for (let level = 0; parent && level < 5 && parent.id !== 'root' && parent.localName !== 'body'; level++) {
      if (parent.matches('.page-pane[data-route-view]')) {
        const route = parent.getAttribute('data-route-view');
        if (route && className.test(route)) parts.unshift('.page-pane[data-route-view="' + route + '"]');
        break;
      }
      if (stableId(parent)) { parts.unshift('#' + parent.id); break; }
      if (semanticClass(parent)) {
        parts.unshift(segment(parent));
        if (parts.length >= 3 || parent.matches('.app-shell,.spotify-shell,[data-sonora-overlay]')) break;
      } else if (parts.length === 1 && !semanticClass(element)) parts.unshift(segment(parent, true));
      parent = parent.parentElement;
    }
  }
  const compound = parts.join(' ');
  const selector = studioSelectorIsValid(compound) ? compound : segment(element);
  const role = element.getAttribute('aria-label');
  const name = semanticClass(element)?.replace(/^lucide-/, '').replaceAll('-', ' ');
  const text = element.matches('h1,h2,h3,button,a') ? element.textContent?.trim().replace(/\s+/g, ' ') : '';
  const label = (role || text || name || element.localName).slice(0, 64);
  return { selector, label: label.charAt(0).toUpperCase() + label.slice(1), element };
}

export function rgbToHex(value: string) {
  if (/^#[\da-f]{6}$/i.test(value)) return value;
  const parts = value.match(/^rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/i);
  return parts ? '#' + parts.slice(1).map(value => Math.round(Number(value)).toString(16).padStart(2, '0')).join('') : '#89958f';
}
