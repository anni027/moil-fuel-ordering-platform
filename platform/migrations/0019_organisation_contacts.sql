-- Organisation contact email and phone are mandatory. They are also delivery
-- addresses: organisation-audience notifications are copied to them in
-- addition to the organisation users (booker code messages stay booker-only).

ALTER TABLE moil.organisations ADD COLUMN email text;
ALTER TABLE moil.organisations ADD COLUMN phone text;

-- Backfill pre-existing rows (staging fixture organisations) so NOT NULL holds.
UPDATE moil.organisations SET
  email = COALESCE(email, 'ops@example.test'),
  phone = COALESCE(phone, '+260971234567')
WHERE email IS NULL OR phone IS NULL;

ALTER TABLE moil.organisations ALTER COLUMN email SET NOT NULL;
ALTER TABLE moil.organisations ALTER COLUMN phone SET NOT NULL;
ALTER TABLE moil.organisations ADD CONSTRAINT organisations_email_format
  CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$');
ALTER TABLE moil.organisations ADD CONSTRAINT organisations_phone_format
  CHECK (phone ~ '^\+[1-9][0-9]{6,14}$');

GRANT UPDATE (email, phone) ON moil.organisations TO moil_runtime;
DROP POLICY IF EXISTS organisations_update ON moil.organisations;
CREATE POLICY organisations_update ON moil.organisations FOR UPDATE TO moil_runtime
USING (moil.actor_role() IN ('super_admin', 'admin'))
WITH CHECK (moil.actor_role() IN ('super_admin', 'admin'));

CREATE OR REPLACE FUNCTION moil.claim_notification_jobs(p_limit integer) RETURNS TABLE (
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
  LEFT JOIN moil.booking_tickets bt ON bt.id = i.entity_id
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

  -- Shared organisation contacts also receive organisation-audience copies.
  -- Booker code messages are excluded: the OTP stays with the booker alone.
  INSERT INTO moil.notification_deliveries (intent_id, channel, recipient, recipient_name)
  SELECT i.id, 'email', o.email, o.legal_name
  FROM moil.notification_intents i
  JOIN moil.organisations o ON o.id = i.org_id
  WHERE i.audience = 'organisation' AND i.channel = 'email' AND o.email IS NOT NULL
  ON CONFLICT (intent_id, channel, recipient) DO NOTHING;

  INSERT INTO moil.notification_deliveries (intent_id, channel, recipient, recipient_name)
  SELECT i.id, i.channel, o.phone, o.legal_name
  FROM moil.notification_intents i
  JOIN moil.organisations o ON o.id = i.org_id
  WHERE i.audience = 'organisation' AND i.channel IN ('whatsapp', 'sms') AND o.phone IS NOT NULL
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
