CREATE TABLE moil.tanks (
  id uuid PRIMARY KEY,
  station_id uuid NOT NULL REFERENCES moil.stations(id),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9-]{2,12}$'),
  product text NOT NULL CHECK (product IN ('DIESEL','PETROL')),
  capacity_ml bigint NOT NULL CHECK (capacity_ml BETWEEN 1 AND 10000000000),
  UNIQUE (station_id, code),
  UNIQUE (station_id, id)
);

CREATE TABLE moil.station_days (
  id uuid PRIMARY KEY,
  station_id uuid NOT NULL REFERENCES moil.stations(id),
  business_date date NOT NULL,
  opened_by uuid NOT NULL REFERENCES moil.users(id),
  opened_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (station_id, business_date),
  UNIQUE (station_id, id)
);

CREATE TABLE moil.opening_readings (
  station_id uuid NOT NULL,
  station_day_id uuid NOT NULL,
  tank_id uuid NOT NULL,
  observed_ml bigint NOT NULL CHECK (observed_ml BETWEEN 0 AND 10000000000),
  PRIMARY KEY (station_day_id, tank_id),
  FOREIGN KEY (station_id, station_day_id) REFERENCES moil.station_days(station_id, id),
  FOREIGN KEY (station_id, tank_id) REFERENCES moil.tanks(station_id, id)
);

ALTER TABLE moil.tanks ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.tanks FORCE ROW LEVEL SECURITY;
CREATE POLICY tanks_read ON moil.tanks FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = tanks.station_id));
CREATE POLICY tanks_create ON moil.tanks FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin')
  AND EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = tanks.station_id));

ALTER TABLE moil.station_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.station_days FORCE ROW LEVEL SECURITY;
CREATE POLICY station_days_read ON moil.station_days FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_days.station_id));
CREATE POLICY station_days_open ON moil.station_days FOR INSERT TO moil_runtime
WITH CHECK (opened_by = moil.actor_id() AND EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = station_days.station_id));

ALTER TABLE moil.opening_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.opening_readings FORCE ROW LEVEL SECURITY;
CREATE POLICY opening_readings_read ON moil.opening_readings FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = opening_readings.station_id));
CREATE POLICY opening_readings_create ON moil.opening_readings FOR INSERT TO moil_runtime
WITH CHECK (
  EXISTS (SELECT 1 FROM moil.station_days d WHERE d.id = opening_readings.station_day_id AND d.opened_by = moil.actor_id())
  AND EXISTS (SELECT 1 FROM moil.tanks t WHERE t.id = opening_readings.tank_id AND t.capacity_ml >= opening_readings.observed_ml)
);

GRANT SELECT, INSERT ON moil.tanks, moil.station_days, moil.opening_readings TO moil_runtime;
