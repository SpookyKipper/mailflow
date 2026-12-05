import { useCallback, useEffect, useRef, useState } from 'react';

// Closes a window smoothly: `requestClose` sets `closing`, the element plays its exit
// animation while that is true, and only once it has finished does the close itself run —
// the element's animationend for `animationName`, or the fallback timer if the animation
// never ends (a hidden tab). Children's animations end too; their animationend events
// carry other names and pass the filter by. Without an animation to reverse — `enabled`
// false, or the element reports no animation duration at all (tests; a browser answers
// '0s' for an unanimated element, which still gets its exit) — the close is immediate,
// exactly as it would have been.
export function useExitClose({ onClose, animationName, elementRef = null, enabled = true, fallbackMs = 300 }) {
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const timerRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const finish = useCallback(() => {
    if (!closingRef.current) return;
    closingRef.current = false;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    setClosing(false);
    onCloseRef.current();
  }, []);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    const el = elementRef?.current;
    const duration = el ? parseFloat(window.getComputedStyle(el).animationDuration || '') : NaN;
    if (!enabled || Number.isNaN(duration)) { onCloseRef.current(); return; }
    closingRef.current = true;
    setClosing(true);
    timerRef.current = setTimeout(finish, fallbackMs);
  }, [elementRef, enabled, fallbackMs, finish]);

  const handleAnimationEnd = useCallback((e) => {
    if (e.animationName !== animationName) return;
    finish();
  }, [animationName, finish]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  return { closing, requestClose, handleAnimationEnd };
}
