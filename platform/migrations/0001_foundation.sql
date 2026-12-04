REVOKE ALL ON SCHEMA moil FROM PUBLIC;
GRANT USAGE ON SCHEMA moil TO moil_runtime;

CREATE TABLE moil.organisations (
  id uuid PRIMARY KEY,
  legal_name text NOT NULL CHECK (length(legal_name) BETWEEN 1 AND 160),
  tpin text NOT NULL UNIQUE CHECK (tpin ~ '^[0-9]{10}$'),
  sector text NOT NULL,
  province text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE moil.stations (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,12}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
  province text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE moil.users (
  id uuid PRIMARY KEY,
  identifier text NOT NULL UNIQUE CHECK (identifier = lower(identifier)),
  name text NOT NULL,
  role text NOT NULL CHECK (role IN (
    'super_admin','admin','station_manager','org_admin','org_booker','org_finance','org_fleet','org_viewer'
  )),
  org_id uuid REFERENCES moil.organisations(id),
  status text NOT NULL CHECK (status IN ('invited','active','suspended')),
  password_hash text,
  mfa_secret text,
  mfa_last_step bigint,
  verified_at timestamptz,
  created_by uuid REFERENCES moil.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role LIKE 'org\_%') = (org_id IS NOT NULL)),
  CHECK (status <> 'active' OR (password_hash IS NOT NULL AND verified_at IS NOT NULL)),
  CHECK (status <> 'active' OR role NOT IN ('super_admin','admin','station_manager','org_admin') OR mfa_secret IS NOT NULL),
  CHECK ((mfa_secret IS NULL) = (mfa_last_step IS NULL))
);
CREATE UNIQUE INDEX one_super_admin ON moil.users (role) WHERE role = 'super_admin';
CREATE INDEX users_by_org ON moil.users (org_id, id) WHERE org_id IS NOT NULL;

CREATE TABLE moil.station_assignments (
  user_id uuid NOT NULL REFERENCES moil.users(id),
  station_id uuid NOT NULL REFERENCES moil.stations(id),
  PRIMARY KEY (user_id, station_id)
);

CREATE TABLE moil.invitations (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES moil.users(id),
  pending_mfa_secret text,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);

CREATE TABLE moil.sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES moil.users(id),
  authenticated boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_by_user ON moil.sessions (user_id);

CREATE TABLE moil.rate_buckets (
  bucket text PRIMARY KEY,
  hits integer NOT NULL CHECK (hits > 0),
  expires_at timestamptz NOT NULL
);

CREATE TABLE moil.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payload jsonb NOT NULL,
  previous_hash text NOT NULL,
  hash text NOT NULL
);

-- Serialize appends and keep the runtime role from editing the chain.
CREATE FUNCTION moil.append_audit(entry jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  tail text;
  record jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(3445721, 2);
  SELECT hash INTO tail FROM moil.audit_log ORDER BY id DESC LIMIT 1;
  tail := coalesce(tail, repeat('0', 64));
  record := entry || jsonb_build_object(
    'timestamp', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );
  INSERT INTO moil.audit_log (payload, previous_hash, hash)
  VALUES (record, tail, encode(sha256(convert_to(tail || record::text, 'UTF8')), 'hex'));
END;
$$;
REVOKE ALL ON FUNCTION moil.append_audit(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.append_audit(jsonb) TO moil_runtime;

-- No identity state survives a transaction in the pooled runtime connection.
CREATE FUNCTION moil.actor_role() RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT current_setting('moil.actor_role', true)
$$;
CREATE FUNCTION moil.actor_org() RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT nullif(current_setting('moil.actor_org', true), '')::uuid
$$;
CREATE FUNCTION moil.actor_id() RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT nullif(current_setting('moil.actor_id', true), '')::uuid
$$;

ALTER TABLE moil.organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.organisations FORCE ROW LEVEL SECURITY;
CREATE POLICY organisations_read ON moil.organisations FOR SELECT TO moil_runtime
USING (moil.actor_role() IN ('super_admin','admin') OR id = moil.actor_org());
CREATE POLICY organisations_create ON moil.organisations FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin'));

ALTER TABLE moil.stations ENABLE ROW LEVEL SECURITY;
ALTER TABLE moil.stations FORCE ROW LEVEL SECURITY;
CREATE POLICY stations_read ON moil.stations FOR SELECT TO moil_runtime
USING (
  moil.actor_role() IN ('super_admin','admin')
  OR (
    moil.actor_role() = 'station_manager'
    AND EXISTS (
      SELECT 1 FROM moil.station_assignments a WHERE a.user_id = moil.actor_id() AND a.station_id = stations.id
    )
  )
);
CREATE POLICY stations_create ON moil.stations FOR INSERT TO moil_runtime
WITH CHECK (moil.actor_role() IN ('super_admin','admin'));

GRANT SELECT, INSERT ON moil.organisations, moil.stations, moil.station_assignments TO moil_runtime;
GRANT SELECT, INSERT ON moil.users TO moil_runtime;
GRANT UPDATE (status,password_hash,mfa_secret,mfa_last_step,verified_at) ON moil.users TO moil_runtime;
GRANT SELECT, INSERT ON moil.invitations TO moil_runtime;
GRANT UPDATE (pending_mfa_secret,accepted_at,token_hash,expires_at) ON moil.invitations TO moil_runtime;
GRANT SELECT, INSERT, DELETE ON moil.sessions TO moil_runtime;
GRANT UPDATE (last_seen_at) ON moil.sessions TO moil_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON moil.rate_buckets TO moil_runtime;
