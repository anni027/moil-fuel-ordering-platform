-- Moving an Organisation Admin between organisations updates users.org_id,
-- which the runtime column grant did not include.
GRANT UPDATE (org_id) ON moil.users TO moil_runtime;
