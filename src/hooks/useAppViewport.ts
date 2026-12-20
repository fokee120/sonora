import {useLayoutEffect} from 'react';
export function useAppViewport(lockChatGestures: boolean, lockRecapGestures = false){
 useLayoutEffect(()=>{
  const viewport=window.visualViewport;
  const root=document.documentElement;
  const standalone=window.matchMedia('(display-mode: standalone)').matches||(navigator as Navigator & { standalone?: boolean }).standalone;
  document.documentElement.classList.toggle('standalone-app',!!standalone);
  let stableHeight=window.innerHeight,stableWidth=window.innerWidth,frame:number|null=null;
  const timers=new Set<ReturnType<typeof setTimeout>>();
  let keyboard=false, commentsOffset=0;
  const update=()=>{
   const active=document.activeElement;
   const field=active instanceof HTMLElement&&active.matches('input:not([type="range"]):not([type="checkbox"]):not([type="color"]):not([type="file"]),textarea,[contenteditable="true"]')?active:null;
   const unzoomed=!viewport||Math.abs(viewport.scale-1)<.01;
   const widthChanged=Math.abs(window.innerWidth-stableWidth)>80;
   if(widthChanged){stableWidth=window.innerWidth;stableHeight=window.innerHeight;}
   const visibleHeight=unzoomed?(viewport?.height??window.innerHeight):window.innerHeight;
   const commentsField = field?.closest('.overlay-comments');
   if (unzoomed && (commentsField || commentsOffset > 0)) {
    // Follow the keyboard's actual edge throughout its animation. The comments
    // sheet stays bottom-anchored and only its transcript can scroll.
    commentsOffset = Math.max(0, Math.round(stableHeight - visibleHeight - (viewport?.offsetTop ?? 0)));
    root.style.setProperty('--comments-keyboard-offset', commentsOffset + 'px');
    root.style.setProperty('--comments-viewport-height', Math.round(visibleHeight) + 'px');
   }
   keyboard=unzoomed&&visibleHeight<stableHeight-120&&(!!field||keyboard);
   if(!field&&!keyboard&&unzoomed)stableHeight=Math.max(visibleHeight,window.innerHeight);
   const fullHeight=CSS.supports('height','100lvh')?'100lvh':'100vh';
   root.style.setProperty('--app-height',standalone?fullHeight:(field||keyboard?stableHeight:visibleHeight)+'px');
   root.classList.toggle('keyboard-open',keyboard);
   if(keyboard){
    root.style.setProperty('--keyboard-viewport-height',visibleHeight+'px');
    root.style.setProperty('--keyboard-viewport-top',Math.max(0,viewport?.offsetTop??0)+'px');

    // Reveal the URL and its submit button inside the sheet without scrolling the app.
    const sheet=field?.closest<HTMLElement>('[data-keyboard-aware] .dialog-sheet');
    if(field&&sheet){
     const target=(field.closest('.playlist-import-link')??field).getBoundingClientRect();
     const bounds=sheet.getBoundingClientRect();
     if(target.top<bounds.top+8)sheet.scrollTop+=target.top-bounds.top-8;
     else if(target.bottom>bounds.bottom-8)sheet.scrollTop+=target.bottom-bounds.bottom+8;
    }
   }
   // Only the inner page scrolls in this fixed-shell app. Safari can pan the
   // document or its ancestors while revealing the caret; never pan them back
   // during an intentional pinch zoom, and never change the input's scrollLeft.
   if(field&&unzoomed&&!commentsField){
    if(window.scrollX||window.scrollY)window.scrollTo({left:0,top:0,behavior:'instant'});
    let element=document.activeElement?.parentElement;
    while(element){if(element.scrollLeft)element.scrollLeft=0;element=element.parentElement;}
    if(document.documentElement.scrollLeft)document.documentElement.scrollLeft=0;
   }
  };
  const schedule=()=>{if(frame!==null)cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{frame=null;update();});};
  const focusChanged=(event:Event)=>{if(event.type==='focusin')window.dispatchEvent(new Event('sonora:input-focus'));update();schedule();for(const delay of [100,350]){const timer=setTimeout(()=>{timers.delete(timer);schedule();},delay);timers.add(timer);}};
  update();viewport?.addEventListener('resize',schedule);viewport?.addEventListener('scroll',schedule);
  window.addEventListener('resize',schedule);window.addEventListener('pageshow',schedule);document.addEventListener('visibilitychange',schedule);document.addEventListener('focusin',focusChanged);document.addEventListener('focusout',focusChanged);
  return()=>{if(frame!==null)cancelAnimationFrame(frame);timers.forEach(clearTimeout);viewport?.removeEventListener('resize',schedule);viewport?.removeEventListener('scroll',schedule);window.removeEventListener('resize',schedule);window.removeEventListener('pageshow',schedule);document.removeEventListener('visibilitychange',schedule);document.removeEventListener('focusin',focusChanged);document.removeEventListener('focusout',focusChanged);document.documentElement.classList.remove('keyboard-open','standalone-app');};
 },[]);

 useLayoutEffect(() => {
  if (!lockChatGestures && !lockRecapGestures) return;
  const prevent = (event: Event) => { if (event.cancelable) event.preventDefault(); };
  const cancelPinch = (event: TouchEvent) => { if (event.touches.length > 1) prevent(event); };
  const onTouchMove = (event: TouchEvent) => {
   cancelPinch(event);
   const target = event.target;
   if (!lockChatGestures || !(target instanceof Element) || !target.closest('#ai-chat-view') || target.closest('textarea')) return;
   const scroller = target.closest('.ai-transcript,.ai-history-list');
   if (!scroller || scroller.scrollHeight <= scroller.clientHeight) prevent(event);
  };
  const onWheel = (event: WheelEvent) => { if (lockRecapGestures && event.ctrlKey) prevent(event); };
  document.addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('gesturestart', prevent, { passive: false });
  document.addEventListener('gesturechange', prevent, { passive: false });
  document.addEventListener('touchstart', cancelPinch, { passive: false });
  document.addEventListener('touchmove', onTouchMove, { passive: false });
  return () => {
   document.removeEventListener('wheel', onWheel);
   document.removeEventListener('gesturestart', prevent);
   document.removeEventListener('gesturechange', prevent);
   document.removeEventListener('touchstart', cancelPinch);
   document.removeEventListener('touchmove', onTouchMove);
  };
 }, [lockChatGestures, lockRecapGestures]);
}
