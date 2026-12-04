import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator } from './access.js';
import { asUser } from './auth.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
export type BlacklistScope = 'driver' | 'vehicle';

type BlacklistInput = {
  scope: BlacklistScope;
  reference: string;
  active: boolean;
  reason: string;
  expiresAt?: string;
};

type Event = {
  scope: BlacklistScope;
  reference: string;
  active: boolean;
  effective: boolean;
  reason: string;
  expiresAt: Date | null;
  createdAt: Date;
  actorId: string;
};

const params = objectSchema({ id: uuid });
const scopes: BlacklistScope[] = ['driver', 'vehicle'];
const scopeSchema = { type: 'string', enum: scopes };

// Stored references stay readable, but every comparison uses this canonical form
// so spacing, punctuation and case cannot evade a blacklist entry.
export function normalizeBlacklistReference(value: string): string | null {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const normalized = value.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return normalized.length >= 1 && normalized.length <= 120 ? normalized : null;
}

export async function assertNotBlacklisted(db: PoolClient, orgId: string,
    identities: { scope: BlacklistScope; reference: string }[]) {
  const seen = new Set<string>();
  for (const identity of identities) {
    const normalized = normalizeBlacklistReference(identity.reference);
    if (!normalized) continue;
    const key = `${identity.scope}:${normalized}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { rows: [row] } = await db.query<{ active: boolean | null }>(
      'SELECT moil.blacklist_active($1,$2,$3) AS active', [orgId, identity.scope, normalized]);
    if (!row || row.active === null) throw denied();
    if (row.active) {
      throw new Problem(409, identity.scope === 'vehicle' ? 'VEHICLE_BLACKLISTED' : 'DRIVER_BLACKLISTED',
        identity.scope === 'vehicle'
          ? 'This vehicle is blocked for the organisation. Contact the MOIL administrator.'
          : 'This driver is blocked for the organisation. Contact the MOIL administrator.',
        undefined, { scope: identity.scope });
    }
  }
}

function expiresAt(value: string | undefined) {
  if (value === undefined) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Problem(422, 'EXPIRY_INVALID', 'Enter a valid expiry timestamp.');
  return new Date(parsed);
}

export function registerBlacklist(api: FastifyInstance, site: Site) {
  api.get<{ Params: Id }>('/organisations/:id/blacklist', { schema: { params } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.orgId !== req.params.id) throw missing();
      const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [req.params.id]);
      if (!org.rowCount) throw missing();
      const { rows } = await db.query<{
        scope: BlacklistScope; reference: string; active: boolean; reason: string;
        expires_at: Date | null; created_at: Date; actor_id: string; current: boolean;
      }>(`SELECT DISTINCT ON (scope, normalized) scope, reference, active, reason,
          expires_at, created_at, actor_id,
          active AND (expires_at IS NULL OR expires_at > statement_timestamp()) AS current
        FROM moil.blacklist_events WHERE org_id = $1
        ORDER BY scope, normalized, id DESC`, [req.params.id]);
      const data = rows.map((row) => ({
        scope: row.scope, reference: row.reference, active: row.active, effective: row.current,
        reason: row.reason, expiresAt: row.expires_at, createdAt: row.created_at, actorId: row.actor_id,
      }));
      return { data };
    }));

  api.post<{ Params: Id; Body: BlacklistInput }>('/organisations/:id/blacklist', {
    schema: {
      params,
      body: objectSchema({
        scope: scopeSchema,
        reference: text(120, 1),
        active: { type: 'boolean' },
        reason: text(300, 4),
        expiresAt: text(40, 20),
      }, ['scope', 'reference', 'active', 'reason']),
    },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role)) throw denied();
      const orgId = req.params.id;
      const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [orgId]);
      if (!org.rowCount) throw missing();
      const reference = req.body.reference.normalize('NFC').trim().replace(/ +/g, ' ');
      const normalized = normalizeBlacklistReference(reference);
      if (!normalized) {
        throw new Problem(422, 'REFERENCE_INVALID', 'Enter a driver name or vehicle registration.');
      }
      const reason = req.body.reason.trim();
      if (reason.length < 4 || /[\p{Cc}\p{Cf}]/u.test(reason)) {
        throw new Problem(422, 'REASON_INVALID', 'Enter a short reason for changing the blacklist.');
      }
      const expiry = expiresAt(req.body.expiresAt);
      if (req.body.active && expiry && expiry.getTime() <= Date.now()) {
        throw new Problem(422, 'EXPIRY_INVALID', 'An active blacklist entry must expire in the future.');
      }
      const { rows: [stored] } = await db.query<Event>(`INSERT INTO moil.blacklist_events
          (org_id, scope, reference, normalized, active, reason, expires_at, actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        RETURNING scope, reference, active, reason, expires_at AS "expiresAt", created_at AS "createdAt", actor_id AS "actorId"`,
      [orgId, req.body.scope, reference, normalized, req.body.active, reason, expiry, actor.id]);
      await audit(db, context(req, actor), 'organisation.blacklist_changed', orgId, {
        orgId, scope: req.body.scope, active: req.body.active, expiresAt: expiry?.toISOString() ?? null,
      });
      return { ...stored, effective: stored.active && (!stored.expiresAt || stored.expiresAt.getTime() > Date.now()) };
    });
    return reply.code(201).send({ data });
  });
}
