import { useCallback, useMemo, useRef, type KeyboardEvent, type RefObject, type WheelEvent } from 'react';

/** Whether a chat follows new text: until the person moves up, and again once
 *  they are back at the end. Any step up counts, or the next piece of a reply
 *  would pull them down again. Only what the person does counts: a long list
 *  also moves by itself while the heights of its messages become known. */
export function useFollowEnd(box: RefObject<HTMLElement | null>) {
  const follow = useRef(true), top = useRef(0), held = useRef(false);
  const onScroll = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const left = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (left < 1 || (left < 8 && el.scrollTop >= top.current)) follow.current = true;
    else if (held.current && el.scrollTop < top.current - 1) follow.current = false;
    top.current = el.scrollTop;
  }, [box]);
  /** For the element that scrolls. */
  const hands = useMemo(() => {
    const stay = () => { follow.current = false; };
    return {
      onWheel: (event: WheelEvent) => { if (event.deltaY < 0) stay(); },
      onTouchMove: stay,
      onKeyDownCapture: (event: KeyboardEvent) => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) stay(); },
      // The scroll bar, or a selection dragged past the edge.
      onPointerDown: () => {
        held.current = true;
        const view = box.current?.ownerDocument.defaultView ?? window;
        const end = () => { held.current = false; view.removeEventListener('pointerup', end, true); view.removeEventListener('pointercancel', end, true); };
        view.addEventListener('pointerup', end, true);
        view.addEventListener('pointercancel', end, true);
      },
    };
  }, [box]);
  return { follow, onScroll, hands };
}
