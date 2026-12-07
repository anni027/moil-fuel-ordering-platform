import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { context, denied, objectSchema, Problem } from './http.js';
import { toCsv } from './report-csv.js';

type Site = { db: Pool; authKey: Buffer };
type Page = { before?: string };
type Report = 'overview' | 'demographics' | 'ageing' | 'station-performance';
const reports: Report[] = ['overview', 'demographics', 'ageing', 'station-performance'];
const pageSchema = objectSchema({
  before: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
}, []);
const daysSchema = objectSchema({ days: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' } }, []);

function requireOperator(actor: Actor) {
  if (!isOperator(actor.role)) throw denied();
}

function cursor(query: Page) {
  if (query.before && BigInt(query.before) > 9_223_372_036_854_775_807n) {
    throw new Problem(422, 'CURSOR_INVALID', 'Use the cursor returned by the previous page.');
  }
  return query.before ?? null;
}

function page<T extends { id: string }>(rows: T[]) {
  return { data: rows.slice(0, 100), page: { nextCursor: rows.length > 100 ? rows[99].id : null } };
}

function daysParam(value: string | undefined, fallback = 30) {
  const days = Number(value ?? fallback);
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Problem(422, 'VALIDATION_FAILED', 'Choose a reporting range between 1 and 365 days.');
  }
  return days;
}

async function overviewData(db: PoolClient, days: number) {
  const { rows: [sales] } = await db.query(`WITH recent AS (
      SELECT f.station_id, count(*) AS count, sum(f.actual_ml) AS volume, sum(f.gross_cents) AS gross
      FROM moil.fuel_collections f WHERE f.posted_at >= statement_timestamp() - $1::int * interval '1 day'
      GROUP BY f.station_id
    ), top_stations AS (
      SELECT r.station_id AS "stationId", s.code AS "stationCode", s.name AS "stationName",
        r.count::text AS "collectionCount", r.volume::text AS "volumeMl", r.gross::text AS "grossCents",
        r.volume AS rank
      FROM recent r JOIN moil.stations s ON s.id = r.station_id
      ORDER BY r.volume DESC, r.station_id LIMIT 20
    )
    SELECT coalesce((SELECT sum(volume) FROM recent),0)::text AS "volumeMl",
      coalesce((SELECT sum(gross) FROM recent),0)::text AS "grossCents",
      coalesce((SELECT sum(count) FROM recent),0)::text AS "collectionCount",
      coalesce((SELECT jsonb_agg(to_jsonb(l) - 'rank' ORDER BY l.rank DESC, l."stationId") FROM top_stations l),
        '[]'::jsonb) AS stations`, [days]);
  const { rows: organisations } = await db.query(`WITH billed AS (
      SELECT org_id, sum(gross_cents) AS money FROM moil.fuel_collections GROUP BY org_id
    ), paid AS (
      SELECT org_id, sum(amount_cents) AS money
      FROM moil.booking_payment_offsets GROUP BY org_id
    ), manual AS (
      SELECT org_id, sum(amount_cents) AS money FROM moil.manual_credit_payments GROUP BY org_id
    ), reserved AS (
      SELECT t.org_id, sum(t.gross_cents) AS money, sum(t.volume_ml) AS volume FROM moil.booking_tickets t
      WHERE t.expires_at > statement_timestamp()
        AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c WHERE c.ticket_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM moil.fuel_collections f WHERE f.ticket_id = t.id)
      GROUP BY t.org_id
    ), latest AS (
      SELECT DISTINCT ON (a.org_id) a.org_id, r.money_cents, r.volume_ml
      FROM moil.credit_limit_approvals a JOIN moil.credit_limit_requests r ON r.id = a.request_id
      ORDER BY a.org_id, a.sequence DESC
    )
    SELECT o.id, o.legal_name AS "legalName", o.sector, o.province,
      moil.organisation_is_on_hold(o.id) AS held,
      greatest(0,coalesce(b.money,0) - coalesce(p.money,0) - coalesce(m.money,0))::text AS "outstandingCents",
      coalesce(m.money,0)::text AS "recordedPaymentCents",
      coalesce(r.money,0)::text AS "reservedCents",
      greatest(0,coalesce(l.money_cents,0) - coalesce(b.money,0) + coalesce(p.money,0) + coalesce(m.money,0) -
        coalesce(r.money,0))::text AS "availableCents",
      greatest(0,coalesce(l.volume_ml,0) -
        coalesce(r.volume,0))::text AS "availableMl"
    FROM moil.organisations o
    LEFT JOIN billed b ON b.org_id = o.id LEFT JOIN paid p ON p.org_id = o.id
    LEFT JOIN manual m ON m.org_id = o.id
    LEFT JOIN reserved r ON r.org_id = o.id LEFT JOIN latest l ON l.org_id = o.id
    ORDER BY greatest(0,coalesce(b.money,0) - coalesce(p.money,0) - coalesce(m.money,0)) DESC, o.id LIMIT 50`);
  return { currency: 'USD', days, sales, organisations };
}

// Calendar-day buckets in station time (Africa/Lusaka) so the dashboard chart,
// its axis labels and its period totals all describe the same days.
async function seriesData(db: PoolClient, days: number) {
  const { rows } = await db.query(`WITH bounds AS (
      SELECT (date_trunc('day', statement_timestamp() AT TIME ZONE 'Africa/Lusaka')
        - ($1::int - 1) * interval '1 day')::date AS first_day,
        (date_trunc('day', statement_timestamp() AT TIME ZONE 'Africa/Lusaka'))::date AS last_day
    ), calendar AS (
      SELECT generate_series(b.first_day::timestamp, b.last_day::timestamp, interval '1 day')::date AS day
      FROM bounds b
    ), daily AS (
      SELECT (f.posted_at AT TIME ZONE 'Africa/Lusaka')::date AS day, count(*)::int AS collections,
        coalesce(sum(f.actual_ml), 0)::text AS "volumeMl",
        coalesce(sum(f.gross_cents), 0)::text AS "grossCents"
      FROM moil.fuel_collections f CROSS JOIN bounds b
      WHERE f.posted_at >= b.first_day::timestamp AT TIME ZONE 'Africa/Lusaka'
        AND f.posted_at < (b.last_day + 1)::timestamp AT TIME ZONE 'Africa/Lusaka'
      GROUP BY 1
    )
    SELECT to_char(c.day, 'YYYY-MM-DD') AS day, coalesce(d.collections, 0)::int AS collections,
      coalesce(d."volumeMl", '0') AS "volumeMl", coalesce(d."grossCents", '0') AS "grossCents"
    FROM calendar c LEFT JOIN daily d USING (day)
    ORDER BY c.day`, [days]);
  return rows;
}

async function demographicsData(db: PoolClient) {
  const groupBy = async (dimension: 'sector' | 'province') => (await db.query(`WITH billed AS (
      SELECT org_id, sum(gross_cents) AS money, sum(actual_ml) AS volume FROM moil.fuel_collections GROUP BY org_id
    ), paid AS (
      SELECT org_id, sum(amount_cents) AS money FROM moil.booking_payment_offsets GROUP BY org_id
    ), manual AS (
      SELECT org_id, sum(amount_cents) AS money FROM moil.manual_credit_payments GROUP BY org_id
    ), per_org AS (
      SELECT o.${dimension}, coalesce(b.volume,0) AS volume, coalesce(b.money,0) AS money,
        greatest(0,coalesce(b.money,0) - coalesce(p.money,0) - coalesce(m.money,0)) AS outstanding
      FROM moil.organisations o
      LEFT JOIN billed b ON b.org_id = o.id LEFT JOIN paid p ON p.org_id = o.id
      LEFT JOIN manual m ON m.org_id = o.id
    )
    SELECT ${dimension}, count(*)::int AS organisations, sum(volume)::text AS "volumeMl",
      sum(money)::text AS "grossCents", sum(outstanding)::text AS "outstandingCents"
    FROM per_org GROUP BY ${dimension} ORDER BY sum(money) DESC, ${dimension}`)).rows;
  const bySector = await groupBy('sector');
  const byProvince = await groupBy('province');
  return { bySector, byProvince };
}

async function ageingData(db: PoolClient) {
  const { rows: buckets } = await db.query(`WITH balances AS (
      SELECT f.org_id, f.posted_at, f.gross_cents,
        f.gross_cents - coalesce((SELECT sum(o.amount_cents) FROM moil.booking_payment_offsets o
          WHERE o.collection_id = f.id),0) AS outstanding,
        f.actual_ml * (f.gross_cents - coalesce((SELECT sum(o.amount_cents) FROM moil.booking_payment_offsets o
          WHERE o.collection_id = f.id),0)) / f.gross_cents AS outstanding_ml
      FROM moil.fuel_collections f
    ), aged AS (
      SELECT org_id, posted_at, outstanding, outstanding_ml,
        floor(extract(epoch FROM statement_timestamp() - posted_at) / 86400)::int AS days
      FROM balances WHERE outstanding > 0
    )
    SELECT CASE WHEN days <= 30 THEN '0-30' WHEN days <= 60 THEN '31-60'
        WHEN days <= 90 THEN '61-90' ELSE '90+' END AS bucket,
      count(DISTINCT org_id)::int AS organisations, sum(outstanding)::text AS "outstandingCents",
      sum(round(outstanding_ml))::text AS "volumeMl"
    FROM aged GROUP BY 1 ORDER BY 1`);
  const { rows: oldest } = await db.query(`WITH balances AS (
      SELECT f.org_id, f.posted_at,
        f.gross_cents - coalesce((SELECT sum(o.amount_cents) FROM moil.booking_payment_offsets o
          WHERE o.collection_id = f.id),0) AS outstanding,
        f.actual_ml * (f.gross_cents - coalesce((SELECT sum(o.amount_cents) FROM moil.booking_payment_offsets o
          WHERE o.collection_id = f.id),0)) / f.gross_cents AS outstanding_ml
      FROM moil.fuel_collections f
    )
    SELECT o.id, o.legal_name AS "legalName", sum(b.outstanding)::text AS "outstandingCents",
      sum(round(b.outstanding_ml))::text AS "volumeMl", min(b.posted_at) AS "oldestAt"
    FROM balances b JOIN moil.organisations o ON o.id = b.org_id
    WHERE b.outstanding > 0
    GROUP BY o.id, o.legal_name ORDER BY sum(b.outstanding) DESC, o.id LIMIT 10`);
  const { rows: [{ asOf }] } = await db.query<{ asOf: Date }>('SELECT statement_timestamp() AS "asOf"');
  return { asOf, buckets, oldest };
}

async function stationPerformanceData(db: PoolClient, days: number) {
  const { rows } = await db.query(`SELECT s.id AS "stationId", s.code, s.name,
      count(f.id)::int AS collections, coalesce(sum(f.actual_ml),0)::text AS "volumeMl",
      coalesce(sum(f.gross_cents),0)::text AS "grossCents",
      (SELECT count(*) FROM moil.station_day_closures c WHERE c.station_id = s.id
        AND c.outcome = 'variance' AND c.closed_at >= statement_timestamp() - $1::int * interval '1 day')::int
        AS "varianceDays",
      max(f.posted_at) AS "lastCollectionAt"
    FROM moil.stations s
    LEFT JOIN moil.fuel_collections f ON f.station_id = s.id
      AND f.posted_at >= statement_timestamp() - $1::int * interval '1 day'
    GROUP BY s.id, s.code, s.name
    ORDER BY coalesce(sum(f.actual_ml),0) DESC, s.id`, [days]);
  return rows;
}

function exportCsv(report: Report, data: unknown) {
  switch (report) {
    case 'overview': {
      const rows = (data as { sales: { stations: Record<string, string>[] } }).sales.stations;
      return toCsv(['stationCode', 'stationName', 'collectionCount', 'volumeMl', 'grossCents'],
        rows.map((row) => [row.stationCode, row.stationName, row.collectionCount, row.volumeMl, row.grossCents]));
    }
    case 'demographics': {
      const value = data as Awaited<ReturnType<typeof demographicsData>>;
      const rows: unknown[][] = [];
      for (const row of value.bySector as Record<string, unknown>[]) {
        rows.push(['sector', row.sector, row.organisations, row.volumeMl, row.grossCents, row.outstandingCents]);
      }
      for (const row of value.byProvince as Record<string, unknown>[]) {
        rows.push(['province', row.province, row.organisations, row.volumeMl, row.grossCents, row.outstandingCents]);
      }
      return toCsv(['dimension', 'name', 'organisations', 'volumeMl', 'grossCents', 'outstandingCents'], rows);
    }
    case 'ageing': {
      const value = data as Awaited<ReturnType<typeof ageingData>>;
      return toCsv(['bucket', 'organisations', 'outstandingCents', 'volumeMl'],
        (value.buckets as Record<string, unknown>[]).map((row) => [row.bucket, row.organisations,
          row.outstandingCents, row.volumeMl]));
    }
    default: {
      const rows = data as Awaited<ReturnType<typeof stationPerformanceData>>;
      return toCsv(['code', 'name', 'collections', 'volumeMl', 'grossCents', 'varianceDays', 'lastCollectionAt'],
        rows.map((row) => [row.code, row.name, row.collections, row.volumeMl, row.grossCents,
          row.varianceDays, row.lastCollectionAt]));
    }
  }
}

export function registerOperatorReports(api: FastifyInstance, site: Site) {
  api.get<{ Querystring: { days?: string } }>('/admin/overview', { schema: { querystring: daysSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      return { data: await overviewData(db, daysParam(req.query.days)) };
    }));

  api.get<{ Querystring: { days?: string } }>('/admin/overview/series', { schema: { querystring: daysSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      return { data: await seriesData(db, daysParam(req.query.days)) };
    }));

  api.get<{ Querystring: Page }>('/admin/audit', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { rows } = await db.query<{ id: string }>(`SELECT id::text, action, actor_id AS "actorId",
        actor_role AS "actorRole", entity_id AS "entityId", request_id AS "requestId", occurred_at AS "occurredAt"
        FROM moil.operator_audit_page($1) ORDER BY id::bigint DESC`, [cursor(req.query)]);
      return page(rows);
    }));

  api.get<{ Querystring: Page }>('/admin/notification-intents', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { rows } = await db.query<{ id: string }>(`SELECT n.id::text, n.event, n.entity_id AS "entityId",
        n.org_id AS "orgId", n.station_id AS "stationId", n.audience, n.channel, n.created_at AS "createdAt",
        'awaiting_configuration' AS status FROM moil.notification_intents n
        WHERE ($1::bigint IS NULL OR n.id < $1) ORDER BY n.id DESC LIMIT 101`, [cursor(req.query)]);
      return page(rows);
    }));

  api.get('/admin/reports/demographics', async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    return { data: await demographicsData(db) };
  }));

  api.get('/admin/reports/ageing', async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    return { data: await ageingData(db) };
  }));

  api.get<{ Querystring: { days?: string } }>('/admin/reports/station-performance', {
    schema: { querystring: daysSchema },
  }, async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    return { data: await stationPerformanceData(db, daysParam(req.query.days)) };
  }));

  api.get<{ Params: { report: string }; Querystring: { days?: string } }>('/admin/exports/:report', {
    schema: {
      params: objectSchema({ report: { type: 'string', pattern: '^[a-z-]{6,30}\\.csv$' } }),
      querystring: daysSchema,
    },
  }, async (req, reply) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    const name = req.params.report.replace(/\.csv$/, '') as Report;
    if (!reports.includes(name)) throw new Problem(404, 'REPORT_NOT_FOUND', 'That report does not exist.');
    const days = daysParam(req.query.days);
    const data = name === 'overview' ? await overviewData(db, days)
      : name === 'demographics' ? await demographicsData(db)
      : name === 'ageing' ? await ageingData(db)
      : await stationPerformanceData(db, days);
    const csv = exportCsv(name, data);
    await audit(db, context(req, actor), 'report.exported', null, { report: name, days });
    const date = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lusaka' });
    return reply.type('text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="moil-${name}-${date}.csv"`)
      .send(csv);
  }));
}
