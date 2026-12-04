import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { isOperator, type Actor } from './access.js';
import { asUser } from './auth.js';
import { products, type Product, type VatMode } from './booking-money.js';
import { denied, missing, objectSchema, Problem, uuid } from './http.js';

type Site = { db: Pool; authKey: Buffer };

export const rateBandBasisPoints = 1000;

export function rateBand(referenceCents: number) {
  const minCents = Math.max(1, Math.ceil((referenceCents * 9_000) / 10_000));
  const maxCents = Math.floor((referenceCents * 11_000) / 10_000);
  return { minCents, maxCents };
}

export function withinRateBand(priceCents: number, referenceCents: number) {
  const band = rateBand(referenceCents);
  return priceCents >= band.minCents && priceCents <= band.maxCents;
}

// Station managers may move the pump price only inside the approved band, and
// may never restate the VAT terms that the approved rate was published under.
export function assertStationManagerRate(input: {
  unitPriceCents: number; vatBp: number; vatMode: VatMode;
  reference: { unitPriceCents: number; vatBp: number; vatMode: string };
}) {
  if (input.vatBp !== input.reference.vatBp || input.vatMode !== input.reference.vatMode) {
    throw new Problem(422, 'RATE_TERMS_IMMUTABLE',
      'A Station Manager can only change the pump price within the approved band.');
  }
  if (!withinRateBand(input.unitPriceCents, input.reference.unitPriceCents)) {
    const band = rateBand(input.reference.unitPriceCents);
    throw new Problem(409, 'RATE_OUTSIDE_BAND', 'The new price is outside the approved band.',
      undefined, band);
  }
}

export async function requireAssignedStation(db: PoolClient, actor: Actor, stationId: string) {
  if (actor.role !== 'station_manager') return;
  const { rowCount } = await db.query(
    'SELECT 1 FROM moil.station_assignments WHERE user_id = $1 AND station_id = $2', [actor.id, stationId]);
  if (!rowCount) throw denied();
}

export function registerRatePolicy(api: FastifyInstance, site: Site) {
  api.get<{ Querystring: { stationId: string; product: Product } }>('/rates/policy', {
    schema: {
      querystring: objectSchema({
        stationId: uuid,
        product: { type: 'string', enum: products },
      }),
    },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (!actor.orgId && !isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
    const { stationId, product } = req.query;
    const { rows: [rate] } = await db.query<{
      unitPriceCents: string; vatBp: number; vatMode: VatMode;
    }>(`SELECT r.unit_price_cents AS "unitPriceCents", r.vat_bp AS "vatBp", r.vat_mode AS "vatMode"
      FROM moil.booking_rates r JOIN moil.users u ON u.id = r.published_by
      WHERE r.station_id = $1 AND r.product = $2 AND u.role IN ('super_admin','admin')
      ORDER BY r.revision DESC LIMIT 1`, [stationId, product]);
    if (!rate) throw new Problem(404, 'RATE_UNAVAILABLE', 'No rate is published for this station and fuel.');
    const referenceUnitPriceCents = Number(rate.unitPriceCents);
    const band = rateBand(referenceUnitPriceCents);
    return {
      data: {
        stationId, product, referenceUnitPriceCents,
        minUnitPriceCents: band.minCents, maxUnitPriceCents: band.maxCents,
        vatBp: rate.vatBp, vatMode: rate.vatMode,
      },
    };
  }));
}

// Shared by the publish route so a manager cannot publish to a station they do
// not run, nor invent a rate when no approved rate exists.
export async function rateReference(db: PoolClient, stationId: string, product: Product) {
  const { rows: [rate] } = await db.query<{
    unitPriceCents: string; vatBp: number; vatMode: VatMode;
  }>(`SELECT r.unit_price_cents AS "unitPriceCents", r.vat_bp AS "vatBp", r.vat_mode AS "vatMode"
    FROM moil.booking_rates r JOIN moil.users u ON u.id = r.published_by
    WHERE r.station_id = $1 AND r.product = $2 AND u.role IN ('super_admin','admin')
    ORDER BY r.revision DESC LIMIT 1`, [stationId, product]);
  if (!rate) throw new Problem(404, 'RATE_UNAVAILABLE', 'No approved rate exists for this station and fuel.');
  return { unitPriceCents: Number(rate.unitPriceCents), vatBp: rate.vatBp, vatMode: rate.vatMode };
}
