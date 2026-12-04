import { readdir, readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';

const mime = new Map([
  ['js', 'text/javascript; charset=utf-8'], ['css', 'text/css; charset=utf-8'],
  ['png', 'image/png'], ['webp', 'image/webp'], ['svg', 'image/svg+xml'],
  ['woff2', 'font/woff2'],
]);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
  + "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** Only serves files enumerated at boot. API requests never fall back to HTML. */
export async function registerStagingPortal(app: FastifyInstance, root: URL) {
  const html = await readFile(new URL('index.html', root)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!html) return;
  if (!html.includes('<meta name="moil-build" content="platform-staging"')) {
    throw new Error('The portal artifact was not built in staging mode.');
  }
  const dir = new URL('assets/', root);
  const entries = await readdir(dir, { withFileTypes: true });
  let scripts = 0;
  for (const entry of entries) {
    // Accept only normal Vite output names; no maps, dotfiles, symlinks, or routes from user input.
    const match = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.([a-z0-9]+)$/.exec(entry.name);
    const type = match && mime.get(match[1]);
    if (!entry.isFile() || !type) continue;
    const asset = await readFile(new URL(entry.name, dir));
    if (match[1] === 'js') scripts += 1;
    app.get(`/assets/${entry.name}`, async (_req, reply) => reply.type(type).send(asset));
  }
  if (!scripts) throw new Error('The staging portal does not contain a JavaScript bundle.');
  app.get('/', async (_req, reply) => reply.header('Content-Security-Policy', csp)
    .header('X-Robots-Tag', 'noindex, nofollow').type('text/html; charset=utf-8').send(html));
}
