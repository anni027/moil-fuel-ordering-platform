# Database backups and recovery

PostgreSQL runs as the `Postgres` service in `moil-staging` (US West). Backups
are managed by Railway rather than a cron container:

- **Point-in-time recovery (PITR)** is enabled: continuous WAL archiving into
  the project bucket `moil-backups` (sjc), so the database can be restored to
  any moment, not just a nightly snapshot.
- The automatic backup schedule keeps **daily, weekly and monthly** base
  backups.

## Inspecting state

```powershell
railway link -p <PROJECT_ID> -e production -s Postgres
railway postgres pitr status
railway postgres pitr schedule list
railway postgres pitr backup list
```

`pitr status` must read `PITR: on` and `Archive bucket: connected`. The live
coverage probe needs a registered SSH key and can read `unavailable` without
affecting the backup state.

## Taking an on-demand backup before a risky change

```powershell
railway postgres pitr backup create --name pre-migration
```

Do this before running a destructive migration or a data cleanup.

## Restoring

A PITR restore creates a **new** Postgres service; it never overwrites the
running database in place. That is deliberate: verify the restored copy, then
repoint the API and worker at it.

```powershell
# Restore to 30 minutes ago (RFC3339, local datetime or relative offsets work)
railway postgres pitr restore --at 30m
# Or a specific moment
railway postgres pitr restore --at "2026-12-10T12:00:00Z"
```

After the restore service is up:

1. Run the platform migrations against it (`npm run migrate` with
   `MOIL_OWNER_DATABASE_URL` pointed at the new service) and confirm
   `schema_migrations` matches.
2. Run `npm run audit:verify` to confirm the audit hash chain.
3. Sign in to the portal against the restored copy and spot-check bookings,
   collections and credit positions.
4. Point `MOIL_DATABASE_URL` (api and worker) at the restored service, redeploy
   the API, then redeploy the frontend so nginx resolves the new private IP.
5. Keep the old service stopped but intact until the client signs off.

## Manual logical dump (extra safety net)

The repository's migrations reproduce the schema, and a logical dump is useful
before destructive maintenance:

```powershell
railway connect Postgres --tunnel-only -P 5433
railway ssh -s Postgres -- "pg_dump -Fc -d moil_staging" > moil_staging.dump
```

`railway ssh` also allows a one-off `pg_restore` check into a scratch database.

## What is not backed up

- The Redis service only holds a recurring scheduler tick; nothing to restore.
- Railway service variables and deployment configuration live outside the
  database; keep a copy of the non-secret configuration in the repository docs.
- Secrets in backups are encrypted at rest by Railway's bucket storage, but a
  downloaded dump contains password hashes and encrypted MFA secrets: treat it
  like production data and delete it when no longer needed.
