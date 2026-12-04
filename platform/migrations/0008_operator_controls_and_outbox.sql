-- Public session handles are independent of bearer tokens and token hashes.
ALTER TABLE moil.sessions ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE;

-- Operational holds are explicit state changes, never destructive account edits.
CREATE TABLE moil.organisation_hold_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  active boolean NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 4 AND 300),
  actor_id uuid NOT NULL REFERENCES moil.users(id),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX organisation_hold_latest ON moil.organisation_hold_events (org_id, id DESC);
ALTER TABLE moil.organisation_hold_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.organisation_hold_events FORCE ROW LEVEL SECURITY;
CREATE POLICY hold_read ON moil.organisation_hold_events FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin'));
CREATE POLICY hold_write ON moil.organisation_hold_events FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND actor_id = moil.actor_id());
CREATE POLICY hold_helper_read ON moil.organisation_hold_events FOR SELECT TO CURRENT_USER USING (true);
GRANT SELECT, INSERT ON moil.organisation_hold_events TO moil_runtime;
CREATE POLICY hold_helper_ticket_read ON moil.booking_tickets FOR SELECT TO CURRENT_USER USING (true);

CREATE FUNCTION moil.organisation_is_on_hold(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN
    moil.actor_role() IN ('super_admin','admin') OR moil.actor_org() = p_org
    OR (moil.actor_role() = 'station_manager' AND EXISTS (
      SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
      WHERE t.org_id = p_org AND a.user_id = moil.actor_id()
    ))
  THEN coalesce((SELECT e.active FROM moil.organisation_hold_events e
    WHERE e.org_id = p_org ORDER BY e.id DESC LIMIT 1), false)
  ELSE NULL END
$$;
REVOKE ALL ON FUNCTION moil.organisation_is_on_hold(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.organisation_is_on_hold(uuid) TO moil_runtime;

-- Immutable delivery intents. Transport remains disabled until sender credentials,
-- consent, verified recipients and a delivery worker are configured.
CREATE TABLE moil.notification_intents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_id bigint NOT NULL REFERENCES moil.audit_log(id),
  event text NOT NULL,
  entity_id uuid NOT NULL,
  org_id uuid REFERENCES moil.organisations(id),
  station_id uuid REFERENCES moil.stations(id),
  audience text NOT NULL CHECK (audience IN ('organisation', 'operators')),
  channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (audit_id, audience, channel),
  CHECK (audience <> 'organisation' OR org_id IS NOT NULL)
);
ALTER TABLE moil.notification_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.notification_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY notification_operator ON moil.notification_intents FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin'));
CREATE POLICY notification_enqueue ON moil.notification_intents FOR INSERT TO CURRENT_USER WITH CHECK (true);
GRANT SELECT ON moil.notification_intents TO moil_runtime;

CREATE FUNCTION moil.enqueue_audit_notification() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  action text := NEW.payload ->> 'action';
  target uuid;
  org uuid;
  station uuid;
  customer boolean;
  operator_alert boolean;
BEGIN
  customer := action IN ('ticket.booked','ticket.cancelled','station.gate_checked','station.otp_verified',
    'station.collection_posted','payment.verified');
  operator_alert := action IN ('ticket.booked','station.otp_locked','station.reconciliation_variance',
    'payment.submitted');
  IF NOT (coalesce(customer, false) OR coalesce(operator_alert, false)) THEN RETURN NEW; END IF;
  target := (NEW.payload ->> 'entityId')::uuid;
  org := coalesce(NEW.payload #>> '{detail,orgId}', NEW.payload ->> 'orgId')::uuid;
  station := (NEW.payload #>> '{detail,stationId}')::uuid;
  IF org IS NULL AND action IN ('ticket.cancelled','station.gate_checked','station.otp_verified','station.otp_locked') THEN
    SELECT t.org_id INTO org FROM moil.booking_tickets t WHERE t.id = target;
  END IF;
  INSERT INTO moil.notification_intents (audit_id,event,entity_id,org_id,station_id,audience,channel)
  SELECT NEW.id,action,target,org,station,audience,channel
  FROM (VALUES ('organisation', customer AND org IS NOT NULL), ('operators', operator_alert)) a(audience, enabled)
  CROSS JOIN (VALUES ('email'), ('whatsapp')) c(channel)
  WHERE a.enabled;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.enqueue_audit_notification() FROM PUBLIC;
CREATE TRIGGER enqueue_audit_notification AFTER INSERT ON moil.audit_log
FOR EACH ROW EXECUTE FUNCTION moil.enqueue_audit_notification();

CREATE FUNCTION moil.operator_audit_page(p_before bigint) RETURNS TABLE (
  id bigint, action text, actor_id uuid, actor_role text, entity_id uuid, request_id text, occurred_at text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT l.id, l.payload ->> 'action', (l.payload ->> 'actorId')::uuid, l.payload ->> 'actorRole',
    (l.payload ->> 'entityId')::uuid, l.payload ->> 'requestId', l.payload ->> 'timestamp'
  FROM moil.audit_log l
  WHERE moil.actor_role() IN ('super_admin','admin') AND (p_before IS NULL OR l.id < p_before)
  ORDER BY l.id DESC LIMIT 101
$$;
REVOKE ALL ON FUNCTION moil.operator_audit_page(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.operator_audit_page(bigint) TO moil_runtime;
