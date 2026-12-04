ALTER TABLE moil.booking_otp_verifications ADD UNIQUE (ticket_id, generation, station_day_id, verified_by);
GRANT SELECT (station_day_id, verified_by, verified_at) ON moil.booking_otp_verifications TO moil_runtime;

-- A collection row is itself the actual stock debit and invoice charge. The
-- ticket retains the original booked values; posted amounts are never revised.
CREATE TABLE moil.fuel_collections (
  id uuid PRIMARY KEY,
  ticket_id uuid NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  station_id uuid NOT NULL,
  station_day_id uuid NOT NULL,
  tank_id uuid NOT NULL,
  generation integer NOT NULL,
  posted_by uuid NOT NULL,
  posted_at timestamptz NOT NULL,
  opening_meter_ml bigint NOT NULL CHECK (opening_meter_ml BETWEEN 0 AND 9007199254740991),
  closing_meter_ml bigint NOT NULL CHECK (closing_meter_ml BETWEEN 0 AND 9007199254740991),
  booked_ml bigint NOT NULL CHECK (booked_ml BETWEEN 10 AND 100000000),
  actual_ml bigint NOT NULL CHECK (actual_ml > 0 AND actual_ml <= booked_ml),
  gross_ngwee bigint NOT NULL CHECK (gross_ngwee BETWEEN 0 AND 20000000000),
  net_ngwee bigint NOT NULL CHECK (net_ngwee >= 0),
  tax_ngwee bigint NOT NULL CHECK (tax_ngwee >= 0),
  variance_reason text CHECK (length(variance_reason) BETWEEN 1 AND 300),
  declaration boolean NOT NULL CHECK (declaration),
  photo_bytes integer NOT NULL CHECK (photo_bytes BETWEEN 1 AND 524288),
  photo_width integer NOT NULL CHECK (photo_width BETWEEN 1 AND 4096),
  photo_height integer NOT NULL CHECK (photo_height BETWEEN 1 AND 4096),
  photo_sha256 text NOT NULL CHECK (photo_sha256 ~ '^[0-9a-f]{64}$'),
  signature_sha256 text NOT NULL CHECK (signature_sha256 ~ '^[0-9a-f]{64}$'),
  certificate_no text NOT NULL UNIQUE,
  invoice_no text NOT NULL UNIQUE,
  certificate_snapshot json NOT NULL CHECK (json_typeof(certificate_snapshot) = 'object'),
  invoice_snapshot json NOT NULL CHECK (json_typeof(invoice_snapshot) = 'object'),
  certificate_sha256 text NOT NULL,
  invoice_sha256 text NOT NULL,
  request_key text NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{16,100}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  UNIQUE (org_id, id),
  UNIQUE (posted_by, request_key),
  FOREIGN KEY (org_id, ticket_id) REFERENCES moil.booking_tickets(org_id, id),
  FOREIGN KEY (station_id, ticket_id) REFERENCES moil.booking_tickets(station_id, id),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_days(station_id, id),
  FOREIGN KEY (station_day_id, tank_id) REFERENCES moil.opening_readings(station_day_id, tank_id),
  FOREIGN KEY (ticket_id, generation, station_day_id, posted_by)
    REFERENCES moil.booking_otp_verifications(ticket_id, generation, station_day_id, verified_by),
  CHECK (actual_ml = closing_meter_ml - opening_meter_ml),
  CHECK (actual_ml = booked_ml OR variance_reason IS NOT NULL),
  CHECK (gross_ngwee = net_ngwee + tax_ngwee),
  CHECK (photo_width * photo_height <= 8000000),
  CHECK (certificate_no = 'STG-CERT-' || upper(replace(id::text, '-', ''))),
  CHECK (invoice_no = 'STG-INV-' || upper(replace(id::text, '-', ''))),
  CHECK (certificate_sha256 = encode(sha256(convert_to(certificate_snapshot::text, 'UTF8')), 'hex')),
  CHECK (invoice_sha256 = encode(sha256(convert_to(invoice_snapshot::text, 'UTF8')), 'hex'))
);
CREATE INDEX fuel_collections_day_tank ON moil.fuel_collections (station_day_id, tank_id);

-- Versioned AES-GCM proof is separate from select-visible metadata. The runtime
-- has no SELECT/UPDATE/DELETE grant on the payload and there is no public URL.
CREATE TABLE moil.fuel_collection_evidence (
  collection_id uuid PRIMARY KEY,
  sealed_evidence bytea NOT NULL CHECK (octet_length(sealed_evidence) BETWEEN 35 AND 550000),
  FOREIGN KEY (collection_id) REFERENCES moil.fuel_collections(id)
);
-- Prevent a committed metadata row without its proof even if a future writer
-- forgets the second insert. No updates are needed on either table.
ALTER TABLE moil.fuel_collections ADD CONSTRAINT fuel_collection_requires_evidence
  FOREIGN KEY (id) REFERENCES moil.fuel_collection_evidence(collection_id) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE moil.fuel_collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.fuel_collections FORCE ROW LEVEL SECURITY;
CREATE POLICY fuel_collections_read ON moil.fuel_collections FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR
  (moil.actor_role() IN ('org_admin','org_booker','org_finance','org_viewer') AND org_id = moil.actor_org()) OR
  (moil.actor_role() = 'station_manager' AND EXISTS (SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = fuel_collections.station_id AND a.user_id = moil.actor_id())));
CREATE POLICY fuel_collections_insert ON moil.fuel_collections FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() = 'station_manager' AND posted_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = fuel_collections.station_id AND a.user_id = moil.actor_id())
  AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c WHERE c.ticket_id = fuel_collections.ticket_id)
  AND NOT EXISTS (SELECT 1 FROM moil.station_day_closures c WHERE c.station_day_id = fuel_collections.station_day_id)
  AND EXISTS (SELECT 1 FROM moil.collection_latest_code(ticket_id, NULL, NULL) l WHERE l.generation = fuel_collections.generation)
  AND EXISTS (SELECT 1 FROM moil.booking_otp_verifications v
    WHERE v.ticket_id = fuel_collections.ticket_id AND v.generation = fuel_collections.generation
    AND v.verified_at BETWEEN posted_at - interval '30 minutes' AND posted_at)
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t
    JOIN moil.tanks k ON k.id = fuel_collections.tank_id AND k.station_id = t.station_id AND k.product = t.product
    JOIN moil.station_days d ON d.id = fuel_collections.station_day_id AND d.station_id = t.station_id
    WHERE t.id = fuel_collections.ticket_id AND t.volume_ml = booked_ml AND fuel_collections.gross_ngwee <= t.gross_ngwee
      AND d.business_date = (posted_at AT TIME ZONE 'Africa/Lusaka')::date
      AND posted_at >= t.window_start - interval '30 minutes'
      AND posted_at < least(t.expires_at, t.window_end + interval '2 hours')));

ALTER TABLE moil.fuel_collection_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.fuel_collection_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY fuel_collection_evidence_insert ON moil.fuel_collection_evidence FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() = 'station_manager' AND EXISTS (
  SELECT 1 FROM moil.fuel_collections f WHERE f.id = collection_id AND f.posted_by = moil.actor_id()));

GRANT SELECT, INSERT ON moil.fuel_collections TO moil_runtime;
GRANT INSERT ON moil.fuel_collection_evidence TO moil_runtime;
