-- New collections use the booked volume and photo evidence without recording
-- numeric meter readings. Keep the readings on historical collections.
ALTER TABLE moil.fuel_collections
  ALTER COLUMN opening_meter_ml DROP NOT NULL,
  ALTER COLUMN closing_meter_ml DROP NOT NULL,
  ADD CHECK ((opening_meter_ml IS NULL) = (closing_meter_ml IS NULL)),
  ADD COLUMN driver_photo_bytes integer CHECK (driver_photo_bytes BETWEEN 1 AND 524288),
  ADD COLUMN driver_photo_width integer CHECK (driver_photo_width BETWEEN 1 AND 4096),
  ADD COLUMN driver_photo_height integer CHECK (driver_photo_height BETWEEN 1 AND 4096),
  ADD COLUMN driver_photo_sha256 text CHECK (driver_photo_sha256 ~ '^[0-9a-f]{64}$'),
  ADD CHECK (
    (driver_photo_bytes IS NULL AND driver_photo_width IS NULL
      AND driver_photo_height IS NULL AND driver_photo_sha256 IS NULL)
    OR (driver_photo_bytes IS NOT NULL AND driver_photo_width IS NOT NULL
      AND driver_photo_height IS NOT NULL AND driver_photo_sha256 IS NOT NULL
      AND driver_photo_width * driver_photo_height <= 8000000)
  );

ALTER TABLE moil.fuel_collection_evidence
  DROP CONSTRAINT fuel_collection_evidence_sealed_evidence_check,
  ADD CHECK (octet_length(sealed_evidence) BETWEEN 35 AND 1200000);

-- Apply the same collection window as the OTP and posting endpoints.
ALTER POLICY fuel_collections_insert ON moil.fuel_collections
WITH CHECK (moil.actor_role() = 'station_manager' AND posted_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.station_assignments a
    WHERE a.station_id = fuel_collections.station_id AND a.user_id = moil.actor_id())
  AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c WHERE c.ticket_id = fuel_collections.ticket_id)
  AND NOT EXISTS (SELECT 1 FROM moil.station_day_closures c WHERE c.station_day_id = fuel_collections.station_day_id)
  AND EXISTS (SELECT 1 FROM moil.collection_latest_code(ticket_id, NULL, NULL) l WHERE l.generation = fuel_collections.generation)
  AND EXISTS (SELECT 1 FROM moil.booking_otp_verifications v
    WHERE v.ticket_id = fuel_collections.ticket_id AND v.generation = fuel_collections.generation
    AND v.verified_at BETWEEN posted_at - interval '30 minutes' AND posted_at)
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t
    JOIN moil.tanks k ON k.id = fuel_collections.tank_id AND k.station_id = t.station_id AND k.product = t.product
    JOIN moil.station_days d ON d.id = fuel_collections.station_day_id AND d.station_id = t.station_id
    WHERE t.id = fuel_collections.ticket_id AND t.volume_ml = booked_ml AND fuel_collections.gross_cents <= t.gross_cents
      AND d.business_date = (posted_at AT TIME ZONE 'Africa/Lusaka')::date
      AND posted_at >= t.created_at
      AND posted_at < least(t.expires_at, t.window_end + interval '2 hours')));
