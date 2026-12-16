-- The worker has no station or organisation identity. Give it only the
-- document fields for a claimed collection email, never the sealed evidence.
CREATE POLICY fuel_collections_notification_helper_read ON moil.fuel_collections
  FOR SELECT TO CURRENT_USER USING (true);

CREATE FUNCTION moil.collection_email_document_details(p_delivery bigint) RETURNS TABLE (
  certificate json, "certificateNo" text, "invoiceNo" text,
  "certificateSha256" text, "invoiceSha256" text,
  "postedAt" timestamptz, "actualMl" bigint, "grossCents" bigint,
  "photoSha256" text, "driverPhotoSha256" text, "signatureSha256" text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT json_build_object('ticketNo', f.certificate_snapshot ->> 'ticketNo',
    'stationName', f.certificate_snapshot ->> 'stationName', 'product', f.certificate_snapshot ->> 'product',
    'tankCode', f.certificate_snapshot ->> 'tankCode'),
    f.certificate_no, f.invoice_no, f.certificate_sha256, f.invoice_sha256,
    f.posted_at, f.actual_ml, f.gross_cents, f.photo_sha256, f.driver_photo_sha256, f.signature_sha256
  FROM moil.notification_deliveries d
  JOIN moil.notification_intents i ON i.id = d.intent_id
  JOIN moil.fuel_collections f ON f.id = i.entity_id AND f.org_id = i.org_id AND f.station_id = i.station_id
  WHERE d.id = p_delivery AND d.status = 'sending' AND d.recipient <> ''
    AND d.channel = 'email' AND i.channel = 'email' AND i.event = 'station.collection_posted'
$$;
REVOKE ALL ON FUNCTION moil.collection_email_document_details(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION moil.collection_email_document_details(bigint) TO moil_runtime;
