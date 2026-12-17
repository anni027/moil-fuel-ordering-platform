-- Evidence payloads stay sealed from the runtime role. This function is the
-- only read path: it returns one collection's sealed bytes to a Super Admin.
CREATE FUNCTION moil.collection_evidence_bytes(p_collection uuid) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.sealed_evidence FROM moil.fuel_collection_evidence e
  WHERE e.collection_id = p_collection AND moil.actor_role() = 'super_admin'
$$;
REVOKE ALL ON FUNCTION moil.collection_evidence_bytes(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.collection_evidence_bytes(uuid) TO moil_runtime;
