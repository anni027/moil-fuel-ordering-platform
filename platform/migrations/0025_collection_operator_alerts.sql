CREATE OR REPLACE FUNCTION moil.enqueue_audit_notification() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  action text := NEW.payload ->> 'action';
  target uuid;
  org uuid;
  station uuid;
  customer boolean;
  operator_alert boolean;
  code_issued boolean;
BEGIN
  customer := action IN ('ticket.booked','ticket.cancelled','station.gate_checked','station.otp_verified',
    'station.collection_posted','payment.verified');
  operator_alert := action IN ('ticket.booked','station.otp_locked','station.reconciliation_variance',
    'payment.submitted','station.collection_posted');
  code_issued := action IN ('ticket.booked','ticket.otp_regenerated');
  IF NOT (coalesce(customer, false) OR coalesce(operator_alert, false) OR code_issued) THEN RETURN NEW; END IF;
  target := (NEW.payload ->> 'entityId')::uuid;
  org := coalesce(NEW.payload #>> '{detail,orgId}', NEW.payload ->> 'orgId')::uuid;
  station := (NEW.payload #>> '{detail,stationId}')::uuid;
  IF org IS NULL AND action IN ('ticket.cancelled','station.gate_checked','station.otp_verified','station.otp_locked','ticket.otp_regenerated') THEN
    SELECT t.org_id INTO org FROM moil.booking_tickets t WHERE t.id = target;
  END IF;
  IF station IS NULL AND action = 'ticket.otp_regenerated' THEN
    SELECT t.station_id INTO station FROM moil.booking_tickets t WHERE t.id = target;
  END IF;
  INSERT INTO moil.notification_intents (audit_id,event,entity_id,org_id,station_id,audience,channel)
  SELECT NEW.id,action,target,org,station,audience,channel
  FROM (VALUES ('organisation', customer AND org IS NOT NULL), ('operators', operator_alert)) a(audience, enabled)
  CROSS JOIN (VALUES ('email'), ('whatsapp'), ('sms')) c(channel)
  WHERE a.enabled;
  INSERT INTO moil.notification_intents (audit_id,event,entity_id,org_id,station_id,audience,channel)
  SELECT NEW.id,'ticket.code_issued',target,org,station,'booker',channel
  FROM (VALUES ('email'), ('whatsapp'), ('sms')) c(channel)
  WHERE code_issued AND org IS NOT NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION moil.enqueue_audit_notification() FROM PUBLIC;
