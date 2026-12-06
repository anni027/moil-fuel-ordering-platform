import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import Fastify, { LogController } from 'fastify';
import type { Pool } from 'pg';
import { registerAuth } from './auth.js';
import { registerDirectory } from './directory.js';
import { Problem } from './http.js';
import { registerStationDays } from './station-days.js';
import { registerBookings } from './bookings.js';
import { registerStationCollections } from './station-collections.js';
import { registerCollectionPosting } from './collection-posting.js';
import { registerReconciliation } from './reconciliation.js';
import { registerPayments } from './payments.js';
import { registerOrganisationHolds } from './organisation-holds.js';
import { registerOperatorReports } from './operator-reports.js';
import { registerBlacklist } from './blacklist.js';
import { registerNotifications } from './notifications.js';
import { registerStatementImport } from './statement-import.js';
import { registerManualPayments } from './manual-payments.js';

export async function createApp(site: { db: Pool; origin: string; authKey: Buffer; logger?: boolean;
  dualCreditApproval?: boolean; legacyPaymentTests?: boolean }) {
  const secure = site.origin.startsWith('https://');
  const app = Fastify({
    logger: site.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    trustProxy: false,
    bodyLimit: 64 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  await app.register(cookie);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
      .header('X-Request-Id', req.id).header('Referrer-Policy', 'no-referrer');
    if (secure) {
      reply.header('Strict-Transport-Security', 'max-age=86400').header('X-Robots-Tag', 'noindex, nofollow');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)
      && (req.headers.origin !== site.origin || req.headers['x-requested-with'] !== 'moil')) {
      throw new Problem(403, 'CSRF_FAILED', 'The request is not from the configured portal origin.');
    }
  });

  app.setErrorHandler((error, req, reply) => {
    let problem: Problem;
    const err = error as { validation?: unknown; code?: string; statusCode?: number };
    if (error instanceof Problem) {
      problem = error;
    } else if (err.validation) {
      problem = new Problem(422, 'VALIDATION_FAILED', 'The request fields are invalid.');
    } else if (err.code === '23505') {
      problem = new Problem(409, 'CONFLICT', 'A record already uses those details.');
    } else if (err.statusCode && [400, 413, 415].includes(err.statusCode)) {
      problem = new Problem(err.statusCode, 'INVALID_REQUEST', 'The request could not be read.');
    } else {
      req.log.error({ requestId: req.id, errorCode: err.code }, 'Request failed');
      problem = new Problem(500, 'INTERNAL_ERROR', 'The request could not be completed.');
    }
    if (problem.retryAfter) reply.header('Retry-After', problem.retryAfter);
    return reply.code(problem.status).type('application/problem+json').send({
      type: 'about:blank', title: problem.code, code: problem.code, status: problem.status,
      detail: problem.message, requestId: req.id,
      ...(problem.meta ? { meta: problem.meta } : {}),
    });
  });

  app.setNotFoundHandler((req, reply) => reply.code(404).type('application/problem+json').send({
    type: 'about:blank', title: 'NOT_FOUND', code: 'NOT_FOUND', status: 404,
    detail: 'The route was not found.', requestId: req.id,
  }));

  app.get('/healthz', async () => ({ status: 'live' }));
  await app.register(async (api) => {
    api.get('/health', async () => {
      try { await site.db.query('SELECT id FROM moil.manual_credit_payments LIMIT 0'); } catch {
        throw new Problem(503, 'NOT_READY', 'The service is not ready.');
      }
      return { data: { status: 'ready' } };
    });
    registerAuth(api, site, secure);
    registerDirectory(api, site);
    registerStationDays(api, site);
    registerBookings(api, site);
    registerStationCollections(api, site);
    registerCollectionPosting(api, site);
    registerReconciliation(api, site);
    registerManualPayments(api, site);
    if (site.legacyPaymentTests) {
      registerPayments(api, site);
      registerStatementImport(api, site);
    }
    registerOrganisationHolds(api, site);
    registerBlacklist(api, site);
    registerNotifications(api, site);
    registerOperatorReports(api, site);
  }, { prefix: '/api/v1' });

  return app;
}
