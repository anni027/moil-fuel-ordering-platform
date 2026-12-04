export class ApiError extends Error {
  constructor(message, status = 0, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function request(path, { method = 'GET', body, key, signal } = {}) {
  const headers = { Accept: 'application/json', 'X-Requested-With': 'moil' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;

  const response = await fetch('/api/v1' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal,
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }).catch((error) => {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('Cannot reach the staging API. Check the SSH tunnel and try again.');
  });

  if (response.status === 204) return null;
  const payload = await response.json().catch(() => null);
  if (!response.ok && typeof payload?.code === 'string' && typeof payload.detail === 'string') {
    throw new ApiError(payload.detail, response.status, payload.code);
  }
  if (response.ok && payload && Object.hasOwn(payload, 'data')) return payload;
  throw new ApiError('The staging API did not return a valid response. Check the SSH tunnel and try again.');
}

export const post = (path, body, key) => request(path, { method: 'POST', body, key });
