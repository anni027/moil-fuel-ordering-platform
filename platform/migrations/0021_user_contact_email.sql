-- Users whose sign-in identifier is a phone number can carry a contact email
-- so invitations and account messages can still reach them by email.
ALTER TABLE moil.users ADD COLUMN contact_email text;
GRANT UPDATE (contact_email) ON moil.users TO moil_runtime;
