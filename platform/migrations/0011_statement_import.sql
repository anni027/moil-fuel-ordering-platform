-- Imported bank/mobile-money statement lines are matched to submitted synthetic
-- payments. Matching never releases credit; an operator still verifies the payment.
CREATE TABLE moil.bank_statement_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES moil.organisations(id),
  reference text NOT NULL CHECK (reference COLLATE "C" ~ '^SYN-[A-Z0-9]([A-Z0-9-]{0,58}[A-Z0-9])?$'),
  amount_ngwee bigint NOT NULL CHECK (amount_ngwee BETWEEN 1 AND 10000000000),
  paid_at timestamptz NOT NULL,
  imported_by uuid NOT NULL REFERENCES moil.users(id),
  import_key text NOT NULL CHECK (import_key COLLATE "C" ~ '^[A-Za-z0-9_-]{16,100}$'),
  payment_id uuid REFERENCES moil.bank_payments(id),
  status text NOT NULL CHECK (status IN ('unmatched', 'matched')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (org_id, import_key, reference),
  CHECK ((status = 'matched') = (payment_id IS NOT NULL))
);
CREATE INDEX bank_statement_lines_org ON moil.bank_statement_lines (org_id, id DESC);
CREATE INDEX bank_statement_lines_payment ON moil.bank_statement_lines (payment_id) WHERE payment_id IS NOT NULL;
ALTER TABLE moil.bank_statement_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.bank_statement_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY bank_statement_lines_read ON moil.bank_statement_lines FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin', 'admin') OR
  (moil.actor_role() IN ('org_admin', 'org_finance') AND org_id = moil.actor_org()));
CREATE POLICY bank_statement_lines_import ON moil.bank_statement_lines FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin', 'admin') AND imported_by = moil.actor_id());
GRANT SELECT, INSERT ON moil.bank_statement_lines TO moil_runtime;
