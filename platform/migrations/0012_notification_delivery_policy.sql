-- The delivery table uses FORCE ROW LEVEL SECURITY, so the owner also needs an
-- explicit policy for the security-definer claim and finish functions.
CREATE POLICY notification_delivery_helper_write ON moil.notification_deliveries
  FOR ALL TO CURRENT_USER USING (true) WITH CHECK (true);
