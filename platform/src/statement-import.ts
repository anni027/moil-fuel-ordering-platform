import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { lockOrg } from './bookings.js';
import { context, denied, objectSchema, missing, Problem, text, uuid } from './http.js';
import { maxPaymentCents, syntheticPaymentRef } from './payment-allocation.js';

type Site = { db: Pool; authKey: Buffer };
type LineInput = { reference: string; amountCents: number; paidAt: string };
type Body = { orgId: string; importKey: string; lines: LineInput[] };
type Query = { orgId?: string; status?: 'matched' | 'unmatched'; after?: string };
type StoredLine = {
  id: string; org_id: string; reference: string; amount_cents: string; paid_at: Date;
  status: 'matched' | 'unmatched'; payment_id: string | null; imported_by: string; created_at: Date;
};

const importKeyPattern = /^[A-Za-z0-9_-]{16,100}$/;
const maxLines = 200;
const lineSchema = objectSchema({
  reference: text(80, 5),
  amountCents: { type: 'integer', minimum: 1, maximum: maxPaymentCents },
  paidAt: text(40, 20),
});

function lineJson(line: StoredLine) {
  return {
    id: Number(line.id), orgId: line.org_id, reference: line.reference,
    amountCents: Number(line.amount_cents), paidAt: line.paid_at, status: line.status,
    paymentId: line.payment_id, importedBy: line.imported_by, createdAt: line.created_at,
  };
}

function readableOrg(actor: Actor) {
  if (isOperator(actor.role)) return null;
  if (!actor.orgId || !['org_admin', 'org_finance'].includes(actor.role)) throw denied();
  return actor.orgId;
}

// Pure validation keeps the CSV/API boundary strict before any credit is touched.
export function normalizeStatementLines(input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > maxLines) {
    throw new Problem(422, 'STATEMENT_LINES_INVALID', `Import between 1 and ${maxLines} statement lines.`);
  }
  const seen = new Set<string>();
  const lines: { reference: string; amountCents: number; paidAt: Date }[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') {
      throw new Problem(422, 'STATEMENT_LINE_INVALID', 'Each statement line must have a reference, amount and paid date.');
    }
    const { reference, amountCents, paidAt } = raw as Partial<LineInput>;
    if (typeof reference !== 'string' || typeof paidAt !== 'string'
      || typeof amountCents !== 'number' || !Number.isFinite(amountCents)) {
      throw new Problem(422, 'STATEMENT_LINE_INVALID', 'Each statement line must have a reference, amount and paid date.');
    }
    const normalized = syntheticPaymentRef(reference);
    if (!normalized) {
      throw new Problem(422, 'STATEMENT_REFERENCE_INVALID', 'Statement references must be synthetic SYN- references.');
    }
    if (seen.has(normalized)) {
      throw new Problem(422, 'STATEMENT_REFERENCE_DUPLICATE', `Reference ${normalized} appears more than once in the import.`);
    }
    seen.add(normalized);
    if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > maxPaymentCents) {
      throw new Problem(422, 'STATEMENT_AMOUNT_INVALID', 'Statement amounts must be positive whole cents.');
    }
    const paid = new Date(paidAt);
    if (!Number.isFinite(paid.getTime())) {
      throw new Problem(422, 'STATEMENT_DATE_INVALID', 'Each statement line needs a valid paid date.');
    }
    if (paid.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
      throw new Problem(422, 'STATEMENT_DATE_INVALID', 'Statement paid dates cannot be more than a day in the future.');
    }
    lines.push({ reference: normalized, amountCents, paidAt: paid });
  }
  return lines;
}

export function registerStatementImport(api: FastifyInstance, site: Site) {
  api.post<{ Body: Body }>('/payments/statement', {
    schema: {
      body: objectSchema({
        orgId: uuid,
        importKey: text(100, 16),
        lines: { type: 'array', minItems: 1, maxItems: maxLines, items: lineSchema },
      }),
    },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role)) throw denied();
      const { orgId, importKey } = req.body;
      if (!importKeyPattern.test(importKey)) {
        throw new Problem(422, 'IMPORT_KEY_INVALID', 'Use a 16–100 character import key.');
      }
      const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [orgId]);
      if (!org.rowCount) throw missing();
      const lines = normalizeStatementLines(req.body.lines);
      await lockOrg(db, orgId);

      const { rows: existing } = await db.query<StoredLine>(`SELECT id::text, org_id, reference,
          amount_cents::text, paid_at, status, payment_id, imported_by, created_at
        FROM moil.bank_statement_lines WHERE org_id = $1 AND import_key = $2 ORDER BY id`, [orgId, importKey]);
      if (existing.length) {
        const stored = existing.map((row) => `${row.reference}|${row.amount_cents}|${row.paid_at.toISOString()}`).sort();
        const incoming = lines.map((row) => `${row.reference}|${row.amountCents}|${row.paidAt.toISOString()}`).sort();
        if (stored.length !== incoming.length || stored.some((value, index) => value !== incoming[index])) {
          throw new Problem(409, 'IMPORT_KEY_CONFLICT', 'This import key was already used for a different statement.');
        }
        return {
          status: 200,
          data: {
            importKey, imported: existing.length,
            matched: existing.filter((row) => row.status === 'matched').length,
            unmatched: existing.filter((row) => row.status === 'unmatched').length,
            lines: existing.map(lineJson),
          },
        };
      }

      let matched = 0;
      for (const line of lines) {
        const { rows: [payment] } = await db.query<{ id: string }>(`SELECT p.id FROM moil.bank_payments p
          LEFT JOIN moil.bank_payment_decisions d ON d.payment_id = p.id
          WHERE p.org_id = $1 AND p.reference = $2 AND p.amount_cents = $3 AND d.payment_id IS NULL
          ORDER BY p.sequence LIMIT 1`, [orgId, line.reference, line.amountCents]);
        await db.query(`INSERT INTO moil.bank_statement_lines
            (org_id, reference, amount_cents, paid_at, imported_by, import_key, payment_id, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orgId, line.reference, line.amountCents, line.paidAt, actor.id, importKey,
          payment?.id ?? null, payment ? 'matched' : 'unmatched']);
        if (payment) matched += 1;
      }
      const { rows } = await db.query<StoredLine>(`SELECT id::text, org_id, reference, amount_cents::text, paid_at,
          status, payment_id, imported_by, created_at
        FROM moil.bank_statement_lines WHERE org_id = $1 AND import_key = $2 ORDER BY id`, [orgId, importKey]);
      await audit(db, context(req, actor), 'payment.statement_imported', null, {
        orgId, importKey, imported: lines.length, matched,
      });
      return {
        status: 201,
        data: {
          importKey, imported: lines.length, matched, unmatched: lines.length - matched,
          lines: rows.map(lineJson),
        },
      };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Querystring: Query }>('/payments/statement', {
    schema: {
      querystring: objectSchema({
        orgId: uuid,
        status: { type: 'string', enum: ['matched', 'unmatched'] },
        after: { type: 'string', pattern: '^[0-9]{1,19}$' },
      }, []),
    },
  }, async (req) => asUser(site, req, async (db, actor) => {
    const scoped = readableOrg(actor);
    const orgId = scoped ?? req.query.orgId ?? null;
    if (!scoped && req.query.orgId) {
      const org = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [req.query.orgId]);
      if (!org.rowCount) throw missing();
    }
    if (req.query.after && BigInt(req.query.after) > 9_223_372_036_854_775_807n) {
      throw new Problem(422, 'CURSOR_INVALID', 'Use the cursor returned by the previous page.');
    }
    const { rows } = await db.query<StoredLine>(`SELECT id::text, org_id, reference, amount_cents::text, paid_at,
        status, payment_id, imported_by, created_at
      FROM moil.bank_statement_lines
      WHERE ($1::uuid IS NULL OR org_id = $1) AND ($2::text IS NULL OR status = $2)
        AND ($3::bigint IS NULL OR id < $3)
      ORDER BY id DESC LIMIT 101`, [orgId, req.query.status ?? null, req.query.after ?? null]);
    return {
      data: rows.slice(0, 100).map(lineJson),
      nextAfter: rows.length > 100 ? Number(rows[100].id) : null,
    };
  }));
}
