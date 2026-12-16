import { createHmac, randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser, throttle } from './auth.js';
import { assertNotBlacklisted } from './blacklist.js';
import { priceBooking, products, vatModes, type Product, type VatMode } from './booking-money.js';
import { canonicalName, canonicalVehicle, collectionWindowOpen, macCode, macIdentity, openCode, sealCode, syntheticDriverRef } from './collection-fields.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';
import { requireUnheldOrganisation } from './organisation-holds.js';
import { stagingPdf } from './staging-pdf.js';
import { lusakaDate } from './station-days.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
type Page = { after?: string };
const orderStatuses = ['booked', 'checked_in', 'otp_verified', 'collected', 'cancelled', 'expired'] as const;
type OrderPage = Page & { search?: string; status?: typeof orderStatuses[number] };
type Rate = { id: string; stationId: string; stationCode: string; stationName: string; product: Product;
  unitPriceCents: string; vatBp: number; vatMode: VatMode; publishedAt: Date };
type RateInput = { stationId: string; product: Product; unitPriceCents: number; vatBp: number; vatMode: VatMode };
type LimitInput = { moneyCents: number; volumeMl: number; reason: string };
type DraftInput = { stationId: string; product: Product; volumeMl: number; windowStart: string; windowEnd: string;
  vehicleRef: string; driverName: string };
type CreateInput = DraftInput & { rateId: string; driverIdRef: string; driverLicenceRef: string };
type Ticket = { id: string; ticketNo: string; stationId: string; stationCode: string; product: Product; status: string;
  volumeMl: string; windowStart: Date; windowEnd: Date; expiresAt: Date };
type StoredTicket = Ticket & { grossCents: string; taxCents: string; netCents: string; rateId: string;
  vehicleRef: string; driverName: string; orgId: string; createdBy: string; requestHash: string; canReveal: boolean;
  createdAt: Date };
type PendingLimit = { id: string; org_id: string; requested_by: string; revision: string };

const idSchema = objectSchema({ id: uuid });
const pageSchema = objectSchema({ after: uuid }, []);
const productSchema = { type: 'string', enum: products };
const whole = (minimum: number, maximum: number) => ({ type: 'integer', minimum, maximum });
const draftFields = {
  stationId: uuid, product: productSchema, volumeMl: { ...whole(10, 100_000_000), multipleOf: 10 },
  windowStart: { type: 'string', format: 'date-time' }, windowEnd: { type: 'string', format: 'date-time' },
  vehicleRef: text(24, 2), driverName: text(120, 2),
};
const rateColumns = `id, station_id AS "stationId", station_code AS "stationCode", station_name AS "stationName", product,
  unit_price_cents AS "unitPriceCents", vat_bp AS "vatBp", vat_mode AS "vatMode",
  published_at AS "publishedAt"`;
const ticketNumber = `'TKT-' || r.station_code || '-' || to_char(t.local_date, 'YYYY') || '-' ||
  lpad(t.number::text, greatest(6,length(t.number::text)), '0')`;
const ticketStatus = `CASE WHEN f.ticket_id IS NOT NULL THEN 'collected'
    WHEN c.ticket_id IS NOT NULL THEN 'cancelled'
    WHEN t.expires_at <= statement_timestamp() THEN 'expired'
    WHEN EXISTS (SELECT 1 FROM moil.booking_otp_verifications v WHERE v.ticket_id = t.id AND v.generation =
      (SELECT generation FROM moil.collection_latest_code(t.id, NULL, NULL))) THEN 'otp_verified'
    WHEN EXISTS (SELECT 1 FROM moil.booking_gate_checks g WHERE g.ticket_id = t.id
      AND g.business_date = (statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date) THEN 'checked_in'
    ELSE 'booked' END`;
const queueColumns = `t.id, ${ticketNumber} AS "ticketNo",
  t.station_id AS "stationId", r.station_code AS "stationCode", t.product, t.volume_ml AS "volumeMl",
  t.window_start AS "windowStart", t.window_end AS "windowEnd", t.expires_at AS "expiresAt",
  ${ticketStatus} AS status`;
const ticketColumns = `${queueColumns}, t.rate_id AS "rateId",
  t.net_cents AS "netCents", t.tax_cents AS "taxCents", t.gross_cents AS "grossCents",
  t.vehicle_ref AS "vehicleRef", t.driver_name AS "driverName", t.org_id AS "orgId", t.created_by AS "createdBy",
  t.created_by = moil.actor_id() AS "canReveal", t.request_hash AS "requestHash", t.created_at AS "createdAt"`;
const ticketTables = `FROM moil.booking_tickets t JOIN moil.booking_rates r ON r.id = t.rate_id
  LEFT JOIN moil.booking_cancellations c ON c.ticket_id = t.id
  LEFT JOIN moil.fuel_collections f ON f.ticket_id = t.id`;
const orderColumns = `o.legal_name AS "companyName", r.station_name AS "stationName"`;
const orderTables = `${ticketTables} JOIN moil.organisations o ON o.id = t.org_id`;
type OrderSummary = Ticket & { companyName: string; stationName: string; createdAt: Date; grossCents: string };
type OrderDetail = StoredTicket & Pick<OrderSummary, 'companyName' | 'stationName'> & {
  bookerName: string | null; cancelledAt: Date | null; unitPriceCents: string;
  collection: { postedAt: string; actualMl: number; grossCents: number; tankCode: string;
    confirmedBy: string | null; certificateNo: string; statementNo: string } | null;
};
const rateJson = (r: Rate) => ({ ...r, unitPriceCents: Number(r.unitPriceCents), currency: 'USD' });

function moneyView(t: StoredTicket) {
  return { ...queueView(t), vehicleRef: t.vehicleRef, driverName: t.driverName,
    rateId: t.rateId, orgId: t.orgId, netCents: Number(t.netCents),
    taxCents: Number(t.taxCents), grossCents: Number(t.grossCents), currency: 'USD', canReveal: t.canReveal };
}

function queueView(t: Ticket) {
  return { id: t.id, ticketNo: t.ticketNo, stationId: t.stationId, product: t.product, status: t.status,
    volumeMl: Number(t.volumeMl), windowStart: t.windowStart, windowEnd: t.windowEnd, expiresAt: t.expiresAt };
}

function requireOperator(actor: Actor) {
  if (!isOperator(actor.role)) throw denied();
}

function bookingOrg(actor: Actor) {
  if (!actor.orgId || !['org_admin', 'org_booker'].includes(actor.role)) throw denied();
  return actor.orgId;
}

function orgFinance(actor: Actor) {
  if (!actor.orgId || !['org_admin', 'org_booker', 'org_finance', 'org_viewer'].includes(actor.role)) throw denied();
  return actor.orgId;
}

export function idempotencyKey(req: FastifyRequest) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(value)) {
    throw new Problem(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key of 16–100 characters.');
  }
  return value;
}

function draft(input: DraftInput) {
  const windowStart = new Date(input.windowStart);
  const windowEnd = new Date(input.windowEnd);
  const duration = windowEnd.getTime() - windowStart.getTime();
  if (!Number.isFinite(duration) || duration < 60_000 || duration > 259_200_000) {
    throw new Problem(422, 'WINDOW_INVALID', 'The collection window must be between one minute and 72 hours (3 days).');
  }
  const vehicleRef = canonicalVehicle(input.vehicleRef);
  const driverName = canonicalName(input.driverName, 120);
  if (!vehicleRef || !driverName) {
    throw new Problem(422, 'VEHICLE_OR_DRIVER_INVALID', 'Enter a valid registration and driver name.');
  }
  return { stationId: input.stationId, product: input.product, volumeMl: input.volumeMl,
    windowStart, windowEnd, vehicleRef, driverName };
}

async function validFutureWindow(db: PoolClient, { windowStart }: ReturnType<typeof draft>) {
  const { rows: [{ now }] } = await db.query<{ now: Date }>('SELECT statement_timestamp() AS now');
  const ahead = windowStart.getTime() - now.getTime();
  if (ahead < 0 || ahead > 90 * 86_400_000) {
    throw new Problem(422, 'WINDOW_INVALID', 'Choose a start time in the next 90 days.');
  }
}

// Mutations to the ticket, its credit reservation, and its OTP all serialize here.
export async function lockOrg(db: PoolClient, orgId: string) {
  await db.query('SELECT pg_advisory_xact_lock(3445724,hashtext($1))', [orgId]);
}

async function credit(db: PoolClient, orgId: string) {
  const { rows: [row] } = await db.query<{
    limit_money: string; limit_volume: string; reserved_money: string; reserved_volume: string;
    outstanding_money: string; outstanding_volume: string; manual_money: string;
  }>(`WITH active_limit AS (
    SELECT r.money_cents, r.volume_ml FROM moil.credit_limit_approvals a
      JOIN moil.credit_limit_requests r ON a.request_id = r.id
    WHERE a.org_id = $1 ORDER BY a.sequence DESC LIMIT 1
  ), reservations AS (
    SELECT sum(t.gross_cents) AS money, sum(t.volume_ml) AS volume FROM moil.booking_tickets t
    WHERE t.org_id = $1 AND t.expires_at > statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c WHERE c.ticket_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM moil.fuel_collections f WHERE f.ticket_id = t.id)
  ), offsets AS (
    SELECT collection_id, sum(amount_cents) AS money, sum(volume_ml) AS volume
    FROM moil.booking_payment_offsets WHERE org_id = $1 GROUP BY collection_id
  ), outstanding AS (
    SELECT sum(greatest(0, f.gross_cents - coalesce(o.money,0))) AS money,
      sum(greatest(0, f.actual_ml - coalesce(o.volume,0))) AS volume
    FROM moil.fuel_collections f LEFT JOIN offsets o ON o.collection_id = f.id WHERE f.org_id = $1
  )
  SELECT coalesce((SELECT money_cents FROM active_limit),0) AS limit_money,
    coalesce((SELECT volume_ml FROM active_limit),0) AS limit_volume,
    coalesce(reservations.money,0) AS reserved_money, coalesce(reservations.volume,0) AS reserved_volume,
    coalesce(outstanding.money,0) AS outstanding_money, coalesce(outstanding.volume,0) AS outstanding_volume,
    (SELECT coalesce(sum(amount_cents),0) FROM moil.manual_credit_payments WHERE org_id = $1) AS manual_money
  FROM reservations CROSS JOIN outstanding`, [orgId]);
  const limitCents = Number(row.limit_money);
  const limitMl = Number(row.limit_volume);
  const reservedCents = Number(row.reserved_money);
  const reservedMl = Number(row.reserved_volume);
  const recordedPaymentCents = Number(row.manual_money);
  const netChargesCents = Number(row.outstanding_money) - recordedPaymentCents;
  const outstandingCents = Math.max(0, netChargesCents);
  const outstandingMl = Number(row.outstanding_volume);
  return { currency: 'USD', limitCents, limitMl, reservedCents, reservedMl, outstandingCents, outstandingMl,
    recordedPaymentCents, prepaidCents: Math.max(0, -netChargesCents),
    availableCents: Math.max(0, limitCents - reservedCents - netChargesCents),
    availableMl: Math.max(0, limitMl - reservedMl) };
}

async function currentRate(db: PoolClient, stationId: string, product: Product, lock = false) {
  if (lock) await db.query('SELECT pg_advisory_xact_lock_shared(3445725,hashtext($1))', [`${stationId}:${product}`]);
  const { rows: [rate] } = await db.query<Rate>(`SELECT ${rateColumns} FROM moil.booking_rates
    WHERE station_id = $1 AND product = $2 ORDER BY revision DESC LIMIT 1`, [stationId, product]);
  if (!rate) throw new Problem(404, 'RATE_UNAVAILABLE', 'No rate is published for this station and fuel.');
  return rate;
}

async function bookingQuote(db: PoolClient, orgId: string, input: ReturnType<typeof draft>, rate: Rate) {
  const totals = priceBooking(input.volumeMl, Number(rate.unitPriceCents), rate.vatBp, rate.vatMode);
  if (!totals.grossCents) throw new Problem(422, 'VOLUME_TOO_SMALL', 'The volume is too small for a payable booking.');
  const position = await credit(db, orgId);
  const shortfallCents = Math.max(0, totals.grossCents - position.availableCents);
  const shortfallMl = Math.max(0, input.volumeMl - position.availableMl);
  return { rate: rateJson(rate), volumeMl: input.volumeMl, ...totals,
    credit: position, shortfallCents, shortfallMl, eligible: !shortfallCents && !shortfallMl };
}

async function getTicket(db: PoolClient, id: string, orgId: string | null) {
  const { rows: [ticket] } = await db.query<StoredTicket>(`SELECT ${ticketColumns} ${ticketTables}
    WHERE t.id = $1 AND ($2::uuid IS NULL OR t.org_id = $2)`, [id, orgId]);
  if (!ticket) throw missing();
  return ticket;
}

function canEditTicket(actor: Actor, ticket: StoredTicket) {
  return isOperator(actor.role) || (actor.orgId === ticket.orgId &&
    (actor.role === 'org_admin' || (actor.role === 'org_booker' && actor.id === ticket.createdBy)));
}

async function issueCode(db: PoolClient, authKey: Buffer, orgId: string, ticket: StoredTicket, generation: number,
    userId: string, requestKey: string) {
  for (let attempts = 0; attempts < 5; attempts++) {
    const otp = randomInt(1_000_000).toString().padStart(6, '0');
    const mac = macCode(authKey, ticket.id, generation, otp);
    // Separate domain so we can prevent reissuing an old code without retaining plaintext.
    const fingerprint = createHmac('sha256', authKey).update(`collection-fingerprint/v1:${ticket.id}:${otp}`).digest('hex');
    const inserted = await db.query(`INSERT INTO moil.booking_codes
      (org_id,ticket_id,generation,mac,code_fingerprint,sealed_code,issued_by,request_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (ticket_id,code_fingerprint) DO NOTHING`,
    [orgId, ticket.id, generation, mac, fingerprint, sealCode(authKey, ticket.id, generation, otp), userId, requestKey]);
    if (inserted.rowCount === 1) return otp;
  }
  throw new Problem(503, 'OTP_ISSUE_FAILED', 'Unable to issue a new code. Try again.');
}

export function registerBookings(api: FastifyInstance, site: Site & { dualCreditApproval?: boolean }) {
  api.post<{ Body: RateInput }>('/rates', {
    schema: { body: objectSchema({
      stationId: uuid, product: productSchema, unitPriceCents: whole(1, 100_000),
      vatBp: whole(0, 10_000), vatMode: { type: 'string', enum: vatModes },
    }) },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      const { stationId, product, unitPriceCents, vatBp, vatMode } = req.body;
      requireOperator(actor);
      if (vatBp !== 0) {
        throw new Problem(422, 'TAX_DEFERRED', 'This prototype does not calculate tax. Publish a rate with zero VAT.');
      }
      await db.query('SELECT pg_advisory_xact_lock(3445725,hashtext($1))', [`${stationId}:${product}`]);
      const { rows: [rate] } = await db.query<Rate>(`INSERT INTO moil.booking_rates
        (id,station_id,station_code,station_name,product,unit_price_cents,vat_bp,vat_mode,published_by)
        SELECT $1,s.id,s.code,s.name,$3,$4,$5,$6,$7 FROM moil.stations s WHERE s.id = $2
        RETURNING ${rateColumns}`, [randomUUID(), stationId, product, unitPriceCents, vatBp, vatMode, actor.id]);
      if (!rate) throw missing();
      await audit(db, context(req, actor), 'rate.published', rate.id, { stationId, product, unitPriceCents, vatBp, vatMode });
      return rateJson(rate);
    }, 10);
    return reply.code(201).send({ data });
  });

  api.get('/rates', async (req) => asUser(site, req, async (db, actor) => {
    // Station managers see rates for their assigned stations through RLS.
    if (!actor.orgId && !isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
    const { rows } = await db.query<Rate>(`SELECT DISTINCT ON (station_id,product) ${rateColumns}
      FROM moil.booking_rates ORDER BY station_id,product,revision DESC`);
    return { data: rows.map(rateJson) };
  }));

  api.post<{ Params: Id; Body: LimitInput }>('/credit/:id/limit', {
    schema: { params: idSchema, body: objectSchema({
      moneyCents: whole(0, 10_000_000_000), volumeMl: whole(0, 100_000_000_000), reason: text(300, 4),
    }) },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const reason = req.body.reason.trim();
      if (reason.length < 4) throw new Problem(422, 'VALIDATION_FAILED', 'Enter a reason for the limit change.');
      const id = randomUUID();
      const orgId = req.params.id;
      await lockOrg(db, orgId);
      const { rowCount } = await db.query(`INSERT INTO moil.credit_limit_requests (id,org_id,money_cents,volume_ml,reason,requested_by)
        SELECT $1,o.id,$3,$4,$5,$6 FROM moil.organisations o WHERE o.id = $2`,
      [id, orgId, req.body.moneyCents, req.body.volumeMl, reason, actor.id]);
      if (!rowCount) throw missing();
      await audit(db, context(req, actor), 'credit.limit_requested', id, { orgId,
        moneyCents: req.body.moneyCents, volumeMl: req.body.volumeMl });
      if (site.dualCreditApproval) return { id, orgId, status: 'pending_approval' };
      await db.query(`INSERT INTO moil.credit_limit_approvals (request_id,org_id,requested_by,approved_by,direct)
        VALUES ($1,$2,$3,$3,true)`, [id, orgId, actor.id]);
      await audit(db, context(req, actor), 'credit.limit_approved', id, { orgId, direct: true });
      return { id, orgId, status: 'approved' };
    }, 10);
    return reply.code(201).send({ data });
  });

  api.post<{ Params: Id }>('/credit/limit-requests/:id/approve', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { rows: [limit] } = await db.query<PendingLimit>(`SELECT id,org_id,requested_by,revision
        FROM moil.credit_limit_requests WHERE id = $1`, [req.params.id]);
      if (!limit) throw missing();
      if (limit.requested_by === actor.id) throw new Problem(403, 'SELF_APPROVAL_FORBIDDEN', 'A different operator must approve this request.');
      await lockOrg(db, limit.org_id);
      const { rows: [latest] } = await db.query<{ id: string; stale: boolean }>(`SELECT r.id,
          r.revision > $2::bigint AS stale
        FROM moil.credit_limit_approvals a JOIN moil.credit_limit_requests r ON r.id = a.request_id
        WHERE a.org_id = $1 ORDER BY a.sequence DESC LIMIT 1`, [limit.org_id, limit.revision]);
      if (latest?.id === limit.id) return { data: { orgId: limit.org_id, ...await credit(db, limit.org_id) } };
      if (latest?.stale) throw new Problem(409, 'CREDIT_REQUEST_STALE', 'A newer credit request is already effective.');
      const inserted = await db.query(`INSERT INTO moil.credit_limit_approvals (request_id,org_id,requested_by,approved_by)
        VALUES ($1,$2,$3,$4) ON CONFLICT (request_id) DO NOTHING`, [limit.id, limit.org_id, limit.requested_by, actor.id]);
      if (!inserted.rowCount) throw new Problem(409, 'CREDIT_REQUEST_STALE', 'This credit request is no longer effective.');
      await audit(db, context(req, actor), 'credit.limit_approved', limit.id, { orgId: limit.org_id });
      return { data: { orgId: limit.org_id, ...await credit(db, limit.org_id) } };
    }, 10));

  api.get('/credit/me', async (req) => asUser(site, req, async (db, actor) =>
    ({ data: await credit(db, orgFinance(actor)) })));
  api.get<{ Params: Id; Querystring: Page }>('/credit/:id/limit-requests', {
    schema: { params: idSchema, querystring: pageSchema },
  }, async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    const { rowCount } = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [req.params.id]);
    if (!rowCount) throw missing();
    const { rows } = await db.query<{ id: string; moneyCents: string; volumeMl: string }>(`
      SELECT r.id, r.money_cents AS "moneyCents", r.volume_ml AS "volumeMl", r.reason,
        r.requested_by AS "requestedBy", r.requested_at AS "requestedAt",
        a.approved_by AS "approvedBy", a.approved_at AS "approvedAt"
      FROM moil.credit_limit_requests r LEFT JOIN moil.credit_limit_approvals a ON a.request_id = r.id
      WHERE r.org_id = $1 AND ($2::uuid IS NULL OR r.id > $2) ORDER BY r.id LIMIT 101`,
    [req.params.id, req.query.after ?? null]);
    return { data: rows.slice(0, 100).map((row) => ({ ...row, currency: 'USD',
      moneyCents: Number(row.moneyCents), volumeMl: Number(row.volumeMl) })),
    page: { nextCursor: rows.length > 100 ? rows[99].id : null } };
  }));
  api.get<{ Params: Id }>('/credit/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { rowCount } = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [req.params.id]);
      if (!rowCount) throw missing();
      return { data: await credit(db, req.params.id) };
    }));

  api.post<{ Body: DraftInput }>('/tickets/preview', { schema: { body: objectSchema(draftFields) } },
    async (req) => asUser(site, req, async (db, actor) => {
      const orgId = bookingOrg(actor);
      const input = draft(req.body);
      await validFutureWindow(db, input);
      await requireUnheldOrganisation(db, orgId);
      await assertNotBlacklisted(db, orgId, [
        { scope: 'vehicle', reference: input.vehicleRef },
        { scope: 'driver', reference: input.driverName },
      ]);
      return { data: await bookingQuote(db, orgId, input, await currentRate(db, input.stationId, input.product)) };
    }));

  api.post<{ Body: CreateInput }>('/tickets', {
    schema: { body: objectSchema({ ...draftFields, rateId: uuid,
      driverIdRef: syntheticDriverRef, driverLicenceRef: syntheticDriverRef }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      const orgId = bookingOrg(actor);
      const input = draft(req.body);
      const requestKey = idempotencyKey(req);
      const { driverIdRef, driverLicenceRef, rateId } = req.body;
      // Idempotency also binds the identity inputs without storing raw references
      // or an unkeyed hash that could be guessed from the other booking fields.
      const requestHash = createHmac('sha256', site.authKey).update('booking-request/v2:')
        .update(JSON.stringify([input, rateId, driverIdRef, driverLicenceRef])).digest('hex');
      await lockOrg(db, orgId);
      const { rows: [existing] } = await db.query<StoredTicket>(`SELECT ${ticketColumns} ${ticketTables}
        WHERE t.org_id = $1 AND t.created_by = $2 AND t.request_key = $3`, [orgId, actor.id, requestKey]);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new Problem(409, 'IDEMPOTENCY_CONFLICT', 'This key was already used for a different booking.');
        }
        return { status: 200, data: moneyView(existing) };
      }
      await requireUnheldOrganisation(db, orgId);
      await assertNotBlacklisted(db, orgId, [
        { scope: 'vehicle', reference: input.vehicleRef },
        { scope: 'driver', reference: input.driverName },
      ]);
      const rate = await currentRate(db, input.stationId, input.product, true);
      await validFutureWindow(db, input);
      if (rate.id !== rateId) throw new Problem(409, 'RATE_CHANGED', 'Refresh the quote and accept the new rate.');
      const quote = await bookingQuote(db, orgId, input, rate);
      if (!quote.eligible) {
        throw new Problem(409, 'CREDIT_INSUFFICIENT', 'The organisation does not have enough available credit.', undefined,
          { shortfallCents: quote.shortfallCents, shortfallMl: quote.shortfallMl, ...quote.credit });
      }
      const { rows: [org] } = await db.query<{ legal_name: string }>(
        'SELECT legal_name FROM moil.organisations WHERE id = $1', [orgId]);
      const companyName = org && canonicalName(org.legal_name, 160);
      if (!companyName) throw new Problem(409, 'COMPANY_IDENTITY_UNAVAILABLE', 'The organisation needs a valid legal name.');
      const id = randomUUID();
      await db.query(`INSERT INTO moil.booking_tickets
        (id,org_id,station_id,rate_id,product,volume_ml,net_cents,tax_cents,gross_cents,local_date,
         window_start,window_end,expires_at,vehicle_ref,driver_name,created_by,request_key,request_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12::timestamptz + interval '4 hours',$13,$14,$15,$16,$17)`,
      [id, orgId, input.stationId, rate.id, input.product, input.volumeMl, quote.netCents, quote.taxCents,
        quote.grossCents, lusakaDate(input.windowStart), input.windowStart, input.windowEnd, input.vehicleRef, input.driverName,
         actor.id, requestKey, requestHash]);
      await db.query('INSERT INTO moil.booking_collection_identities (ticket_id,mac) VALUES ($1,$2)', [
        id, macIdentity(site.authKey, id, { ...input, driverIdRef, driverLicenceRef, companyName }),
      ]);
      const ticket = await getTicket(db, id, orgId);
      const otp = await issueCode(db, site.authKey, orgId, ticket, 1, actor.id, `create:${requestKey}`);
      await audit(db, context(req, actor), 'ticket.booked', id, { orgId, stationId: input.stationId,
        volumeMl: input.volumeMl, grossCents: quote.grossCents });
      return { status: 201, data: { ...moneyView(ticket), otp } };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Querystring: Page }>('/tickets', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      const orgId = isOperator(actor.role) ? null : orgFinance(actor);
      const { rows } = await db.query<StoredTicket>(`SELECT ${ticketColumns} ${ticketTables}
        WHERE ($1::uuid IS NULL OR t.org_id = $1) AND ($2::uuid IS NULL OR t.id > $2) ORDER BY t.id LIMIT 101`,
      [orgId, req.query.after ?? null]);
      return { data: rows.slice(0, 100).map(moneyView), page: { nextCursor: rows.length > 100 ? rows[99].id : null } };
    }));

  api.get<{ Params: Id }>('/tickets/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      const orgId = isOperator(actor.role) ? null : orgFinance(actor);
      return { data: moneyView(await getTicket(db, req.params.id, orgId)) };
    }));

  api.get<{ Querystring: OrderPage }>('/admin/orders', {
    schema: { querystring: objectSchema({ after: uuid, search: text(160, 0),
      status: { type: 'string', enum: orderStatuses } }, []) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (actor.role !== 'super_admin') throw denied();
    const { after, search, status } = req.query;
    const { rows } = await db.query<OrderSummary>(`SELECT ${queueColumns}, ${orderColumns},
        t.created_at AS "createdAt", t.gross_cents AS "grossCents"
      ${orderTables}
      WHERE ($1::uuid IS NULL OR (t.created_at, t.id) <
        (SELECT p.created_at, p.id FROM moil.booking_tickets p WHERE p.id = $1))
        AND ($2::text IS NULL OR strpos(lower(${ticketNumber}), lower($2)) > 0
          OR strpos(lower(o.legal_name), lower($2)) > 0
          OR strpos(lower(r.station_name), lower($2)) > 0
          OR strpos(lower(t.vehicle_ref), lower($2)) > 0
          OR strpos(lower(t.driver_name), lower($2)) > 0)
        AND ($3::text IS NULL OR ${ticketStatus} = $3)
      ORDER BY t.created_at DESC, t.id DESC LIMIT 51`, [after ?? null, search?.trim() || null, status ?? null]);
    return {
      data: rows.slice(0, 50).map((row) => ({ ...row, volumeMl: Number(row.volumeMl), grossCents: Number(row.grossCents) })),
      page: { nextCursor: rows.length > 50 ? rows[49].id : null },
    };
  }));

  api.get<{ Params: Id }>('/admin/orders/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (actor.role !== 'super_admin') throw denied();
      const { rows: [row] } = await db.query<OrderDetail>(`SELECT ${ticketColumns}, ${orderColumns},
          u.name AS "bookerName", c.cancelled_at AS "cancelledAt", r.unit_price_cents AS "unitPriceCents",
          CASE WHEN f.id IS NOT NULL THEN json_build_object(
            'postedAt', f.posted_at, 'actualMl', f.actual_ml, 'grossCents', f.gross_cents,
            'tankCode', f.certificate_snapshot ->> 'tankCode', 'confirmedBy', manager.name,
            'certificateNo', f.certificate_no, 'statementNo', f.invoice_no) END AS collection
        ${orderTables}
        LEFT JOIN moil.users u ON u.id = t.created_by
        LEFT JOIN moil.users manager ON manager.id = f.posted_by
        WHERE t.id = $1`, [req.params.id]);
      if (!row) throw missing();
      const { canReveal: _canReveal, ...booking } = moneyView(row);
      return { data: { ...booking, companyName: row.companyName, stationName: row.stationName,
        createdAt: row.createdAt, bookerName: row.bookerName, unitPriceCents: Number(row.unitPriceCents),
        cancelledAt: row.cancelledAt, collection: row.collection } };
    }));

  api.get<{ Params: Id }>('/tickets/:id/print', { schema: { params: idSchema } }, async (req, reply) => {
    const ticket = await asUser(site, req, async (db, actor) =>
      getTicket(db, req.params.id, isOperator(actor.role) ? null : orgFinance(actor)));
    const pdf = stagingPdf('Fuel collection ticket', [
      `Ticket: ${ticket.ticketNo}`, `Station: ${ticket.stationCode}`, `Status: ${ticket.status}`,
      `${ticket.product}: ${Number(ticket.volumeMl) / 1000} L`,
      `Window starts: ${ticket.windowStart.toISOString()}`, `Window ends: ${ticket.windowEnd.toISOString()}`,
      'The driver must present the separate one-time code at the station.',
    ], { a5: true, qr: ticket.ticketNo });
    return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${ticket.ticketNo}.pdf"`).send(pdf);
  });

  api.post<{ Params: Id }>('/tickets/:id/cancel', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      const orgId = isOperator(actor.role) ? null : bookingOrg(actor);
      const ticket = await getTicket(db, req.params.id, orgId);
      if (!canEditTicket(actor, ticket)) throw denied();
      await lockOrg(db, ticket.orgId);
      const current = await getTicket(db, ticket.id, orgId);
      if (current.status === 'cancelled') return { data: moneyView(current) };
      if (current.status === 'collected') throw new Problem(409, 'TICKET_NOT_OPEN', 'This booking has been collected.');
      const { rowCount: verified } = await db.query(
        'SELECT ticket_id FROM moil.booking_otp_verifications WHERE ticket_id = $1 LIMIT 1', [ticket.id]);
      if (verified) {
        throw new Problem(409, 'TICKET_ALREADY_VERIFIED', 'Cancellation after verification is not available.');
      }
      if (!['booked', 'checked_in'].includes(current.status)) {
        throw new Problem(409, 'TICKET_NOT_OPEN', 'This booking is no longer open.');
      }
      await db.query(`INSERT INTO moil.booking_cancellations (org_id,ticket_id,cancelled_by) VALUES ($1,$2,$3)`,
        [ticket.orgId, ticket.id, actor.id]);
      await audit(db, context(req, actor), 'ticket.cancelled', ticket.id, { orgId: ticket.orgId });
      return { data: moneyView({ ...current, status: 'cancelled' }) };
    }));

  api.post<{ Params: Id }>('/tickets/:id/otp/regenerate', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      const orgId = bookingOrg(actor);
      const requestKey = `regenerate:${idempotencyKey(req)}`;
      await lockOrg(db, orgId);
      const ticket = await getTicket(db, req.params.id, orgId);
      if (!canEditTicket(actor, ticket)) throw denied();
      if (!['booked', 'checked_in', 'otp_verified'].includes(ticket.status)) {
        throw new Problem(409, 'TICKET_NOT_OPEN', 'This booking is no longer open.');
      }
      const { rows: [{ generation, repeated }] } = await db.query<{ generation: number; repeated: boolean }>(`
        SELECT max(generation) AS generation, bool_or(request_key = $2) AS repeated
        FROM moil.booking_codes WHERE ticket_id = $1`, [ticket.id, requestKey]);
      if (repeated) return { data: { id: ticket.id, expiresAt: ticket.expiresAt } };
      if (generation >= 1000) throw new Problem(409, 'OTP_REISSUE_LIMIT', 'No more codes can be issued for this ticket.');
      const otp = await issueCode(db, site.authKey, orgId, ticket, generation + 1, actor.id, requestKey);
      await audit(db, context(req, actor), 'ticket.otp_regenerated', ticket.id, { generation: generation + 1 });
      return { data: { id: ticket.id, otp, expiresAt: ticket.expiresAt } };
    }));

  // Read back the current collection code. Only the user who booked the ticket
  // may see it; the ownership predicate lives in SQL and the code is sealed at
  // rest behind a definer function.
  api.get<{ Params: Id }>('/tickets/:id/code', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      await throttle(site, 'ticket-code-read', actor.id, 30, 60);
      const orgId = isOperator(actor.role) ? null : bookingOrg(actor);
      if (!orgId) throw denied();
      // Share the booking lock so a concurrent rotation cannot hand back a stale code.
      await db.query('SELECT pg_advisory_xact_lock_shared(3445724,hashtext($1))', [orgId]);
      const { rows: [ticket] } = await db.query<StoredTicket>(`SELECT ${ticketColumns} ${ticketTables}
        WHERE t.id = $1 AND t.org_id = $2 AND t.created_by = $3`,
      [req.params.id, orgId, actor.id]);
      if (!ticket) throw missing();
      if (ticket.status === 'cancelled') return { data: { status: 'cancelled' } };
      const { rows: [code] } = await db.query<{ generation: number; sealed_code: Buffer | null }>(
        'SELECT generation, sealed_code FROM moil.booker_sealed_code($1)', [ticket.id]);
      if (!code) return { data: { status: 'none' } };
      await audit(db, context(req, actor), 'ticket.code_read', ticket.id, { generation: code.generation });
      if (ticket.status === 'collected') return { data: { status: 'redeemed', generation: code.generation } };
      const { rowCount: verified } = await db.query(
        'SELECT 1 FROM moil.booking_otp_verifications WHERE ticket_id = $1 AND generation = $2',
        [ticket.id, code.generation]);
      if (verified) return { data: { status: 'redeemed', generation: code.generation } };
      const now = new Date();
      if (!collectionWindowOpen(now, ticket.createdAt, ticket.windowEnd, ticket.expiresAt)) {
        return { data: { status: 'expired', generation: code.generation } };
      }
      if (!code.sealed_code) return { data: { status: 'unavailable', generation: code.generation } };
      try {
        return { data: { status: 'active', generation: code.generation, expiresAt: ticket.windowEnd,
          otp: openCode(site.authKey, ticket.id, code.generation, code.sealed_code) } };
      } catch {
        // A legacy row or a rotated auth key must not become a 500.
        return { data: { status: 'unavailable', generation: code.generation } };
      }
    }));

  api.get<{ Querystring: Page & { stationId: string } }>('/station/queue', {
    schema: { querystring: objectSchema({ stationId: uuid, after: uuid }, ['stationId']) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (!isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
    const { stationId, after } = req.query;
    const { rowCount } = await db.query(`SELECT id FROM moil.stations WHERE id = $1 AND
      ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM moil.station_assignments a WHERE a.station_id = $1 AND a.user_id = $2))`,
    [stationId, isOperator(actor.role) ? null : actor.id]);
    if (!rowCount) throw missing();
    const { rows } = await db.query<Ticket>(`SELECT ${queueColumns} ${ticketTables}
      WHERE t.station_id = $1 AND ($2::uuid IS NULL OR t.id > $2) AND c.ticket_id IS NULL
        AND f.ticket_id IS NULL AND t.expires_at > statement_timestamp() ORDER BY t.id LIMIT 101`, [stationId, after ?? null]);
    return { data: rows.slice(0, 100).map(queueView), page: { nextCursor: rows.length > 100 ? rows[99].id : null } };
  }));
}
