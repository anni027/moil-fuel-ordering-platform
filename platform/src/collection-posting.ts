import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator } from './access.js';
import { asUser } from './auth.js';
import { idempotencyKey } from './bookings.js';
import { priceBooking, type Product, type VatMode } from './booking-money.js';
import { collectionDocument, collectionMedia, type CollectionDocumentDetails } from './collection-documents.js';
import { collectionBodyLimit, evidenceFields, openCollectionEvidence, readEvidence, sealCollectionEvidence, sha256,
  type EvidenceInput } from './collection-evidence.js';
import { context, denied, missing, objectSchema, Problem, uuid } from './http.js';
import { requireUnheldOrganisation } from './organisation-holds.js';
import { currentCollectionAfterLock, requireCollectable, scopedCollectionTicket } from './station-collections.js';

type Site = { db: Pool; authKey: Buffer };
type Id = { id: string };
type Input = EvidenceInput & { stationId: string; ticketId: string; tankId: string };
type PostingFacts = {
  orgId: string; stationCode: string; stationName: string; product: Product; generation: number | null;
  ticketNo: string; bookedMl: string; bookedCents: string; rateId: string; unitPriceCents: string; vatBp: number;
  vatMode: VatMode; tankCode: string | null; bookStockMl: string | null;
};
type StoredCollection = CollectionDocumentDetails & {
  id: string; ticketId: string; orgId: string; stationId: string; stationDayId: string; tankId: string;
  bookedMl: string; netCents: string; taxCents: string;
  invoice: object; requestHash: string;
};

const idSchema = objectSchema({ id: uuid });
const bodySchema = objectSchema({ stationId: uuid, ticketId: uuid, tankId: uuid, ...evidenceFields },
  ['stationId', 'ticketId', 'tankId', 'photoBase64', 'driverPhotoBase64', 'signature', 'declaration']);
const collectionColumns = `id, ticket_id AS "ticketId", org_id AS "orgId", station_id AS "stationId",
  station_day_id AS "stationDayId", tank_id AS "tankId", booked_ml AS "bookedMl", actual_ml AS "actualMl",
  gross_cents AS "grossCents", net_cents AS "netCents", tax_cents AS "taxCents", posted_at AS "postedAt",
  certificate_no AS "certificateNo", invoice_no AS "invoiceNo", certificate_sha256 AS "certificateSha256",
  invoice_sha256 AS "invoiceSha256", photo_sha256 AS "photoSha256", signature_sha256 AS "signatureSha256",
  driver_photo_sha256 AS "driverPhotoSha256",
  certificate_snapshot AS certificate, invoice_snapshot AS invoice, request_hash AS "requestHash"`;

function collectionView({ requestHash: _requestHash, bookedMl, actualMl, grossCents, netCents, taxCents,
    ...row }: StoredCollection) {
  return { ...row, status: 'collected', currency: 'USD', bookedMl: Number(bookedMl), actualMl: Number(actualMl),
    grossCents: Number(grossCents), netCents: Number(netCents), taxCents: Number(taxCents) };
}

async function existingPost(db: PoolClient, actorId: string, key: string, requestHash: string) {
  const { rows: [row] } = await db.query<StoredCollection>(`SELECT ${collectionColumns} FROM moil.fuel_collections
    WHERE posted_by = $1 AND request_key = $2`, [actorId, key]);
  if (!row) return null;
  if (row.requestHash !== requestHash) throw conflict();
  return collectionView(row);
}

const conflict = () => new Problem(409, 'IDEMPOTENCY_CONFLICT', 'This key was already used for a different collection.');
const ticketMissing = () => new Problem(404, 'TICKET_NOT_FOUND', 'The ticket was not found at this station.');

async function postingFacts(db: PoolClient, ticketId: string, dayId: string, tankId: string, now: Date) {
  // Both advisory locks are held. RLS scopes ticket/station access; the
  // accepted immutable ticket remains its reservation until expiry/cancel,
  // even if a later limit change has reduced the org's available headroom.
  const { rows: [facts] } = await db.query<PostingFacts>(`SELECT
      t.org_id AS "orgId", r.station_code AS "stationCode", r.station_name AS "stationName", t.product,
      'TKT-' || r.station_code || '-' || to_char(t.local_date, 'YYYY') || '-' ||
        lpad(t.number::text, greatest(6,length(t.number::text)), '0') AS "ticketNo",
      t.volume_ml AS "bookedMl", t.gross_cents AS "bookedCents", t.rate_id AS "rateId",
      r.unit_price_cents AS "unitPriceCents", r.vat_bp AS "vatBp", r.vat_mode AS "vatMode",
      (SELECT v.generation FROM moil.collection_latest_code(t.id,NULL,NULL) l
        JOIN moil.booking_otp_verifications v ON v.ticket_id = t.id AND v.generation = l.generation
        WHERE v.station_day_id = $2 AND v.verified_by = moil.actor_id()
          AND v.verified_at BETWEEN $4::timestamptz - interval '30 minutes' AND $4) AS generation,
      stock.code AS "tankCode", stock.book_ml AS "bookStockMl"
    FROM moil.booking_tickets t JOIN moil.booking_rates r ON r.id = t.rate_id
    LEFT JOIN LATERAL (
      SELECT k.code, o.observed_ml + coalesce((SELECT sum(s.volume_ml) FROM moil.station_stock_receipts s
        WHERE s.station_day_id = $2 AND s.tank_id = k.id),0)
        - coalesce((SELECT sum(f.actual_ml) FROM moil.fuel_collections f
          WHERE f.station_day_id = $2 AND f.tank_id = k.id),0) AS book_ml
      FROM moil.tanks k JOIN moil.opening_readings o ON o.tank_id = k.id
      WHERE o.station_day_id = $2 AND k.id = $3 AND k.station_id = t.station_id AND k.product = t.product
    ) stock ON true WHERE t.id = $1`, [ticketId, dayId, tankId, now]);
  if (!facts) throw ticketMissing();
  return facts;
}

export function registerCollectionPosting(api: FastifyInstance, site: Site & { origin: string }) {
  api.post<{ Body: Input }>('/station/collections', {
    bodyLimit: collectionBodyLimit, schema: { body: bodySchema },
  }, async (req, reply) => {
    const result = await asUser(site, req, async (db, actor) => {
      if (actor.role !== 'station_manager') throw denied();
      const key = idempotencyKey(req);
      const { stationId, ticketId, tankId } = req.body;
      const ticket = await scopedCollectionTicket(db, stationId, ticketId);
      if (!ticket) throw ticketMissing();
      const proof = readEvidence(req.body);
      const requestHash = sha256(JSON.stringify(['collection-post/v2', stationId, ticketId, tankId,
        proof.openingMeterMl, proof.closingMeterMl, proof.varianceReason, proof.photoSha256,
        proof.driverPhotoSha256, proof.signatureSha256, true]));

      const current = await currentCollectionAfterLock(db, ticket, true);
      if (!current) throw ticketMissing();
      const repeated = await existingPost(db, actor.id, key, requestHash);
      if (repeated) return { status: 200, data: repeated };
      const dayId = requireCollectable(current);
      await requireUnheldOrganisation(db, ticket.orgId, 'collection');
      const facts = await postingFacts(db, ticketId, dayId, tankId, current.now);
      if (facts.generation === null) {
        throw new Problem(409, 'OTP_VERIFICATION_REQUIRED', 'Verify the current code yourself within 30 minutes before posting.');
      }
      if (facts.bookStockMl === null) {
        throw new Problem(409, 'COLLECTION_TANK_INVALID', 'Choose an opened tank at this station for the booked fuel.');
      }
      const { openingMeterMl, closingMeterMl, varianceReason, photo, photoSha256, driverPhoto,
        driverPhotoSha256, signatureSha256 } = proof;
      const bookedMl = Number(facts.bookedMl);
      const actualMl = proof.actualMl ?? bookedMl;
      if (actualMl > bookedMl) {
        throw new Problem(422, 'BOOKED_VOLUME_EXCEEDED', 'The dispensed volume exceeds the booking.');
      }
      if (actualMl < bookedMl) {
        throw new Problem(422, 'EXACT_VOLUME_REQUIRED', 'The dispensed volume must match the booked volume.');
      }
      if (BigInt(facts.bookStockMl) < BigInt(actualMl)) {
        throw new Problem(409, 'STOCK_INSUFFICIENT', 'This tank has insufficient book stock for the collection.');
      }
      const unitPriceCents = Number(facts.unitPriceCents);
      const totals = priceBooking(actualMl, unitPriceCents, facts.vatBp, facts.vatMode);
      if (totals.grossCents > Number(facts.bookedCents)) {
        throw new Problem(409, 'BOOKING_CHARGE_EXCEEDED', 'The collection charge exceeds the booked amount.');
      }

      const id = randomUUID();
      const number = id.replaceAll('-', '').toUpperCase();
      const certificateNo = `STG-CERT-${number}`;
      const invoiceNo = `STG-INV-${number}`;
      const snapshot = { version: 1, staging: true, collectionId: id, ticketId, ticketNo: facts.ticketNo, orgId: facts.orgId,
        stationId, stationCode: facts.stationCode, stationName: facts.stationName, businessDate: current.businessDate,
        postedAt: current.now.toISOString(), product: facts.product, bookedMl, actualMl };
      const certificate = JSON.stringify({ ...snapshot, number: certificateNo, tankId, tankCode: facts.tankCode,
        openingMeterMl, closingMeterMl, varianceReason, declaration: true,
        evidence: { photoSha256, photoBytes: photo.bytes.length, photoWidth: photo.width, photoHeight: photo.height,
          driverPhotoSha256, driverPhotoBytes: driverPhoto.bytes.length, driverPhotoWidth: driverPhoto.width,
          driverPhotoHeight: driverPhoto.height, signatureSha256, signatureBy: 'driver' } });
      const invoice = JSON.stringify({ ...snapshot, number: invoiceNo, taxAuthorised: false, currency: 'USD',
        rateId: facts.rateId, unitPriceCents, vatBp: facts.vatBp, vatMode: facts.vatMode, ...totals });
      const sealedEvidence = sealCollectionEvidence(site.authKey, id, proof);
      const { rows: [row] } = await db.query<StoredCollection>(`INSERT INTO moil.fuel_collections
        (id,ticket_id,org_id,station_id,station_day_id,tank_id,generation,posted_by,posted_at,
         opening_meter_ml,closing_meter_ml,booked_ml,actual_ml,gross_cents,net_cents,tax_cents,
         variance_reason,declaration,photo_bytes,photo_width,photo_height,photo_sha256,signature_sha256,
         certificate_no,invoice_no,certificate_snapshot,invoice_snapshot,certificate_sha256,invoice_sha256,
         request_key,request_hash,driver_photo_bytes,driver_photo_width,driver_photo_height,driver_photo_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,true,$18,$19,$20,$21,$22,
          $23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34)
        ON CONFLICT (posted_by, request_key) DO NOTHING RETURNING ${collectionColumns}`,
      [id, ticketId, facts.orgId, stationId, dayId, tankId, facts.generation, actor.id, current.now,
        openingMeterMl, closingMeterMl, bookedMl, actualMl, totals.grossCents, totals.netCents, totals.taxCents,
        varianceReason, photo.bytes.length, photo.width, photo.height, photoSha256, signatureSha256,
        certificateNo, invoiceNo, certificate, invoice, sha256(certificate), sha256(invoice), key, requestHash,
        driverPhoto.bytes.length, driverPhoto.width, driverPhoto.height, driverPhotoSha256]);
      if (!row) {
        // A different station and org can submit the same actor/key without
        // sharing the advisory locks. The unique index is the backstop.
        const concurrent = await existingPost(db, actor.id, key, requestHash);
        if (!concurrent) throw conflict();
        return { status: 200, data: concurrent };
      }
      await db.query('INSERT INTO moil.fuel_collection_evidence (collection_id,sealed_evidence) VALUES ($1,$2)',
        [id, sealedEvidence]);
      await audit(db, context(req, actor), 'station.collection_posted', id, {
        ticketId, orgId: facts.orgId, stationId, dayId, tankId, actualMl, grossCents: totals.grossCents, certificateNo, invoiceNo,
      });
      return { status: 201, data: collectionView(row) };
    });
    return reply.code(result.status).send({ data: result.data });
  });

  api.get<{ Params: Id }>('/station/collections/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (actor.role !== 'station_manager' && !isOperator(actor.role)) throw denied();
      const { rows: [row] } = await db.query<StoredCollection>(`SELECT ${collectionColumns} FROM moil.fuel_collections
        WHERE id = $1`, [req.params.id]);
      if (!row) throw missing();
      return { data: collectionView(row) };
    }));
  api.get<{ Params: Id }>('/tickets/:id/collection', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) &&
          (!actor.orgId || !['org_admin', 'org_booker', 'org_finance', 'org_viewer'].includes(actor.role))) throw denied();
      const { rows: [row] } = await db.query<StoredCollection>(`SELECT ${collectionColumns} FROM moil.fuel_collections
        WHERE ticket_id = $1`, [req.params.id]);
      if (!row) throw missing();
      return { data: collectionView(row) };
    }));

  for (const { prefix, station } of [{ prefix: '/station/collections', station: true }, { prefix: '/tickets', station: false }]) {
    api.get<{ Params: Id & { kind: 'certificate' | 'invoice' } }>(
      `${prefix}/:id/${station ? '' : 'collection/'}documents/:kind`, {
        schema: { params: objectSchema({ id: uuid, kind: { type: 'string', enum: ['certificate', 'invoice'] } }) },
      }, async (req, reply) => {
        const document = await asUser(site, req, async (db, actor) => {
          if (!isOperator(actor.role) &&
              (station ? actor.role !== 'station_manager' : !actor.orgId ||
                !['org_admin', 'org_booker', 'org_finance', 'org_viewer'].includes(actor.role))) throw denied();
          const { rows: [row] } = await db.query<StoredCollection>(`SELECT ${collectionColumns}
            FROM moil.fuel_collections WHERE ${station ? 'id' : 'ticket_id'} = $1`, [req.params.id]);
          if (!row) throw missing();
          const reference = new URL(`/api/v1${prefix}/${req.params.id}${station ? '' : '/collection'}`, site.origin);
          let media;
          if (req.params.kind === 'certificate') {
            const { rows: [sealed] } = await db.query<{ sealed: Buffer | null }>(
              'SELECT moil.collection_evidence_bytes($1) AS sealed', [row.id]);
            if (sealed?.sealed) {
              try {
                media = collectionMedia(openCollectionEvidence(site.authKey, row.id, Buffer.from(sealed.sealed)));
              } catch {
                // A damaged payload must not block the document; its hashes remain on the certificate.
              }
            }
          }
          return collectionDocument(row, req.params.kind, reference.href, media);
        });
        return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="${document.number}.pdf"`).send(document.pdf);
      });
  }

  // The sealed evidence has no public URL. A Super Admin reviews it from the
  // order workspace, and every read is scoped to one collection.
  api.get<{ Params: Id }>('/admin/orders/:id/evidence', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (actor.role !== 'super_admin') throw denied();
      const { rows: [row] } = await db.query<{ id: string; postedAt: Date;
          photoSha256: string; driverPhotoSha256: string | null; signatureSha256: string;
          sealed: Buffer | null }>(`SELECT f.id, f.posted_at AS "postedAt", f.photo_sha256 AS "photoSha256",
            f.driver_photo_sha256 AS "driverPhotoSha256", f.signature_sha256 AS "signatureSha256",
            moil.collection_evidence_bytes(f.id) AS sealed
          FROM moil.fuel_collections f WHERE f.ticket_id = $1`, [req.params.id]);
      if (!row) throw missing();
      if (!row.sealed) throw denied();
      const opened = openCollectionEvidence(site.authKey, row.id, Buffer.from(row.sealed));
      return { data: { collectionId: row.id, postedAt: row.postedAt, photoSha256: row.photoSha256,
        driverPhotoSha256: row.driverPhotoSha256, signatureSha256: row.signatureSha256,
        meterPhotoBase64: opened.meterPhotoBase64, driverPhotoBase64: opened.driverPhotoBase64,
        signature: opened.signature } };
    }));
}
