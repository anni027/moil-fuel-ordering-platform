import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator } from './access.js';
import { asUser } from './auth.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
type Input = { active: boolean; reason: string; hardBlock?: boolean };
const params = objectSchema({ id: uuid });
const clear = { active: false, hardBlock: false };
const holdColumns = 'active,hard_block AS "hardBlock",reason,created_at AS "updatedAt"';

export async function requireUnheldOrganisation(db: PoolClient, orgId: string, action: 'booking' | 'collection' = 'booking') {
  const { rows: [result] } = await db.query<{ active: boolean | null }>(
    action === 'booking' ? 'SELECT moil.organisation_is_on_hold($1) AS active'
      : 'SELECT moil.organisation_blocks_collection($1) AS active', [orgId]);
  if (result?.active === null || !result) throw denied();
  if (result.active) throw new Problem(409, 'ORGANISATION_ON_HOLD',
    action === 'booking' ? 'This organisation cannot make new bookings.' : 'This organisation is blocked from collecting fuel.');
}

export function registerOrganisationHolds(api: FastifyInstance, site: Site) {
  api.get<{ Params: Id }>('/organisations/:id/hold', { schema: { params } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.orgId !== req.params.id) throw missing();
      const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [req.params.id]);
      if (!org.rowCount) throw missing();
      if (!isOperator(actor.role)) {
        const { rows: [row] } = await db.query('SELECT moil.organisation_is_on_hold($1) AS active', [req.params.id]);
        return { data: row };
      }
      const { rows: [row] } = await db.query(`SELECT ${holdColumns}
         FROM moil.organisation_hold_events WHERE org_id = $1 ORDER BY id DESC LIMIT 1`, [req.params.id]);
      return { data: row ?? clear };
    }));

  api.post<{ Params: Id; Body: Input }>('/organisations/:id/hold', {
    schema: { params, body: objectSchema({
      active: { type: 'boolean' }, reason: text(300, 4), hardBlock: { type: 'boolean' },
    }, ['active', 'reason']) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (!isOperator(actor.role)) throw denied();
    const { active, hardBlock = false } = req.body;
    if (hardBlock && actor.role !== 'super_admin') throw denied();
    if (hardBlock && !active) throw new Problem(422, 'INVALID_HOLD', 'A hard block requires an active hold.');
    const orgId = req.params.id;
    const reason = req.body.reason.trim();
    if (reason.length < 4 || /[\p{Cc}\p{Cf}]/u.test(reason)) {
      throw new Problem(422, 'HOLD_REASON_INVALID', 'Enter a short reason for changing the hold.');
    }
    // Same organisation lock as booking, payment and collection writes.
    await db.query('SELECT pg_advisory_xact_lock(3445724,hashtext($1))', [orgId]);
    const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [orgId]);
    if (!org.rowCount) throw missing();
    const { rows: [latest] } = await db.query(`SELECT ${holdColumns}
       FROM moil.organisation_hold_events WHERE org_id = $1 ORDER BY id DESC LIMIT 1`, [orgId]);
    if (latest?.hardBlock && actor.role !== 'super_admin') throw denied();
    if ((latest?.active ?? false) === active && (latest?.hardBlock ?? false) === hardBlock) return { data: latest ?? clear };
    const { rows: [data] } = await db.query(`INSERT INTO moil.organisation_hold_events (org_id,active,reason,actor_id,hard_block)
      VALUES ($1,$2,$3,$4,$5) RETURNING ${holdColumns}`, [orgId, active, reason, actor.id, hardBlock]);
    if (hardBlock) {
      const { rows } = await db.query<{ ticket_id: string }>(`INSERT INTO moil.booking_cancellations (org_id,ticket_id,cancelled_by)
        SELECT t.org_id,t.id,$2 FROM moil.booking_tickets t WHERE t.org_id = $1
          AND t.expires_at > statement_timestamp()
          AND NOT EXISTS (SELECT 1 FROM moil.fuel_collections f WHERE f.ticket_id = t.id)
        ON CONFLICT (ticket_id) DO NOTHING RETURNING ticket_id`, [orgId, actor.id]);
      for (const row of rows) await audit(db, context(req, actor), 'ticket.cancelled', row.ticket_id, { orgId, hardBlock });
    }
    await audit(db, context(req, actor), active ? 'organisation.held' : 'organisation.hold_released', orgId, { hardBlock });
    return { data };
  }, 10));
}
