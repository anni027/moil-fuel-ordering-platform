import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { context, denied, missing, objectSchema, Problem, uuid } from './http.js';

type Site = { db: Pool; authKey: Buffer };
type Tank = { id: string; code: string; product: 'DIESEL' | 'PETROL'; capacityMl: number };
type Day = { id: string; businessDate: string; openedAt: Date };
type Reading = { tankId: string; observedMl: number };
const maxVolume = 10_000_000_000;
const maxTanks = 100;
const stationInput = objectSchema({ stationId: uuid });
const dayCols = `id, to_char(business_date, 'YYYY-MM-DD') AS "businessDate", opened_at AS "openedAt"`;
const tankCols = `id, code, product, capacity_ml AS "capacityMl"`;
const lusakaFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Lusaka', year: 'numeric', month: '2-digit', day: '2-digit',
});
type DbTank = Omit<Tank, 'capacityMl'> & { capacityMl: string };
type DbReading = Omit<Reading, 'observedMl'> & { observedMl: string };

async function requireStation(db: PoolClient, actor: Actor, stationId: string, write = false) {
  if (!isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
  if (!isOperator(actor.role)) {
    const { rowCount } = await db.query('SELECT 1 FROM moil.station_assignments WHERE user_id = $1 AND station_id = $2',
      [actor.id, stationId]);
    if (!rowCount) throw missing();
  }
  const { rowCount } = await db.query('SELECT id FROM moil.stations WHERE id = $1', [stationId]);
  if (!rowCount) throw missing();
  if (write) await lockStationDay(db, stationId);
}

// Tank creation and day opening use the exclusive lock. Collection checks hold
// it shared so the active tank set and readings cannot change during validation.
export async function lockStationDay(db: PoolClient, stationId: string, shared = false) {
  await db.query(`SELECT pg_advisory_xact_lock${shared ? '_shared' : ''}(3445722, hashtext($1))`, [stationId]);
}

export function lusakaDate(now: Date) {
  const parts = new Map(lusakaFormatter.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`;
}

async function dayFor(db: PoolClient, stationId: string, businessDate: string) {
  const { rows: [day] } = await db.query<Day>(`SELECT ${dayCols} FROM moil.station_days
    WHERE station_id = $1 AND business_date = $2`, [stationId, businessDate]);
  return day ?? null;
}

async function tanksAt(db: PoolClient, stationId: string) {
  const { rows } = await db.query<DbTank>(`SELECT ${tankCols} FROM moil.tanks WHERE station_id = $1 ORDER BY code`, [stationId]);
  return rows.map(tankJson);
}

// The SQL bounds these as safe JSON integers; pg reads int8 as strings.
const tankJson = (row: DbTank): Tank => ({ ...row, capacityMl: Number(row.capacityMl) });
const readingJson = (row: DbReading): Reading => ({ ...row, observedMl: Number(row.observedMl) });

async function readingsFor(db: PoolClient, dayId: string) {
  const { rows } = await db.query<DbReading>(`SELECT tank_id AS "tankId", observed_ml AS "observedMl"
    FROM moil.opening_readings WHERE station_day_id = $1 ORDER BY tank_id`, [dayId]);
  return rows.map(readingJson);
}

export function registerStationDays(api: FastifyInstance, site: Site) {
  const params = objectSchema({ id: uuid });
  api.get<{ Params: { id: string } }>('/stations/:id/tanks', { schema: { params } },
    async (req) => asUser(site, req, async (db, actor) => {
      await requireStation(db, actor, req.params.id);
      return { data: await tanksAt(db, req.params.id) };
    }));

  api.post<{ Params: { id: string }; Body: Omit<Tank, 'id'> }>('/stations/:id/tanks', {
    schema: { params, body: objectSchema({
      code: { type: 'string', pattern: '^[A-Z0-9-]{2,12}$' },
      product: { type: 'string', enum: ['DIESEL', 'PETROL'] },
      capacityMl: { type: 'integer', minimum: 1, maximum: maxVolume },
    }) },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role)) throw denied();
      const stationId = req.params.id;
      await requireStation(db, actor, stationId, true);
      if (await dayFor(db, stationId, lusakaDate(new Date()))) {
        throw new Problem(409, 'DAY_ALREADY_OPEN', 'Add the tank before the next station day opens.');
      }
      if ((await tanksAt(db, stationId)).length >= maxTanks) {
        throw new Problem(409, 'TANK_LIMIT_REACHED', `The station limit is ${maxTanks} tanks.`);
      }
      const { code, product, capacityMl } = req.body;
      const { rows: [tank] } = await db.query<DbTank>(`INSERT INTO moil.tanks (id, station_id, code, product, capacity_ml)
        VALUES ($1,$2,$3,$4,$5) RETURNING ${tankCols}`, [randomUUID(), stationId, code, product, capacityMl]);
      await audit(db, context(req, actor), 'tank.created', tank.id, { stationId, code, product, capacityMl });
      return tankJson(tank);
    });
    return reply.code(201).send({ data });
  });

  api.get<{ Querystring: { stationId: string } }>('/station/day/today', { schema: { querystring: stationInput } },
    async (req) => asUser(site, req, async (db, actor) => {
      const { stationId } = req.query;
      await requireStation(db, actor, stationId);
      const businessDate = lusakaDate(new Date());
      const day = await dayFor(db, stationId, businessDate);
      const tanks = await tanksAt(db, stationId);
      const readings = day ? await readingsFor(db, day.id) : [];
      const opened = new Set(readings.map((r) => r.tankId));
      const requiresOpening = !day || !tanks.length || tanks.some((t) => !opened.has(t.id));
      return { data: { stationId, businessDate, requiresOpening, day, tanks, readings } };
    }));

  api.post<{ Body: { stationId: string; businessDate: string; readings: Reading[] } }>('/station/day/open', {
    schema: { body: objectSchema({
      stationId: uuid,
      businessDate: { type: 'string', format: 'date' },
      readings: { type: 'array', minItems: 1, maxItems: maxTanks, items: objectSchema({
        tankId: uuid, observedMl: { type: 'integer', minimum: 0, maximum: maxVolume },
      }) },
    }) },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      const { stationId, businessDate, readings } = req.body;
      await requireStation(db, actor, stationId, true);
      const byTank = new Map(readings.map((r) => [r.tankId, r.observedMl]));
      if (byTank.size !== readings.length) {
        throw new Problem(422, 'DUPLICATE_TANK_READING', 'Enter exactly one reading per tank.');
      }
      const existing = await dayFor(db, stationId, businessDate);
      if (existing) {
        const original = await readingsFor(db, existing.id);
        if (original.length === byTank.size && original.every((r) => byTank.get(r.tankId) === r.observedMl)) {
          return { status: 200, data: { ...existing, readings: original } };
        }
        throw new Problem(409, 'DAY_ALREADY_OPEN', 'Opening readings have already been recorded.');
      }
      if (businessDate !== lusakaDate(new Date())) {
        throw new Problem(409, 'STATION_DATE_CHANGED', 'Reload the station day and take the opening readings for today.');
      }
      const tanks = await tanksAt(db, stationId);
      if (tanks.length !== byTank.size || tanks.some((t) => !byTank.has(t.id))) {
        throw new Problem(422, 'TANK_READING_MISSING', 'Record one opening reading for every tank at this station.');
      }
      if (tanks.some((t) => byTank.get(t.id)! > t.capacityMl)) {
        throw new Problem(422, 'TANK_CAPACITY_EXCEEDED', 'An opening reading exceeds tank capacity.');
      }
      const { rows: [day] } = await db.query<Day>(`INSERT INTO moil.station_days (id,station_id,business_date,opened_by)
        VALUES ($1,$2,$3,$4) RETURNING ${dayCols}`, [randomUUID(), stationId, businessDate, actor.id]);
      await db.query(`INSERT INTO moil.opening_readings (station_id,station_day_id,tank_id,observed_ml)
        SELECT $1,$2,items.tank_id,items.observed_ml FROM unnest($3::uuid[],$4::bigint[]) AS items(tank_id,observed_ml)`,
        [stationId, day.id, [...byTank.keys()], [...byTank.values()]]);
      await audit(db, context(req, actor), 'station.day_opened', day.id, { stationId, businessDate, readings });
      return { status: 201, data: { ...day, readings: await readingsFor(db, day.id) } };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Querystring: { stationId: string; before?: string } }>('/station/day/history', {
    schema: { querystring: objectSchema({ stationId: uuid, before: { type: 'string', format: 'date' } }, ['stationId']) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    const { stationId, before } = req.query;
    await requireStation(db, actor, stationId);
    const { rows } = await db.query<Day>(`SELECT ${dayCols} FROM moil.station_days WHERE station_id = $1
      AND ($2::date IS NULL OR business_date < $2) ORDER BY business_date DESC LIMIT 31`, [stationId, before ?? null]);
    const days = rows.slice(0, 30);
    const { rows: allReadings } = await db.query<DbReading & { dayId: string }>(`SELECT
      station_day_id AS "dayId", tank_id AS "tankId", observed_ml AS "observedMl"
      FROM moil.opening_readings WHERE station_day_id = ANY($1::uuid[]) ORDER BY tank_id`, [days.map((d) => d.id)]);
    const byDay = new Map<string, Reading[]>();
    for (const { dayId, ...reading } of allReadings) {
      if (!byDay.has(dayId)) byDay.set(dayId, []);
      byDay.get(dayId)!.push(readingJson(reading));
    }
    return {
      data: days.map((day) => ({ ...day, readings: byDay.get(day.id) ?? [] })),
      page: { nextCursor: rows.length > 30 ? days[29].businessDate : null },
    };
  }));
}
