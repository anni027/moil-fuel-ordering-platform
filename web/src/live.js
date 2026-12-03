import { useEffect, useRef } from 'react';

// One Server-Sent Events connection per open page. Events carry ids and status only; the page re-fetches through the normal authorised API.
// EventSource reconnects by itself after a network drop, which is what makes this suitable for patchy mobile data at a depot.
export function useLive(handlers) {
  const ref = useRef(handlers); ref.current = handlers;
  useEffect(() => {
    if (typeof EventSource === 'undefined' || navigator.webdriver) return undefined; // automated browsers skip the live stream
    const es = new EventSource('/api/stream');
    const on = (type) => (e) => { let d = {}; try { d = JSON.parse(e.data || '{}'); } catch { /* ignore */ } ref.current[type]?.(d); };
    ['order', 'dips', 'notification', 'expired'].forEach((t) => es.addEventListener(t, on(t)));
    es.onopen = () => ref.current.open?.();
    es.onerror = () => ref.current.error?.();
    return () => es.close();
  }, []);
}

// Reload a list whenever something of the given types changes (debounced so a burst causes one fetch).
export function useLiveReload(reload, types = ['order']) {
  const t = useRef();
  const fire = () => { clearTimeout(t.current); t.current = setTimeout(() => reload(), 400); };
  useLive(Object.fromEntries(types.map((k) => [k, fire])));
  useEffect(() => () => clearTimeout(t.current), []);
}
