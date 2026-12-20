import { studioSelectorIsValid } from '../../lib/themeStudio.js';
import { selectElement, type Selection } from './inspector.js';

type Gesture = 'move' | 'reorder' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'nw';
export type LayoutPatch = { selection: Selection; styles: Record<string,string> };
type Point = { x:number; y:number };
const releaseDistance = 3;

function positionedSelection(element: Element): Selection {
  const selection = selectElement(element);
  if (selection.element !== element) {
    // Moving a glyph should move the SVG element, including its hit box.
    element = selection.element;
  }
  const parts: string[] = [];
  for (let node: Element | null = element; node && node.localName !== 'body'; node = node.parentElement) {
    if (/^[a-z][\w-]*$/i.test(node.id) && node.id !== 'main-content-scroll') {
      parts.unshift('#' + node.id);
      break;
    }
    const route = node.getAttribute('data-route-view');
    if (node.classList.contains('page-pane') && route && /^[\w-]+$/.test(route)) {
      parts.unshift('.page-pane[data-route-view="' + route + '"]');
      break;
    }
    const peers = Array.from(node.parentElement?.children ?? []).filter(sibling => sibling.localName === node.localName);
    parts.unshift(node.localName + (peers.length > 1 ? ':nth-of-type(' + (peers.indexOf(node) + 1) + ')' : ''));
  }
  const exact = parts.join(' > ');
  return { ...selection, selector: studioSelectorIsValid(exact) ? exact : selection.selector, element };
}

const px = (value: number) => (Math.round(value * 10) / 10) + 'px';

function offset(value: string, side: number) {
  const number = parseFloat(value) || 0;
  return value.endsWith('%') ? number / 100 * side : number;
}

function createManipulator(element: Element, type: Gesture, origin: Point) {
  const selection = positionedSelection(element);
  const node = selection.element;
  const window = node.ownerDocument.defaultView!;
  const rect = node.getBoundingClientRect();
  const computed = window.getComputedStyle(node);
  const [x, y] = computed.getPropertyValue('translate').split(' ');
  const original = { x:offset(x || '0', rect.width), y:offset(y || '0', rect.height) };
  if (type === 'move') return (point: Point): LayoutPatch[] => [{
    selection, styles:{ translate:px(original.x + point.x - origin.x) + ' ' + px(original.y + point.y - origin.y) },
  }];
  if (type !== 'reorder') {
    const horizontal = type.includes('e') ? 1 : type.includes('w') ? -1 : 0;
    const vertical = type.includes('s') ? 1 : type.includes('n') ? -1 : 0;
    return (point: Point): LayoutPatch[] => {
      const width = Math.max(12, rect.width + horizontal * (point.x - origin.x));
      const height = Math.max(12, rect.height + vertical * (point.y - origin.y));
      const styles: Record<string,string> = { 'box-sizing':'border-box' };
      if (horizontal) Object.assign(styles, { width:px(width), 'min-width':'0px', 'max-width':'none', 'flex-shrink':'0' });
      if (vertical) Object.assign(styles, { height:px(height), 'min-height':'0px', 'max-height':'none', 'flex-shrink':'0' });
      if (horizontal < 0 || vertical < 0) {
        styles.translate = px(original.x + (horizontal < 0 ? rect.width - width : 0)) + ' '
          + px(original.y + (vertical < 0 ? rect.height - height : 0));
      }
      return [{ selection, styles }];
    };
  }

  const parent = node.parentElement;
  if (!parent) return;
  const parentStyle = window.getComputedStyle(parent);
  const isFlex = ['flex', 'inline-flex'].includes(parentStyle.display);
  const isGrid = ['grid', 'inline-grid'].includes(parentStyle.display);
  const needsLayout = parentStyle.display === 'block' || parentStyle.display === 'flow-root';
  if (!isFlex && !isGrid && !needsLayout) return;
  const items = Array.from(parent.children).flatMap((child, index) => {
    const style = window.getComputedStyle(child);
    if (!child.getClientRects().length || style.visibility === 'hidden' || ['absolute','fixed'].includes(style.position)) return [];
    return [{ node:child, index, order:Number(style.order)||0, rect:child.getBoundingClientRect(), selection:positionedSelection(child),
      area:[style.gridRowStart,style.gridColumnStart,style.gridRowEnd,style.gridColumnEnd] }];
  });
  const explicitGrid = isGrid && items.every(item=>item.area.some(edge=>edge && edge!=='auto'));
  items.sort((a,b) => explicitGrid ? a.rect.top-b.rect.top || a.rect.left-b.rect.left : a.order-b.order || a.index-b.index);
  const dragged = items.find(item => item.node === node);
  if (!dragged || items.length < 2) return;
  const others = items.filter(item => item.node !== node);
  const axis = isFlex && parentStyle.flexDirection.startsWith('row') ? 'x' : 'y';
  const reverse = isFlex && parentStyle.flexDirection.endsWith('reverse');
  const multiAxis = isGrid || (isFlex && parentStyle.flexWrap !== 'nowrap');
  const center = (bounds:DOMRect) => ({x:(bounds.left+bounds.right)/2,y:(bounds.top+bounds.bottom)/2});
  const parentTarget = needsLayout ? positionedSelection(parent) : null;
  return (point: Point): LayoutPatch[] => {
    let slot = 0;
    if (multiAxis) {
      let closest = Infinity;
      others.forEach((item,index) => {
        const middle = center(item.rect);
        const distance = (point.x-middle.x)**2 + (point.y-middle.y)**2;
        if (distance < closest) {
          closest=distance;
          const forward = isGrid ? point.x > middle.x : (point[axis]>middle[axis])!==reverse;
          slot=index+(forward?1:0);
        }
      });
    } else slot = others.filter(item => (point[axis]>center(item.rect)[axis])!==reverse).length;
    if (slot === items.indexOf(dragged)) return [];
    const arranged = [...others.slice(0,slot),dragged,...others.slice(slot)];
    const patches = arranged.map((item,index) => ({selection:item.selection,styles:{
      order:String(index), ...(explicitGrid && {'grid-area':items[index].area.join(' / ')}),
    }})) as LayoutPatch[];
    if (parentTarget) patches.unshift({selection:parentTarget,styles:{display:'flex','flex-direction':'column','align-items':'stretch'}});
    return patches;
  };
}

const Handles: {kind:Gesture;title:string;label:string}[] = [
  {kind:'move',title:'Move selected element',label:'↔ Move'},
  {kind:'reorder',title:'Reorder selected element',label:'↕ Reorder'},
  {kind:'nw',title:'Resize from top left',label:''}, {kind:'n',title:'Resize from top',label:''},
  {kind:'ne',title:'Resize from top right',label:''}, {kind:'e',title:'Resize from right',label:''},
  {kind:'se',title:'Resize from bottom right',label:''}, {kind:'s',title:'Resize from bottom',label:''},
  {kind:'sw',title:'Resize from bottom left',label:''}, {kind:'w',title:'Resize from left',label:''},
];

export function mountLayoutHandles(doc: Document, box: HTMLDivElement, target: () => Element | null,
  commit: (patches:LayoutPatch[], element:Selection) => void, redraw:() => void, warn: (message:string) => void) {
  const restore = new Map<Element,{node:HTMLElement|SVGElement;values:Map<string,[string,string]>}>();
  let gesture: { pointerId:number; start:Point; calculate:(point:Point)=>LayoutPatch[]; selection:Selection } | null = null;
  let patches: LayoutPatch[] = [];
  const toolbar = doc.createElement('div');
  toolbar.className = 'studio-layout-tools';
  box.append(toolbar);
  const css = doc.createElement('style');
  css.textContent = [
    '.studio-preview-selection:not([data-has-selection])>*{display:none !important}',
    '.studio-preview-selection .studio-layout-tools{position:absolute;display:flex;gap:3px;left:var(--studio-tool-center,50%);top:-32px;translate:-50% 0;white-space:nowrap;pointer-events:none}',
    '.studio-preview-selection[data-near-top] .studio-layout-tools{top:7px}',
    '.studio-preview-selection [data-studio-layout]{all:unset;box-sizing:border-box;pointer-events:auto;touch-action:none;user-select:none;color:#12271f;background:#a5efd0;border:1px solid #355748;cursor:grab}',
    '.studio-preview-selection [data-studio-layout]:focus-visible{outline:2px solid #fff;outline-offset:2px}',
    '.studio-preview-selection .studio-layout-tools button{font:600 11px/20px system-ui,sans-serif;padding:1px 7px;border-radius:5px}',
    '.studio-preview-selection > button[data-studio-layout]{position:absolute;width:11px;height:11px;translate:-50% -50%;border-radius:2px}',
    '.studio-preview-selection > button[data-studio-layout]::before{content:"";position:absolute;inset:-5px}',
    ...[['nw',0,0,'nwse'],['n',50,0,'ns'],['ne',100,0,'nesw'],['e',100,50,'ew'],['se',100,100,'nwse'],['s',50,100,'ns'],['sw',0,100,'nesw'],['w',0,50,'ew']]
      .map(([name,x,y,cursor])=>'.studio-preview-selection > [data-studio-layout="'+name+'"]{left:'+x+'%;top:'+y+'%;cursor:'+cursor+'-resize}'),
  ].join('\n');
  doc.head.append(css);
  const clearStyles = () => {
    for (const {node,values} of restore.values()) {
      for (const [property,[value,priority]] of values) {
        if (value) node.style.setProperty(property,value,priority);
        else node.style.removeProperty(property);
      }
    }
    restore.clear();
  };
  const render = (next:LayoutPatch[]) => {
    clearStyles();
    for (const {selection,styles} of next) {
      const node = selection.element as HTMLElement | SVGElement;
      if (!node.style) continue;
      const values = new Map<string,[string,string]>();
      restore.set(node,{node,values});
      Object.entries({ ...styles, transition:'none' }).forEach(([property,value])=>{
        values.set(property,[node.style.getPropertyValue(property),node.style.getPropertyPriority(property)]);
        node.style.setProperty(property,value,'important');
      });
    }
    redraw();
  };
  const stop = (event: PointerEvent, save:boolean) => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const selected = gesture.selection;
    const final = patches;
    gesture = null;
    patches = [];
    clearStyles();
    if (save && final.length) commit(final,selected);
    redraw();
  };
  const start = (event:PointerEvent,kind:Gesture,captureTarget=event.currentTarget as Element) => {
    const element = target();
    if (!element || event.button !== 0 || gesture) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const origin = {x:event.clientX,y:event.clientY};
    const calculate = createManipulator(element,kind,origin);
    if (!calculate) {
      warn('Pick an element in a row, grid, or stack to reorder it.');
      return;
    }
    gesture = { pointerId:event.pointerId, start:origin, calculate, selection:positionedSelection(element) };
    captureTarget.setPointerCapture?.(event.pointerId);
  };
  const keyboardGesture = (event:KeyboardEvent, kind:Gesture) => {
    const element = target();
    if (!element || kind === 'reorder') return;
    const step = event.shiftKey ? 10 : 1;
    const keys: Record<string, Point> = {ArrowLeft:{x:-step,y:0},ArrowRight:{x:step,y:0},ArrowUp:{x:0,y:-step},ArrowDown:{x:0,y:step}};
    const move = keys[event.key];
    if (!move) return;
    event.preventDefault();
    const calculate = createManipulator(element,kind,{x:0,y:0});
    if (calculate) commit(calculate(move),positionedSelection(element));
  };
  for (const {kind,title,label} of Handles) {
    const handle = doc.createElement('button');
    handle.type = 'button';
    handle.dataset.studioLayout = kind;
    handle.setAttribute('aria-label',title);
    handle.title = title;
    handle.textContent = label;
    (label ? toolbar : box).append(handle);
    handle.addEventListener('pointerdown',event=>start(event,kind));
    handle.addEventListener('keydown',event=>keyboardGesture(event,kind));
    handle.addEventListener('click',event=>event.stopPropagation());
  }
  const move = (event:PointerEvent) => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const point = {x:event.clientX,y:event.clientY};
    if (!patches.length && Math.hypot(point.x-gesture.start.x,point.y-gesture.start.y)<releaseDistance) return;
    event.preventDefault();
    patches = gesture.calculate(point);
    render(patches);
  };
  const confirm = (event:PointerEvent) => stop(event,true);
  const cancel = (event:PointerEvent) => stop(event,false);
  const dragSelection = (event:PointerEvent) => {
    const element=target();
    if (element && (event.target===element || (element.localName==='svg' && element.contains(event.target as Node)))) {
      start(event,'move',element);
    }
  };
  doc.addEventListener('pointerdown',dragSelection,true);
  doc.addEventListener('pointermove',move,true);
  doc.addEventListener('pointerup',confirm,true);
  doc.addEventListener('pointercancel',cancel,true);
  return () => {
    doc.removeEventListener('pointerdown',dragSelection,true);
    doc.removeEventListener('pointermove',move,true);
    doc.removeEventListener('pointerup',confirm,true);
    doc.removeEventListener('pointercancel',cancel,true);
    clearStyles();
    css.remove();
  };
}
