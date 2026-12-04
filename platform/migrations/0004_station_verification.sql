ALTER TABLE moil.booking_tickets ADD UNIQUE (station_id, id);
ALTER TABLE moil.station_days ADD UNIQUE (station_id, id, business_date);

-- The company and credential references are bound at booking. No submitted
-- ID/licence strings or gate evidence are stored in this staging slice.
CREATE TABLE moil.booking_collection_identities (
  ticket_id uuid PRIMARY KEY REFERENCES moil.booking_tickets(id),
  mac text NOT NULL CHECK (mac ~ '^[0-9a-f]{64}$')
);

CREATE TABLE moil.booking_gate_checks (
  ticket_id uuid NOT NULL,
  station_id uuid NOT NULL,
  station_day_id uuid NOT NULL,
  business_date date NOT NULL,
  checked_by uuid NOT NULL REFERENCES moil.users(id),
  checked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (ticket_id, station_day_id),
  FOREIGN KEY (station_id, ticket_id) REFERENCES moil.booking_tickets(station_id, id),
  FOREIGN KEY (station_id, station_day_id, business_date) REFERENCES moil.station_days(station_id, id, business_date)
);

CREATE TABLE moil.booking_otp_verifications (
  ticket_id uuid NOT NULL,
  generation integer NOT NULL,
  station_day_id uuid NOT NULL,
  verified_by uuid NOT NULL REFERENCES moil.users(id),
  verified_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (ticket_id, generation),
  FOREIGN KEY (ticket_id, generation) REFERENCES moil.booking_codes(ticket_id, generation),
  FOREIGN KEY (ticket_id, station_day_id) REFERENCES moil.booking_gate_checks(ticket_id, station_day_id)
);

-- One budget per ticket, deliberately independent of user, session and code generation.
CREATE TABLE moil.booking_otp_limits (
  ticket_id uuid PRIMARY KEY REFERENCES moil.booking_tickets(id),
  failures integer NOT NULL CHECK (failures BETWEEN 1 AND 5),
  locked_until timestamptz,
  CHECK ((failures = 5) = (locked_until IS NOT NULL))
);

ALTER TABLE moil.booking_collection_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_collection_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY collection_identity_create ON moil.booking_collection_identities FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('org_admin','org_booker')
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = ticket_id
    AND t.org_id = moil.actor_org() AND t.created_by = moil.actor_id()));

ALTER TABLE moil.booking_gate_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_gate_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY gate_check_read ON moil.booking_gate_checks FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = ticket_id));
CREATE POLICY gate_check_create ON moil.booking_gate_checks FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() = 'station_manager' AND checked_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = booking_gate_checks.station_id AND a.user_id = moil.actor_id()));

ALTER TABLE moil.booking_otp_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_otp_verifications FORCE ROW LEVEL SECURITY;
CREATE POLICY collection_verification_read ON moil.booking_otp_verifications FOR SELECT TO moil_runtime
USING (EXISTS (SELECT 1 FROM moil.booking_tickets t WHERE t.id = ticket_id));
CREATE POLICY collection_verification_create ON moil.booking_otp_verifications FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() = 'station_manager' AND verified_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
    WHERE t.id = booking_otp_verifications.ticket_id AND a.user_id = moil.actor_id()));

ALTER TABLE moil.booking_otp_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_otp_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY collection_limits_station ON moil.booking_otp_limits FOR ALL TO moil_runtime
USING (moil.actor_role() = 'station_manager'
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
    WHERE t.id = booking_otp_limits.ticket_id AND a.user_id = moil.actor_id()));

GRANT INSERT (ticket_id, mac) ON moil.booking_collection_identities TO moil_runtime;
GRANT SELECT (ticket_id, station_day_id, business_date),
  INSERT (ticket_id, station_id, station_day_id, business_date, checked_by) ON moil.booking_gate_checks TO moil_runtime;
GRANT SELECT (ticket_id, generation),
  INSERT (ticket_id, generation, station_day_id, verified_by) ON moil.booking_otp_verifications TO moil_runtime;
GRANT SELECT, INSERT ON moil.booking_otp_limits TO moil_runtime;
GRANT UPDATE (failures, locked_until) ON moil.booking_otp_limits TO moil_runtime;

-- These helpers are owned by the migration owner, not by the app login. Give
-- that owner explicit SELECT policies for these helpers under FORCE RLS; the
-- functions themselves scope access even when the owner bypasses RLS.
CREATE POLICY collection_helper_ticket_read ON moil.booking_tickets FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY collection_helper_code_read ON moil.booking_codes FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY collection_helper_identity_read ON moil.booking_collection_identities FOR SELECT TO CURRENT_USER USING (true);

-- Never return a stored verifier to the runtime role. A candidate is an
-- app-keyed digest; its second hash also avoids prefix comparison of the MAC.
CREATE FUNCTION moil.collection_identity_matches(p_ticket uuid, p_candidate text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM moil.booking_collection_identities i
    JOIN moil.booking_tickets t ON t.id = i.ticket_id
    JOIN moil.station_assignments a ON a.station_id = t.station_id
    WHERE t.id = p_ticket AND moil.actor_role() = 'station_manager' AND a.user_id = moil.actor_id()
      AND p_candidate ~ '^[0-9a-f]{64}$'
      AND sha256(convert_to(i.mac, 'UTF8')) = sha256(convert_to(p_candidate, 'UTF8'))
  )
$$;

CREATE FUNCTION moil.collection_latest_code(p_ticket uuid, p_generation integer, p_candidate text)
RETURNS TABLE (generation integer, matches boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.generation, CASE WHEN scope.station_actor AND c.generation = p_generation
      AND p_candidate ~ '^[0-9a-f]{64}$'
    THEN sha256(convert_to(c.mac, 'UTF8')) = sha256(convert_to(p_candidate, 'UTF8')) ELSE false END
  FROM moil.booking_codes c
  JOIN moil.booking_tickets t ON t.id = c.ticket_id
  CROSS JOIN LATERAL (SELECT moil.actor_role() = 'station_manager' AND EXISTS (
    SELECT 1 FROM moil.station_assignments a WHERE a.station_id = t.station_id AND a.user_id = moil.actor_id()
  ) AS station_actor) scope
  WHERE t.id = p_ticket AND (scope.station_actor OR (p_candidate IS NULL AND (
    moil.actor_role() IN ('super_admin','admin') OR t.org_id = moil.actor_org()
  )))
  ORDER BY c.generation DESC LIMIT 1
$$;

REVOKE ALL ON FUNCTION moil.collection_identity_matches(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION moil.collection_latest_code(uuid, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.collection_identity_matches(uuid, text) TO moil_runtime;
GRANT EXECUTE ON FUNCTION moil.collection_latest_code(uuid, integer, text) TO moil_runtime;
