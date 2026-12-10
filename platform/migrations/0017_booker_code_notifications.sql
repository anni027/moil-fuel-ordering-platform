-- The collection code is delivered to the booker by message as well as shown in
-- the portal. A dedicated 'booker' audience keeps the code intent separate from
-- the organisation fan-out; the sealed code rides on the delivery row so the
-- worker can decrypt it at send time without the OTP touching the audit log.

ALTER TABLE moil.notification_intents DROP CONSTRAINT notification_intents_audience_check;
ALTER TABLE moil.notification_intents ADD CONSTRAINT notification_intents_audience_check
  CHECK (audience IN ('organisation', 'operators', 'booker'));

ALTER TABLE moil.notification_deliveries ADD COLUMN code_seal bytea;

CREATE OR REPLACE FUNCTION moil.enqueue_audit_notification() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  action text := NEW.payload ->> 'action';
  target uuid;
  org uuid;
  station uuid;
  customer boolean;
  operator_alert boolean;
  code_issued boolean;
BEGIN
  customer := action IN ('ticket.booked','ticket.cancelled','station.gate_checked','station.otp_verified',
    'station.collection_posted','payment.verified');
  operator_alert := action IN ('ticket.booked','station.otp_locked','station.reconciliation_variance',
    'payment.submitted');
  code_issued := action IN ('ticket.booked','ticket.otp_regenerated');
  IF NOT (coalesce(customer, false) OR coalesce(operator_alert, false) OR code_issued) THEN RETURN NEW; END IF;
  target := (NEW.payload ->> 'entityId')::uuid;
  org := coalesce(NEW.payload #>> '{detail,orgId}', NEW.payload ->> 'orgId')::uuid;
  station := (NEW.payload #>> '{detail,stationId}')::uuid;
  IF org IS NULL AND action IN ('ticket.cancelled','station.gate_checked','station.otp_verified','station.otp_locked','ticket.otp_regenerated') THEN
    SELECT t.org_id INTO org FROM moil.booking_tickets t WHERE t.id = target;
  END IF;
  IF station IS NULL AND action = 'ticket.otp_regenerated' THEN
    SELECT t.station_id INTO station FROM moil.booking_tickets t WHERE t.id = target;
  END IF;
  INSERT INTO moil.notification_intents (audit_id,event,entity_id,org_id,station_id,audience,channel)
  SELECT NEW.id,action,target,org,station,audience,channel
  FROM (VALUES ('organisation', customer AND org IS NOT NULL), ('operators', operator_alert)) a(audience, enabled)
  CROSS JOIN (VALUES ('email'), ('whatsapp'), ('sms')) c(channel)
  WHERE a.enabled;
  INSERT INTO moil.notification_intents (audit_id,event,entity_id,org_id,station_id,audience,channel)
  SELECT NEW.id,'ticket.code_issued',target,org,station,'booker',channel
  FROM (VALUES ('email'), ('whatsapp'), ('sms')) c(channel)
  WHERE code_issued AND org IS NOT NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.enqueue_audit_notification() FROM PUBLIC;

-- The return shape gains code_seal/code_generation, which Postgres will not
-- allow on an in-place replace.
DROP FUNCTION IF EXISTS moil.claim_notification_jobs(integer);

CREATE FUNCTION moil.claim_notification_jobs(p_limit integer) RETURNS TABLE (
  delivery_id bigint, intent_id bigint, event text, entity_id uuid, org_id uuid, station_id uuid,
  audience text, channel text, recipient text, recipient_name text, org_name text, station_name text,
  detail jsonb, attempts integer, code_seal bytea, code_generation integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
#variable_conflict use_column
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'invalid notification batch size' USING ERRCODE = '22023';
  END IF;

  UPDATE moil.notification_deliveries d SET status = 'failed', claimed_at = NULL,
    last_error = coalesce(d.last_error, 'worker_timeout'), next_attempt_at = statement_timestamp()
    WHERE d.status = 'sending' AND d.claimed_at < statement_timestamp() - interval '10 minutes';

  INSERT INTO moil.notification_deliveries (intent_id, channel, recipient, recipient_name, code_seal)
  SELECT i.id, i.channel, u.identifier, u.name,
    CASE WHEN i.event = 'ticket.code_issued' THEN (
      SELECT c.sealed_code FROM moil.booking_codes c
      WHERE c.ticket_id = i.entity_id ORDER BY c.generation DESC LIMIT 1) END
  FROM moil.notification_intents i
  JOIN moil.booking_tickets bt ON bt.id = i.entity_id
  JOIN moil.users u ON u.status = 'active' AND (
    (i.audience = 'organisation' AND u.org_id = i.org_id AND u.role IN ('org_admin', 'org_finance', 'org_booker'))
    OR (i.audience = 'booker' AND u.id = bt.created_by)
    OR (i.audience = 'operators' AND (
      u.role IN ('admin', 'super_admin')
      OR (u.role = 'station_manager' AND i.station_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM moil.station_assignments a WHERE a.user_id = u.id AND a.station_id = i.station_id))
    ))
  ) AND (
    (i.channel = 'email' AND u.identifier LIKE '%@%')
    OR (i.channel IN ('whatsapp', 'sms') AND u.identifier ~ '^\+[1-9][0-9]{6,14}$')
  )
  ON CONFLICT (intent_id, channel, recipient) DO NOTHING;

  INSERT INTO moil.notification_deliveries (intent_id, channel, recipient, status, last_error)
  SELECT i.id, i.channel, '', 'skipped', 'no_recipient'
  FROM moil.notification_intents i
  WHERE NOT EXISTS (
    SELECT 1 FROM moil.notification_deliveries d WHERE d.intent_id = i.id AND d.channel = i.channel
  )
  ON CONFLICT (intent_id, channel, recipient) DO NOTHING;

  RETURN QUERY
  WITH due AS (
    SELECT d.id FROM moil.notification_deliveries d
    WHERE d.status IN ('pending', 'failed') AND d.attempts < 5
      AND d.next_attempt_at <= statement_timestamp()
    ORDER BY d.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE moil.notification_deliveries d
    SET status = 'sending', claimed_at = statement_timestamp(), attempts = d.attempts + 1
    FROM due WHERE d.id = due.id
    RETURNING d.id, d.intent_id, d.channel, d.recipient, d.recipient_name, d.attempts, d.code_seal
  )
  SELECT c.id, i.id, i.event, i.entity_id, i.org_id, i.station_id, i.audience, i.channel,
    c.recipient, c.recipient_name, coalesce(o.legal_name, ''), coalesce(s.name, ''),
    coalesce(a.payload -> 'detail', '{}'::jsonb), c.attempts, c.code_seal,
    CASE WHEN i.event = 'ticket.code_issued' THEN (
      SELECT c2.generation FROM moil.booking_codes c2
      WHERE c2.ticket_id = i.entity_id ORDER BY c2.generation DESC LIMIT 1) END
  FROM claimed c
  JOIN moil.notification_intents i ON i.id = c.intent_id
  JOIN moil.audit_log a ON a.id = i.audit_id
  LEFT JOIN moil.organisations o ON o.id = i.org_id
  LEFT JOIN moil.stations s ON s.id = i.station_id
  ORDER BY c.id;
END;
$$;
REVOKE ALL ON FUNCTION moil.claim_notification_jobs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.claim_notification_jobs(integer) TO moil_runtime;
