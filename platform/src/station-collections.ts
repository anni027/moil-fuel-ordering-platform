import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit } from './access.js';
import { asUser } from './auth.js';
import { assertNotBlacklisted } from './blacklist.js';
import { lockOrg } from './bookings.js';
import { canonicalName, canonicalVehicle, collectionWindowOpen, macCode, macIdentity,
  syntheticDriverRef, type CollectionIdentity } from './collection-fields.js';
import { context, denied, objectSchema, Problem, text, uuid } from './http.js';
import { requireUnheldOrganisation } from './organisation-holds.js';
import { lockStationDay } from './station-days.js';

type Site = { db: Pool; authKey: Buffer };
type GateInput = CollectionIdentity & { stationId: string; ticketRef: string };
type VerifyInput = { stationId: string; ticketId: string; code: string };
type Ticket = { id: string; orgId: string; stationId: string };
type Current = { now: Date; windowStart: Date; windowEnd: Date; expiresAt: Date; businessDate: string;
  dayId: string | null; allTanksOpened: boolean; productTankAvailable: boolean; checkedIn: boolean;
  cancelled: boolean; collected: boolean; closed: boolean };

const uuidPattern = new RegExp(uuid.pattern);
const numberPattern = /^TKT-[A-Z0-9-]{2,12}-[0-9]{4}-([0-9]{6,19})$/;
const notFound = () => new Problem(404, 'TICKET_NOT_FOUND', 'The ticket was not found at this station.');
const invalidCode = () => new Problem(422, 'OTP_INVALID', 'Code not valid.');
const locked = (retryAfter: number) => new Problem(429, 'OTP_LOCKED', 'Too many attempts. Try again later.', retryAfter);
const maxInt8 = 9_223_372_036_854_775_807n;

export async function scopedCollectionTicket(db: PoolClient, stationId: string, ticketRef: string) {
  const id = uuidPattern.test(ticketRef) ? ticketRef : null;
  const number = numberPattern.exec(ticketRef)?.[1] ?? null;
  if (!id && (!number || BigInt(number) > maxInt8)) return null;
  const { rows: [ticket] } = await db.query<Ticket>(`SELECT t.id, t.org_id AS "orgId", t.station_id AS "stationId"
    FROM moil.booking_tickets t JOIN moil.booking_rates r ON r.id = t.rate_id
    JOIN moil.station_assignments a ON a.station_id = t.station_id AND a.user_id = moil.actor_id()
    WHERE t.station_id = $1 AND (t.id = $2 OR (t.number = $3 AND $4 = 'TKT-' || r.station_code || '-' ||
      to_char(t.local_date, 'YYYY') || '-' || lpad(t.number::text, greatest(6,length(t.number::text)), '0')))`,
  [stationId, id, number, ticketRef]);
  return ticket ?? null;
}

export async function currentCollectionAfterLock(db: PoolClient, ticket: Ticket, exclusive = false) {
  // Same order as booking mutations (org first); station-day writers only take
  // the station lock. Re-read all mutable facts after waiting for either lock.
  await lockOrg(db, ticket.orgId);
  await lockStationDay(db, ticket.stationId, !exclusive);
  const { rows: [current] } = await db.query<Current>(`WITH clock AS (
      SELECT statement_timestamp() AS now,
        (statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date AS business_date
    )
    SELECT clock.now, t.window_start AS "windowStart", t.window_end AS "windowEnd", t.expires_at AS "expiresAt",
      to_char(clock.business_date, 'YYYY-MM-DD') AS "businessDate", d.id AS "dayId",
      EXISTS (SELECT 1 FROM moil.tanks k WHERE k.station_id = t.station_id) AND NOT EXISTS (
        SELECT 1 FROM moil.tanks k WHERE k.station_id = t.station_id AND NOT EXISTS (
          SELECT 1 FROM moil.opening_readings o WHERE o.station_day_id = d.id AND o.tank_id = k.id
        )
      ) AS "allTanksOpened",
      EXISTS (SELECT 1 FROM moil.tanks k WHERE k.station_id = t.station_id AND k.product = t.product)
        AS "productTankAvailable",
      EXISTS (SELECT 1 FROM moil.booking_gate_checks g WHERE g.ticket_id = t.id AND g.station_day_id = d.id) AS "checkedIn",
       EXISTS (SELECT 1 FROM moil.booking_cancellations c WHERE c.ticket_id = t.id) AS cancelled,
       EXISTS (SELECT 1 FROM moil.fuel_collections f WHERE f.ticket_id = t.id) AS collected,
       EXISTS (SELECT 1 FROM moil.station_day_closures c WHERE c.station_day_id = d.id) AS closed
    FROM moil.booking_tickets t CROSS JOIN clock
    LEFT JOIN moil.station_days d ON d.station_id = t.station_id AND d.business_date = clock.business_date
    WHERE t.id = $1 AND t.station_id = $2
      AND EXISTS (SELECT 1 FROM moil.station_assignments a WHERE a.station_id = t.station_id AND a.user_id = moil.actor_id())`,
  [ticket.id, ticket.stationId]);
  return current ?? null;
}

export function requireCollectable(current: Current) {
  if (current.collected) {
    throw new Problem(409, 'TICKET_NOT_OPEN', 'This booking has been collected.', undefined, { status: 'collected' });
  }
  if (!current.dayId || !current.allTanksOpened) {
    throw new Problem(409, 'DAY_NOT_OPEN', 'Open today’s station day with a reading for every tank.');
  }
  if (current.closed) {
    throw new Problem(409, 'DAY_CLOSED', 'Today’s station day has already closed.');
  }
  if (current.cancelled || current.now >= current.expiresAt) {
    throw new Problem(409, 'TICKET_NOT_OPEN', 'This booking is no longer open.', undefined,
      { status: current.cancelled ? 'cancelled' : 'expired' });
  }
  if (!collectionWindowOpen(current.now, current.windowStart, current.windowEnd, current.expiresAt)) {
    throw new Problem(409, 'OUTSIDE_COLLECTION_WINDOW', 'The ticket is outside its collection window.');
  }
  if (!current.productTankAvailable) {
    throw new Problem(409, 'PRODUCT_TANK_UNAVAILABLE', 'This station does not have a tank for the booked product.');
  }
  return current.dayId;
}

function verificationStatus(ticketId: string, status: 'checked_in' | 'otp_verified') {
  // A status marker only; never an authorization, receipt or confirmation token.
  return { data: { ticketId, status, dispensingAuthorized: false as const } };
}

export function registerStationCollections(api: FastifyInstance, site: Site) {
  api.post<{ Body: GateInput }>('/station/gate-check', {
    schema: { body: objectSchema({
      stationId: uuid, ticketRef: text(42, 6), vehicleRef: text(24, 2), driverName: text(120, 2),
      companyName: text(160, 2), driverIdRef: syntheticDriverRef, driverLicenceRef: syntheticDriverRef,
    }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (actor.role !== 'station_manager') throw denied();
      const ticket = await scopedCollectionTicket(db, req.body.stationId, req.body.ticketRef);
      const current = ticket && await currentCollectionAfterLock(db, ticket);
      if (!ticket || !current) throw notFound();
      const dayId = requireCollectable(current);
      await requireUnheldOrganisation(db, ticket.orgId, 'collection');
      const vehicleRef = canonicalVehicle(req.body.vehicleRef);
      const driverName = canonicalName(req.body.driverName, 120);
      const companyName = canonicalName(req.body.companyName, 160);
      const { driverIdRef, driverLicenceRef } = req.body;
      if (!vehicleRef || !driverName || !companyName) {
        throw new Problem(422, 'GATE_IDENTITY_INVALID', 'Enter valid identity details.');
      }
      await assertNotBlacklisted(db, ticket.orgId, [
        { scope: 'vehicle', reference: vehicleRef },
        { scope: 'driver', reference: driverName },
      ]);
      const candidate = macIdentity(site.authKey, ticket.id, { vehicleRef, driverName, companyName, driverIdRef, driverLicenceRef });
      const { rows: [{ matches }] } = await db.query<{ matches: boolean }>(
        'SELECT moil.collection_identity_matches($1,$2) AS matches', [ticket.id, candidate]);
      if (!matches) throw new Problem(409, 'GATE_IDENTITY_MISMATCH', 'The presented identity does not match this booking.');
      if (!current.checkedIn) {
        await db.query(`INSERT INTO moil.booking_gate_checks (ticket_id,station_id,station_day_id,business_date,checked_by)
          VALUES ($1,$2,$3,$4,$5)`, [ticket.id, ticket.stationId, dayId, current.businessDate, actor.id]);
        await audit(db, context(req, actor), 'station.gate_checked', ticket.id, { stationId: ticket.stationId, dayId });
      }
      return { status: current.checkedIn ? 200 : 201, ...verificationStatus(ticket.id, 'checked_in') };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.post<{ Body: VerifyInput }>('/station/otp/verify', {
    schema: { body: objectSchema({ stationId: uuid, ticketId: uuid,
      code: { ...text(6, 6), pattern: '^[0-9]{6}$' } }) },
  }, async (req) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (actor.role !== 'station_manager') throw denied();
      const { stationId, ticketId, code } = req.body;
      const ticket = await scopedCollectionTicket(db, stationId, ticketId);
      const current = ticket && await currentCollectionAfterLock(db, ticket);
      if (!ticket || !current) throw invalidCode();
      const dayId = requireCollectable(current);
      await requireUnheldOrganisation(db, ticket.orgId, 'collection');
      if (!current.checkedIn) {
        throw new Problem(409, 'GATE_CHECK_REQUIRED', 'Check the ticket in to today’s station day before verifying its code.');
      }

      const { rows: [active] } = await db.query<{ generation: number }>(
        'SELECT generation FROM moil.collection_latest_code($1,NULL,NULL)', [ticket.id]);
      if (!active) throw invalidCode();
      const { generation } = active;
      const { rowCount: used } = await db.query(
        'SELECT generation FROM moil.booking_otp_verifications WHERE ticket_id = $1 AND generation = $2',
        [ticket.id, generation]);
      if (used) throw new Problem(409, 'OTP_ALREADY_USED', 'This code generation has already been verified.');

      const { rows: [budget] } = await db.query<{ failures: number; locked_until: Date | null }>(
        'SELECT failures, locked_until FROM moil.booking_otp_limits WHERE ticket_id = $1', [ticket.id]);
      if (budget?.locked_until && budget.locked_until > current.now) {
        throw locked(Math.max(1, Math.ceil((budget.locked_until.getTime() - current.now.getTime()) / 1000)));
      }

      const candidate = macCode(site.authKey, ticket.id, generation, code);
      const { rows: [comparison] } = await db.query<{ matches: boolean }>(
        'SELECT matches FROM moil.collection_latest_code($1,$2,$3)', [ticket.id, generation, candidate]);
      const detail = { stationId: ticket.stationId, dayId, generation };
      if (!comparison?.matches) {
        const failures = budget && !budget.locked_until ? budget.failures + 1 : 1;
        await db.query(`INSERT INTO moil.booking_otp_limits (ticket_id,failures,locked_until)
          VALUES ($1,$2,CASE WHEN $2 = 5 THEN statement_timestamp() + interval '15 minutes' END)
          ON CONFLICT (ticket_id) DO UPDATE SET failures = EXCLUDED.failures, locked_until = EXCLUDED.locked_until`,
        [ticket.id, failures]);
        await audit(db, context(req, actor), failures === 5 ? 'station.otp_locked' : 'station.otp_rejected',
          ticket.id, { ...detail, failures });
        // Throw only after asUser commits. The limit and audit must survive a rejection.
        return failures === 5 ? locked(15 * 60) : invalidCode();
      }
      await db.query(`INSERT INTO moil.booking_otp_verifications (ticket_id,generation,station_day_id,verified_by)
        VALUES ($1,$2,$3,$4)`, [ticket.id, generation, dayId, actor.id]);
      await audit(db, context(req, actor), 'station.otp_verified', ticket.id, detail);
      return verificationStatus(ticket.id, 'otp_verified');
    });
    if (result instanceof Problem) throw result;
    return result;
  });
}
