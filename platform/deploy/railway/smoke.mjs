import assert from 'node:assert/strict';

const origin = process.env.MOIL_SMOKE_ORIGIN ?? 'http://127.0.0.1:8081';
const request = (path, options) => fetch(`${origin}${path}`, {
  signal: AbortSignal.timeout(10_000), redirect: 'error', ...options,
});

const live = await request('/healthz');
assert.equal(live.status, 200);
assert.deepEqual(await live.json(), { status: 'live' });

const ready = await request('/api/v1/health');
assert.equal(ready.status, 200);
assert.deepEqual(await ready.json(), { data: { status: 'ready' } });

const protectedRoute = await request('/api/v1/auth/me');
assert.equal(protectedRoute.status, 401);
assert.equal(protectedRoute.headers.get('cache-control'), 'no-store');
assert.equal(protectedRoute.headers.get('www-authenticate'), null);

const crossOrigin = await request('/api/v1/auth/logout', {
  method: 'POST',
  headers: { Origin: 'https://wrong-origin.example', 'X-Requested-With': 'moil' },
});
assert.equal(crossOrigin.status, 403);
assert.equal((await crossOrigin.json()).code, 'CSRF_FAILED');

console.log('API liveness, database readiness, authentication and origin checks passed.');

if (process.argv.includes('--station')) {
  const id = '00000000-0000-4000-8000-000000000001';
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Requested-With': 'moil' };
  const stationWrites = [
    ['/api/v1/station/gate-check', { stationId: id, ticketRef: id, vehicleRef: 'TEST 01',
      driverName: 'Test Driver', companyName: 'Test Company', driverIdRef: 'SYN-ID-01', driverLicenceRef: 'SYN-LIC-01' }],
    ['/api/v1/station/otp/verify', { stationId: id, ticketId: id, code: '000000' }],
    ['/api/v1/station/collections', { stationId: id, ticketId: id, tankId: id }],
    ['/api/v1/station/receipts', { stationId: id, tankId: id, volumeMl: 1000, reference: 'SYN-SMOKE-1' }],
  ];
  for (const [path, body] of stationWrites) {
    const response = await request(path, { method: 'POST', headers, body: JSON.stringify(body) });
    // Fastify validates the body before the handler authenticates, so a partial
    // body can return 422. Both codes prove the route exists without a session;
    // 404 would mean the route is missing.
    assert.ok([401, 422].includes(response.status), `${path}: ${response.status}`);
  }
  const operatorReads = ['/api/v1/admin/overview', '/api/v1/admin/audit',
    '/api/v1/admin/notification-intents', '/api/v1/admin/notification-deliveries',
    '/api/v1/admin/reports/demographics', '/api/v1/admin/reports/ageing',
    '/api/v1/admin/reports/station-performance?days=30', '/api/v1/admin/exports/overview.csv?days=30',
    '/api/v1/rates', `/api/v1/organisations/${id}/payments`, `/api/v1/tickets/${id}/print`,
    `/api/v1/organisations/${id}/blacklist`];
  for (const path of operatorReads) {
    assert.equal((await request(path)).status, 401, path);
  }
  console.log('Station, payment and operator routes are present and require authentication.');
}

if (process.argv.includes('--portal')) {
  const response = await request('/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('www-authenticate'), null);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await response.text();
  assert.match(html, /name="moil-build" content="platform-staging"/);
  const scripts = [...html.matchAll(/<script[^>]+src="(\/assets\/[^"]+\.js)"/g)];
  assert.ok(scripts.length, 'the page references a JavaScript bundle');
  for (const [, path] of scripts) assert.equal((await request(path)).status, 200);
  assert.equal((await request('/sw.js')).status, 404);
  console.log('Portal entry point, security headers, and bundle verified.');
}
