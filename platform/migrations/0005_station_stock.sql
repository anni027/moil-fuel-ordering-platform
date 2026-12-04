CREATE TABLE moil.station_stock_receipts (
  id uuid PRIMARY KEY,
  station_id uuid NOT NULL,
  station_day_id uuid NOT NULL,
  tank_id uuid NOT NULL,
  volume_ml bigint NOT NULL CHECK (volume_ml BETWEEN 1 AND 10000000000),
  reference text NOT NULL CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
  key_hash text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  received_by uuid NOT NULL REFERENCES moil.users(id),
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (station_id, key_hash),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_days(station_id, id),
  FOREIGN KEY (station_id, tank_id) REFERENCES moil.tanks(station_id, id),
  FOREIGN KEY (station_day_id, tank_id) REFERENCES moil.opening_readings(station_day_id, tank_id)
);
CREATE INDEX station_stock_receipts_day_tank ON moil.station_stock_receipts (station_day_id, tank_id);

CREATE TABLE moil.station_day_closures (
  station_day_id uuid PRIMARY KEY,
  station_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('balanced', 'variance')),
  note text CHECK (char_length(btrim(note)) BETWEEN 1 AND 1000),
  closed_by uuid NOT NULL REFERENCES moil.users(id),
  closed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (outcome <> 'variance' OR note IS NOT NULL),
  UNIQUE (station_id, station_day_id),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_days(station_id, id)
);

-- Persist the source totals with the physical reading, so the closed report
-- never depends on a later query over operational tables.
CREATE TABLE moil.station_closing_readings (
  station_day_id uuid NOT NULL,
  station_id uuid NOT NULL,
  tank_id uuid NOT NULL,
  opening_ml bigint NOT NULL CHECK (opening_ml BETWEEN 0 AND 10000000000),
  receipts_ml bigint NOT NULL CHECK (receipts_ml BETWEEN 0 AND 9007199254740991),
  dispensed_ml bigint NOT NULL CHECK (dispensed_ml BETWEEN 0 AND 9007199254740991),
  gross_ngwee bigint NOT NULL CHECK (gross_ngwee BETWEEN 0 AND 9007199254740991),
  observed_ml bigint NOT NULL CHECK (observed_ml BETWEEN 0 AND 10000000000),
  PRIMARY KEY (station_day_id, tank_id),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_day_closures(station_id, station_day_id),
  FOREIGN KEY (station_id, tank_id) REFERENCES moil.tanks(station_id, id),
  FOREIGN KEY (station_day_id, tank_id) REFERENCES moil.opening_readings(station_day_id, tank_id)
);

CREATE TABLE moil.station_reconciliation_resolutions (
  station_day_id uuid PRIMARY KEY,
  station_id uuid NOT NULL,
  note text NOT NULL CHECK (char_length(btrim(note)) BETWEEN 1 AND 1000),
  resolved_by uuid NOT NULL REFERENCES moil.users(id),
  resolved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_day_closures(station_id, station_day_id)
);

ALTER TABLE moil.station_stock_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.station_stock_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY station_stock_receipts_read ON moil.station_stock_receipts FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_stock_receipts.station_id));
CREATE POLICY station_stock_receipts_create ON moil.station_stock_receipts FOR INSERT TO moil_runtime
WITH CHECK (received_by = moil.actor_id()
  AND EXISTS (
    SELECT 1 FROM moil.station_days d
    WHERE d.id = station_stock_receipts.station_day_id AND d.station_id = station_stock_receipts.station_id
      AND d.business_date = (statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date
  )
  AND NOT EXISTS (
    SELECT 1 FROM moil.station_day_closures c WHERE c.station_day_id = station_stock_receipts.station_day_id
  ));

ALTER TABLE moil.station_day_closures ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.station_day_closures FORCE ROW LEVEL SECURITY;
CREATE POLICY station_day_closures_read ON moil.station_day_closures FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_day_closures.station_id));
CREATE POLICY station_day_closures_create ON moil.station_day_closures FOR INSERT TO moil_runtime
WITH CHECK (closed_by = moil.actor_id() AND EXISTS (
  SELECT 1 FROM moil.station_days d
  WHERE d.id = station_day_closures.station_day_id AND d.station_id = station_day_closures.station_id
    AND d.business_date = (statement_timestamp() AT TIME ZONE 'Africa/Lusaka')::date
));

ALTER TABLE moil.station_closing_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.station_closing_readings FORCE ROW LEVEL SECURITY;
CREATE POLICY station_closing_readings_read ON moil.station_closing_readings FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_closing_readings.station_id));
CREATE POLICY station_closing_readings_create ON moil.station_closing_readings FOR INSERT TO moil_runtime
WITH CHECK (
  EXISTS (
    SELECT 1 FROM moil.station_day_closures c
    WHERE c.station_day_id = station_closing_readings.station_day_id AND c.closed_by = moil.actor_id()
      AND c.station_id = station_closing_readings.station_id
  )
  AND EXISTS (
    SELECT 1 FROM moil.tanks t
    WHERE t.id = station_closing_readings.tank_id AND t.capacity_ml >= station_closing_readings.observed_ml
  )
  AND EXISTS (
    SELECT 1 FROM moil.opening_readings o WHERE o.station_day_id = station_closing_readings.station_day_id
      AND o.tank_id = station_closing_readings.tank_id AND o.observed_ml = station_closing_readings.opening_ml
  )
);

ALTER TABLE moil.station_reconciliation_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.station_reconciliation_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY station_reconciliation_resolutions_read ON moil.station_reconciliation_resolutions FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_reconciliation_resolutions.station_id));
CREATE POLICY station_reconciliation_resolutions_create ON moil.station_reconciliation_resolutions FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND resolved_by = moil.actor_id() AND EXISTS (
  SELECT 1 FROM moil.station_day_closures c WHERE c.station_day_id = station_reconciliation_resolutions.station_day_id
    AND c.station_id = station_reconciliation_resolutions.station_id AND c.outcome = 'variance'
));

GRANT SELECT ON moil.station_stock_receipts, moil.station_day_closures, moil.station_closing_readings,
  moil.station_reconciliation_resolutions TO moil_runtime;
GRANT INSERT (id, station_id, station_day_id, tank_id, volume_ml, reference, key_hash, received_by)
  ON moil.station_stock_receipts TO moil_runtime;
GRANT INSERT (station_day_id, station_id, outcome, note, closed_by) ON moil.station_day_closures TO moil_runtime;
GRANT INSERT (station_day_id, station_id, tank_id, opening_ml, receipts_ml, dispensed_ml, gross_ngwee, observed_ml)
  ON moil.station_closing_readings TO moil_runtime;
GRANT INSERT (station_day_id, station_id, note, resolved_by) ON moil.station_reconciliation_resolutions TO moil_runtime;
