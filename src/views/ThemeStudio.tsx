import { useEffect, useRef, useState, type CSSProperties, type ChangeEvent } from 'react';
import {
  ArrowLeft, ArrowUpRight, Check, ChevronDown, ChevronUp, CircleHelp, Download, Globe2, History as HistoryIcon, Layers3, ListOrdered, Monitor,
  MousePointer2, PanelTop, Play, Plus, Redo2, Save, SlidersHorizontal, Smartphone, Tablet, Undo2, Upload, X,
} from 'lucide-react';
import { VISUAL_THEMES, type ThemeStyle } from '../lib/appearance.js';
import { aiProviders, useAiSettings } from '../lib/aiSettings.js';
import { initializeCloudAccount } from '../lib/cloudAccount.js';
import {
  clearStudioTheme, fetchPublishedStudio, loadStudioLibrary, readStudioTheme, saveStudioTheme, studioIcons, studioMotions, studioPreview,
  studioAction, studioActions, studioStylesheet, studioTokens, styleValueIsValid, type StudioIcon, type StudioMotion, type StudioRule,
  revertStudioAiEdit, saveStudioAiEdit, type PublishedStudio, type StudioState, type StudioTheme, type StudioViewport,
} from '../lib/themeStudio.js';
import { fonts, propertyGroups, rgbToHex, selectElement, type Property, type Selection } from './themeStudio/inspector.js';
import { mountLayoutHandles, type LayoutPatch } from './themeStudio/layout.js';
import './themeStudio/theme-studio.css';

type History = { past: StudioTheme[]; present: StudioTheme; future: StudioTheme[] };
type SourceHistoryItem = {
  id:string;createdAt:number;prompt:string;message:string;provider:string;state:string;revertedAt?:number;error?:string;files:string[];
};
type SourceQueueItem = {
  id:string;prompt:string;selection:string;status:'waiting'|'preparing'|'review'|'deploying'|'deployed'|'failed'|'skipped';
  message?:string;patch?:string;files?:string[];review?:string;
};
const queueStatus:Record<SourceQueueItem['status'],string> = {
  waiting:'Waiting',preparing:'Preparing patch',review:'Ready for review',deploying:'Deploying',deployed:'Deployed',failed:'Needs attention',skipped:'Skipped',
};
const historyTime = (time:number) => new Date(time).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
const sizes = { Desktop: [1240, 820], Tablet: [820, 1000], Phone: [390, 844] } as const;
type Device = keyof typeof sizes;
const newThemeId = () => globalThis.crypto?.randomUUID?.() ?? 'theme-' + Date.now() + '-' + Math.random().toString(36).slice(2);
const baseName = (base: ThemeStyle) => VISUAL_THEMES.find(theme => theme.id === base)?.name ?? base;
const layoutPresets: Record<string, Record<string, string>> = {
  'Vertical stack': { display: 'flex', 'flex-direction': 'column' },
  'Horizontal row': { display: 'flex', 'flex-direction': 'row' },
  'Two columns': { display: 'grid', 'grid-template-columns': 'repeat(2,minmax(0,1fr))' },
  'Three columns': { display: 'grid', 'grid-template-columns': 'repeat(3,minmax(0,1fr))' },
};

function draft(base: ThemeStyle = 'classic'): StudioTheme {
  const theme = VISUAL_THEMES.find(item => item.id === base) ?? VISUAL_THEMES[0];
  return { id: newThemeId(), name: theme.id === 'classic' ? 'Untitled theme' : theme.name + ' remix',
    base: theme.id, background: theme.background, accent: theme.accent, tokens: {}, rules: [] };
}

function snapshot(theme: StudioTheme): History { return { past: [], present: theme, future: [] }; }

function initialTheme() {
  const library = loadStudioLibrary();
  if (library.applied) return library.applied;
  try {
    const current = JSON.parse(localStorage.getItem('sonora:appearance:v1') || '{}');
    const base = draft(current.style);
    return readStudioTheme({ ...base, accent: current.accent ?? base.accent, background: current.background ?? base.background }) ?? base;
  } catch { return draft(); }
}

function download(name: string, mime: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function frameSelection(doc: Document, selector: string) {
  return Array.from(doc.querySelectorAll(selector)).find(node => node.getClientRects().length && !node.closest('[inert]')) ?? null;
}

function sendPreview(doc: Document, design: StudioTheme) {
  const event = doc.createEvent('CustomEvent');
  event.initCustomEvent(studioPreview, false, false, design);
  doc.defaultView?.dispatchEvent(event);
}

function PropertyField({ field, value, computed, onChange }: {
  key?: string; field: Property; value: string; computed?: string; onChange: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const [invalid, setInvalid] = useState(false);
  const sent = useRef(value);
  useEffect(() => {
    if (value !== sent.current) { setText(value); setInvalid(false); }
  }, [value]);

  const commit = (raw: string) => {
    setText(raw);
    const clean = raw.trim();
    let normalized = clean;
    if (/^-?(?:\d+|\d*\.\d+)$/.test(clean)) {
      if (field.type === 'length') normalized += 'px';
      if (field.type === 'time') normalized += 'ms';
    }
    if (normalized && !styleValueIsValid(field.key, normalized)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    sent.current = normalized;
    onChange(normalized);
  };
  const options = field.type === 'font' ? Object.entries(fonts) : field.options?.map(option => [option, option]);
  const color = field.type === 'color';
  return <div className="studio-property">
    <label>
      <span>{field.name}</span>
      <div className="studio-field">
        {color && <input type="color" aria-label={field.name + ' color picker'} value={rgbToHex(value || computed || '')}
          onChange={e => commit(e.target.value)} />}
        {options ? <select aria-label={field.name} value={value} onChange={e => commit(e.target.value)}>
          <option value="">Inherited</option>
          {!options.some(([, option]) => option === value) && value && <option>{value}</option>}
          {options.map(([name, option]) => <option key={option} value={option}>{name}</option>)}
        </select> : <input aria-label={field.name} aria-invalid={invalid || undefined} value={text}
          spellCheck={false} placeholder={computed || (field.type === 'time' ? 'ms' : 'Inherited')}
          onChange={e => commit(e.target.value)} onBlur={() => {
            if (invalid || text !== value) { setText(value); setInvalid(false); }
          }}/>}
      </div>
    </label>
    {value && <button type="button" className="studio-reset" aria-label={'Reset ' + field.name} title={'Reset ' + field.name}
      onClick={() => commit('')}><X size={13}/></button>}
  </div>;
}

export default function ThemeStudio() {
  const [history, setHistory] = useState(() => snapshot(initialTheme()));
  const design = history.present;
  const [library, setLibrary] = useState(loadStudioLibrary);
  const [publication, setPublication] = useState<PublishedStudio|null>(null);
  const [publishAction,setPublishAction] = useState<{ type:'publish'|'clear'; base:ThemeStyle }|null>(null);
  const [isPublishing,setIsPublishing] = useState(false);
  const [notice, setNotice] = useState('');
  const [agentPrompt, setAgentPrompt] = useState('');
  const [agentModel, setAgentModel] = useState(() => localStorage.getItem('sonora:studio-local-model') || 'qwen2.5-coder:7b');
  const [agentEndpoint, setAgentEndpoint] = useState(() => localStorage.getItem('sonora:studio-local-endpoint') || 'http://127.0.0.1:11434/api/chat');
  const [agentBusy, setAgentBusy] = useState(false);
  const [aiHistoryOpen,setAiHistoryOpen] = useState(false);
  const [sourceHistory,setSourceHistory] = useState<SourceHistoryItem[]>([]);
  const [historyError,setHistoryError] = useState('');
  const [historyPatch,setHistoryPatch] = useState<{id:string;patch:string}|null>(null);
  const [agentTask,setAgentTask] = useState<'theme'|'source'>('theme');
  const [sourceQueue,setSourceQueue] = useState<SourceQueueItem[]>([]);
  const [queueOpen,setQueueOpen] = useState(false);
  const [queueError,setQueueError] = useState('');
  const sourceQueueRequest = useRef(0);
  const queueCount = sourceQueue.filter(item=>!['deployed','failed','skipped'].includes(item.status)).length;
  const reviewedPatches = sourceQueue.filter(item=>item.status==='review' && item.patch);
  const [applyingSource,setApplyingSource] = useState(false);
  const [sourceDeployError,setSourceDeployError] = useState('');
  const [previewVersion,setPreviewVersion] = useState('');
  const [agentConnection, setAgentConnection] = useState<'local' | 'settings' | 'codex' | ''>(() => {
    const saved = localStorage.getItem('sonora:studio-agent-connection');
    return saved === 'local' || saved === 'settings' || saved === 'codex' ? saved : '';
  });
  const aiSettings = useAiSettings();
  const [device, setDevice] = useState<Device>(() => innerWidth < 760 ? 'Phone' : 'Desktop');
  const [mode, setMode] = useState<'inspect' | 'interact'>('inspect');
  const [activePanel, setActivePanel] = useState<'theme' | 'element'>('theme');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [view, setView] = useState<StudioViewport>('all');
  const [state, setState] = useState<StudioState>('normal');
  const [layers, setLayers] = useState<Selection[]>([]);
  const [filter, setFilter] = useState('');
  const [extraProperty, setExtraProperty] = useState('');
  const [doc, setDoc] = useState<Document | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [workspaceHeight, setWorkspaceHeight] = useState(0);
  const [mobilePanel, setMobilePanel] = useState<'canvas' | 'properties' | 'layers'>('canvas');
  const [exportOpen, setExportOpen] = useState(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const refreshHighlight = useRef<()=>void>();
  const currentSelection = useRef(selection);
  currentSelection.current = selection;
  const currentDesign = useRef(design);
  currentDesign.current = design;
  const layoutViewport = useRef(view);
  layoutViewport.current = view;
  const [width, height] = sizes[device];
  const scale = Math.min(1, (workspaceWidth ? Math.max(workspaceWidth - 32, 170) : width) / width,
    workspaceHeight && innerWidth > 760 ? Math.max(workspaceHeight - 36, 270) / height : 1);
  const change = (mutate: (current: StudioTheme) => StudioTheme) => {
    setNotice('');
    setHistory(current => {
      const next = mutate(current.present);
      if (next === current.present || JSON.stringify(next) === JSON.stringify(current.present)) return current;
      return { past: [...current.past.slice(-79), current.present], present: next, future: [] };
    });
  };
  const undo = () => setHistory(current => current.past.length ? {
    past: current.past.slice(0, -1), present: current.past[current.past.length - 1],
    future: [current.present, ...current.future],
  } : current);
  const redo = () => setHistory(current => current.future.length ? {
    past: [...current.past, current.present], present: current.future[0], future: current.future.slice(1),
  } : current);

  const applyDesign = (value: StudioTheme) => {
    setHistory(snapshot(value));
    setNotice('');
    setSelection(null);
    setActivePanel('theme');
  };

  const refreshAiHistory = async () => {
    setLibrary(loadStudioLibrary());
    if (!publication?.canPublish) return;
    try {
      const response = await fetch('/api/ai/studio/source/history',{cache:'no-store'});
      if (!response.ok) throw new Error();
      const entries = await response.json();
      if (!Array.isArray(entries)) throw new Error();
      setSourceHistory(entries);
    } catch { setHistoryError('Couldn’t load the server’s source change history.'); }
  };

  const refreshSourceQueue = async () => {
    const requested = ++sourceQueueRequest.current;
    try {
      const response = await fetch('/api/ai/studio/source/queue',{cache:'no-store',signal:AbortSignal.timeout(6000)});
      if (!response.ok) throw new Error();
      const items = await response.json();
      if (!Array.isArray(items)) throw new Error();
      if (sourceQueueRequest.current===requested) {
        setSourceQueue(items);
        setQueueError('');
      }
    } catch {
      if (sourceQueueRequest.current===requested) setQueueError('Couldn’t load the source queue.');
    }
  };

  useEffect(()=>{
    if (!publication?.canPublish) {
      sourceQueueRequest.current++;
      setSourceQueue([]);
      setQueueOpen(false);
      return;
    }
    void refreshSourceQueue();
    const timer = window.setInterval(()=>void refreshSourceQueue(),queueOpen ? 1800 : 5000);
    return ()=>window.clearInterval(timer);
  },[publication?.canPublish,queueOpen]);

  const skipSource = async (id:string) => {
    try {
      const response = await fetch('/api/ai/studio/source/queue/'+encodeURIComponent(id),{method:'DELETE'});
      if (!response.ok) throw new Error();
      void refreshSourceQueue();
    } catch { setQueueError('The request could not be skipped. It may have already started deploying.'); }
  };

  const revertThemeEdit = (id:string) => {
    try {
      const updated = revertStudioAiEdit(id,currentDesign.current);
      if (updated.id===design.id) change(()=>updated);
      else applyDesign(updated);
      setLibrary(loadStudioLibrary());
      setHistoryError('');
      setNotice('Theme edit reverted.');
    } catch(error) { setHistoryError(error instanceof Error ? error.message : 'Couldn’t revert the theme edit.'); }
  };

  const viewSourcePatch = async (id:string) => {
    if (historyPatch?.id===id) {setHistoryPatch(null);return;}
    try {
      const response = await fetch('/api/ai/studio/source/history/'+encodeURIComponent(id),{cache:'no-store'});
      if (!response.ok) throw new Error();
      setHistoryPatch({id,patch:(await response.json()).patch});
      setHistoryError('');
    } catch { setHistoryError('Couldn’t load this source patch.'); }
  };

  const persist = (apply: boolean) => {
    try {
      saveStudioTheme(design, apply);
      setLibrary(loadStudioLibrary());
      setNotice(apply ? 'Applied to Sonora on this device.' : 'Theme saved.');
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Couldn’t save the theme.'); }
  };
  useEffect(() => {
    let active = true;
    const refresh = () => void fetchPublishedStudio().then(value => { if (active) setPublication(value); })
      .catch(() => { if (active) setPublication(null); });
    window.addEventListener('focus',refresh);
    window.addEventListener('sonora:account-access',refresh);
    refresh();
    return () => {
      active=false;
      window.removeEventListener('focus',refresh);
      window.removeEventListener('sonora:account-access',refresh);
    };
  },[]);
  const publish = async () => {
    if (!publishAction || !publication?.canPublish || isPublishing) return;
    setIsPublishing(true);
    try {
      const action = publishAction;
      const value = await fetchPublishedStudio(action.type==='publish'?'PUT':'DELETE',{
        revision:publication.revision,...(action.type==='publish'?{theme:design}:{base:action.base}),
      });
      setPublication(value);
      setPublishAction(null);
      setNotice(action.type==='publish'?'Theme published for '+baseName(action.base)+'.':'Published edits removed from '+baseName(action.base)+'.');
    } catch (error) {
      setNotice(error instanceof Error?error.message:'The server theme could not be updated.');
      setPublishAction(null);
      void fetchPublishedStudio().then(setPublication).catch(()=>{});
    } finally { setIsPublishing(false); }
  };
  const select = (value: Selection) => {
    setSelection(value);
    setActivePanel('element');
    setExtraProperty('');
  };
  const commitLayout = (patches:LayoutPatch[], target:Selection) => {
    if (!patches.length) return;
    const viewport=layoutViewport.current;
    change(current => {
      const rules=[...current.rules];
      for (const patch of patches) {
        const {selector,label}=patch.selection;
        const index=rules.findIndex(item=>item.selector===selector&&item.viewport===viewport&&item.state==='normal');
        if (index>=0) rules[index]={...rules[index],styles:{...rules[index].styles,...patch.styles}};
        else rules.push({selector,label,viewport,state:'normal',styles:patch.styles});
      }
      return {...current,rules};
    });
    setState('normal');
    select(target);
    setNotice('Layout edited. Save to keep your changes.');
  };

  useEffect(() => {
    document.title = 'Theme Studio — Sonora';
    const keyboard = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key === 's') { event.preventDefault(); persist(false); return; }
      if ((event.target as Element | null)?.closest('input,select,textarea,[contenteditable]')) return;
      if (event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); }
      if (event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [design]);

  useEffect(() => { initializeCloudAccount(); }, []);

  useEffect(() => {
    if (!doc) return;
    doc.documentElement.dataset.studioInteraction = mode;
    return () => { delete doc.documentElement.dataset.studioInteraction; };
  }, [doc, mode]);

  useEffect(() => {
    if (!workspace.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setWorkspaceWidth(entry.contentRect.width);
      setWorkspaceHeight(entry.contentRect.height);
    });
    observer.observe(workspace.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!doc?.body) return;
    sendPreview(doc, design);
    refreshHighlight.current?.();
  }, [doc, design]);

  useEffect(() => {
    if (!doc?.body) return;
    const box = doc.createElement('div');
    box.className='studio-preview-selection';
    box.setAttribute('role','group');
    box.setAttribute('aria-label','Selection layout handles');
    box.style.cssText = 'display:none;position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;outline:2px solid #9ef1d1;outline-offset:1px;background:#9ef1d115;border-radius:3px';
    doc.body.append(box);
    const selectedElement = () => {
      const chosen=currentSelection.current;
      return chosen?.element.isConnected ? chosen.element : chosen ? frameSelection(doc,chosen.selector) : null;
    };
    const draw = (target?: Element | null) => {
      const selected=selectedElement();
      const node=selected??target;
      if (mode !== 'inspect' || !node?.getClientRects().length || node.closest('[inert]')) { box.style.display = 'none'; return; }
      const rect = node.getBoundingClientRect();
      Object.assign(box.style, { display: 'block', left: rect.left + 'px', top: rect.top + 'px',
        width: rect.width + 'px', height: rect.height + 'px' });
      const frameWidth=doc.documentElement.clientWidth;
      const toolbarCenter=Math.max(68,Math.min(frameWidth-68,rect.left+rect.width/2));
      box.style.setProperty('--studio-tool-center',(toolbarCenter-rect.left)+'px');
      box.toggleAttribute('data-has-selection',!!selected);
      box.toggleAttribute('data-near-top',rect.top<35);
    };
    refreshHighlight.current=()=>draw();
    const cleanHandles=mode==='inspect'?mountLayoutHandles(doc,box,selectedElement,commitLayout,()=>draw(),setNotice):undefined;
    const pointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (mode === 'inspect' && target?.closest('#root,[data-sonora-overlay]')) draw(target.closest('svg') ?? target);
    };
    const click = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (mode !== 'inspect' || !target?.closest('#root,[data-sonora-overlay]')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const item = selectElement(target);
      select(item);
    };
    const interceptPress = (event: Event) => {
      const target = event.target as Element | null;
      if (mode === 'inspect' && target?.closest('#root,[data-sonora-overlay]')) event.stopImmediatePropagation();
    };
    const keyboard = (event: KeyboardEvent) => {
      if (mode !== 'inspect') return;
      const target = event.target as Element | null;
      if (event.ctrlKey || event.metaKey) {
        if (event.key.toLowerCase() === 'z' && !target?.closest('input,textarea,[contenteditable]')) {
          event.preventDefault();
          if (event.shiftKey) redo(); else undo();
        }
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && target?.matches('button,a,input,[tabindex]')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        select(selectElement(target));
      }
    };
    const redraw = () => draw();
    let frame = 0;
    const scan = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const nodes = doc.querySelectorAll('#root :is(aside,nav,main,header,h1,h2,button,article,input,[role=dialog]),[data-sonora-overlay] :is(button,h1,h2)');
        const seen = new Set<string>();
        const next: Selection[] = [];
        for (const node of nodes) {
          if (next.length === 130) break;
          if (!node.getClientRects().length || node.closest('[inert],[aria-hidden=true]')) continue;
          const item = selectElement(node);
          if (seen.has(item.selector)) continue;
          seen.add(item.selector);
          next.push(item);
        }
        setLayers(next);
        draw();
      });
    };
    const changes = new MutationObserver(scan);
    changes.observe(doc.body, { childList: true, subtree: true });
    doc.addEventListener('pointermove', pointer, true);
    doc.addEventListener('pointerleave', redraw);
    doc.addEventListener('pointerdown', interceptPress, true);
    doc.addEventListener('pointerup', interceptPress, true);
    doc.addEventListener('click', click, true);
    doc.addEventListener('keydown', keyboard, true);
    doc.addEventListener('scroll', redraw, true);
    scan();
    return () => {
      changes.disconnect();
      cancelAnimationFrame(frame);
      doc.removeEventListener('pointermove', pointer, true);
      doc.removeEventListener('pointerleave', redraw);
      doc.removeEventListener('pointerdown', interceptPress, true);
      doc.removeEventListener('pointerup', interceptPress, true);
      doc.removeEventListener('click', click, true);
      doc.removeEventListener('keydown', keyboard, true);
      doc.removeEventListener('scroll', redraw, true);
      refreshHighlight.current=undefined;
      cleanHandles?.();
      box.remove();
    };
  }, [doc, mode]);

  useEffect(()=>{refreshHighlight.current?.();},[selection,mode,device]);

  const selectedNode = selection && doc ? (selection.element.isConnected ? selection.element : frameSelection(doc, selection.selector)) : null;
  useEffect(() => {
    if (!selectedNode || mode !== 'inspect' || state === 'normal') return;
    selectedNode.setAttribute('data-sonora-studio-state', state);
    return () => selectedNode.removeAttribute('data-sonora-studio-state');
  }, [selectedNode, state, mode]);
  const computed: CSSStyleDeclaration | undefined = selectedNode ? doc?.defaultView?.getComputedStyle(selectedNode) : undefined;
  const rootStyles = doc ? doc.defaultView?.getComputedStyle(doc.documentElement) : undefined;
  const rule = design.rules.find(item => item.selector === selection?.selector && item.viewport === view && item.state === state);
  const canBindAction = state === 'normal' && !!selectedNode?.matches('button, a[href], [role="button"]');
  const connection = publication?.canUseCodex && (!agentConnection || agentConnection === 'codex') ? 'codex'
    : agentConnection === 'local' || agentConnection === 'settings' ? agentConnection
    : aiSettings.model && aiSettings.key ? 'settings' : 'local';
  const setRule = (mutate: (item: StudioRule) => StudioRule) => {
    if (!selection) return;
    change(current => {
      if (current.id !== design.id) return current;
      const rules = [...current.rules];
      const index = rules.findIndex(item => item.selector === selection.selector && item.viewport === view && item.state === state);
      const next = mutate(rules[index] ?? { label: selection.label, selector: selection.selector, viewport: view, state, styles: {} });
      if (Object.keys(next.styles).length || next.icon || next.motion || next.action) {
        if (index >= 0) rules[index] = next;
        else rules.push(next);
      } else if (index >= 0) rules.splice(index, 1);
      return { ...current, rules };
    });
  };
  const setProperty = (property: string, value: string) => setRule(item => {
    const styles = { ...item.styles };
    if (value) styles[property] = value;
    else delete styles[property];
    return { ...item, styles };
  });
  const askAgent = async () => {
    if (!selection || !agentPrompt.trim() || agentBusy) return;
    const source = agentTask === 'source' && publication?.canPublish;
    setAgentBusy(true);
    try {
      if (connection === 'local') {
        localStorage.setItem('sonora:studio-local-model', agentModel.trim());
        localStorage.setItem('sonora:studio-local-endpoint', agentEndpoint.trim());
      }
      const parent = selectedNode?.parentElement;
      const parentStyle = parent && doc?.defaultView?.getComputedStyle(parent);
      const layout = (style?: CSSStyleDeclaration) => style && Object.fromEntries(
        ['display','flex-direction','justify-content','justify-items','align-items','text-align','width']
          .map(property => [property,style.getPropertyValue(property)]),
      );
      const credentials = connection === 'codex' ? {provider:'codex'} : connection === 'local' ? {provider:'local', model:agentModel.trim(), endpoint:agentEndpoint.trim()}
        : {provider:aiSettings.provider, model:aiSettings.model, key:aiSettings.key};
      const response = await fetch(source?'/api/ai/studio/source/queue':'/api/ai/studio', {
        method:'POST', headers:{'Content-Type':'application/json'},
        signal:AbortSignal.timeout(95000),
        body:JSON.stringify({...credentials,context:JSON.stringify({request:agentPrompt.trim(),theme:{name:design.name,base:design.base},selection:{
          label:selection.label, selector:selection.selector, tag:selectedNode?.tagName, canBindAction, state, viewport:view, existing:rule,
          text:selectedNode?.textContent?.trim().slice(0,160), layout:layout(computed), parentLayout:layout(parentStyle ?? undefined),
          children:[...(selectedNode?.children ?? [])].slice(0,5).map(child => ({tag:child.tagName, text:child.textContent?.trim().slice(0,80)})),
          recapDate:selectedNode?.matches('.recap-edition-date, .recap-edition-date > strong'),
          route:selectedNode?.closest('[data-route-view]')?.getAttribute('data-route-view'),
        }})}),
      });
      const answer = await response.json().catch(() => null);
      if (!response.ok) throw new Error(answer?.error || 'The assistant request failed. Check your connection and sign-in.');
      if (source) {
        setNotice('Source change queued.');
        setAgentPrompt(current=>current===agentPrompt?'':current);
        void refreshSourceQueue();
        return;
      }
      const styles: Record<string,string> = {};
      for (const [key,value] of Object.entries(answer?.styles || {}).slice(0,80)) {
        if (typeof value === 'string' && styleValueIsValid(key,value)) styles[key] = value;
      }
      const motion = studioMotions.find(preset => preset === answer?.motion);
      const action = canBindAction ? studioAction(answer?.action) : undefined;
      const changeMotion = !!motion || answer?.motion === null;
      const changeAction = canBindAction && (!!action || answer?.action === null);
      const latest = currentDesign.current;
      const updated = latest.id===design.id && (Object.keys(styles).length || changeMotion || changeAction)
        ? saveStudioAiEdit(latest,{label:selection.label,selector:selection.selector,viewport:view,state,styles:{}},
          {styles,...(changeMotion && {motion}),...(changeAction && {action})},
          {id:newThemeId(),prompt:agentPrompt.trim(),provider:'model' in credentials?credentials.model:'Codex',createdAt:Date.now()})
        : null;
      if (updated) {
        change(()=>updated);
        setLibrary(loadStudioLibrary());
      }
      const message = typeof answer?.message === 'string' ? answer.message.trim().slice(0,500) : '';
      setNotice(updated ? message || 'Changes applied to the selected element.'
        : 'No changes were applied.' + (message ? ' ' + message : ''));
      if (updated) setAgentPrompt(current => current === agentPrompt ? '' : current);
    } catch(error) { setNotice(error instanceof Error?error.message:'The assistant failed.'); }
    finally { setAgentBusy(false); }
  };

  const deploySource = async (id:string, reverse=false, batch?:SourceQueueItem[], review?:string) => {
    if (applyingSource) return;
    setApplyingSource(true);
    setSourceDeployError('');
    try {
      const response = await fetch('/api/ai/studio/source/'+(batch?'batch':reverse?'revert':'apply'),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(batch ? {reviews:batch.map(item=>({id:item.id,revision:item.review}))} : {id,review}),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Couldn’t apply the source proposal.');
      if (!data.id && data.phase==='published') {
        setNotice('These patches cancel each other out. No deployment was needed.');
        return;
      }
      const jobId = data.id;
      const phaseLabel:Record<string,string> = {
        applying:'Applying source patch…',checking:'Type-checking Sonora…',building:'Building Sonora…',publishing:'Deploying the new build…',
      };
      let job = data;
      while (phaseLabel[job.phase]) {
        setNotice(phaseLabel[job.phase]);
        await new Promise(resolve=>window.setTimeout(resolve,1400));
        const status = await fetch('/api/ai/studio/source/deployment?id='+encodeURIComponent(jobId),{cache:'no-store'});
        if (!status.ok) throw new Error('Couldn’t check deployment progress. The server may still be building.');
        job = await status.json();
        if (job?.id !== jobId) throw new Error('Couldn’t find this deployment on the server.');
      }
      if (job.phase !== 'published') throw new Error(job.error || 'The deployment did not complete.');
      const worker = navigator.serviceWorker;
      const previous = worker?.controller;
      const registration = await worker?.getRegistration('/').catch(()=>undefined);
      await registration?.update().catch(()=>{});
      if (previous && worker.controller===previous && (registration?.installing || registration?.waiting)) {
        await new Promise<void>(resolve=>{
          worker.addEventListener('controllerchange',()=>resolve(),{once:true});
          window.setTimeout(resolve,8000);
        });
      }
      setPreviewVersion(job.entry);
      setNotice(batch?'Source batch deployed to Sonora.':reverse?'Source change reverted and deployed.':'Source changes deployed to Sonora.');
    } catch(error) {
      setSourceDeployError(error instanceof Error ? error.message : 'Couldn’t deploy the source proposal.');
      setNotice('Source deployment needs attention.');
    } finally {
      setApplyingSource(false);
      void refreshSourceQueue();
      if (aiHistoryOpen) void refreshAiHistory();
    }
  };

  const loadFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      if (file.size > 1_000_000) throw new Error('Choose a theme file under 1 MB.');
      const data = readStudioTheme(JSON.parse(await file.text()));
      if (!data) throw new Error('Choose a valid Sonora theme JSON file.');
      const imported = { ...data, id: newThemeId() };
      saveStudioTheme(imported);
      setLibrary(loadStudioLibrary());
      applyDesign(imported);
      setNotice('Theme imported.');
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Couldn’t import that theme.'); }
  };
  const exportDesign = (asCss: boolean) => {
    const file = design.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sonora-theme';
    download(file + (asCss ? '.css' : '.sonora-theme.json'), asCss ? 'text/css' : 'application/json',
      asCss ? studioStylesheet(design, true) : JSON.stringify(design, null, 2));
    setExportOpen(false);
    setNotice('Theme exported.');
  };
  const properties = new Set(propertyGroups.flatMap(group => group.fields.map(field => field.key)));
  const searchableProperties = computed ? Array.from(computed).filter(key => /^[a-z][a-z-]+$/.test(key) && !properties.has(key)).sort() : [];
  const additional = [...new Set([...Object.keys(rule?.styles ?? {}).filter(key => !properties.has(key)), ...(extraProperty ? [extraProperty] : [])])];
  const filtered = layers.filter(item => (item.label + ' ' + item.selector).toLowerCase().includes(filter.toLowerCase()));
  const frameStyle = { '--frame-w': width + 'px', '--frame-h': height + 'px', '--frame-scale': scale,
    '--canvas-w': width * scale + 'px', '--canvas-h': height * scale + 'px' } as CSSProperties;

  return <div className="sonora-studio" data-panel={mobilePanel}>
    <header className="studio-header">
      <a className="studio-brand" href="/" aria-label="Back to Sonora"><ArrowLeft size={17}/><span>Sonora</span></a>
      <span className="studio-divider"/>
      <h1>Theme Studio</h1>
      <div className="studio-history">
        <button className="studio-icon" onClick={undo} disabled={!history.past.length} aria-label="Undo" title="Undo"><Undo2 size={17}/></button>
        <button className="studio-icon" onClick={redo} disabled={!history.future.length} aria-label="Redo" title="Redo"><Redo2 size={17}/></button>
      </div>
      <div className="studio-actions">
        {publication?.canPublish && <button className="studio-icon" aria-label="Source change queue" title="Source change queue" onClick={()=>setQueueOpen(true)}>
          <ListOrdered size={16}/>{queueCount>0&&<span className="studio-queue-count">{queueCount}</span>}
        </button>}
        <button className="studio-icon" aria-label="AI change history" title="AI change history" onClick={()=>{
          setHistoryError('');setAiHistoryOpen(true);void refreshAiHistory();
        }}><HistoryIcon size={16}/></button>
        <button onClick={() => persist(false)} className="studio-action" aria-label="Save theme"><Save size={16}/><span>Save</span></button>
        <div className="studio-export">
          <button onClick={() => setExportOpen(!exportOpen)} className="studio-action" aria-label="Export theme" aria-expanded={exportOpen}><Download size={16}/><span>Export</span></button>
          {exportOpen && <div className="studio-menu">
            <button onClick={() => exportDesign(false)}>Sonora theme (.json)</button>
            <button onClick={() => exportDesign(true)}>Stylesheet (.css)</button>
          </div>}
        </div>
        <button onClick={() => persist(true)} className="studio-apply"
          title="Apply only on this device"><Check size={16}/>Apply theme</button>
        {publication?.canPublish && <button className="studio-action studio-publish" aria-label="Publish theme to server"
          onClick={()=>setPublishAction({type:'publish',base:design.base})}><Globe2 size={16}/><span>Publish</span></button>}
      </div>
    </header>
    <div className="studio-mobile-tabs" role="group" aria-label="Studio panels">
      {(['canvas','layers','properties'] as const).map(panel => <button key={panel} aria-pressed={mobilePanel === panel}
        onClick={() => setMobilePanel(panel)}>{panel}</button>)}
    </div>
    <aside className="studio-layers">
      <div className="studio-panel-heading"><h2>Themes</h2>
        <button className="studio-icon" title="New theme" aria-label="New theme" onClick={() => applyDesign(draft())}><Plus size={18}/></button>
        <button className="studio-icon" title="Import theme" aria-label="Import theme" onClick={() => importInput.current?.click()}><Upload size={15}/></button>
        <input ref={importInput} type="file" aria-label="Sonora theme file" accept=".json,application/json" hidden onChange={loadFile}/>
      </div>
      <div className="studio-theme-list">
        {publication?.themes.map(theme=><div key={theme.base} className="studio-server-theme">
          <Globe2 size={14}/><span title={theme.name}>{baseName(theme.base)}</span>
          {publication.canPublish&&<button aria-label={'Edit published '+baseName(theme.base)} onClick={()=>applyDesign(theme)}>Edit</button>}
          {publication.canPublish&&<button aria-label={'Unpublish '+baseName(theme.base)} onClick={()=>setPublishAction({type:'clear',base:theme.base})}>Unpublish</button>}
        </div>)}
        {library.themes.map(theme => <button key={theme.id} aria-pressed={design.id === theme.id} onClick={() => applyDesign(theme)}>
          <i style={{background: theme.background, borderColor: theme.accent}}/><span>{theme.name}</span>{library.active === theme.id && <Check size={14}/>}
        </button>)}
        <label className="studio-base-picker"><span>Start from a Sonora theme</span>
          <select aria-label="Start from a Sonora theme" value="" onChange={e => applyDesign(draft(e.target.value as ThemeStyle))}>
            <option value="" disabled>Choose a starting theme</option>
            {VISUAL_THEMES.map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}
          </select>
        </label>
        {library.active && <button className="studio-clear" onClick={() => {
          clearStudioTheme(); setLibrary(loadStudioLibrary()); setNotice('Sonora’s built-in appearance restored.');
        }}>Restore built-in appearance</button>}
      </div>
      <div className="studio-panel-heading studio-layers-heading"><Layers3 size={15}/><h2>Layers</h2></div>
      <input className="studio-layer-search" aria-label="Find a preview layer" placeholder="Find a layer…" value={filter} onChange={e => setFilter(e.target.value)}/>
      <div className="studio-layer-list">
        {filtered.map(item => <button key={item.selector} title={item.selector} aria-pressed={selection?.selector === item.selector} onClick={() => {
          setMode('inspect'); item.element.scrollIntoView({ block: 'nearest', inline: 'nearest' }); select(item);
          if(innerWidth<=760)setMobilePanel('properties');
        }}><i/><span>{item.label}</span></button>)}
      </div>
    </aside>
    <main className="studio-center" aria-label="Live theme preview">
      <div className="studio-toolbar">
        <div className="studio-segmented" role="group" aria-label="Preview device">
          {([['Desktop',Monitor],['Tablet',Tablet],['Phone',Smartphone]] as const).map(([name,Icon]) => <button key={name}
            onClick={() => setDevice(name)} aria-label={name + ' preview'} aria-pressed={device === name} title={name}><Icon size={17}/></button>)}
        </div>
        <span className="studio-dimensions">{width} × {height}</span>
        <div className="studio-segmented studio-mode" role="group" aria-label="Preview interaction">
          <button aria-label="Inspect elements" aria-pressed={mode === 'inspect'} onClick={() => setMode('inspect')} title="Select elements in the preview"><MousePointer2 size={15}/>Inspect</button>
          <button aria-label="Interact with Sonora" aria-pressed={mode === 'interact'} onClick={() => setMode('interact')} title="Navigate and use Sonora"><Play size={14}/>Interact</button>
        </div>
      </div>
      <div className="studio-workspace" ref={workspace}>
        <div className="studio-artboard" style={frameStyle}>
          <iframe ref={iframe} title="Live Sonora preview" src={'/?theme-preview=1'+(previewVersion?'&build='+encodeURIComponent(previewVersion):'')} allow="autoplay; fullscreen"
            onLoad={() => setDoc(iframe.current?.contentDocument ?? null)}/>
        </div>
      </div>
      <footer className="studio-status">
        <span role="status">{notice || (selection ? selection.label : mode === 'inspect' ? 'Select an element on the canvas.' : 'Browse Sonora in the preview.')}</span>
        <span>{Math.round(scale * 100)}%</span>
        <a href="/" target="_blank" rel="noreferrer" title="Open your Sonora app" aria-label="Open Sonora in a new tab"><ArrowUpRight size={15}/></a>
      </footer>
    </main>
    <aside className="studio-inspector" aria-label="Theme properties">
      <div className="studio-inspector-tabs" role="group" aria-label="Properties panel">
        <button aria-pressed={activePanel === 'theme'} onClick={() => setActivePanel('theme')}><SlidersHorizontal size={15}/> Theme</button>
        <button aria-pressed={activePanel === 'element'} onClick={() => setActivePanel('element')}><PanelTop size={15}/> Element</button>
      </div>
      <div className="studio-inspector-scroll">
        {activePanel === 'theme' ? <>
          <div className="studio-inspector-title"><h2>Theme settings</h2></div>
          <label className="studio-simple-field"><span>Name</span><input aria-label="Theme name" maxLength={64} value={design.name}
            onChange={e => change(current => ({...current,name:e.target.value}))}/></label>
          <label className="studio-simple-field"><span>Base theme</span><select aria-label="Base theme" value={design.base} onChange={e => {
            const base = VISUAL_THEMES.find(theme => theme.id === e.target.value);
            if (base) change(current => ({...current,base:base.id,accent:base.accent,background:base.background}));
          }}>{VISUAL_THEMES.map(theme => <option key={theme.id} value={theme.id}>{theme.name}</option>)}</select></label>
          <div className="studio-color-rows">
            {(['background','accent'] as const).map(name => <label className="studio-primary-color" key={name}>
              <span>{name === 'background' ? 'Background' : 'Accent'}</span>
              <span><input type="color" aria-label={'Theme ' + name} value={design[name]} onChange={e => change(current => ({ ...current,[name]:e.target.value }))}/>
              <code>{design[name].toUpperCase()}</code></span>
            </label>)}
          </div>
          <details className="studio-group" open>
            <summary>Global styles<ChevronDown size={15}/></summary>
            <div>{studioTokens.map(token => <PropertyField key={token.property}
              field={{name:token.name,key:token.property,type:token.type}}
              value={design.tokens[token.property] || ''} computed={rootStyles?.getPropertyValue(token.property).trim()}
              onChange={value => change(current => {
                const tokens = {...current.tokens};
                if (value) tokens[token.property] = value;
                else delete tokens[token.property];
                return {...current,tokens};
              })}/>)}</div>
          </details>
          {!!design.rules.length && <details className="studio-group" open>
            <summary>Edited elements <span>{design.rules.length}</span><ChevronDown size={15}/></summary>
            <div className="studio-edits">{design.rules.map(item => <div key={item.selector + item.viewport + item.state}>
              <button onClick={() => {
                const element = doc && frameSelection(doc, item.selector);
                if (element) select({...item, element});
                else if (doc) select({...item, element: doc.documentElement});
                setView(item.viewport); setState(item.state);
              }} title={item.selector}>{item.label}<small>{item.viewport} · {item.state}</small></button>
              <button aria-label={'Remove ' + item.label + ' styles'} title="Remove styles" onClick={() => change(current => ({
                ...current,rules:current.rules.filter(entry => entry !== item),
              }))}><X size={14}/></button>
            </div>)}</div>
          </details>}
        </> : selection ? <>
          <div className="studio-inspector-title">
            <div><h2>{selection.label}</h2><code title={selection.selector}>{selection.selector}</code></div>
            {selectedNode?.parentElement && selectedNode.parentElement.id !== 'root' && <button className="studio-icon" aria-label="Select parent element" title="Select parent" onClick={() => select(selectElement(selectedNode.parentElement!))}><ChevronUp size={17}/></button>}
          </div>
          <div className="studio-conditions">
            <label><span>Device</span><select aria-label="Style device" value={view} onChange={e => {
              const next=e.target.value as StudioViewport;
              setView(next);
              if(next==='phone')setDevice('Phone');
              if(next==='desktop'&&device==='Phone')setDevice('Desktop');
            }}>
              <option value="all">All sizes</option><option value="phone">Phone</option><option value="desktop">Desktop & tablet</option>
            </select></label>
            <label><span>State</span><select aria-label="Element state" value={state} onChange={e => setState(e.target.value as StudioState)}>
              <option value="normal">Default</option><option value="hover">Hover</option><option value="focus-visible">Keyboard focus</option><option value="active">Pressed</option>
            </select></label>
          </div>
          {state === 'normal' && <button className="studio-action" onClick={() => setProperty('display',rule?.styles.display === 'none' ? '' : 'none')}>
            {rule?.styles.display === 'none' ? 'Restore element' : 'Remove element'}
          </button>}
          {canBindAction && <label className="studio-simple-field studio-inline">
            <span>Button action</span><select aria-label="Button action" value={rule?.action ?? ''} onChange={e => {
              const action = studioAction(e.target.value);
              setRule(item => ({...item,action}));
            }}>
              <option value="">Original behavior</option>
              {Object.entries(studioActions).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>}
          <details className="studio-group">
            <summary>AI assistant<ChevronDown size={15}/></summary>
            <div>
              {publication?.canPublish && <label className="studio-simple-field"><span>Edit mode</span>
                <select aria-label="AI edit mode" value={agentTask} disabled={agentBusy}
                  onChange={event=>setAgentTask(event.target.value==='source'?'source':'theme')}>
                  <option value="theme">Theme settings</option><option value="source">Sonora source code</option>
                </select>
              </label>}
              {agentTask==='source' && <p className="studio-agent-help">Queue changes, then review each patch before deployment.</p>}
              <label className="studio-simple-field"><span>Connection</span><select aria-label="AI connection" value={connection} onChange={e=>{
                const value = e.target.value === 'codex' ? 'codex' : e.target.value === 'settings' ? 'settings' : 'local';
                setAgentConnection(value);
                localStorage.setItem('sonora:studio-agent-connection',value);
              }}>{publication?.canUseCodex && <option value="codex">Codex subscription</option>}<option value="local">Local model API</option><option value="settings">Sonora AI settings</option></select></label>
              {connection === 'local' ? <><label className="studio-simple-field"><span>Endpoint URL</span>
                <input type="url" aria-label="Local AI endpoint" value={agentEndpoint} maxLength={400} onChange={e=>setAgentEndpoint(e.target.value)}/>
              </label><label className="studio-simple-field"><span>Model name</span>
                <input aria-label="Local AI model" value={agentModel} maxLength={160} onChange={e=>setAgentModel(e.target.value)}/>
              </label><p className="studio-agent-help">Use an Ollama chat or OpenAI-compatible endpoint reachable from the Sonora server.</p></> : connection === 'codex' ? <p className="studio-agent-help">Uses the ChatGPT sign-in on the Sonora server.</p> : <p className="studio-agent-help">{aiSettings.model && aiSettings.key
                ? aiProviders[aiSettings.provider].name + ' · ' + aiSettings.model
                : 'Add a model and key under Sonora’s AI settings.'}</p>}
              <label className="studio-simple-field"><span>Ask about {selection.label}</span><textarea aria-label="Ask AI to edit selection" value={agentPrompt} maxLength={2500} onChange={e=>setAgentPrompt(e.target.value)} rows={3}/></label>
              <button className="studio-action" disabled={agentBusy || !agentPrompt.trim() || (connection === 'local' && (!agentModel.trim() || !agentEndpoint.trim())) ||
                (connection === 'settings' && (!aiSettings.model || !aiSettings.key))}
                onClick={()=>void askAgent()}>{agentBusy?'Submitting…':agentTask==='source'?'Queue source change':'Apply AI changes'}</button>
              {agentTask==='source' && <button className="studio-action" onClick={()=>setQueueOpen(true)}>View source queue{queueCount>0?' ('+queueCount+')':''}</button>}
            </div>
          </details>
          <div key={selection.selector + view + state}>
            {propertyGroups.map((group, index) => <details key={group.name} className="studio-group" open={index === 0 || undefined}>
              <summary>{group.name}<ChevronDown size={15}/></summary>
              <div>{group.name === 'Appearance' && <label className="studio-blur-field">
                <span>Backdrop blur</span>
                <input type="range" aria-label="Backdrop blur" min={0} max={36}
                  value={Number((rule?.styles['backdrop-filter'] || computed?.getPropertyValue('backdrop-filter'))?.match(/blur\(([\d.]+)px\)/)?.[1] || 0)}
                  onChange={e=>setProperty('backdrop-filter',e.target.value==='0'?'none':'blur('+e.target.value+'px)')}/>
              </label>}{group.name === 'Layout' && <label className="studio-simple-field studio-inline">
                <span>Layout preset</span><select aria-label="Layout preset" value="" onChange={e=>setRule(item=>({
                  ...item,styles:{...item.styles,...layoutPresets[e.target.value]},
                }))}>
                  <option value="" disabled>Choose a preset</option>
                  {Object.keys(layoutPresets).map(preset=><option key={preset}>{preset}</option>)}
                </select>
              </label>}{group.name === 'Motion' && <label className="studio-simple-field studio-inline">
                <span>Animation preset</span><select aria-label="Animation preset" value={rule?.motion ?? ''} onChange={e =>
                  setRule(item => ({...item,motion:(e.target.value || undefined) as StudioMotion|undefined}))}>
                  <option value="">Inherited</option>{studioMotions.map(motion => <option key={motion}>{motion}</option>)}
                </select>
              </label>}
              {group.name === 'Motion' && rule?.motion && <button className="studio-action studio-replay" onClick={()=>{
                for(const animation of selectedNode?.getAnimations() || []){
                  if((animation as CSSAnimation).animationName?.startsWith('sonora-studio-')){
                    animation.currentTime=0;
                    animation.play();
                  }
                }
              }}><Play size={13}/>Replay animation</button>}
              {group.fields.map(field => <PropertyField key={field.key} field={field} value={rule?.styles[field.key] || ''}
                computed={computed?.getPropertyValue(field.key).trim()} onChange={value => setProperty(field.key,value)}/>)}</div>
            </details>)}
            {(rule?.icon || selectedNode?.matches('svg') || selectedNode?.querySelector(':scope > svg')) && <details className="studio-group" open>
              <summary>Icon<ChevronDown size={15}/></summary>
              <div className="studio-icons">
                <button aria-pressed={!rule?.icon} onClick={() => setRule(item => ({...item,icon:undefined}))}>Original</button>
                {Object.entries(studioIcons).map(([name, path]) => <button key={name} title={name} aria-label={name + ' icon'}
                  aria-pressed={rule?.icon === name} onClick={() => setRule(item => ({...item,icon:name as StudioIcon}))}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                    aria-hidden="true" dangerouslySetInnerHTML={{__html:path}}/>
                </button>)}
              </div>
            </details>}
            <details className="studio-group">
              <summary>More properties<ChevronDown size={15}/></summary>
              <div>
                <label className="studio-simple-field studio-inline"><span>Property</span>
                  <select aria-label="Additional property" value={extraProperty} onChange={e=>setExtraProperty(e.target.value)}>
                    <option value="">Add a property</option>{searchableProperties.map(key => <option key={key}>{key}</option>)}
                  </select>
                </label>
                {additional.map(key => <PropertyField key={key} field={{name:key,key}} value={rule?.styles[key] || ''}
                  computed={computed?.getPropertyValue(key).trim()} onChange={value=>setProperty(key,value)}/>)}
              </div>
            </details>
          </div>
        </> : <div className="studio-empty"><CircleHelp size={22}/><p>Select an element on the canvas or in the layer list.</p></div>}
      </div>
    </aside>
    {queueOpen && publication?.canPublish && <div className="studio-publish-scrim" onClick={event=>{if(event.target===event.currentTarget)setQueueOpen(false);}}>
      <section className="studio-publish-dialog studio-ai-history" role="dialog" aria-modal="true" aria-labelledby="studio-source-queue-title"
        onKeyDown={event=>{if(event.key==='Escape')setQueueOpen(false);}}>
        <header><h2 id="studio-source-queue-title">Source change queue</h2>
          <button autoFocus className="studio-icon" aria-label="Close source queue" onClick={()=>setQueueOpen(false)}><X size={17}/></button>
        </header>
        {queueError && <p role="alert">{queueError}</p>}
        {applyingSource && <p aria-live="polite">{notice}</p>}
        {sourceDeployError && <pre role="alert">{sourceDeployError}</pre>}
        {reviewedPatches.length>1 && <button className="studio-apply" disabled={applyingSource}
          onClick={()=>void deploySource('',false,reviewedPatches)}>Apply batch ({reviewedPatches.length})</button>}
        {!sourceQueue.length && <p>No source requests queued.</p>}
        {sourceQueue.map(item=><article key={item.id}>
          <strong>{item.prompt}</strong>
          <small>{item.selection} · {queueStatus[item.status]}</small>
          {item.message && <p>{item.message}</p>}
          {item.status==='review' && item.patch && <details open>
            <summary>Review patch{item.files?.length?' · '+item.files.length+' '+(item.files.length===1?'file':'files'):''}</summary>
            <pre tabIndex={0}>{item.patch}</pre>
          </details>}
          {['waiting','preparing','review'].includes(item.status) && <div>
            {item.status==='review' && item.patch && <>
              {reviewedPatches[0]?.id===item.id && <button className="studio-action" disabled={applyingSource}
                onClick={()=>void deploySource(item.id,false,undefined,item.review)}>Apply and deploy</button>}
              <button className="studio-action" onClick={()=>download('sonora-source.patch','text/x-diff',item.patch!)}>Download patch</button>
            </>}
            <button className="studio-action" disabled={applyingSource && item.status==='review'} onClick={()=>void skipSource(item.id)}>Skip</button>
          </div>}
        </article>)}
      </section>
    </div>}
    {aiHistoryOpen && <div className="studio-publish-scrim" onClick={event=>{if(event.target===event.currentTarget)setAiHistoryOpen(false);}}>
      <section className="studio-publish-dialog studio-ai-history" role="dialog" aria-modal="true" aria-labelledby="studio-ai-history-title"
        onKeyDown={event=>{if(event.key==='Escape')setAiHistoryOpen(false);}}>
        <header><h2 id="studio-ai-history-title">AI change history</h2>
          <button autoFocus className="studio-icon" aria-label="Close AI change history" onClick={()=>setAiHistoryOpen(false)}><X size={17}/></button>
        </header>
        {historyError && <p role="alert">{historyError}</p>}
        {applyingSource && <p aria-live="polite">{notice}</p>}
        {sourceDeployError && <pre role="alert">{sourceDeployError}</pre>}
        <h3>Theme edits on this device</h3>
        {!library.aiEdits.length && <p>No AI theme edits yet.</p>}
        {library.aiEdits.map(item=><article key={item.id}>
          <strong>{item.after.label} · {item.themeName}</strong>
          <small>{historyTime(item.createdAt)} · {item.provider}{item.revertedAt?' · Reverted':''}</small>
          <p>{item.prompt}</p>
          <details><summary>Theme rule changes</summary><pre>{JSON.stringify({before:item.before,after:item.after},null,2)}</pre></details>
          {!item.revertedAt&&<button className="studio-action" onClick={()=>revertThemeEdit(item.id)}>Revert theme edit</button>}
        </article>)}
        {publication?.canPublish && <>
          <h3>Source changes on this server</h3>
          {!sourceHistory.length && <p>No AI source deployments yet.</p>}
          {sourceHistory.map(item=><article key={item.id}>
            <strong>{item.message || item.prompt}</strong>
            <small>{historyTime(item.createdAt)} · {item.provider} · {item.state}</small>
            <p>{item.prompt}</p>
            <small>{item.files.join(', ')}</small>
            <div>
              <button className="studio-action" onClick={()=>void viewSourcePatch(item.id)}>{historyPatch?.id===item.id?'Hide patch':'View patch'}</button>
              {['deployed','deploying','reverting'].includes(item.state) && <button className="studio-action" disabled={applyingSource}
                onClick={()=>void deploySource(item.id,true)}>Revert and deploy</button>}
            </div>
            {historyPatch?.id===item.id&&<pre tabIndex={0}>{historyPatch.patch}</pre>}
          </article>)}
        </>}
      </section>
    </div>}
    {publishAction&&publication?.canPublish&&<div className="studio-publish-scrim"
      onClick={event=>{if(event.target===event.currentTarget&&!isPublishing)setPublishAction(null);}}>
      <section className="studio-publish-dialog" role="dialog" aria-modal="true" aria-labelledby="studio-publish-title"
        onKeyDown={event=>{if(event.key==='Escape'&&!isPublishing)setPublishAction(null);}}>
        <h2 id="studio-publish-title">{publishAction.type==='publish'?'Publish':'Unpublish'} {baseName(publishAction.base)} edits?</h2>
        <p>{publishAction.type==='publish'?<>Listeners who choose <strong>{baseName(publishAction.base)}</strong> will see these edits.</> :
          <>Listeners using <strong>{baseName(publishAction.base)}</strong> will see the built-in design again.</>}</p>
        <div><button autoFocus className="studio-action" disabled={isPublishing} onClick={()=>setPublishAction(null)}>Cancel</button>
          <button className="studio-apply" disabled={isPublishing} onClick={()=>void publish()}>
            {publishAction.type==='publish'?'Publish edits':'Unpublish edits'}
          </button></div>
      </section>
    </div>}
  </div>;
}
