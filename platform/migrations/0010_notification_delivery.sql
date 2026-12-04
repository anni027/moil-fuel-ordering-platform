-- Delivery rows are created by a security-definer claim function so the worker
-- never needs broad table grants or a bypass of row-level security.
CREATE TABLE moil.notification_deliveries (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  intent_id bigint NOT NULL REFERENCES moil.notification_intents(id),
  channel text NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  recipient text NOT NULL DEFAULT '',
  recipient_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'simulated', 'skipped')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  claimed_at timestamptz,
  last_error text,
  provider_message_id text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (intent_id, channel, recipient),
  CHECK ((status = 'sending') = (claimed_at IS NOT NULL)),
  CHECK (status <> 'sent' OR sent_at IS NOT NULL)
);
CREATE INDEX notification_delivery_due ON moil.notification_deliveries (status, next_attempt_at);
ALTER TABLE moil.notification_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.notification_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY notification_delivery_read ON moil.notification_deliveries FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin', 'admin'));
CREATE POLICY notification_delivery_helper_read ON moil.notification_deliveries
  FOR SELECT TO CURRENT_USER USING (true);
GRANT SELECT ON moil.notification_deliveries TO moil_runtime;

-- The outbox expansion and worker functions read these tables as the owner.
CREATE POLICY notification_intent_helper_read ON moil.notification_intents
  FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY organisations_notification_helper_read ON moil.organisations
  FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY stations_notification_helper_read ON moil.stations
  FOR SELECT TO CURRENT_USER USING (true);

CREATE FUNCTION moil.claim_notification_jobs(p_limit integer) RETURNS TABLE (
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

  -- A crashed worker must not hold a delivery forever.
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
    OR (i.channel = 'whatsapp' AND u.identifier ~ '^\+[1-9][0-9]{6,14}$')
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

CREATE FUNCTION moil.finish_notification_job(p_id bigint, p_status text, p_error text, p_provider_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF p_status NOT IN ('sent', 'simulated', 'failed', 'skipped') THEN
    RAISE EXCEPTION 'invalid notification result' USING ERRCODE = '22023';
  END IF;
  UPDATE moil.notification_deliveries d SET
    status = p_status,
    claimed_at = NULL,
    last_error = CASE WHEN p_status IN ('failed', 'skipped')
      THEN left(coalesce(p_error, 'unknown'), 500) ELSE NULL END,
    provider_message_id = coalesce(p_provider_id, d.provider_message_id),
    sent_at = CASE WHEN p_status IN ('sent', 'simulated') THEN statement_timestamp() ELSE d.sent_at END,
    next_attempt_at = CASE WHEN p_status = 'failed' AND d.attempts < 5
      THEN statement_timestamp() + make_interval(secs => least(3600, (30 * power(2, d.attempts))::integer))
      ELSE d.next_attempt_at END
  WHERE d.id = p_id AND d.status = 'sending';
END;
$$;
REVOKE ALL ON FUNCTION moil.finish_notification_job(bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.finish_notification_job(bigint, text, text, text) TO moil_runtime;

CREATE FUNCTION moil.notification_delivery_page(p_before bigint) RETURNS TABLE (
  id bigint, intent_id bigint, event text, channel text, recipient text, status text, attempts integer,
  next_attempt_at timestamptz, last_error text, created_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT d.id, d.intent_id, i.event, d.channel, d.recipient, d.status, d.attempts,
    d.next_attempt_at, d.last_error, d.created_at
  FROM moil.notification_deliveries d
  JOIN moil.notification_intents i ON i.id = d.intent_id
  WHERE moil.actor_role() IN ('super_admin', 'admin') AND (p_before IS NULL OR d.id < p_before)
  ORDER BY d.id DESC LIMIT 101
$$;
REVOKE ALL ON FUNCTION moil.notification_delivery_page(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.notification_delivery_page(bigint) TO moil_runtime;
