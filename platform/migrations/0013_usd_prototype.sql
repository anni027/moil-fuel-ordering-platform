-- USD is not a relabeling or conversion of the old synthetic ZMW balances.
-- Preserve that database and initialize a new private database if it has data.
DO $$
DECLARE
  t text;
  populated boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['booking_rates','credit_limit_requests','booking_tickets',
    'fuel_collections','bank_payments','bank_statement_lines','station_closing_readings'] LOOP
    EXECUTE format('ALTER TABLE moil.%I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM moil.%I)', t) INTO populated;
    IF populated THEN
      RAISE EXCEPTION 'USD prototype requires a fresh database; legacy records are present in %', t;
    END IF;
    EXECUTE format('ALTER TABLE moil.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END;
$$;

ALTER TABLE moil.booking_rates ADD COLUMN currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD');
ALTER TABLE moil.booking_rates ADD CHECK (vat_bp = 0);
ALTER TABLE moil.fuel_collections ADD CHECK (actual_ml = booked_ml);
ALTER TABLE moil.booking_rates RENAME COLUMN unit_price_ngwee TO unit_price_cents;
ALTER TABLE moil.credit_limit_requests RENAME COLUMN money_ngwee TO money_cents;
ALTER TABLE moil.booking_tickets RENAME COLUMN net_ngwee TO net_cents;
ALTER TABLE moil.booking_tickets RENAME COLUMN tax_ngwee TO tax_cents;
ALTER TABLE moil.booking_tickets RENAME COLUMN gross_ngwee TO gross_cents;
ALTER TABLE moil.fuel_collections RENAME COLUMN net_ngwee TO net_cents;
ALTER TABLE moil.fuel_collections RENAME COLUMN tax_ngwee TO tax_cents;
ALTER TABLE moil.fuel_collections RENAME COLUMN gross_ngwee TO gross_cents;
ALTER TABLE moil.station_closing_readings RENAME COLUMN gross_ngwee TO gross_cents;
ALTER TABLE moil.bank_payments RENAME COLUMN amount_ngwee TO amount_cents;
ALTER TABLE moil.bank_payment_decisions RENAME COLUMN outstanding_ngwee TO outstanding_cents;
ALTER TABLE moil.booking_payment_offsets RENAME COLUMN amount_ngwee TO amount_cents;
ALTER TABLE moil.bank_statement_lines RENAME COLUMN amount_ngwee TO amount_cents;
ALTER TABLE moil.booking_tickets ADD CHECK (tax_cents = 0);
ALTER TABLE moil.fuel_collections ADD CHECK (tax_cents = 0);

-- PL/pgSQL trigger bodies still contain the old textual column names. Views,
-- policies and constraints use column references that PostgreSQL renames itself.
CREATE OR REPLACE FUNCTION moil.check_payment_offset() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  billed bigint;
  delivered bigint;
  paid numeric;
  payment_amount bigint;
  already_applied numeric;
BEGIN
  IF moil.actor_role() IS NULL OR moil.actor_role() NOT IN ('super_admin','admin') THEN
    RAISE EXCEPTION 'Payment posting is restricted' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(3445724, hashtext(NEW.org_id::text));
  SELECT c.gross_cents, c.actual_ml INTO STRICT billed, delivered FROM moil.fuel_collections c
    WHERE c.org_id = NEW.org_id AND c.id = NEW.collection_id;
  SELECT p.amount_cents INTO STRICT payment_amount FROM moil.bank_payments p
    WHERE p.id = NEW.payment_id AND p.org_id = NEW.org_id;
  SELECT coalesce(sum(o.amount_cents),0) INTO paid FROM moil.booking_payment_offsets o
    WHERE o.org_id = NEW.org_id AND o.collection_id = NEW.collection_id;
  SELECT coalesce(sum(o.amount_cents),0) INTO already_applied FROM moil.booking_payment_offsets o WHERE o.payment_id = NEW.payment_id;
  IF NEW.amount_cents + paid > billed OR NEW.amount_cents + already_applied > payment_amount
      OR NEW.volume_ml <> div((paid + NEW.amount_cents) * delivered,billed) - div(paid * delivered,billed) THEN
    RAISE EXCEPTION 'Payment allocation exceeds its balance or has an invalid volume' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION moil.check_full_payment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  payment_amount bigint;
  applied numeric;
BEGIN
  SELECT p.amount_cents INTO STRICT payment_amount FROM moil.bank_payments p WHERE p.id = NEW.payment_id;
  SELECT coalesce(sum(o.amount_cents),0) INTO applied FROM moil.booking_payment_offsets o WHERE o.payment_id = NEW.payment_id;
  IF applied <> payment_amount THEN
    RAISE EXCEPTION 'Verified staging payments must be fully allocated' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

ALTER POLICY booking_rates_publish ON moil.booking_rates
  WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND published_by = moil.actor_id());

ALTER TABLE moil.credit_limit_approvals DROP CONSTRAINT credit_limit_approvals_check;
ALTER TABLE moil.credit_limit_approvals ADD COLUMN direct boolean NOT NULL DEFAULT false;
ALTER TABLE moil.credit_limit_approvals ADD CHECK (direct = (requested_by = approved_by));
GRANT INSERT (direct) ON moil.credit_limit_approvals TO moil_runtime;

ALTER TABLE moil.station_assignments ADD UNIQUE (user_id);
ALTER TABLE moil.station_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY assignment_read ON moil.station_assignments FOR SELECT TO moil_runtime USING (true);
CREATE POLICY assignment_create ON moil.station_assignments FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin')
  AND EXISTS (SELECT 1 FROM moil.users u WHERE u.id = user_id AND u.role = 'station_manager'));
CREATE POLICY assignment_remove ON moil.station_assignments FOR DELETE TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin'));
GRANT DELETE ON moil.station_assignments TO moil_runtime;

ALTER TABLE moil.organisation_hold_events ADD COLUMN hard_block boolean NOT NULL DEFAULT false;
ALTER TABLE moil.organisation_hold_events ADD CHECK (NOT hard_block OR active);
ALTER POLICY hold_write ON moil.organisation_hold_events WITH CHECK (
  moil.actor_role() IN ('super_admin','admin') AND actor_id = moil.actor_id()
  AND (NOT hard_block OR moil.actor_role() = 'super_admin'));

CREATE FUNCTION moil.organisation_blocks_collection(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN moil.organisation_is_on_hold(p_org) IS NOT NULL THEN
    coalesce((SELECT e.hard_block FROM moil.organisation_hold_events e
      WHERE e.org_id = p_org ORDER BY e.id DESC LIMIT 1), false)
  ELSE NULL END
$$;
REVOKE ALL ON FUNCTION moil.organisation_blocks_collection(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.organisation_blocks_collection(uuid) TO moil_runtime;

CREATE TABLE moil.manual_credit_payments (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 1 AND 10000000000),
  reference text NOT NULL CHECK (reference ~ '^SYN-[A-Z0-9][A-Z0-9_-]{0,74}$'),
  recorded_by uuid NOT NULL REFERENCES moil.users(id),
  request_key text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (org_id, reference),
  UNIQUE (org_id, request_key)
);
CREATE INDEX manual_credit_payments_recent ON moil.manual_credit_payments (org_id, recorded_at DESC, id DESC);
ALTER TABLE moil.manual_credit_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.manual_credit_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY manual_payment_read ON moil.manual_credit_payments FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR (org_id = moil.actor_org()
  AND moil.actor_role() IN ('org_admin','org_finance','org_booker','org_viewer')));
CREATE POLICY manual_payment_write ON moil.manual_credit_payments FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND recorded_by = moil.actor_id());
GRANT SELECT, INSERT (id,org_id,amount_cents,reference,recorded_by,request_key) ON moil.manual_credit_payments TO moil_runtime;

CREATE TABLE moil.password_resets (
  user_id uuid PRIMARY KEY REFERENCES moil.users(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL
);
GRANT SELECT, INSERT, UPDATE, DELETE ON moil.password_resets TO moil_runtime;

ALTER TABLE moil.organisations ADD COLUMN whatsapp_opt_in_at timestamptz;
CREATE POLICY organisation_notification_owner_read ON moil.organisations FOR SELECT TO CURRENT_USER USING (true);
CREATE FUNCTION moil.check_organisation_whatsapp_opt_in() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.channel = 'whatsapp' AND NEW.audience = 'organisation' AND NOT EXISTS (
    SELECT 1 FROM moil.organisations o WHERE o.id = NEW.org_id AND o.whatsapp_opt_in_at IS NOT NULL
  ) THEN RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.check_organisation_whatsapp_opt_in() FROM PUBLIC;
CREATE TRIGGER organisation_whatsapp_opt_in BEFORE INSERT ON moil.notification_intents
FOR EACH ROW EXECUTE FUNCTION moil.check_organisation_whatsapp_opt_in();
