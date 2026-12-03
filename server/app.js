import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, isProd, isTest } from './config.js';
import { sessionMiddleware } from './auth.js';
import { buildRouter } from './routes.js';
import { events } from './events.js';
import { HttpError } from './lib.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp({ db, backup }) {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'", ...(config.captcha.mode === 'turnstile' ? ['https://challenges.cloudflare.com'] : [])], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'], connectSrc: ["'self'"], frameSrc: ["'self'", ...(config.captcha.mode === 'turnstile' ? ['https://challenges.cloudflare.com'] : [])], objectSrc: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"], frameAncestors: ["'none'"],
      },
    },
    hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: false } : false,
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  const api = express.Router();
  api.use(rateLimit({ windowMs: 60000, limit: isTest ? 1e6 : 600, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests' } }));
  // CSRF: cookies are SameSite=Strict, and every state-changing call must also carry a custom header
  // (which a cross-site form cannot set) and a same-origin Origin header when the browser sends one.
  api.use((req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.get('x-requested-with') !== 'moil') return next(new HttpError(403, 'Missing request header'));
    const origin = req.get('origin');
    if (origin) { try { if (new URL(origin).host !== req.get('host')) return next(new HttpError(403, 'Cross-origin request blocked')); } catch { return next(new HttpError(403, 'Bad origin')); } }
    next();
  });
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method)) res.on('finish', () => { if (res.statusCode < 400) events.emit('write'); });
    next();
  });
  api.use(sessionMiddleware(db));
  api.use(buildRouter({ db, backup }));
  api.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
  app.use('/api', api);

  // front-end (built by `npm run build`)
  const dist = path.resolve(here, '../web/dist');
  if (fs.existsSync(dist)) {
    // The service worker and manifest must never be served stale, or an app update cannot reach installed copies.
    app.get(['/sw.js', '/manifest.webmanifest'], (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(dist, req.path.slice(1))));
    app.use(express.static(dist, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  } else {
    app.get('/', (_req, res) => res.type('text/plain').send('MOIL API is running. Build the web app with: npm run build'));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Proof of payment is too large (max 5 MB)' });
    if (err?.name === 'MulterError') return res.status(400).json({ error: 'Invalid upload' });
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ error: 'Malformed request body' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
    if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'That record already exists' });
    console.error(`[${new Date().toISOString()}] ${req.method} ${req.path}:`, err?.stack || err);
    res.status(500).json({ error: 'Something went wrong on our side. It has been logged.' });
  });
  return app;
}
