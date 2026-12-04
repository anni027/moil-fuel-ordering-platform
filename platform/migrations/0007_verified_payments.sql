CREATE TABLE moil.bank_payments (
  id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  submitted_by uuid NOT NULL REFERENCES moil.users(id),
  submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  reference text NOT NULL UNIQUE CHECK (reference COLLATE "C" ~ '^SYN-[A-Z0-9]([A-Z0-9-]{0,58}[A-Z0-9])?$'),
  proof_ref text CHECK (proof_ref COLLATE "C" ~ '^SYN-[A-Z0-9]([A-Z0-9-]{0,58}[A-Z0-9])?$'),
  amount_ngwee bigint NOT NULL CHECK (amount_ngwee BETWEEN 1 AND 10000000000),
  request_key text NOT NULL CHECK (request_key COLLATE "C" ~ '^[A-Za-z0-9_-]{16,100}$'),
  UNIQUE (org_id, submitted_by, request_key),
  UNIQUE (id, org_id, submitted_by)
);
CREATE INDEX bank_payments_org_queue ON moil.bank_payments (org_id, sequence DESC);

-- A single terminal decision is appended; there is no editable payment status.
CREATE TABLE moil.bank_payment_decisions (
  payment_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  decided_by uuid NOT NULL REFERENCES moil.users(id),
  decided_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  outcome text NOT NULL CHECK (outcome IN ('verified','rejected')),
  reason text CHECK (reason IN ('not_received','amount_mismatch','wrong_reference',
    'duplicate','illegible_proof','third_party_payer','other')),
  outstanding_ngwee bigint CHECK (outstanding_ngwee >= 0),
  UNIQUE (payment_id, org_id, outcome),
  FOREIGN KEY (payment_id, org_id, submitted_by) REFERENCES moil.bank_payments(id, org_id, submitted_by),
  CHECK (submitted_by <> decided_by),
  CHECK ((outcome = 'rejected' AND reason IS NOT NULL AND outstanding_ngwee IS NULL)
    OR (outcome = 'verified' AND reason IS NULL AND outstanding_ngwee IS NOT NULL))
);

CREATE INDEX fuel_collections_payment_fifo ON moil.fuel_collections (org_id, posted_at, id);

-- Only APPLIED allocations exist in staging. No unallocated payment can be posted.
CREATE TABLE moil.booking_payment_offsets (
  payment_id uuid NOT NULL,
  org_id uuid NOT NULL,
  collection_id uuid NOT NULL,
  position integer NOT NULL CHECK (position > 0),
  amount_ngwee bigint NOT NULL CHECK (amount_ngwee > 0),
  volume_ml bigint NOT NULL CHECK (volume_ml >= 0),
  status text GENERATED ALWAYS AS ('APPLIED'::text) STORED,
  outcome text GENERATED ALWAYS AS ('verified'::text) STORED,
  PRIMARY KEY (payment_id, collection_id),
  UNIQUE (payment_id, position),
  FOREIGN KEY (payment_id, org_id, outcome) REFERENCES moil.bank_payment_decisions(payment_id, org_id, outcome),
  FOREIGN KEY (org_id, collection_id) REFERENCES moil.fuel_collections(org_id, id)
);
CREATE INDEX booking_payment_offsets_collection ON moil.booking_payment_offsets (org_id, collection_id);

ALTER TABLE moil.bank_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.bank_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY bank_payments_read ON moil.bank_payments FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR
  (moil.actor_role() IN ('org_admin','org_finance') AND org_id = moil.actor_org()));
CREATE POLICY bank_payments_submit ON moil.bank_payments FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('org_admin','org_finance') AND org_id = moil.actor_org()
  AND submitted_by = moil.actor_id());

ALTER TABLE moil.bank_payment_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.bank_payment_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY bank_payment_decisions_read ON moil.bank_payment_decisions FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR
  (moil.actor_role() IN ('org_admin','org_finance') AND org_id = moil.actor_org()));
CREATE POLICY bank_payment_decisions_record ON moil.bank_payment_decisions FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin') AND decided_by = moil.actor_id());

ALTER TABLE moil.booking_payment_offsets ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.booking_payment_offsets FORCE ROW LEVEL SECURITY;
-- Other customer credit readers also need offsets in credit calculations. This
-- table contains no bank reference, proof reference, or review reason.
CREATE POLICY booking_payment_offsets_read ON moil.booking_payment_offsets FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR org_id = moil.actor_org());
CREATE POLICY booking_payment_offsets_apply ON moil.booking_payment_offsets FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin'));

-- Runtime cannot edit or delete history, or override the server's timestamps.
GRANT SELECT ON moil.bank_payments, moil.bank_payment_decisions, moil.booking_payment_offsets TO moil_runtime;
GRANT INSERT (id, org_id, submitted_by, reference, proof_ref, amount_ngwee, request_key)
  ON moil.bank_payments TO moil_runtime;
GRANT INSERT (payment_id, org_id, submitted_by, decided_by, outcome, reason, outstanding_ngwee)
  ON moil.bank_payment_decisions TO moil_runtime;
GRANT INSERT (payment_id, org_id, collection_id, position, amount_ngwee, volume_ml)
  ON moil.booking_payment_offsets TO moil_runtime;

CREATE FUNCTION moil.check_payment_offset() RETURNS trigger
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
  -- Same advisory lock as lockOrg in the platform. Re-entered by API postings.
  PERFORM pg_advisory_xact_lock(3445724, hashtext(NEW.org_id::text));
  SELECT c.gross_ngwee, c.actual_ml INTO STRICT billed, delivered FROM moil.fuel_collections c
    WHERE c.org_id = NEW.org_id AND c.id = NEW.collection_id;
  SELECT p.amount_ngwee INTO STRICT payment_amount FROM moil.bank_payments p
    WHERE p.id = NEW.payment_id AND p.org_id = NEW.org_id;
  SELECT coalesce(sum(o.amount_ngwee), 0) INTO paid FROM moil.booking_payment_offsets o
    WHERE o.org_id = NEW.org_id AND o.collection_id = NEW.collection_id;
  SELECT coalesce(sum(o.amount_ngwee), 0) INTO already_applied FROM moil.booking_payment_offsets o
    WHERE o.payment_id = NEW.payment_id;
  IF NEW.amount_ngwee + paid > billed OR NEW.amount_ngwee + already_applied > payment_amount
      OR NEW.volume_ml <> div((paid + NEW.amount_ngwee) * delivered, billed) - div(paid * delivered, billed) THEN
    RAISE EXCEPTION 'Payment allocation exceeds its balance or has an invalid volume' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.check_payment_offset() FROM PUBLIC;
CREATE TRIGGER booking_payment_offset_guard BEFORE INSERT ON moil.booking_payment_offsets
  FOR EACH ROW EXECUTE FUNCTION moil.check_payment_offset();

CREATE FUNCTION moil.check_full_payment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  payment_amount bigint;
  applied numeric;
BEGIN
  SELECT p.amount_ngwee INTO STRICT payment_amount FROM moil.bank_payments p WHERE p.id = NEW.payment_id;
  SELECT coalesce(sum(o.amount_ngwee), 0) INTO applied FROM moil.booking_payment_offsets o
    WHERE o.payment_id = NEW.payment_id;
  IF applied <> payment_amount THEN
    RAISE EXCEPTION 'Verified staging payments must be fully allocated' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION moil.check_full_payment() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER bank_payment_fully_applied AFTER INSERT ON moil.bank_payment_decisions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.outcome = 'verified')
  EXECUTE FUNCTION moil.check_full_payment();
