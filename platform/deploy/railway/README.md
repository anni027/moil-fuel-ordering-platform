# Railway Singapore staging

This environment is for synthetic API testing from India. It is not hosted in
India: [Railway's closest published region](https://docs.railway.com/deployments/regions)
is Singapore (`asia-southeast1-eqsg3a`). Use the opt-in staging build to
connect the React portal to this API. Zambia remains the production target.

Every screen is synthetic-data only. The current USD prototype requires a
fresh private database if the previous ZMW staging database contains monetary
records. Migration `0013` refuses to change such a database. Leave the old
deployment and records intact until a separate USD staging setup is approved.

## Access

The API listens on container loopback only. Neither service needs a public
domain or TCP proxy. Use a Railway account with access to the staging project
and an SSH key registered with that account.

1. In the `staging` environment, select `api` and copy its **Service Instance
   ID** from the Railway command palette. The Service ID is different.
2. Start the [SSH tunnel](https://docs.railway.com/cli/ssh#forward-a-port-with-ssh--l):

   ```sh
   ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:8081:127.0.0.1:8081 <service-instance-id>@ssh.railway.com
   ```

3. In a separate terminal, request `http://127.0.0.1:8081/api/v1/health`.
   Expect `{"data":{"status":"ready"}}`. A deployment built with `-WithPortal`
   also serves its sign-in page at `http://127.0.0.1:8081/`. Use that same origin
   for writes, as described in the [API guide](../../README.md#try-the-api).
   Stop the tunnel when done.

From `platform/`, `node deploy/railway/smoke.mjs` checks readiness and verifies
that the API rejects unauthenticated access and writes from an incorrect origin.
For a build with the portal, add `--portal` to verify the entry point and
scripts are served and that the prototype service worker is not. Add
`--station` to check that the gate and code verification routes require sign-in.

The `postgres` service is reachable only via Railway's encrypted private
network or a Railway SSH session. The API uses `moil_app` and never receives
the database administrator password. Do not reuse staging credentials or copy
production data here. A single replica and volume are for testing, not HA or DR.

## Rebuild or redeploy

1. Create a dedicated project with a `staging` environment and two services:
   `api` (empty source) and `postgres` (image `postgres:16-bookworm`). Set
   both services to **one Singapore replica and no other regions** before
   starting them. Do not provision domains or proxies.
2. Before the first database deploy, mount a volume at `/var/lib/postgresql/data`.
   Set `PGDATA=/var/lib/postgresql/data/pgdata`, `POSTGRES_DB=moil_staging`, and
   `POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=scram-sha-256`.
   Set a fresh random `POSTGRES_PASSWORD` only on the database service.
3. From `platform/`, run `npm ci` and `npm test`. Open an SSH tunnel to the
   **Postgres** service instance using
   `ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:55436:127.0.0.1:5432 <service-instance-id>@ssh.railway.com`.
   Inject the administrator password locally as `MOIL_STAGING_ADMIN_PASSWORD`.
   For the first setup only, inject a separate 32-byte random hex password as
   `MOIL_STAGING_APP_PASSWORD` and run
   `node deploy/railway/prepare-db.mjs --initialize`. For existing databases
    omit `--initialize` to apply only compatible forward migrations. Do not
    use this step to replace or convert existing ZMW staging data. Clear the local
   secret variables and close the tunnel when done.
4. Set the API's `MOIL_DATABASE_URL` to
   `postgresql://moil_app:<app-password>@postgres.railway.internal:5432/moil_staging`.
   Set a separate 32-byte random base64url `MOIL_AUTH_KEY` and retain it across
   deploys. Use Railway variables or `railway variable set --stdin`; keep
   secrets out of command arguments, source and logs.
5. From `platform/`, run `pwsh -File deploy/railway/publish.ps1 -ProjectId <project-id>`.
   This uploads only the API build sources. To include the React staging
   portal, first run `npm ci` at the repo root and then pass `-WithPortal` to
   the publisher. It ships only the built HTML and assets, never the prototype
   server or its service worker. Verify the region and run readiness over SSH.
   An active Railway deployment alone does not prove that the API is healthy.

## Invite a synthetic administrator

With the database tunnel open and `MOIL_STAGING_ADMIN_PASSWORD` set locally
as above, run from `platform/`:

```sh
node deploy/railway/prepare-db.mjs --bootstrap staging-owner@example.test "Staging Owner"
```

Run this in a private terminal: it prints a one-time invitation token. Give
it to the authorised staging tester via a private channel, disable the local
secret variable, and close the database tunnel. The tester can activate it
over the API or the staging portal. Rerunning the command reissues a pending
invitation; it will not replace an active administrator.
