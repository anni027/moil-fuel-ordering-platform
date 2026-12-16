-- Station managers need to see the company on a booking so they can verify
-- the vehicle, driver and company after entering the collection code.
CREATE POLICY organisations_station_read ON moil.organisations FOR SELECT TO moil_runtime
USING (moil.actor_role() = 'station_manager' AND EXISTS (
  SELECT 1 FROM moil.booking_tickets t
  JOIN moil.station_assignments a ON a.station_id = t.station_id
  WHERE t.org_id = organisations.id AND a.user_id = moil.actor_id()
));
