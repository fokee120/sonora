import React, { useEffect, useRef } from 'react';
type Options = { touchTarget?: React.RefObject<HTMLElement | null>; onDrag?: (offset: number) => void; onDragY?: (offset: number) => void; onLeft?: () => void; onRight?: () => void; onDown?: () => void; onUp?: () => void; disabled?: boolean; exclude?: string; edgeOnly?: boolean; threshold?: number; maxDrag?: number; lockHorizontal?: boolean; onHorizontalStart?: (target: HTMLElement) => void; onHorizontalRelease?: (direction: -1 | 1, velocity: number) => void; };
export function useSwipeGesture(options: Options) {
  const start = useRef<{ x: number; y: number; id: number; sampleX: number; sampleAt: number; velocity: number } | null>(null);
  const suppressClick = useRef(0);
  const axis = useRef<'horizontal' | 'vertical' | null>(null);
  const handlers = {
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => {
      if (!event.isPrimary) return;
      suppressClick.current = 0; axis.current = null; start.current = null;
      if (options.disabled || !event.isPrimary || event.button !== 0 || (options.edgeOnly && event.clientX > 28) || (event.target as HTMLElement).closest('input, textarea, select, [role="slider"], [data-native-swipe]' + (options.exclude ? ', ' + options.exclude : ''))) return;
      start.current = { x: event.clientX, y: event.clientY, id: event.pointerId, sampleX: event.clientX, sampleAt: performance.now(), velocity: 0 };
    },
    onPointerMoveCapture: (event: React.PointerEvent<HTMLElement>) => {
      const initial = start.current;
      if (!initial || initial.id !== event.pointerId) return;
      const dx = event.clientX - initial.x, dy = event.clientY - initial.y;
      if (!axis.current && Math.max(Math.abs(dx), Math.abs(dy)) > (options.onHorizontalRelease ? 6 : 10)) {
        axis.current = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
        if (axis.current === 'horizontal') options.onHorizontalStart?.(event.currentTarget);
      }
      const now = performance.now();
      const dt = now - initial.sampleAt;
      if (dt >= 8) {
        initial.velocity = (event.clientX - initial.sampleX) / dt;
        initial.sampleX = event.clientX;
        initial.sampleAt = now;
      }
      const scrolling=(event.target as HTMLElement).closest<HTMLElement>('.now-playing-content.player-with-preview');
      if(axis.current==='vertical'&&scrolling&&(scrolling.scrollTop>1||dy<0)){start.current=null;axis.current=null;return;}
      if (axis.current === 'horizontal') {
        options.onDrag?.(Math.max(-(options.maxDrag ?? 90), Math.min(options.maxDrag ?? 90, dx)));
        if (event.pointerId >= 0 && !event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId); suppressClick.current = Date.now() + 500;
      } else if (axis.current === 'vertical' && (options.onDown || options.onUp)) {
        options.onDragY?.(dy);
        if (event.pointerId >= 0 && !event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId); suppressClick.current = Date.now() + 500;
      }
    },
    onPointerUpCapture: (event: React.PointerEvent<HTMLElement>) => {
      const initial = start.current;
      if (!initial || initial.id !== event.pointerId) return;
      start.current = null; const locked = axis.current; axis.current = null;
      const dx = event.clientX - initial.x, dy = event.clientY - initial.y;
      const velocity = performance.now() - initial.sampleAt < 90 ? initial.velocity : 0;
      const fling = options.onHorizontalRelease && Math.abs(dx) >= 22 && Math.sign(dx) === Math.sign(velocity) && Math.abs(velocity) >= .45;
      if (locked === 'horizontal' && (Math.abs(dx) >= (options.threshold ?? 64) || fling)) {
        suppressClick.current = Date.now() + 500;
        if (options.onHorizontalRelease) options.onHorizontalRelease(dx < 0 ? 1 : -1, velocity);
        else {
          options.onDrag?.(0);
          if (dx < 0) options.onLeft?.(); else options.onRight?.();
        }
        return;
      }
      options.onDrag?.(0);
      if (Math.abs(dy) >= 75 && locked === 'vertical') {
        if (dy > 0 && options.onDown) { suppressClick.current = Date.now() + 500; options.onDown(); return; }
        if (dy < 0 && options.onUp) { suppressClick.current = Date.now() + 500; options.onUp(); return; }
      }
      options.onDragY?.(0);
    },
    onPointerCancelCapture: () => { start.current = null; axis.current = null; options.onDrag?.(0); options.onDragY?.(0); },
    onClickCapture: (event: React.MouseEvent) => { if (Date.now() < suppressClick.current) { event.preventDefault(); event.stopPropagation(); } },
  };
  const currentHandlers=useRef(handlers);currentHandlers.current=handlers;
  const hasDownGesture = useRef(Boolean(options.onDown));
  hasDownGesture.current = Boolean(options.onDown);
  useEffect(()=>{
    const element=options.touchTarget?.current;if(!element)return;
    // Safari lacks directional touch-action. Leave upward scrolling native,
    // reserving downward drags at the top for the player dismissal gesture.
    const pointer=(event:TouchEvent,touch:Touch)=>({target:event.target,currentTarget:element,isPrimary:true,button:0,pointerId:-1,clientX:touch.clientX,clientY:touch.clientY}) as unknown as React.PointerEvent<HTMLElement>;
    const down=(event:TouchEvent)=>{if(event.touches.length===1)currentHandlers.current.onPointerDownCapture(pointer(event,event.touches[0]));else currentHandlers.current.onPointerCancelCapture();};
    const move=(event:TouchEvent)=>{
      const initial=start.current;if(!initial||event.touches.length!==1)return;
      const touch=event.touches[0],dx=touch.clientX-initial.x,dy=touch.clientY-initial.y;
      const scroller=(event.target as HTMLElement).closest<HTMLElement>('.now-playing-content.player-with-preview');
      const dismissing=hasDownGesture.current&&dy>0&&Math.abs(dy)>=Math.abs(dx)&&(!scroller||scroller.scrollTop<=1);
      if((dismissing||axis.current==='horizontal')&&event.cancelable)event.preventDefault();
      currentHandlers.current.onPointerMoveCapture(pointer(event,touch));
      if(axis.current==='horizontal'&&event.cancelable)event.preventDefault();
    };
    const up=(event:TouchEvent)=>{if(event.changedTouches[0])currentHandlers.current.onPointerUpCapture(pointer(event,event.changedTouches[0]));};
    const cancel=()=>currentHandlers.current.onPointerCancelCapture();
    element.addEventListener('touchstart',down,{passive:true});element.addEventListener('touchmove',move,{passive:false});element.addEventListener('touchend',up);element.addEventListener('touchcancel',cancel);
    return()=>{element.removeEventListener('touchstart',down);element.removeEventListener('touchmove',move);element.removeEventListener('touchend',up);element.removeEventListener('touchcancel',cancel);};
  },[options.touchTarget]);
  return {...handlers,
    onPointerDownCapture:(event:React.PointerEvent<HTMLElement>)=>{if(!options.touchTarget||event.pointerType!=='touch')handlers.onPointerDownCapture(event);},
    onPointerMoveCapture:(event:React.PointerEvent<HTMLElement>)=>{if(!options.touchTarget||event.pointerType!=='touch')handlers.onPointerMoveCapture(event);},
    onPointerUpCapture:(event:React.PointerEvent<HTMLElement>)=>{if(!options.touchTarget||event.pointerType!=='touch')handlers.onPointerUpCapture(event);},
    onPointerCancelCapture:(event:React.PointerEvent<HTMLElement>)=>{if(!options.touchTarget||event.pointerType!=='touch')handlers.onPointerCancelCapture();},
  };
}
