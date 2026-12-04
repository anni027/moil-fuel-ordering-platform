# MOIL backend foundation

This is the new TypeScript/Fastify backend. It runs alongside the Express/SQLite
prototype and does not use its database, demo accounts, cookies, or API. The
default React build still points at the prototype. The opt-in staging portal
uses this API for sign-in, invitations and customer bookings. **Use synthetic
data only**, locally or in [private Railway staging](deploy/railway/README.md).
The API listens on loopback and refuses to start in production.

The implemented staging slice includes Super Admin bootstrap, role-scoped
invitations, unique email/phone login, TOTP for privileged accounts, session
listing and revocation, organisations, station assignments, tanks, record-once
daily tank openings with history, customer bookings with credit reservations,
station check-in with one-use code verification, atomic collection posting with
encrypted photo/signature evidence, printable staging documents, tanker
receipts, end-of-day closing and reconciliation, manually recorded USD payments,
organisation holds, assisted password reset, audit history, notification intents and
operator overview reports. It remains a private staging implementation, not a
production fuel-dispensing authorisation. For the remaining scope, see the
[delivery roadmap](../docs/plan/12-delivery-roadmap.md).

## Run locally

**Use a fresh private database for the USD prototype.** Migration `0013`
refuses to run if it finds legacy monetary data. Leave the old ZMW staging
database and deployment intact; the migration does not convert or relabel them.

Use Node.js 22 LTS or newer and a local PostgreSQL 16 or newer instance. Connect
with your local PostgreSQL administrator and create separate migration and runtime
logins. These are one-time commands for a new installation:

```sql
CREATE ROLE moil_runtime NOLOGIN;
CREATE ROLE moil_owner LOGIN;
CREATE ROLE moil_app LOGIN IN ROLE moil_runtime;
CREATE DATABASE moil_dev OWNER moil_owner;
```

In `psql`, set passwords using `\password moil_owner` and `\password moil_app`.
Use different passwords. Percent-encode special characters when placing them in
a connection URL. Do not give the runtime account ownership, superuser rights,
or permission to bypass row-level security.

From `platform/`:

1. Run `npm ci` and `npm run build`.
2. Copy `.env.example` to `.env`. Set the database URLs. Run the key generator
   shown in `.env.example` and set `MOIL_AUTH_KEY`. Keep the env file out of git and
   keep the same key across restarts; changing it without migrating the data
   makes enrolled TOTP factors unreadable.
3. Run `npm run migrate`. Migration files are checksum-verified; add a new
   migration rather than modifying an applied one.
4. Run `npm run bootstrap -- owner@example.test "Local Super Admin"`. Keep the
   printed `activationToken` private. Rerunning the command with the same login
   while the invitation is pending replaces its token; it cannot replace an
   active Super Admin.
5. Run `npm start`. Check `http://127.0.0.1:8081/api/v1/health` for readiness.
   `/healthz` checks only whether the process is responding.

To use the React staging portal locally, set `MOIL_ORIGIN=http://127.0.0.1:5173`
in the backend process. With `VITE_MOIL_PLATFORM=1`, run
`npm run dev:web -- --host 127.0.0.1 --strictPort` at the repo root.
Open `http://127.0.0.1:5173`. The staging Vite proxy uses port 8081;
the default build and dev server still use the prototype.

The private portal exposes role-scoped screens: fuel ordering and tickets for
customer roles; station day, evidence and collection for Station Managers;
Reports, Credit, Rates, Payments, Controls and Directory for operators; and a
Team tab for organisation admins. An Admin can set limits directly by default.
Set `MOIL_DUAL_CREDIT_APPROVAL=1` to require a second operator. The Reports
screen includes the audit and notification delivery logs.

## Try the API

Use a local REST client with a cookie jar. Keep requests and responses containing
credentials out of saved collections or logs. For writes, send `Origin:
http://127.0.0.1:8081` (or your exact `MOIL_ORIGIN`), `X-Requested-With: moil`, and
`Content-Type: application/json` for JSON bodies. The paths below are relative
to `/api/v1`; successes with a body return `{ "data": ... }`.

1. **Activate.** `POST /auth/invitations/prepare` with `{"token":"<activationToken>"}`.
   If `mfaRequired` is true, import the returned `otpAuthUri` into a test
   authenticator. `POST /auth/invitations/accept` with `token`, a new `password`,
   and the current authenticator `code` if required. Success is `204`. The token
   cannot be reused. Never share the authenticator URI or put it into an online QR
   generator.
2. **Sign in.** `POST /auth/login` with `identifier` and `password`. If `step`
   is `mfa_verify`, wait for a fresh authenticator code and send it as a string
   to `POST /auth/mfa/verify` with the temporary cookie from login. Use the rotated
   cookie for subsequent calls. `GET /auth/me` returns the signed-in identity.
3. **Set up staff and customers.** `POST /users` with `identifier`, `name`,
   and `role`. A Super Admin can invite an `admin`. An Admin can create a
    station and invite a `station_manager` with exactly one entry in `stationIds`, or create an
   organisation and invite its first `org_admin` with `orgId`. The organisation
   admin can invite additional users in that organisation. Activate each user
   with their own token. Invitation creation returns the token to the inviter
   for private handoff in this local build; no provider sends it.
4. **Open the tanks.** Create one or more tanks as Admin. As the assigned Station
   Manager, request `/station/day/today?stationId=<id>`. If `requiresOpening` is
   true, take the readings and submit the returned `businessDate` and one
   reading per tank. All quantities are integer millilitres (e.g. `2500000`
   means 2,500 L). An identical retry returns the existing day; a changed
   submission for an open day returns `409`.

| API | Input or behaviour |
|---|---|
| `GET /organisations`, `POST /organisations` | Create with `legalName`, `tpin` (10 digits as a string), `sector`, `province` and optional `whatsappOptIn` |
| `GET /organisations/:id`, `GET /organisations/:id/users` | Organisation and scoped user directory |
| `GET /users`, `POST /users/:id/invitations` | Operator directory and invitation reissue for permitted pending users |
| `PATCH /users/:id/station` | An operator assigns a Station Manager to exactly one station with `stationId`; changing it revokes their sessions |
| `POST /users/:id/password-reset` | A recently signed-in administrator issues a 30-minute token for an eligible active account |
| `POST /auth/password-reset/complete` | Send `token`, `password` and a fresh `code` if MFA is enrolled; consumes the token and revokes existing sessions |
| `GET /stations`, `POST /stations` | Create with `code`, `name`, `province` |
| `GET /stations/:id/tanks`, `POST /stations/:id/tanks` | Create with `code`, `product` (`DIESEL` or `PETROL`), `capacityMl` |
| `GET /station/day/today?stationId=<id>` | Lusaka business date, opening status and tank list |
| `POST /station/day/open` | `stationId`, `businessDate`, `readings: [{ tankId, observedMl }]` |
| `GET /station/day/history?stationId=<id>` | Past opening records; use `before` with the returned cursor for the next page |
| `POST /auth/logout` | Revokes the presented session and clears its cookie |

The organisation, user and station lists accept `after=<nextCursor>`.
The station date is calculated in `Africa/Lusaka`. No API can update or delete an
opening reading. For a Super Admin password reset, run
`npm run password:reset -- owner@example.test` with the migration login.
Verify the recipient's identity before sharing a reset token privately. Reset
does not remove or replace an authenticator.

## Book fuel

1. As an operator who signed in within the last ten minutes, `POST /rates` with
   `stationId`, `product`, `unitPriceCents` (USD per litre), `vatBp: 0` and
   `vatMode: "exclusive"`. `GET /rates` shows the latest
   published rate per station/product. Rates are versioned, and bookings keep the
   accepted version. This slice supports operator-published station rates only.
2. As a recently authenticated operator, `POST /credit/:orgId/limit` with
   `moneyCents`, `volumeMl`, and `reason`. When dual approval is enabled, a second operator lists requests at
   `GET /credit/:orgId/limit-requests` and applies one at
   `POST /credit/limit-requests/:id/approve` after a fresh login. A pending request
   does not unlock credit. `GET /credit/me` shows a customer's approved limit,
   reserved amount, and available amount in USD cents and millilitres.
3. As an organisation admin or booker, `POST /tickets/preview` with `stationId`,
   `product`, `volumeMl`, `windowStart`, `windowEnd` (timestamps with an offset),
   `vehicleRef` (registration), and `driverName`. Send the same fields plus the
   returned `rate.id` as `rateId` to `POST /tickets`, with two synthetic
   references, `driverIdRef` and `driverLicenceRef` (for example, `SYN-ID-01`
   and `SYN-LIC-01`). Do not send real credentials. Use an `Idempotency-Key`
   header (a fresh UUID for each new booking) and retain it for retries.
   The server rechecks price and both credit limits before reserving credit.
4. Save the one-time code privately when the ticket is first issued. Retries
   return the ticket without the code. An organisation admin or the ticket's
   creator can issue a replacement with `POST /tickets/:id/otp/regenerate` and a
   new idempotency key. Codes aren't sent by email or WhatsApp.
5. `GET /tickets` and `GET /tickets/:id` show status; an assigned Station Manager
   uses `GET /station/queue?stationId=<id>`. `POST /tickets/:id/cancel` releases
   the reservation once. An uncollected booking currently expires four hours
   after its window ends and no longer reserves credit.

The credit view reflects the approved limit, open reservations, collection
charges and recorded payments. The money limit plus recorded payments, less
charges and open reservations, determines available monetary credit. The
volume limit caps simultaneous reservations, not cumulative purchases.

## Verify a collection at the station

Use synthetic records. Sign in as an assigned Station Manager and open the
station day. Call `POST /station/gate-check` with `stationId`, `ticketRef`
(ticket ID or displayed number), `vehicleRef`, `driverName`, `companyName`,
`driverIdRef`, and `driverLicenceRef`. The identity must match the booking and the
organisation's legal name; older tickets without credential references cannot
pass the check. The window allows 30 minutes early and two hours late.

Call `POST /station/otp/verify` with `stationId`, `ticketId`, and the six-digit
`code`. Five wrong attempts lock the ticket for 15 minutes, even if the
customer replaces the code or a different manager signs in. A verified code
cannot be used again. Replacing it invalidates the previous verification.

Both endpoints return `dispensingAuthorized: false`. The status response is not a
dispensing instruction; the staging portal must show that limitation to staff.

## Post a collection

As the same Station Manager who verified the current code within the last 30
minutes, call `POST /station/collections` with an `Idempotency-Key` and:

```json
{
  "stationId": "…",
  "ticketId": "…",
  "tankId": "…",
  "openingMeterMl": 400000,
  "closingMeterMl": 410000,
  "photoBase64": "<canonical baseline JPEG, no data URL prefix>",
  "signature": [[[12, 20], [150, 300], [430, 400]]],
  "declaration": true
}
```

The photo must be a complete single-scan baseline JPEG of at most 512 KiB; the
signature is bounded vector strokes with integer coordinates from 0 to 1000.
The request is rejected if the ticket is cancelled, collected, expired, outside
its window, the station day is closed, the organisation is hard-blocked, or
the tank product or book stock is insufficient. The meter difference must
equal the booked volume exactly. The charge uses the immutable booked rate.

The response includes `status: "collected"`, `actualMl`, `grossCents`,
`currency: "USD"`, `certificateNo` and `invoiceNo`. The collection row is the
stock debit and invoice charge; it cannot be edited or cancelled. The encrypted
photo and signature are bound to the collection ID and are not returned by the
API. Certificates and invoices are explicitly staging documents and are not
tax-authorised. An identical retry returns the same metadata; a different body
with the same key returns `409 IDEMPOTENCY_CONFLICT`.

Download the A5 ticket at `GET /tickets/:id/print`. Download the certificate
or no-VAT statement at `GET /tickets/:id/collection/documents/certificate`
or `GET /tickets/:id/collection/documents/invoice`. Station Managers use the
corresponding `/station/collections/:id/documents/:kind` route. Ticket QR codes
encode the ticket number. Certificate and statement QR codes point at private
API records and require reachability and a signed-in, authorised client. No
QR code contains the collection OTP.

## Close and reconcile the day

- `POST /station/receipts` records a tanker delivery with `stationId`, `tankId`,
  `volumeMl`, `reference` and an `Idempotency-Key`. Receipts cannot exceed tank
  capacity or be added after closing.
- `POST /station/day/:id/close` requires one closing reading for every tank and
  a note when any tank is outside tolerance. Closing is append-only.
- `GET /station/day/:id/reconciliation?stationId=<id>` returns opening, receipts,
  dispensed volume, expected closing, observed closing, variance and status.
- An Admin resolves a variance once with `POST /station/day/:id/reconciliation/resolve`
  after a fresh login. A resolution is an appended record, not an edit.

The book formula is opening plus receipts minus collected volume. The tolerance
is 0.5% with an exact one-litre denominator floor. Variance events create
operator notification intents.

## Payments and holds

Payments are made outside the portal. A recently signed-in operator records
test payments with `POST /organisations/:id/payments`, an `Idempotency-Key`,
and `{"reference":"SYN-PAY-001","amountCents":12500}`. A record raises
organisation credit without allocating to specific invoices. Retrying the
same key and body returns the existing record; a reference cannot be recorded
twice for one organisation. Organisation admins and finance users can list
their own records with `GET /organisations/:id/payments`. No payments are
accepted, transmitted or verified with a provider.

`POST /organisations/:id/hold` with `active: true` stops new bookings but
allows existing tickets to collect. A Super Admin can set `hardBlock: true`
to cancel open tickets and release their reservations. Releasing the hold does
not reopen cancelled tickets. Neither action moves money.

Drivers and vehicles are blocked through append-only
`POST /organisations/:id/blacklist` entries with a `driver` or `vehicle` scope.
Matching ignores case, spacing and punctuation. An effective entry rejects new
bookings and gate checks with `DRIVER_BLACKLISTED` or `VEHICLE_BLACKLISTED`;
`GET /organisations/:id/blacklist` returns the latest entry per reference.

The older customer submission, invoice allocation and statement import
endpoints are not exposed by the running prototype.

## Operator reports and sessions

- `GET /admin/overview` shows recent volume and gross sales, leading stations,
  and per-organisation outstanding, reserved and available credit.
- `GET /admin/reports/demographics`, `/admin/reports/ageing` and
  `/admin/reports/station-performance` return sector/province demographics,
  invoice-age buckets and per-station performance. Since manual payments are
  not applied to invoices, invoice-age totals do not represent net org credit.
- `GET /admin/exports/:report.csv` streams the same aggregates as an audited CSV
  with formula-injection protection.
- `GET /admin/audit` and `GET /admin/notification-intents` page through the
  hash-chained audit history and queued notification intents.
- `GET /admin/notification-deliveries` shows delivery attempts and provider
  errors. Intents stay queued until the worker runs with configured transports.
- `GET /auth/sessions` lists the caller's active sessions without token hashes.
  `DELETE /auth/sessions/:id` revokes one session and `POST /auth/logout-all`
  revokes every session for the account.

## Notification worker

`npm run worker` claims queued intents once and exits; `npm run worker:loop`
processes continuously. Add `-- --dry-run` to log without sending.
Transports default to `disabled`. Set `MOIL_EMAIL_TRANSPORT=graph` with
`MOIL_GRAPH_TENANT_ID`, `MOIL_GRAPH_CLIENT_ID`, `MOIL_GRAPH_CLIENT_SECRET` and
`MOIL_GRAPH_SENDER`, and `MOIL_WHATSAPP_TRANSPORT=cloud` with
`MOIL_WHATSAPP_TOKEN` and `MOIL_WHATSAPP_PHONE_NUMBER_ID` to enable delivery.

## Verify the implementation

- `npm test`: TypeScript build and unit tests.
- `npm run test:integration`: use a separate, disposable `moil_test` database on
  loopback. As PostgreSQL administrator run `CREATE DATABASE moil_test OWNER
  moil_owner;`, then set the two `MOIL_TEST_*_URL` values in `.env`. The tests
  require an empty `moil` schema namespace (no schema named `moil`); they apply
  and remove their own schema and use the restricted runtime role to check
  permissions and tenant isolation.
- `npm run audit:verify`: verify audit hashes and links with the migration
  login. This is not an external audit anchor.
- `npm run prune`: remove expired local sessions and rate-limit buckets.

## Limits before deployment

Authentication uses PostgreSQL for shared session and rate-limit state in this
slice. SQL row-level security covers organisations and station operations; the
private identity tables are used by the authentication service, and directory
routes enforce user scope explicitly. Only use the two provisioned database roles
as documented. Production needs verified automated invitation delivery, a
verified recovery channel (including lost MFA), CAPTCHA, HTTPS with secure cookies, an external audit anchor, a
provider-backed notification delivery with consent, verified recipients and
operational monitoring,
production payment methods and reconciliation sign-off, tax-authorised
certificates and invoices, managed encrypted evidence storage with retention and
access review, tablet/offline station UX, and the agreed Zambian hosting and
failover setup. The current certificates, invoices, references and payments are
synthetic and must not be used for real fuel, tax or money movement. See the
[Africa launch checklist](../docs/plan/14-africa-launch.md) for the Railway
region constraint and remaining release gates.
