-- The certificate now carries the captured photos and signature, so reading
-- the sealed payload follows the same access as the collection record itself:
-- operators, the owning organisation, and managers assigned to its station.
-- The raw evidence workspace still asks for the Super Admin role in the API.
CREATE OR REPLACE FUNCTION moil.collection_evidence_bytes(p_collection uuid) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT e.sealed_evidence
  FROM moil.fuel_collection_evidence e
  JOIN moil.fuel_collections f ON f.id = e.collection_id
  WHERE e.collection_id = p_collection AND (
    moil.actor_role() IN ('super_admin','admin')
    OR (moil.actor_role() IN ('org_admin','org_booker','org_finance','org_viewer')
      AND f.org_id = moil.actor_org())
    OR (moil.actor_role() = 'station_manager' AND EXISTS (
      SELECT 1 FROM moil.station_assignments a
      WHERE a.station_id = f.station_id AND a.user_id = moil.actor_id()))
  )
$$;
REVOKE ALL ON FUNCTION moil.collection_evidence_bytes(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.collection_evidence_bytes(uuid) TO moil_runtime;

-- The notification worker has no actor identity. This helper policy applies
-- only while a SECURITY DEFINER function runs as its owner.
CREATE POLICY fuel_collection_evidence_helper_read ON moil.fuel_collection_evidence
  FOR SELECT TO CURRENT_USER USING (true);

-- Return the sealed payload with the document metadata for a claimed email.
-- The worker opens it at send time; it never becomes queryable by the runtime.
DROP FUNCTION IF EXISTS moil.collection_email_document_details(bigint);
CREATE FUNCTION moil.collection_email_document_details(p_delivery bigint) RETURNS TABLE (
  "collectionId" uuid, certificate json, "certificateNo" text, "invoiceNo" text,
  "certificateSha256" text, "invoiceSha256" text,
  "postedAt" timestamptz, "actualMl" bigint, "grossCents" bigint,
  "photoSha256" text, "driverPhotoSha256" text, "signatureSha256" text, sealed bytea
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT f.id, json_build_object('ticketNo', f.certificate_snapshot ->> 'ticketNo',
    'stationName', f.certificate_snapshot ->> 'stationName', 'product', f.certificate_snapshot ->> 'product',
    'tankCode', f.certificate_snapshot ->> 'tankCode'),
    f.certificate_no, f.invoice_no, f.certificate_sha256, f.invoice_sha256,
    f.posted_at, f.actual_ml, f.gross_cents, f.photo_sha256, f.driver_photo_sha256, f.signature_sha256,
    e.sealed_evidence
  FROM moil.notification_deliveries d
  JOIN moil.notification_intents i ON i.id = d.intent_id
  JOIN moil.fuel_collections f ON f.id = i.entity_id AND f.org_id = i.org_id AND f.station_id = i.station_id
  JOIN moil.fuel_collection_evidence e ON e.collection_id = f.id
  WHERE d.id = p_delivery AND d.status = 'sending' AND d.recipient <> ''
    AND d.channel = 'email' AND i.channel = 'email' AND i.event = 'station.collection_posted'
$$;
REVOKE ALL ON FUNCTION moil.collection_email_document_details(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.collection_email_document_details(bigint) TO moil_runtime;
