# Railway notification worker (US West)

Run `notification-worker` as a separate, headless service in the same Railway
project **and environment** as `frontend`, `api`, and `postgres`. Use
[US West Metal (`us-west2`)](https://docs.railway.com/deployments/regions) for
those services in the target environment. This is a synthetic-data staging setup,
even if the Railway environment is named `production`. It is not a migration
plan for the existing Singapore deployment or its database volume.

The worker image runs `node dist/notification-worker.js --loop` as the non-root
`node` user. It has no web server, public domain, TCP proxy, HTTP health check,
cron schedule, or volume. The image contains the worker and its TypeScript
import dependencies, not the API entry point or frontend assets. PostgreSQL
owns the outbox, delivery attempts, and retries. Redis schedules an empty
recurring job that wakes the worker; no notification data is stored in Redis.
Without a Redis URL, `--loop` uses a local timer for development.

## Verify locally without Railway access

From `platform/` in PowerShell 7, with Docker running in Linux container mode:

```powershell
$context = Join-Path ([IO.Path]::GetTempPath()) "moil-worker-check-$([guid]::NewGuid())"
./deploy/railway/publish-worker.ps1 -StageDirectory $context
docker build --tag moil-notification-worker:local $context
docker image inspect moil-notification-worker:local --format '{{json .Config.Cmd}} {{.Config.User}}'
docker run --rm --network none moil-notification-worker:local node --check dist/notification-worker.js
docker run --rm --network none moil-notification-worker:local
```

The image inspection should show `["node","dist/notification-worker.js","--loop"]`
and `node`. The syntax check should exit zero. The final command should exit
nonzero and report missing `MOIL_DATABASE_URL`. No Railway CLI, database, or
delivery credentials are needed for these checks. Remove the temporary build
context after verification.

## Configure the private service before an approved deploy

1. Create an empty service named `notification-worker`. Set one replica in
   `us-west2` and no other regions. Leave Start Command unset to use the Docker
   command, leave the HTTP health check unset, and keep overlapping deployments
   disabled. Set restart policy to **On Failure**. Do not enable Serverless
   sleeping for the polling process.
2. Apply the platform migrations through the existing database administration
   workflow before deploying the worker. The
   [notification migration](../../migrations/0010_notification_delivery.sql)
   grants queue functions to `moil_runtime`; use the restricted `moil_app` login
   on `postgres.railway.internal:5432/moil_staging`, not the database owner.
   Set `MOIL_DATABASE_URL` only in Railway variables. If `api.MOIL_DATABASE_URL`
   already holds that restricted private URL and can be referenced, use
   `${{api.MOIL_DATABASE_URL}}` as the worker variable value. Do not use a
   public/proxy URL or reference the database template's administrator URL.
3. Provision private Redis in the same US West environment. In the worker's
   Railway variables, point `MOIL_NOTIFICATION_REDIS_URL` at the Redis service's
   private URL via a variable reference. Do not configure a public TCP proxy.
4. Start with `MOIL_EMAIL_TRANSPORT=disabled`, `MOIL_WHATSAPP_TRANSPORT=disabled`
   and `MOIL_SMS_TRANSPORT=disabled`; the loop stays paused. Do not give the
   worker `MOIL_AUTH_KEY`, owner credentials, or unnecessary provider secrets.
   Keep any later provider credentials scoped to the worker's Railway variables,
   never in source, Docker build arguments, CLI arguments, or logs.

   Supported transports (all read from Railway variables only):

   | Channel | `MOIL_*_TRANSPORT` | Credentials |
   | --- | --- | --- |
   | Email | `graph` | `MOIL_GRAPH_TENANT_ID`, `MOIL_GRAPH_CLIENT_ID`, `MOIL_GRAPH_CLIENT_SECRET`, `MOIL_GRAPH_SENDER` |
   | Email | `sendgrid` | `MOIL_SENDGRID_API_KEY`, `MOIL_SENDGRID_FROM` |
   | Email | `brevo` | `MOIL_BREVO_API_KEY`, `MOIL_BREVO_FROM` (sender must be verified in Brevo; API keys are IP-allowlisted in Brevo security settings) |
   | WhatsApp | `cloud` (Meta) | `MOIL_WHATSAPP_TOKEN`, `MOIL_WHATSAPP_PHONE_NUMBER_ID` |
   | WhatsApp | `twilio` | `MOIL_TWILIO_ACCOUNT_SID`, `MOIL_TWILIO_AUTH_TOKEN`, `MOIL_TWILIO_WHATSAPP_FROM` |
   | SMS | `twilio` | `MOIL_TWILIO_ACCOUNT_SID`, `MOIL_TWILIO_AUTH_TOKEN`, `MOIL_TWILIO_SMS_FROM`, optional `MOIL_TWILIO_SMS_ORDER_TEMPLATE` (trial accounts: order events send this predefined template body, e.g. `sms_order_confirmation`, instead of custom text) |

   Proactive WhatsApp copy outside the 24-hour customer window needs approved
   templates on the provider side; a trial Twilio account only reaches verified
   numbers.

   Collection-code messages (`ticket.code_issued`) additionally need
   `MOIL_AUTH_KEY` on the worker, set to the same value as on `api`: the worker
   unseals the booker's code at send time and never sees plaintext at rest.
   Without it (or with a wrong key) those deliveries are recorded as `skipped`
   with `code_unavailable` instead of failing the loop. Treat the key as a
   production secret: it also protects authenticator secrets in the database.
5. After verifying the target project and environment in the dashboard, an
   authorized operator can upload only the worker build context from `platform/`.
   The script requires an explicit project ID and environment and fixes the
   destination service to `notification-worker`. It cannot publish the API or
   frontend.

   ```powershell
   ./deploy/railway/publish-worker.ps1 -ProjectId 'PROJECT-GUID' -Environment 'ENVIRONMENT-NAME'
   ```

## Verify the deployed worker

Check the worker's deployment region, replica count, lack of public networking,
and startup logs. Expect `notification_worker_started` with both transports
disabled, `scheduler: "redis"`, and `paused: true`. Startup alone does not
demonstrate queue processing.

For a functional check, set **all** transports to `dry-run` only against a
synthetic staging database, enqueue a synthetic notification through the app,
and confirm its delivery reaches `simulated` in the operator delivery view
without sending a real message. `dry-run` writes queue state; if only one
transport is set to `dry-run`, deliveries for the disabled channels can be marked
`skipped`. Restore the transports to `disabled` after the check. If a worker
fails to start or repeatedly fails batches, inspect its logs and verify the
private PostgreSQL URL, runtime role and applied migrations; do not expose the
database to troubleshoot. To stop processing immediately, stop the worker
deployment without changing the API, frontend, or database services.
