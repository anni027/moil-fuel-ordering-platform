-- SMS joins the notification channels, and WhatsApp/SMS share phone recipients.
-- Twilio and SendGrid are transport choices only; the outbox schema stays the same.

ALTER TABLE moil.notification_intents DROP CONSTRAINT notification_intents_channel_check;
ALTER TABLE moil.notification_intents ADD CONSTRAINT notification_intents_channel_check
  CHECK (channel IN ('email', 'whatsapp', 'sms'));

ALTER TABLE moil.notification_deliveries DROP CONSTRAINT notification_deliveries_channel_check;
ALTER TABLE moil.notification_deliveries ADD CONSTRAINT notification_deliveries_channel_check
  CHECK (channel IN ('email', 'whatsapp', 'sms'));

-- Keep the audit fan-out in step with the wider channel list.
CREATE OR REPLACE FUNCTION moil.enqueue_audit_notification() RETURNS trigger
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
  CROSS JOIN (VALUES ('email'), ('whatsapp'), ('sms')) c(channel)
  WHERE a.enabled;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.enqueue_audit_notification() FROM PUBLIC;

-- Same claim/finish contract, but SMS (and WhatsApp) reach phone identifiers.
CREATE OR REPLACE FUNCTION moil.claim_notification_jobs(p_limit integer) RETURNS TABLE (
  delivery_id bigint, intent_id bigint, event text, entity_id uuid, org_id uuid, station_id uuid,
  audience text, channel text, recipient text, recipient_name text, org_name text, station_name text,
  detail jsonb, attempts integer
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

  INSERT INTO moil.notification_deliveries (intent_id, channel, recipient, recipient_name)
  SELECT i.id, i.channel, u.identifier, u.name
  FROM moil.notification_intents i
  JOIN moil.users u ON u.status = 'active' AND (
    (i.audience = 'organisation' AND u.org_id = i.org_id AND u.role IN ('org_admin', 'org_finance'))
    OR (i.audience = 'operators' AND u.role IN ('admin', 'super_admin'))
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
    RETURNING d.id, d.intent_id, d.channel, d.recipient, d.recipient_name, d.attempts
  )
  SELECT c.id, i.id, i.event, i.entity_id, i.org_id, i.station_id, i.audience, i.channel,
    c.recipient, c.recipient_name, coalesce(o.legal_name, ''), coalesce(s.name, ''),
    coalesce(a.payload -> 'detail', '{}'::jsonb), c.attempts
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
