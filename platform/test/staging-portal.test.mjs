import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Fastify from 'fastify';
import { registerStagingPortal } from '../dist/staging-portal.js';

test('private portal serves only its entry point and built assets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'moil-portal-'));
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'index.html'), '<!doctype html><meta name="moil-build" content="platform-staging">'
    + '<script type="module" src="/assets/index-HASH.js"></script>');
  await writeFile(join(dir, 'assets', 'index-HASH.js'), 'export {};');
  await writeFile(join(dir, 'assets', 'index-HASH.js.map'), 'sourcemap');
  await writeFile(join(dir, 'sw.js'), 'legacy service worker');
  await registerStagingPortal(app, pathToFileURL(dir + sep));

  const html = await app.inject('/');
  assert.equal(html.statusCode, 200);
  assert.match(html.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(html.headers['content-type'], /^text\/html/);
  assert.equal((await app.inject('/assets/index-HASH.js')).statusCode, 200);
  for (const path of ['/api/v1/missing', '/sw.js', '/assets/index-HASH.js.map', '/assets/%2e%2e/index.html']) {
    assert.equal((await app.inject(path)).statusCode, 404, path);
  }
});

test('API-only staging can omit the portal, but cannot serve a prototype build', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'moil-portal-'));
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const root = pathToFileURL(dir + sep);
  await registerStagingPortal(app, root);
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>Prototype</title>');
  await assert.rejects(registerStagingPortal(app, root), /not built in staging mode/);
  assert.equal((await app.inject('/')).statusCode, 404);
});
