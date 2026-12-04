-- Driver and vehicle blacklist events are append-only, like organisation holds.
-- The latest event for an organisation/scope/reference decides the current state.
CREATE TABLE moil.blacklist_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  scope text NOT NULL CHECK (scope IN ('driver', 'vehicle')),
  reference text NOT NULL CHECK (length(reference) BETWEEN 2 AND 120),
  normalized text NOT NULL CHECK (
    length(normalized) BETWEEN 1 AND 120
    AND normalized = upper(regexp_replace(reference, '[^A-Za-z0-9]', '', 'g'))
  ),
  active boolean NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 4 AND 300),
  expires_at timestamptz,
  actor_id uuid NOT NULL REFERENCES moil.users(id),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (NOT active OR expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX blacklist_latest ON moil.blacklist_events (org_id, scope, normalized, id DESC);
ALTER TABLE moil.blacklist_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.blacklist_events FORCE ROW LEVEL SECURITY;
CREATE POLICY blacklist_read ON moil.blacklist_events FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin', 'admin') OR org_id = moil.actor_org());
CREATE POLICY blacklist_write ON moil.blacklist_events FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin', 'admin') AND actor_id = moil.actor_id());
-- Security-definer helpers run as the schema owner and need their own read path.
CREATE POLICY blacklist_helper_read ON moil.blacklist_events FOR SELECT TO CURRENT_USER USING (true);
GRANT SELECT, INSERT ON moil.blacklist_events TO moil_runtime;

CREATE FUNCTION moil.blacklist_active(p_org uuid, p_scope text, p_reference text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN
    moil.actor_role() IN ('super_admin', 'admin') OR moil.actor_org() = p_org
    OR (moil.actor_role() = 'station_manager' AND EXISTS (
      SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
      WHERE t.org_id = p_org AND a.user_id = moil.actor_id()
    ))
  THEN coalesce((
    SELECT e.active AND (e.expires_at IS NULL OR e.expires_at > statement_timestamp())
    FROM moil.blacklist_events e
    WHERE e.org_id = p_org AND e.scope = p_scope
      AND e.normalized = upper(regexp_replace(p_reference, '[^A-Za-z0-9]', '', 'g'))
    ORDER BY e.id DESC LIMIT 1
  ), false)
  ELSE NULL END
$$;
REVOKE ALL ON FUNCTION moil.blacklist_active(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.blacklist_active(uuid, text, text) TO moil_runtime;

-- Station managers may publish a station rate inside the application-enforced
-- band. They may only see rates for stations assigned to them.
DROP POLICY booking_rates_read ON moil.booking_rates;
CREATE POLICY booking_rates_read ON moil.booking_rates FOR SELECT TO moil_runtime
USING (
  moil.actor_role() IN ('super_admin', 'admin') OR moil.actor_org() IS NOT NULL OR
  (moil.actor_role() = 'station_manager' AND EXISTS (
    SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = booking_rates.station_id AND a.user_id = moil.actor_id()
  ))
);
DROP POLICY booking_rates_publish ON moil.booking_rates;
CREATE POLICY booking_rates_publish ON moil.booking_rates FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin', 'admin', 'station_manager') AND published_by = moil.actor_id());

-- Keep station managers inside their assigned stations at the database layer too.
DROP POLICY booking_tickets_read ON moil.booking_tickets;
CREATE POLICY booking_tickets_read ON moil.booking_tickets FOR SELECT TO moil_runtime
USING (
  moil.actor_role() IN ('super_admin', 'admin') OR org_id = moil.actor_org() OR
  (moil.actor_role() = 'station_manager' AND EXISTS (
    SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = booking_tickets.station_id AND a.user_id = moil.actor_id()
  ))
);
