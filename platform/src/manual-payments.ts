import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { audit, isOperator } from './access.js';
import { asUser } from './auth.js';
import { idempotencyKey, lockOrg } from './bookings.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';
import { maxPaymentCents, syntheticPaymentRef } from './payment-allocation.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
type Input = { amountCents: number; reference: string };
type Payment = { id: string; reference: string; amountCents: string; recordedAt: Date };
const params = objectSchema({ id: uuid });
const columns = `id, reference, amount_cents AS "amountCents", recorded_at AS "recordedAt"`;
const view = (row: Payment) => ({ ...row, currency: 'USD', amountCents: Number(row.amountCents), synthetic: true });

export function registerManualPayments(api: FastifyInstance, site: Site) {
  api.post<{ Params: Id; Body: Input }>('/organisations/:id/payments', {
    schema: { params, body: objectSchema({
      amountCents: { type: 'integer', minimum: 1, maximum: maxPaymentCents }, reference: text(80, 5),
    }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role)) throw denied();
      const orgId = req.params.id;
      const { amountCents } = req.body;
      const key = idempotencyKey(req);
      const reference = syntheticPaymentRef(req.body.reference);
      if (!reference) throw new Problem(422, 'SYNTHETIC_REFERENCE_REQUIRED', 'Use a synthetic reference beginning with SYN-.');
      await lockOrg(db, orgId);
      if (!(await db.query('SELECT 1 FROM moil.organisations WHERE id = $1', [orgId])).rowCount) throw missing();
      const { rows: [existing] } = await db.query<Payment>(`SELECT ${columns} FROM moil.manual_credit_payments
        WHERE org_id = $1 AND request_key = $2`, [orgId, key]);
      if (existing) {
        if (existing.reference !== reference || Number(existing.amountCents) !== amountCents) {
          throw new Problem(409, 'IDEMPOTENCY_CONFLICT', 'This key was already used for a different payment.');
        }
        return { status: 200, data: view(existing) };
      }
      const { rows: [record] } = await db.query<Payment>(`INSERT INTO moil.manual_credit_payments
        (id,org_id,amount_cents,reference,recorded_by,request_key) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (org_id,reference) DO NOTHING RETURNING ${columns}`,
      [randomUUID(), orgId, amountCents, reference, actor.id, key]);
      if (!record) throw new Problem(409, 'PAYMENT_REFERENCE_EXISTS', 'That payment reference is already recorded for this organisation.');
      await audit(db, context(req, actor), 'payment.verified', record.id, {
        orgId, amountCents, manualCredit: true, synthetic: true,
      });
      return { status: 201, data: view(record) };
    }, 10);
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Params: Id; Querystring: { after?: string } }>('/organisations/:id/payments', {
    schema: { params, querystring: objectSchema({ after: uuid }, []) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    const orgId = req.params.id;
    if (!isOperator(actor.role)) {
      if (actor.orgId !== orgId) throw missing();
      if (!['org_admin', 'org_finance'].includes(actor.role)) throw denied();
    }
    if (!(await db.query('SELECT 1 FROM moil.organisations WHERE id = $1', [orgId])).rowCount) throw missing();
    const { rows } = await db.query<Payment>(`SELECT ${columns} FROM moil.manual_credit_payments
      WHERE org_id = $1 AND ($2::uuid IS NULL OR (recorded_at,id) < (
        SELECT recorded_at,id FROM moil.manual_credit_payments WHERE org_id = $1 AND id = $2))
      ORDER BY recorded_at DESC,id DESC LIMIT 101`, [orgId, req.query.after ?? null]);
    return { data: rows.slice(0, 100).map(view), page: { nextCursor: rows.length > 100 ? rows[99].id : null } };
  }));
}
