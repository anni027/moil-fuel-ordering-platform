-- Re-entering a still-valid collection code after discarding a draft must
-- refresh the existing verification (including its 30-minute posting window)
-- rather than inserting a duplicate row. Only station managers assigned to the
-- ticket's station may refresh a verification, and only while the ticket is
-- neither collected nor cancelled.
GRANT UPDATE (station_day_id, verified_by, verified_at)
  ON moil.booking_otp_verifications TO moil_runtime;

CREATE POLICY collection_verification_update ON moil.booking_otp_verifications FOR UPDATE TO moil_runtime
USING (
  moil.actor_role() = 'station_manager'
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
    WHERE t.id = booking_otp_verifications.ticket_id AND a.user_id = moil.actor_id())
  AND NOT EXISTS (SELECT 1 FROM moil.fuel_collections f
    WHERE f.ticket_id = booking_otp_verifications.ticket_id)
  AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c
    WHERE c.ticket_id = booking_otp_verifications.ticket_id)
)
WITH CHECK (
  moil.actor_role() = 'station_manager'
  AND verified_by = moil.actor_id()
  AND EXISTS (SELECT 1 FROM moil.booking_tickets t JOIN moil.station_assignments a ON a.station_id = t.station_id
    WHERE t.id = booking_otp_verifications.ticket_id AND a.user_id = moil.actor_id())
  AND NOT EXISTS (SELECT 1 FROM moil.fuel_collections f
    WHERE f.ticket_id = booking_otp_verifications.ticket_id)
  AND NOT EXISTS (SELECT 1 FROM moil.booking_cancellations c
    WHERE c.ticket_id = booking_otp_verifications.ticket_id)
);
