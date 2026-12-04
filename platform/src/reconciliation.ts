import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';
import { lockStationDay } from './station-days.js';
import { maxTankVolumeMl, reconcileTank, stockDenominatorFloorMl, stockInteger, stockTolerancePct } from './stock-math.js';

type Site = { db: Pool; authKey: Buffer };
type Station = { stationId: string };
type Params = { id: string };
type ReceiptInput = Station & { tankId: string; volumeMl: number; reference: string };
type Reading = { tankId: string; observedMl: number };
type CloseInput = Station & { readings: Reading[]; note?: string };
type ResolveInput = Station & { note: string };
type Day = { stationDayId: string; stationId: string; businessDate: string; isToday: boolean; allTanksOpened: boolean };
type DbReceipt = Omit<ReceiptInput, 'volumeMl'> & {
  id: string; stationDayId: string; receivedBy: string; receivedAt: Date; volumeMl: string;
};
type Closure = { outcome: 'balanced' | 'variance'; note: string | null; closedBy: string; closedAt: Date };
type Resolution = { note: string; resolvedBy: string; resolvedAt: Date };
type DbTank = { tankId: string; code: string; product: 'DIESEL' | 'PETROL'; capacityMl: string;
  openingMl: string; receiptsMl: string; dispensedMl: string; grossCents: string; observedMl: string | null };

const dayParams = objectSchema({ id: uuid });
const stationInput = objectSchema({ stationId: uuid });
const today = `(statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date`;
const notOpen = () => new Problem(409, 'DAY_NOT_OPEN', 'Open today’s station day with a reading for every tank.');
const dateChanged = () => new Problem(409, 'STATION_DATE_CHANGED', 'Only the current station day can accept new deliveries or closing readings.');
const alreadyClosed = () => new Problem(409, 'DAY_ALREADY_CLOSED', 'This station day has already been closed.');
const receiptColumns = `id, station_id AS "stationId", station_day_id AS "stationDayId",
  tank_id AS "tankId", volume_ml AS "volumeMl", reference, received_by AS "receivedBy", received_at AS "receivedAt"`;
const closureColumns = `outcome, note, closed_by AS "closedBy", closed_at AS "closedAt"`;
const resolutionColumns = `note, resolved_by AS "resolvedBy", resolved_at AS "resolvedAt"`;
const receiptJson = (receipt: DbReceipt) => ({ ...receipt, volumeMl: stockInteger(receipt.volumeMl) });

function receiptKey(req: FastifyRequest) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(value)) {
    throw new Problem(422, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key of 16–100 characters.');
  }
  return createHash('sha256').update(value).digest('hex');
}

function cleanNote(note?: string) {
  if (note?.includes('\0')) throw new Problem(422, 'NOTE_INVALID', 'Enter a valid note.');
  return note?.trim() || null;
}

async function lockScopedStation(db: PoolClient, actor: Actor, stationId: string, shared = false) {
  if (!isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
  // stations RLS enforces the same assignment scope as all stock tables.
  const { rowCount } = await db.query('SELECT 1 FROM moil.stations WHERE id = $1', [stationId]);
  if (!rowCount) throw missing();
  await lockStationDay(db, stationId, shared);
}

async function dayAt(db: PoolClient, stationId: string, dayId: string | null) {
  const { rows: [day] } = await db.query<Day>(`SELECT d.id AS "stationDayId", d.station_id AS "stationId",
      to_char(d.business_date, 'YYYY-MM-DD') AS "businessDate", d.business_date = ${today} AS "isToday",
      EXISTS (SELECT 1 FROM moil.tanks k WHERE k.station_id = d.station_id) AND NOT EXISTS (
        SELECT 1 FROM moil.tanks k WHERE k.station_id = d.station_id AND NOT EXISTS (
          SELECT 1 FROM moil.opening_readings o WHERE o.station_day_id = d.id AND o.tank_id = k.id
        )
      ) AS "allTanksOpened"
    FROM moil.station_days d WHERE d.station_id = $1
      AND (($2::uuid IS NULL AND d.business_date = ${today}) OR d.id = $2)`, [stationId, dayId]);
  return day ?? null;
}

async function closureFor(db: PoolClient, { stationId, stationDayId }: Day) {
  const { rows: [closure] } = await db.query<Closure>(`SELECT ${closureColumns} FROM moil.station_day_closures
    WHERE station_id = $1 AND station_day_id = $2`, [stationId, stationDayId]);
  return closure ?? null;
}

async function resolutionFor(db: PoolClient, { stationId, stationDayId }: Day) {
  const { rows: [resolution] } = await db.query<Resolution>(`SELECT ${resolutionColumns} FROM moil.station_reconciliation_resolutions
    WHERE station_id = $1 AND station_day_id = $2`, [stationId, stationDayId]);
  return resolution ?? null;
}

function tankJson({ capacityMl, openingMl, receiptsMl, dispensedMl, grossCents, observedMl, ...tank }: DbTank) {
  const opening = stockInteger(openingMl);
  const receipts = stockInteger(receiptsMl);
  const dispensed = stockInteger(dispensedMl);
  return { ...tank, capacityMl: stockInteger(capacityMl), openingMl: opening,
    receiptsMl: receipts, dispensedMl: dispensed, grossCents: stockInteger(grossCents),
    ...reconcileTank(opening, receipts, dispensed,
      observedMl === null ? null : stockInteger(observedMl)) };
}

async function bookTanks(db: PoolClient, { stationId, stationDayId }: Day, tankId: string | null = null) {
  const { rows } = await db.query<DbTank>(`WITH receipts AS (
      SELECT tank_id, sum(volume_ml) AS ml FROM moil.station_stock_receipts
      WHERE station_id = $1 AND station_day_id = $2 AND ($3::uuid IS NULL OR tank_id = $3) GROUP BY tank_id
    ), dispenses AS (
      SELECT tank_id, sum(actual_ml) AS ml, sum(gross_cents) AS gross FROM moil.fuel_collections
      WHERE station_id = $1 AND station_day_id = $2 AND ($3::uuid IS NULL OR tank_id = $3) GROUP BY tank_id
    )
    SELECT t.id AS "tankId", t.code, t.product, t.capacity_ml AS "capacityMl", o.observed_ml AS "openingMl",
      coalesce(r.ml, 0) AS "receiptsMl", coalesce(f.ml, 0) AS "dispensedMl", coalesce(f.gross, 0) AS "grossCents", NULL AS "observedMl"
    FROM moil.opening_readings o
    JOIN moil.tanks t ON t.station_id = o.station_id AND t.id = o.tank_id
    LEFT JOIN receipts r ON r.tank_id = t.id LEFT JOIN dispenses f ON f.tank_id = t.id
    WHERE o.station_id = $1 AND o.station_day_id = $2 AND ($3::uuid IS NULL OR t.id = $3) ORDER BY t.id`,
  [stationId, stationDayId, tankId]);
  return rows.map(tankJson);
}

async function closedTanks(db: PoolClient, { stationId, stationDayId }: Day) {
  const { rows } = await db.query<DbTank>(`SELECT t.id AS "tankId", t.code, t.product, t.capacity_ml AS "capacityMl",
      r.opening_ml AS "openingMl", r.receipts_ml AS "receiptsMl", r.dispensed_ml AS "dispensedMl",
      r.gross_cents AS "grossCents", r.observed_ml AS "observedMl"
    FROM moil.station_closing_readings r JOIN moil.tanks t ON t.station_id = r.station_id AND t.id = r.tank_id
    WHERE r.station_id = $1 AND r.station_day_id = $2 ORDER BY t.id`, [stationId, stationDayId]);
  return rows.map(tankJson);
}

function report(day: Day, tanks: ReturnType<typeof tankJson>[], closure: Closure | null, resolution: Resolution | null) {
  const { stationDayId, stationId, businessDate, isToday } = day;
  return {
    stationDayId, stationId, businessDate,
    status: resolution ? 'resolved' : closure?.outcome ?? (isToday ? 'open' : 'unreconciled'),
    tolerancePct: stockTolerancePct, denominatorFloorMl: stockDenominatorFloorMl,
    tanks, closure, resolution,
  };
}

export function registerReconciliation(api: FastifyInstance, site: Site) {
  api.post<{ Body: ReceiptInput }>('/station/receipts', {
    schema: { body: objectSchema({
      stationId: uuid, tankId: uuid, volumeMl: { type: 'integer', minimum: 1, maximum: maxTankVolumeMl }, reference: text(120),
    }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      const { stationId, tankId, volumeMl } = req.body;
      const keyHash = receiptKey(req);
      const reference = req.body.reference.trim();
      if (!reference || /[\x00-\x1f\x7f-\x9f]/.test(reference)) {
        throw new Problem(422, 'RECEIPT_REFERENCE_INVALID', 'Enter a valid delivery reference.');
      }
      await lockScopedStation(db, actor, stationId);
      const { rows: [existing] } = await db.query<DbReceipt>(`SELECT ${receiptColumns} FROM moil.station_stock_receipts
        WHERE station_id = $1 AND key_hash = $2`, [stationId, keyHash]);
      if (existing) {
        const data = receiptJson(existing);
        if (data.tankId !== tankId || data.volumeMl !== volumeMl || data.reference !== reference) {
          throw new Problem(409, 'IDEMPOTENCY_CONFLICT', 'This key was used for a different delivery at this station.');
        }
        return { status: 200, data };
      }

      const day = await dayAt(db, stationId, null);
      if (!day?.allTanksOpened) throw notOpen();
      if (await closureFor(db, day)) throw alreadyClosed();
      const [tank] = await bookTanks(db, day, tankId);
      if (!tank) throw missing();
      if (BigInt(tank.expectedMl) + BigInt(volumeMl) > BigInt(tank.capacityMl)) {
        throw new Problem(422, 'TANK_CAPACITY_EXCEEDED', 'The delivery would put book stock above tank capacity.');
      }
      const { rows: [receipt] } = await db.query<DbReceipt>(`INSERT INTO moil.station_stock_receipts
        (id, station_id, station_day_id, tank_id, volume_ml, reference, key_hash, received_by)
        SELECT $1, d.station_id, d.id, $4, $5, $6, $7, $8 FROM moil.station_days d
        WHERE d.station_id = $2 AND d.id = $3 AND d.business_date = ${today} RETURNING ${receiptColumns}`,
      [randomUUID(), stationId, day.stationDayId, tankId, volumeMl, reference, keyHash, actor.id]);
      if (!receipt) throw dateChanged();
      await audit(db, context(req, actor), 'station.stock_received', receipt.id, {
        stationId, stationDayId: day.stationDayId, tankId, volumeMl,
      });
      return { status: 201, data: receiptJson(receipt) };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.post<{ Params: Params; Body: CloseInput }>('/station/day/:id/close', {
    schema: { params: dayParams, body: objectSchema({
      stationId: uuid, note: text(1000, 0), readings: { type: 'array', minItems: 1, maxItems: 100,
        items: objectSchema({ tankId: uuid, observedMl: { type: 'integer', minimum: 0, maximum: maxTankVolumeMl } }) },
    }, ['stationId', 'readings']) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      const { stationId, readings } = req.body;
      await lockScopedStation(db, actor, stationId);
      const day = await dayAt(db, stationId, req.params.id);
      if (!day) throw missing();
      const note = cleanNote(req.body.note);
      const byTank = new Map(readings.map(({ tankId, observedMl }) => [tankId, observedMl]));
      if (byTank.size !== readings.length) {
        throw new Problem(422, 'DUPLICATE_TANK_READING', 'Enter exactly one closing reading per tank.');
      }
      const original = await closureFor(db, day);
      if (original) {
        const tanks = await closedTanks(db, day);
        if (note !== original.note || tanks.length !== byTank.size || tanks.some((t) => byTank.get(t.tankId) !== t.observedMl)) {
          throw alreadyClosed();
        }
        return { status: 200, data: report(day, tanks, original, await resolutionFor(db, day)) };
      }
      if (!day.isToday) throw dateChanged();
      if (!day.allTanksOpened) throw notOpen();
      const book = await bookTanks(db, day);
      if (book.length !== byTank.size || book.some((t) => !byTank.has(t.tankId))) {
        throw new Problem(422, 'TANK_READING_MISSING', 'Record one closing reading for every tank at this station.');
      }
      const tanks = book.map((tank) => {
        const observedMl = byTank.get(tank.tankId)!;
        if (observedMl > tank.capacityMl) {
          throw new Problem(422, 'TANK_CAPACITY_EXCEEDED', 'A closing reading exceeds tank capacity.');
        }
        return { ...tank, ...reconcileTank(tank.openingMl, tank.receiptsMl, tank.dispensedMl, observedMl) };
      });
      const variance = tanks.some((tank) => tank.outsideTolerance);
      if (variance && !note) {
        throw new Problem(422, 'VARIANCE_NOTE_REQUIRED', 'Explain the closing variance before submitting.');
      }
      const { rows: [closure] } = await db.query<Closure>(`INSERT INTO moil.station_day_closures
        (station_day_id, station_id, outcome, note, closed_by)
        SELECT d.id, d.station_id, $3, $4, $5 FROM moil.station_days d
        WHERE d.station_id = $1 AND d.id = $2 AND d.business_date = ${today} RETURNING ${closureColumns}`,
      [stationId, day.stationDayId, variance ? 'variance' : 'balanced', note, actor.id]);
      if (!closure) throw dateChanged();
      await db.query(`INSERT INTO moil.station_closing_readings
        (station_id, station_day_id, tank_id, opening_ml, receipts_ml, dispensed_ml, gross_cents, observed_ml)
        SELECT $1, $2, t.* FROM unnest($3::uuid[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[]) AS t`,
      [stationId, day.stationDayId, tanks.map((t) => t.tankId), tanks.map((t) => t.openingMl),
        tanks.map((t) => t.receiptsMl), tanks.map((t) => t.dispensedMl), tanks.map((t) => t.grossCents), tanks.map((t) => t.observedMl)]);
      await audit(db, context(req, actor), 'station.day_closed', day.stationDayId, { stationId, outcome: closure.outcome });
      if (variance) {
        // The notification outbox watches this audit event. No notes or measurements leave this report.
        await audit(db, context(req, actor), 'station.reconciliation_variance', day.stationDayId, { stationId });
      }
      return { status: 201, data: report(day, tanks, closure, null) };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Params: Params; Querystring: Station }>('/station/day/:id/reconciliation', {
    schema: { params: dayParams, querystring: stationInput },
  }, async (req) => asUser(site, req, async (db, actor) => {
    const { stationId } = req.query;
    await lockScopedStation(db, actor, stationId, true);
    const day = await dayAt(db, stationId, req.params.id);
    if (!day) throw missing();
    const closure = await closureFor(db, day);
    const tanks = closure ? await closedTanks(db, day) : await bookTanks(db, day);
    return { data: report(day, tanks, closure, closure ? await resolutionFor(db, day) : null) };
  }));

  api.post<{ Params: Params; Body: ResolveInput }>('/station/day/:id/reconciliation/resolve', {
    schema: { params: dayParams, body: objectSchema({ stationId: uuid, note: text(1000) }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role)) throw denied();
      const { stationId } = req.body;
      await lockScopedStation(db, actor, stationId);
      const day = await dayAt(db, stationId, req.params.id);
      if (!day) throw missing();
      const closure = await closureFor(db, day);
      if (closure?.outcome !== 'variance') {
        throw new Problem(409, 'NO_RECONCILIATION_VARIANCE', 'This station day does not have a variance to resolve.');
      }
      const note = cleanNote(req.body.note);
      if (!note) throw new Problem(422, 'RESOLUTION_NOTE_REQUIRED', 'Record why the variance is being resolved.');
      const original = await resolutionFor(db, day);
      if (original) {
        if (original.note !== note) {
          throw new Problem(409, 'RECONCILIATION_ALREADY_RESOLVED', 'This variance has already been resolved.');
        }
        return { status: 200, data: report(day, await closedTanks(db, day), closure, original) };
      }
      const { rows: [resolution] } = await db.query<Resolution>(`INSERT INTO moil.station_reconciliation_resolutions
        (station_day_id, station_id, note, resolved_by) VALUES ($1, $2, $3, $4) RETURNING ${resolutionColumns}`,
      [day.stationDayId, stationId, note, actor.id]);
      await audit(db, context(req, actor), 'station.reconciliation_resolved', day.stationDayId, { stationId });
      return { status: 201, data: report(day, await closedTanks(db, day), closure, resolution) };
    }, 10);
    return reply.code(result.status).send({ data: result.data });
  });
}
