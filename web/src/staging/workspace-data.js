import { useEffect, useRef, useState } from 'react';
import { post, request } from './api.js';
import { newKey } from './booking-values.js';
import { useSubmission } from './controls.jsx';
import { startAutoRefresh } from './auto-refresh.js';

export const apiPath = (path, query) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value) params.set(name, value);
  }
  return params.size ? `${path}?${params}` : path;
};
export const byId = (path, id) => `${path}/${encodeURIComponent(id)}`;

export function useData(path, onSessionExpired, autoRefreshMs = 0) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    let stopAutoRefresh;
    const load = async (signal) => {
      const result = await request(path, { signal });
      if (signal.aborted) throw signal.reason;
      if (autoRefreshMs && !Array.isArray(result?.data)) throw new Error('The API did not return a list. Try refreshing again.');
      setState({ path, version, result });
    };
    load(controller.signal).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.code === 'AUTH_REQUIRED') {
        onSessionExpired();
        return 'stop';
      }
      const inaccessible = [401, 403, 404].includes(error.status);
      setState((previous) => ({ path, version, error: error.message, autoRefreshStopped: inaccessible,
        result: !inaccessible && previous?.path === path ? previous.result : undefined }));
      if (inaccessible) return 'stop';
    }).then((outcome) => {
      if (!autoRefreshMs || controller.signal.aborted || outcome === 'stop') return;
      stopAutoRefresh = startAutoRefresh(load, {
        intervalMs: autoRefreshMs,
        startedAt,
        onError: (error) => {
          if ([401, 403, 404].includes(error.status)) {
            // Do not show inaccessible records or automatically navigate away
            // from a draft. The next manual action uses the normal sign-in flow.
            setState({ path, version, error: error.status === 401
              ? 'Your session expired. Use Refresh to sign in again.' : error.message,
            autoRefreshStopped: true });
            return 'stop';
          }
          setState((previous) => ({ ...previous, autoRefreshFailed: true }));
        },
      });
    });
    return () => {
      controller.abort();
      stopAutoRefresh?.();
    };
  }, [path, version, onSessionExpired, autoRefreshMs]);
  return {
    ...(state?.path === path ? state : {}),
    autoRefreshMs,
    loading: Boolean(path) && (state?.path !== path || state?.version !== version),
    reload: () => setVersion((current) => current + 1),
  };
}

export function useWrite(onSessionExpired) {
  const [busy, run] = useSubmission();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  return {
    busy, error, notice,
    submit: (action) => void run(async () => {
      setError('');
      setNotice('');
      try {
        const message = await action();
        if (message) setNotice(message);
      } catch (e) {
        if (e.code === 'AUTH_REQUIRED') onSessionExpired();
        else setError(e.message);
      }
    }),
  };
}

// A lost response must be retried with the exact original payload and key.
// Keep the snapshot only in memory; never write it to storage.
export function useIdempotentWrite(onSessionExpired, retryMessage) {
  const write = useWrite(onSessionExpired);
  const attempt = useRef(null);
  const [pending, setPending] = useState(false);
  return {
    ...write, pending,
    send: (path, build, onSuccess) => write.submit(async () => {
      if (!attempt.current) attempt.current = { path, body: build(), key: newKey() };
      const snapshot = attempt.current;
      setPending(true);
      let result;
      try {
        result = await post(snapshot.path, snapshot.body, snapshot.key);
      } catch (e) {
        if (e.code === 'AUTH_REQUIRED' || (e.status >= 400 && e.status < 500)) {
          attempt.current = null;
          setPending(false);
          throw e;
        }
        throw new Error(retryMessage);
      }
      attempt.current = null;
      setPending(false);
      return onSuccess(result.data);
    }),
  };
}
