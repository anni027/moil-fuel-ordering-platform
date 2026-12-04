import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { lockOrg } from './bookings.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';
import { maxPaymentCents, planPayment, syntheticPaymentRef } from './payment-allocation.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
type Submission = { reference: string; amountCents: number; proofRef?: string; currency?: 'USD'; method?: 'bank_transfer' };
type Outcome = 'verified' | 'rejected';
type Status = 'pending' | 'posted' | 'rejected';
type Page = { after?: string; orgId?: string; status?: Status };
const rejectionReasons = ['not_received', 'amount_mismatch', 'wrong_reference',
  'duplicate', 'illegible_proof', 'third_party_payer', 'other'] as const;
type Rejection = (typeof rejectionReasons)[number];
type Payment = { id: string; org_id: string; submitted_by: string; submitted_at: Date;
  reference: string; proof_ref: string | null; amount_cents: string };
type Decision = { outcome: Outcome; reason: Rejection | null; decided_by: string; decided_at: Date;
  outstanding_cents: string | null };
type ReviewedPayment = Payment & (Decision | { [K in keyof Decision]: null });
type Allocation = { collection_id: string; invoice_no: string; amount_cents: string; volume_ml: string; status: 'APPLIED' };

const idSchema = objectSchema({ id: uuid });
const pageSize = 100;
const operatorFreshMinutes = 10;
const paymentColumns = `p.id,p.org_id,p.submitted_by,p.submitted_at,p.reference,p.proof_ref,p.amount_cents`;
const decisionColumns = `d.outcome,d.reason,d.decided_by,d.decided_at,d.outstanding_cents`;
const reviewTables = `FROM moil.bank_payments p LEFT JOIN moil.bank_payment_decisions d ON p.id = d.payment_id`;

function payerOrg(actor: Actor) {
  if (!actor.orgId || !['org_admin', 'org_finance'].includes(actor.role)) throw denied();
  return actor.orgId;
}

function readableOrg(actor: Actor) {
  return isOperator(actor.role) ? null : payerOrg(actor);
}

function requestKey(req: FastifyRequest) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(value)) {
    throw new Problem(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key of 16–100 characters.');
  }
  return value;
}

function syntheticRef(input: string) {
  const value = syntheticPaymentRef(input);
  if (!value) throw new Problem(422, 'SYNTHETIC_REFERENCE_REQUIRED', 'Use only synthetic references beginning with SYN-.');
  return value;
}

function paymentJson(payment: Payment, decision?: Decision | null) {
  const status: Status = decision?.outcome === 'verified' ? 'posted' : decision?.outcome ?? 'pending';
  return { id: payment.id, orgId: payment.org_id, submittedBy: payment.submitted_by,
    submittedAt: payment.submitted_at, reference: payment.reference, proofRef: payment.proof_ref,
    amountCents: Number(payment.amount_cents), currency: 'USD', method: 'bank_transfer',
    synthetic: true, status, decision: decision ? { outcome: decision.outcome, decidedBy: decision.decided_by,
      decidedAt: decision.decided_at, reason: decision.reason } : null };
}

async function detailJson(db: PoolClient, payment: ReviewedPayment) {
  const view = paymentJson(payment, payment.outcome ? payment : null);
  if (payment.outcome !== 'verified') return { ...view, receipt: null };
  const { rows } = await db.query<Allocation>(`SELECT o.collection_id,c.invoice_no,o.amount_cents,o.volume_ml,o.status
    FROM moil.booking_payment_offsets o JOIN moil.fuel_collections c ON c.org_id = o.org_id AND c.id = o.collection_id
    WHERE o.payment_id = $1 AND o.org_id = $2 ORDER BY o.position`,
  [payment.id, payment.org_id]);
  return { ...view, receipt: { id: payment.id, issuedAt: payment.decided_at, currency: 'USD', synthetic: true,
    amountCents: view.amountCents, appliedAmountCents: view.amountCents, unappliedAmountCents: 0,
    outstandingCents: Number(payment.outstanding_cents), allocations: rows.map((a) => ({
      collectionId: a.collection_id, invoiceNo: a.invoice_no,
      amountCents: Number(a.amount_cents), volumeMl: Number(a.volume_ml), status: a.status,
    })) } };
}

async function getPayment(db: PoolClient, id: string, orgId: string | null) {
  const { rows: [payment] } = await db.query<ReviewedPayment>(`SELECT ${paymentColumns},${decisionColumns} ${reviewTables}
    WHERE p.id = $1 AND ($2::uuid IS NULL OR p.org_id = $2)`, [id, orgId]);
  if (!payment) throw missing();
  return payment;
}

async function postPayment(db: PoolClient, payment: Payment, actor: Actor) {
  type Balance = { collection_id: string; gross_cents: string; actual_ml: string; paid_cents: string };
  // Only finalized collections are billed. This query and every allocation run
  // after acquiring the same org lock used by booking and collection writes.
  const { rows } = await db.query<Balance>(`SELECT c.id AS collection_id,c.gross_cents,c.actual_ml,a.paid_cents
    FROM moil.fuel_collections c CROSS JOIN LATERAL (
      SELECT coalesce(sum(o.amount_cents),0) AS paid_cents FROM moil.booking_payment_offsets o
      WHERE o.org_id = c.org_id AND o.collection_id = c.id
    ) a WHERE c.org_id = $1 AND a.paid_cents < c.gross_cents ORDER BY c.posted_at,c.id`, [payment.org_id]);
  const amount = BigInt(payment.amount_cents);
  const plan = planPayment(amount, rows.map((b) => ({
    collectionId: b.collection_id, grossCents: BigInt(b.gross_cents), actualMl: BigInt(b.actual_ml),
    paidCents: BigInt(b.paid_cents),
  })));
  if (plan.unappliedCents > 0n) {
    throw new Problem(409, 'PAYMENT_EXCEEDS_OUTSTANDING', 'This staging payment exceeds outstanding billed charges and remains pending.',
      undefined, { outstandingCents: Number(amount - plan.unappliedCents) });
  }
  await db.query(`INSERT INTO moil.bank_payment_decisions
    (payment_id,org_id,submitted_by,decided_by,outcome,outstanding_cents) VALUES ($1,$2,$3,$4,'verified',$5)`,
  [payment.id, payment.org_id, payment.submitted_by, actor.id, plan.outstandingCents.toString()]);
  await db.query(`INSERT INTO moil.booking_payment_offsets (payment_id,org_id,collection_id,position,amount_cents,volume_ml)
    SELECT $1,$2,collection_id,position,amount_cents,volume_ml
    FROM unnest($3::uuid[],$4::bigint[],$5::bigint[]) WITH ORDINALITY
      AS a(collection_id,amount_cents,volume_ml,position)`,
  [payment.id, payment.org_id, plan.allocations.map((a) => a.collectionId),
    plan.allocations.map((a) => a.amountCents.toString()), plan.allocations.map((a) => a.volumeMl.toString())]);
  return plan.allocations.length;
}

async function review(site: Site, req: FastifyRequest<{ Params: Id }>, outcome: Outcome, reason: Rejection | null) {
  return asUser(site, req, async (db, actor) => {
    if (!isOperator(actor.role)) throw denied();
    const { id } = req.params;
    const { rows: [record] } = await db.query<Pick<Payment, 'org_id'>>(
      'SELECT org_id FROM moil.bank_payments WHERE id = $1', [id]);
    if (!record) throw missing();
    await lockOrg(db, record.org_id);
    const payment = await getPayment(db, id, record.org_id);
    if (payment.submitted_by === actor.id) {
      throw new Problem(403, 'SELF_APPROVAL_FORBIDDEN', 'The submitter cannot review their own payment.');
    }
    if (payment.outcome) {
      // Payment ID + outcome (and reason for a rejection) identifies a retry.
      if (payment.outcome !== outcome || payment.reason !== reason) {
        throw new Problem(409, 'PAYMENT_ALREADY_REVIEWED', 'This payment already has a different final decision.');
      }
      return { data: await detailJson(db, payment) };
    }
    if (outcome === 'verified') {
      const allocationCount = await postPayment(db, payment, actor);
      await audit(db, context(req, actor), 'payment.verified', id, {
        orgId: payment.org_id, amountCents: Number(payment.amount_cents), allocationCount, synthetic: true,
      });
    } else {
      await db.query(`INSERT INTO moil.bank_payment_decisions
        (payment_id,org_id,submitted_by,decided_by,outcome,reason) VALUES ($1,$2,$3,$4,'rejected',$5)`,
      [id, payment.org_id, payment.submitted_by, actor.id, reason]);
      await audit(db, context(req, actor), 'payment.rejected', id, { orgId: payment.org_id, reason, synthetic: true });
    }
    return { data: await detailJson(db, await getPayment(db, id, record.org_id)) };
  }, operatorFreshMinutes);
}

export function registerPayments(api: FastifyInstance, site: Site) {
  api.post<{ Body: Submission }>('/payments', {
    schema: { body: objectSchema({
      reference: text(80, 5), amountCents: { type: 'integer', minimum: 1, maximum: maxPaymentCents },
      proofRef: text(80, 5), currency: { type: 'string', enum: ['USD'] }, method: { type: 'string', enum: ['bank_transfer'] },
    }, ['reference', 'amountCents']) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      const orgId = payerOrg(actor);
      const key = requestKey(req);
      const { amountCents } = req.body;
      const reference = syntheticRef(req.body.reference);
      const proofRef = req.body.proofRef === undefined ? null : syntheticRef(req.body.proofRef);
      await lockOrg(db, orgId);
      const { rows: [existing] } = await db.query<Payment>(`SELECT ${paymentColumns} FROM moil.bank_payments p
        WHERE p.org_id = $1 AND p.submitted_by = $2 AND p.request_key = $3`, [orgId, actor.id, key]);
      if (existing) {
        if (existing.reference !== reference || Number(existing.amount_cents) !== amountCents || existing.proof_ref !== proofRef) {
          throw new Problem(409, 'IDEMPOTENCY_CONFLICT', 'This key was already used for a different payment.');
        }
        // Replay the original submission, not a new status transition.
        return { data: paymentJson(existing), status: 200 };
      }
      const { rows: [payment] } = await db.query<Payment>(`INSERT INTO moil.bank_payments AS p
        (id,org_id,submitted_by,reference,proof_ref,amount_cents,request_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (reference) DO NOTHING RETURNING ${paymentColumns}`,
      [randomUUID(), orgId, actor.id, reference, proofRef, amountCents, key]);
      if (!payment) throw new Problem(409, 'PAYMENT_REFERENCE_EXISTS', 'This payment reference cannot be used again.');
      await audit(db, context(req, actor), 'payment.submitted', payment.id, { orgId, amountCents, synthetic: true });
      return { data: paymentJson(payment), status: 201 };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Querystring: Page }>('/payments', {
    schema: { querystring: objectSchema({ after: uuid, orgId: uuid, status: { type: 'string',
      enum: ['pending', 'posted', 'rejected'] } }, []) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    const actorOrg = readableOrg(actor);
    const { after, orgId, status } = req.query;
    if (actorOrg && orgId && actorOrg !== orgId) throw denied();
    const { rows } = await db.query<ReviewedPayment>(`SELECT ${paymentColumns},${decisionColumns} ${reviewTables}
      WHERE ($1::uuid IS NULL OR p.org_id = $1) AND ($2::uuid IS NULL OR p.sequence < (
        SELECT cursor.sequence FROM moil.bank_payments cursor
        WHERE cursor.id = $2 AND ($1::uuid IS NULL OR cursor.org_id = $1)))
        AND ($3::text IS NULL OR coalesce(d.outcome,'pending') = $3) ORDER BY p.sequence DESC LIMIT $4`,
    [actorOrg ?? orgId ?? null, after ?? null, status === 'posted' ? 'verified' : status ?? null, pageSize + 1]);
    const page = rows.slice(0, pageSize);
    return { data: page.map((p) => paymentJson(p, p.outcome ? p : null)),
      nextAfter: rows.length > pageSize ? page.at(-1)?.id : null };
  }));

  api.get<{ Params: Id }>('/payments/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) =>
      ({ data: await detailJson(db, await getPayment(db, req.params.id, readableOrg(actor))) })));

  api.post<{ Params: Id }>('/payments/:id/verify', { schema: { params: idSchema } }, async (req) => {
    if (req.body !== undefined && (req.body === null || typeof req.body !== 'object'
        || Array.isArray(req.body) || Object.keys(req.body).length !== 0)) {
      throw new Problem(422, 'VALIDATION_FAILED', 'This action does not take payment details.');
    }
    return review(site, req, 'verified', null);
  });

  api.post<{ Params: Id; Body: { reason: Rejection } }>('/payments/:id/reject', {
    schema: { params: idSchema, body: objectSchema({ reason: { type: 'string', enum: rejectionReasons } }) },
  }, async (req) => review(site, req, 'rejected', req.body.reason));
}
