CREATE TABLE moil.booking_rates (
  id uuid PRIMARY KEY,
  revision bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  station_id uuid NOT NULL REFERENCES moil.stations(id),
  station_code text NOT NULL,
  station_name text NOT NULL,
  product text NOT NULL CHECK (product IN ('DIESEL','PETROL')),
  unit_price_ngwee bigint NOT NULL CHECK (unit_price_ngwee BETWEEN 1 AND 100000),
  vat_bp integer NOT NULL CHECK (vat_bp BETWEEN 0 AND 10000),
  vat_mode text NOT NULL CHECK (vat_mode IN ('inclusive','exclusive')),
  published_by uuid NOT NULL REFERENCES moil.users(id),
  published_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (id, station_id, product)
);
CREATE INDEX booking_rates_current ON moil.booking_rates (station_id, product, revision DESC);

-- A limit becomes effective only after a different operator approves it.
CREATE TABLE moil.credit_limit_requests (
  id uuid PRIMARY KEY,
  revision bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  money_ngwee bigint NOT NULL CHECK (money_ngwee BETWEEN 0 AND 10000000000),
  volume_ml bigint NOT NULL CHECK (volume_ml BETWEEN 0 AND 100000000000),
  reason text NOT NULL CHECK (length(reason) BETWEEN 4 AND 300),
  requested_by uuid NOT NULL REFERENCES moil.users(id),
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (id, org_id, requested_by)
);

CREATE TABLE moil.credit_limit_approvals (
  request_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  approved_by uuid NOT NULL REFERENCES moil.users(id),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  approved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (request_id, org_id, requested_by) REFERENCES moil.credit_limit_requests(id, org_id, requested_by),
  CHECK (requested_by <> approved_by)
);
CREATE INDEX credit_limit_latest ON moil.credit_limit_approvals (org_id, sequence DESC);

CREATE TABLE moil.booking_tickets (
  id uuid PRIMARY KEY,
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  station_id uuid NOT NULL REFERENCES moil.stations(id),
  rate_id uuid NOT NULL,
  product text NOT NULL,
  volume_ml bigint NOT NULL CHECK (volume_ml BETWEEN 10 AND 100000000 AND volume_ml % 10 = 0),
  net_ngwee bigint NOT NULL CHECK (net_ngwee >= 0),
  tax_ngwee bigint NOT NULL CHECK (tax_ngwee >= 0),
  gross_ngwee bigint NOT NULL CHECK (gross_ngwee > 0 AND gross_ngwee = net_ngwee + tax_ngwee),
  local_date date NOT NULL,
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  vehicle_ref text NOT NULL CHECK (length(vehicle_ref) BETWEEN 2 AND 24),
  driver_name text NOT NULL CHECK (length(driver_name) BETWEEN 2 AND 120),
  created_by uuid NOT NULL REFERENCES moil.users(id),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  request_key text NOT NULL,
  request_hash text NOT NULL,
  FOREIGN KEY (rate_id, station_id, product) REFERENCES moil.booking_rates(id, station_id, product),
  UNIQUE (created_by, request_key),
  UNIQUE (org_id, id),
  CHECK (window_start < window_end AND window_end < expires_at)
);
CREATE INDEX booked_credit ON moil.booking_tickets (org_id, expires_at);
CREATE INDEX station_ticket_queue ON moil.booking_tickets (station_id, window_start);

CREATE TABLE moil.booking_cancellations (
  org_id uuid NOT NULL,
  ticket_id uuid PRIMARY KEY,
  cancelled_by uuid NOT NULL REFERENCES moil.users(id),
  cancelled_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  FOREIGN KEY (org_id, ticket_id) REFERENCES moil.booking_tickets(org_id, id)
);

CREATE TABLE moil.booking_codes (
  org_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation BETWEEN 1 AND 1000),
  mac text NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$'),
  code_fingerprint text NOT NULL CHECK (code_fingerprint ~ '^[0-9a-f]{64}$'),
  issued_by uuid NOT NULL REFERENCES moil.users(id),
  issued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  request_key text NOT NULL,
  PRIMARY KEY (ticket_id, generation),
  UNIQUE (ticket_id, request_key),
  UNIQUE (ticket_id, code_fingerprint),
  FOREIGN KEY (org_id, ticket_id) REFERENCES moil.booking_tickets(org_id, id)
);

ALTER TABLE moil.booking_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_rates FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_rates_read ON moil.booking_rates FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR moil.actor_org() IS NOT NULL OR
  (moil.actor_role() = 'station_manager' AND EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = booking_rates.station_id)));
CREATE POLICY booking_rates_publish ON moil.booking_rates FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND published_by = moil.actor_id());

ALTER TABLE moil.credit_limit_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.credit_limit_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY credit_limit_requests_read ON moil.credit_limit_requests FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR org_id = moil.actor_org());
CREATE POLICY credit_limit_requests_create ON moil.credit_limit_requests FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND requested_by = moil.actor_id());

ALTER TABLE moil.credit_limit_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.credit_limit_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY credit_limit_approvals_read ON moil.credit_limit_approvals FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR org_id = moil.actor_org());
CREATE POLICY credit_limit_approvals_create ON moil.credit_limit_approvals FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND approved_by = moil.actor_id());

ALTER TABLE moil.booking_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_tickets_read ON moil.booking_tickets FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR org_id = moil.actor_org() OR
  (moil.actor_role() = 'station_manager' AND EXISTS (SELECT 1 FROM moil.stations s WHERE s.id = booking_tickets.station_id)));
CREATE POLICY booking_tickets_create ON moil.booking_tickets FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('org_admin','org_booker') AND org_id = moil.actor_org() AND created_by = moil.actor_id());

ALTER TABLE moil.booking_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_cancellations_read ON moil.booking_cancellations FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = booking_cancellations.ticket_id));
CREATE POLICY booking_cancellations_create ON moil.booking_cancellations FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin','org_admin','org_booker')
  AND cancelled_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = booking_cancellations.ticket_id
    AND (moil.actor_role() <> 'org_booker' OR t.created_by = moil.actor_id())));

ALTER TABLE moil.booking_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY booking_codes_read ON moil.booking_codes FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = booking_codes.ticket_id
  AND t.org_id = moil.actor_org() AND (moil.actor_role() = 'org_admin' OR t.created_by = moil.actor_id())));
CREATE POLICY booking_codes_issue ON moil.booking_codes FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('org_admin','org_booker') AND issued_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = booking_codes.ticket_id
    AND t.org_id = moil.actor_org() AND (moil.actor_role() = 'org_admin' OR t.created_by = moil.actor_id())));

GRANT SELECT, INSERT ON moil.booking_rates, moil.credit_limit_requests, moil.credit_limit_approvals,
  moil.booking_tickets, moil.booking_cancellations TO moil_runtime;
GRANT INSERT ON moil.booking_codes TO moil_runtime;
GRANT SELECT (ticket_id, generation, request_key, code_fingerprint) ON moil.booking_codes TO moil_runtime;
