import { useEffect, useRef, useState } from 'react';
import { post, request } from './api.js';
import { newKey } from './booking-values.js';
import { useSubmission } from './controls.jsx';

export const apiPath = (path, query) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value) params.set(name, value);
  }
  return params.size ? `${path}?${params}` : path;
};
export const byId = (path, id) => `${path}/${encodeURIComponent(id)}`;

export function useData(path, onSessionExpired) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request(path, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setState({ path, version, result });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.code === 'AUTH_REQUIRED') onSessionExpired();
      else setState((previous) => ({ path, version, error: error.message, result: previous?.path === path ? previous.result : undefined }));
    });
    return () => controller.abort();
  }, [path, version, onSessionExpired]);
  return {
    ...(state?.path === path ? state : {}),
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
