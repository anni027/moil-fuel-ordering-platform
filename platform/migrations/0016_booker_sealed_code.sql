-- The sealed collection code is only reachable through a function that re-checks
-- the booker, so the runtime role cannot SELECT it for every organisation row it
-- can see. The auth key still remains the real confidentiality boundary.

REVOKE SELECT (sealed_code) ON moil.booking_codes FROM moil_runtime;

CREATE FUNCTION moil.booker_sealed_code(p_ticket uuid) RETURNS TABLE (
  generation integer, sealed_code bytea
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.generation AS generation, c.sealed_code AS sealed_code
  FROM moil.booking_codes c
  JOIN moil.booking_tickets t ON t.id = c.ticket_id
  WHERE c.ticket_id = p_ticket
    AND t.org_id = moil.actor_org()
    AND t.created_by = moil.actor_id()
  ORDER BY c.generation DESC
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION moil.booker_sealed_code(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.booker_sealed_code(uuid) TO moil_runtime;
