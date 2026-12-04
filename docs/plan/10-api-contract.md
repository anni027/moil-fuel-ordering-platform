# 10 - API Contract

For the current USD prototype, use [section 16](#16-private-usd-prototype).
Sections 1–14 describe the target design; section 15 documents the legacy
ZMW staging release.

Base: `https://<host>/api/v1`
Content: `application/json; charset=utf-8`
Auth: session cookie (`moil_sid`, HttpOnly, Secure, SameSite=Strict)
CSRF: every non-GET request must send `x-requested-with: moil` and a matching
`Origin` host.

---

## 1. Conventions

### Requests

- All write bodies are validated against a schema; unknown fields are rejected.
- Money in requests/responses is **ngwee** (integer) plus a formatted string for
  display, e.g. `{ "grossNgwee": 162500000, "gross": "1,625,000.00" }`.
- Volume is **millilitres** (integer) plus `litres` string.
- Timestamps are ISO-8601 UTC with `Z`. Business dates are `YYYY-MM-DD` in
  Africa/Lusaka.
- `Idempotency-Key` is required on: ticket create/cancel, collection confirm,
  payment submit/verify, credit adjustments, rate changes, blacklist actions.

### Responses

```json
{ "data": { ... }, "meta": { "requestId": "req_01J..." } }
```

Lists:

```json
{
  "data": [ ... ],
  "page": { "nextCursor": "eyJpZCI6..." , "hasMore": true }
}
```

### Errors (RFC 7807)

```json
{
  "type": "https://moil.zm/errors/credit-insufficient",
  "title": "Credit insufficient",
  "status": 409,
  "code": "CREDIT_INSUFFICIENT",
  "detail": "Available 2,000,000.00 ZMK is below the required 3,250,000.00 ZMK.",
  "requestId": "req_01J...",
  "meta": {
    "limitZmk": 500000000, "usedZmk": 300000000, "reservedZmk": 0,
    "availableZmk": 200000000, "requiredZmk": 325000000,
    "shortfallZmk": 125000000,
    "availableLitres": 61538.46, "requiredLitres": 100000.0,
    "binding": "zmk"
  }
}
```

Error codes (stable, used by the UI):

```text
AUTH_REQUIRED, MFA_REQUIRED, MFA_SETUP_REQUIRED, PASSWORD_CHANGE_REQUIRED
FORBIDDEN, NOT_FOUND, VALIDATION_FAILED, RATE_LIMITED, CSRF_FAILED
CREDIT_INSUFFICIENT, RATE_CHANGED, STATION_NOT_ALLOWED, PRODUCT_NOT_ALLOWED
WINDOW_INVALID, TICKET_NOT_FOUND, WRONG_STATION, TICKET_STATE_INVALID
OTP_INVALID, OTP_EXPIRED, OTP_LOCKED, OTP_ALREADY_USED, TOKEN_EXPIRED
DAY_NOT_OPEN, TANK_READING_MISSING, STOCK_INSUFFICIENT
VARIANCE_REASON_REQUIRED, VARIANCE_OVERRIDE_REQUIRED, OVER_DELIVERY_BLOCKED
DUPLICATE_REFERENCE, SELF_APPROVAL_FORBIDDEN, SECOND_APPROVER_REQUIRED
BLACKLISTED, IDEMPOTENCY_CONFLICT, CONFLICT
```

### Rate limits

| Scope | Limit |
|---|---|
| Global per IP | 600/min |
| Login | 10/min per IP + per identifier, then lockout |
| CAPTCHA | 20/min per IP |
| OTP verify | 10/min per station user, 5 attempts per ticket |
| Payment submit | 20/hour per org |
| Export | 5/hour per user |
| Webhooks (inbound) | 300/min per provider |

Return `429` with `Retry-After`.

---

## 2. Auth and session

| Method | Path | Purpose |
|---|---|---|
| GET | `/auth/captcha` | Issue a human-check challenge |
| POST | `/auth/login` | Identifier + password + captcha -> session or next step |
| POST | `/auth/mfa/verify` | TOTP/recovery code -> session elevated |
| POST | `/auth/mfa/setup` | Begin enrolment (requires password + OOB code) |
| POST | `/auth/mfa/enable` | Confirm enrolment |
| POST | `/auth/mfa/disable` | Disable (not for mandatory roles) |
| POST | `/auth/mfa/recovery-codes` | Regenerate (step-up) |
| POST | `/auth/password/change` | Change own password |
| POST | `/auth/password/forgot` | Start reset |
| POST | `/auth/password/reset` | Complete reset with token |
| POST | `/auth/phone/verify` | Verify phone with OTP |
| GET | `/auth/me` | Current user, roles, permissions, scope, next step |
| POST | `/auth/logout` | End session |
| POST | `/auth/logout-all` | Revoke all sessions |
| GET | `/auth/sessions` | List active sessions |
| DELETE | `/auth/sessions/:id` | Revoke one |

Login response shape:

```json
{
  "data": {
    "step": "mfa_verify",
    "user": { "id": "USR-...", "name": "...", "roles": ["admin"] },
    "mfa": { "required": true, "enrolled": true }
  }
}
```

`step` is one of `done`, `mfa_verify`, `mfa_setup`, `password_change`,
`phone_verify`.

---

## 3. Organisations and users

| Method | Path | Permission |
|---|---|---|
| GET | `/organisations` | admin |
| POST | `/organisations` | admin |
| GET | `/organisations/:id` | scoped |
| PATCH | `/organisations/:id` | admin |
| POST | `/organisations/:id/hold` | admin |
| GET | `/organisations/:id/credit` | scoped |
| GET | `/organisations/:id/ledger` | scoped |
| GET | `/organisations/:id/ledger.csv` | scoped + export |
| GET | `/organisations/:id/users` | scoped |
| POST | `/organisations/:id/users` | org_admin/admin |
| GET | `/organisations/:id/vehicles` | scoped |
| POST | `/organisations/:id/vehicles` | org_fleet/admin |
| PATCH | `/vehicles/:id` | scoped |
| GET | `/organisations/:id/drivers` | scoped |
| POST | `/organisations/:id/drivers` | org_fleet/admin |
| PATCH | `/drivers/:id` | scoped |
| GET | `/users` | admin |
| POST | `/users` | hierarchical |
| PATCH | `/users/:id` | scoped |
| POST | `/users/:id/suspend` | scoped |
| POST | `/users/:id/reset-password` | scoped + step-up |
| POST | `/users/:id/reset-mfa` | scoped + step-up |
| GET | `/users/:id/activity` | scoped |
| GET | `/users/:id/sessions` | scoped |

---

## 4. Catalogue

| Method | Path | Purpose |
|---|---|---|
| GET | `/products` | List products |
| GET | `/stations` | List stations in scope |
| GET | `/stations/:id` | Station detail |
| POST | `/stations` | Create (admin) |
| PATCH | `/stations/:id` | Update (admin) |
| GET | `/stations/:id/tanks` | Tanks and current stock |
| POST | `/stations/:id/tanks` | Create tank |
| PATCH | `/tanks/:id` | Update capacity/threshold |
| POST | `/tanks/:id/calibration` | Upload calibration points |
| GET | `/rates` | Effective rates for the caller |
| POST | `/rates` | Create a rate card (step-up) |
| POST | `/rates/:id/approve` | Approve pending rate |
| GET | `/rates/history` | Rate history |

---

## 5. Tickets (customer)

| Method | Path | Purpose |
|---|---|---|
| POST | `/tickets/preview` | Price + credit + eligibility, no writes |
| POST | `/tickets` | Create (idempotent) |
| GET | `/tickets` | List, filter by status/date/station |
| GET | `/tickets/:id` | Detail |
| GET | `/tickets/:id/pdf` | Ticket PDF |
| POST | `/tickets/:id/otp/reveal` | Reveal OTP (audited) |
| POST | `/tickets/:id/otp/regenerate` | New OTP, invalidates tokens |
| POST | `/tickets/:id/reschedule` | New window |
| POST | `/tickets/:id/cancel` | Cancel, release reservation |
| POST | `/tickets/:id/dispute` | Open dispute |
| GET | `/tickets/:id/timeline` | Events |

Preview request:

```json
{
  "product": "DIESEL",
  "litres": 5000,
  "stationId": "STN-LSK-01",
  "windowStart": "2026-12-03T08:00:00+02:00",
  "windowEnd": "2026-12-03T12:00:00+02:00",
  "vehicleId": "VEH-...",
  "driverId": "DRV-..."
}
```

Preview response includes `rate`, `net`, `vat`, `gross`, `discountVsPump`,
`credit` (limit, used, reserved, available in both dimensions), `shortfall`,
`eligible` and `blockers[]`.

---

## 6. Station operations

| Method | Path | Purpose |
|---|---|---|
| GET | `/station/day/today` | Current day + `requiresOpening` |
| POST | `/station/day/open` | Opening readings (all tanks) |
| GET | `/station/day/:id` | Day detail |
| POST | `/station/day/:id/close` | Closing readings + submit |
| GET | `/station/day/:id/reconciliation` | Computed reconciliation |
| POST | `/station/day/:id/reconciliation/resolve` | Admin resolve |
| GET | `/station/day/history` | Past days |
| POST | `/station/receipts` | Record a tanker delivery |
| GET | `/station/receipts` | List |
| POST | `/station/tank-readings` | Spot reading or correction |
| GET | `/station/tanks` | Tanks + stock |
| GET | `/station/queue` | Tickets expected/checked in today |
| POST | `/station/gate-check` | Step 1 |
| POST | `/station/otp/verify` | Step 2 -> confirmation token |
| POST | `/station/collections` | Step 3-6 create + confirm (see below) |
| GET | `/station/collections/:id` | Detail |
| GET | `/station/collections/:id/certificate` | Certificate PDF |
| POST | `/station/collections/:id/dispute` | Raise an issue |

### Collection create + confirm

The implemented staging slice uses the single-request option described in
[section 15.2](#152-station-collection). The draft/confirm shape below is the
target production design and is not implemented. Either way, the important parts
are idempotency and an atomic transaction, not the URL shape.

```http
POST /api/v1/station/collections
{
  "ticketId": "TKT-...",
  "confirmationToken": "eyJ...",
  "tankId": "TNK-...",
  "openingMeterMl": 10450000,
  "closingMeterMl": 15450000,
  "rollover": false,
  "nozzle": "N2",
  "startedAt": "2026-12-03T08:41:00Z",
  "endedAt": "2026-12-03T08:52:00Z",
  "varianceReason": null,
  "evidence": {
    "meterPhotoKey": "upl/2026/12/03/abc.jpg",
    "meterPhotoSha256": "…",
    "signatureKey": "upl/2026/12/03/sig.png",
    "signatureSha256": "…",
    "attendantSignatureKey": "upl/…",
    "declaration": true
  }
}
```

`POST /station/collections/:id/confirm` with `Idempotency-Key` performs the atomic
commit and returns:

```json
{
  "data": {
    "collectionId": "COL-...",
    "ticketNo": "TKT-LSK-2026-000142",
    "dispensedMl": 5000000,
    "variancePct": 0,
    "invoice": { "id": "INV-...", "number": "INV-LSK-2026-000142", "grossNgwee": 162500000 },
    "certificate": { "id": "DOC-...", "status": "pending" },
    "notifications": { "queued": 6 }
  }
}
```

Alternatively expose a single `POST /station/collections` that does both. The
important part is the idempotency and the atomic transaction, not the URL shape.

---

## 7. Media

| Method | Path | Purpose |
|---|---|---|
| POST | `/media/upload-url` | Get a pre-signed upload URL + key |
| POST | `/media/complete` | Confirm upload, validate hash/type |
| GET | `/media/:key/url` | Short-lived signed download URL |
| DELETE | `/media/:key` | Delete an unlinked draft (limited window) |

Rules: content-type sniffed server-side; max 3 MB proof, 6 MB dip, 5 MB payment;
EXIF stripped; virus scan for PDFs; keys are random, never user-supplied.

---

## 8. Finance

| Method | Path | Purpose |
|---|---|---|
| GET | `/credit/me` | Own credit position |
| GET | `/credit/:orgId` | Admin view |
| POST | `/credit/:orgId/limit` | Set limit (step-up + 2nd approver) |
| POST | `/credit/:orgId/adjust` | Adjustment (step-up + 2nd approver) |
| GET | `/payments` | List (scope) |
| POST | `/payments` | Submit proof |
| GET | `/payments/:id` | Detail |
| GET | `/payments/:id/proof` | Signed proof URL |
| POST | `/payments/:id/verify` | Verify + post (step-up) |
| POST | `/payments/:id/reject` | Reject with reason |
| POST | `/payments/:id/request-info` | Ask for more |
| GET | `/invoices` | List with filters |
| GET | `/invoices/:id` | Detail |
| GET | `/invoices/:id/pdf` | PDF |
| POST | `/invoices/:id/credit-note` | Request credit note |
| GET | `/receipts` | List |
| GET | `/receipts/:id/pdf` | PDF |
| GET | `/ledger` | Ledger for scope |
| GET | `/ledger.csv` | Export |
| GET | `/reports/ageing` | Ageing summary/detail |
| GET | `/reports/credit-exposure` | Exposure table |

Payment submit:

```http
POST /api/v1/payments
{
  "amountNgwee": 200000000,
  "method": "bank_transfer",
  "reference": "ZANACO-889231",
  "valueDate": "2026-12-02",
  "payerName": "Kabwe Fuels Ltd",
  "proof": { "key": "upl/...", "sha256": "..." },
  "note": "December top-up"
}
```

---

## 9. Admin and dashboards

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin/overview` | Executive KPIs |
| GET | `/admin/stations/performance` | Per-station metrics |
| GET | `/admin/stations/leaderboard` | Top by litres / stock |
| GET | `/admin/credit/exposure` | Per-client credit |
| GET | `/admin/customers/demographics` | Segment aggregations |
| GET | `/admin/operations/live` | Live tickets and days |
| GET | `/admin/alerts` | Alert list |
| POST | `/admin/alerts/:id/ack` | Acknowledge |
| GET | `/admin/audit` | Search audit |
| GET | `/admin/audit/verify` | Verify chain |
| GET | `/admin/blacklist` | List |
| POST | `/admin/blacklist` | Create (step-up) |
| POST | `/admin/blacklist/:id/lift` | Lift |
| GET | `/admin/exports` | List exports |
| POST | `/admin/exports` | Start an export |
| GET | `/admin/settings` | Read settings |
| PATCH | `/admin/settings` | Update (super admin) |
| GET | `/admin/health/backup` | Backup/PITR status |
| GET | `/admin/notifications/deliveries` | Delivery log |
| POST | `/admin/notifications/test` | Test send |

All admin endpoints accept `from`, `to`, `stationId`, `orgId`, `product` filters
where meaningful, and return the filter echo in `meta`.

---

## 10. Live updates

`GET /api/v1/stream` (SSE):

- Auth required; max 5 connections per user.
- Events: `ticket.updated`, `collection.confirmed`, `day.updated`,
  `payment.updated`, `alert.created`, `notification.created`.
- Payloads carry ids, status and a version, never sensitive data.
- Heartbeat every 25 s; server closes the stream when the session goes idle.
- Client reconnects with `Last-Event-ID` and reloads the affected resource.

---

## 11. Webhooks (inbound)

| Path | Provider | Verification |
|---|---|---|
| `/webhooks/whatsapp` | Meta | `X-Hub-Signature-256` HMAC |
| `/webhooks/email` | Graph/SES | provider signature or shared secret |
| `/webhooks/payments` | aggregator (Phase 4) | signature + IP allowlist |

All are idempotent by provider message id, return `200` fast, and process
asynchronously.

## 12. Webhooks (outbound, Phase 5)

For customer ERP integration: `ticket.collected`, `invoice.issued`,
`payment.posted`, signed with HMAC and retried with backoff. Out of scope for
launch.

---

## 13. OpenAPI and SDK

- `openapi.yaml` is the source of truth, generated from the route schemas.
- CI fails if the spec and the routes disagree.
- A typed client is generated for the React app, replacing hand-written fetch
  wrappers.
- Postman/Bruno collection generated for QA.

---

## 14. Acceptance criteria

- Every endpoint has a schema, a permission, a scope test and an error contract.
- Every write that moves money or stock requires an idempotency key and is tested
  for double submission.
- Unknown fields in a request body return `422`, not silent acceptance.
- The OpenAPI spec matches the implementation in CI.
- No endpoint returns a raw stack trace, SQL error or internal path.
- `GET /api/v1/health` and `/healthz` are unauthenticated, cheap, and check
  dependencies.

---

## 15. Implemented private-staging contract

This section records the routes that exist in `platform/` today. Where it differs
from the aspirational shapes above, this section is authoritative for the current
code. All paths are under `/api/v1`, writes require the configured `Origin` and
`X-Requested-With: moil`, and successful bodies are wrapped in `{ "data": ... }`.
Certificates, invoices, payment references and evidence in this slice are
synthetic and must not be treated as tax or dispensing documents.

### 15.1 Sessions

| Method | Path | Behaviour |
|---|---|---|
| GET | `/auth/sessions` | Caller's active sessions; `current` flag; no token hashes |
| DELETE | `/auth/sessions/:id` | Revoke one of the caller's sessions |
| POST | `/auth/logout-all` | Revoke every session for the account |

### 15.2 Station collection

| Method | Path | Behaviour |
|---|---|---|
| POST | `/station/gate-check` | Verify ticket/vehicle/driver/company identity; returns `dispensingAuthorized: false` |
| POST | `/station/otp/verify` | Verify the current six-digit code once; returns `dispensingAuthorized: false` |
| POST | `/station/collections` | Atomic collection posting; requires `Idempotency-Key` |
| GET | `/station/collections/:id` | Scoped collection metadata |
| GET | `/tickets/:id/collection` | Customer/operator view of a ticket's collection |

`POST /station/collections` body:

```json
{
  "stationId": "uuid",
  "ticketId": "uuid",
  "tankId": "uuid",
  "openingMeterMl": 400000,
  "closingMeterMl": 408000,
  "varianceReason": "required when actualMl is below booked volume",
  "photoBase64": "canonical baseline JPEG, at most 512 KiB",
  "signature": [[[12, 20], [150, 300], [430, 400]]],
  "declaration": true
}
```

Response:

```json
{
  "data": {
    "id": "uuid",
    "ticketId": "uuid",
    "status": "collected",
    "actualMl": 8000,
    "grossNgwee": 26000,
    "currency": "ZMW",
    "certificateNo": "STG-CERT-…",
    "invoiceNo": "STG-INV-…",
    "postedAt": "2026-12-02T…"
  }
}
```

The same station manager must have verified the current code within 30 minutes.
The collection is rejected with `DAY_NOT_OPEN`, `DAY_CLOSED`,
`TICKET_NOT_OPEN`, `OUTSIDE_COLLECTION_WINDOW`, `ORGANISATION_ON_HOLD`,
`OTP_VERIFICATION_REQUIRED`, `PRODUCT_TANK_UNAVAILABLE`, `STOCK_INSUFFICIENT`,
`BOOKED_VOLUME_EXCEEDED`, `BOOKING_CHARGE_EXCEEDED`, `METER_INVALID`,
`PHOTO_INVALID`, `SIGNATURE_INVALID` or `IDEMPOTENCY_CONFLICT`. A collection is
terminal and cannot be cancelled or rotated.

### 15.3 Stock and reconciliation

| Method | Path | Behaviour |
|---|---|---|
| POST | `/station/receipts` | Append a tanker receipt; `Idempotency-Key` |
| POST | `/station/day/:id/close` | Append closing readings for every tank |
| GET | `/station/day/:id/reconciliation?stationId=…` | Book stock, observed stock, variance |
| POST | `/station/day/:id/reconciliation/resolve` | Admin resolves a variance once, fresh login |

Close body:

```json
{
  "stationId": "uuid",
  "readings": [{ "tankId": "uuid", "observedMl": 9797000 }],
  "note": "required when any tank is outside tolerance"
}
```

Tolerance is 0.5% of opening plus receipts, with an exact one-litre denominator
floor. Closing and receipts are append-only and cannot be added after the day is
closed. The book formula is `opening + receipts - collected volume`.

### 15.4 Payments and holds

| Method | Path | Behaviour |
|---|---|---|
| POST | `/payments` | Organisation admin/finance submits a synthetic `SYN-` payment; `Idempotency-Key` |
| GET | `/payments` | Own organisation, or all for operators; `after` cursor |
| GET | `/payments/:id` | Detail and receipt after verification |
| POST | `/payments/:id/verify` | Operator verifies after fresh login; FIFO allocation |
| POST | `/payments/:id/reject` | Operator rejects with a bounded reason |
| GET | `/organisations/:id/hold` | Current hold state |
| POST | `/organisations/:id/hold` | Operator sets `{ active, reason }` |
| GET | `/organisations/:id/blacklist` | Latest driver/vehicle entry per reference with `effective` |
| POST | `/organisations/:id/blacklist` | Operator appends `{ scope, reference, active, reason, expiresAt? }` |

Submission body:

```json
{
  "reference": "SYN-PAY-0001",
  "amountNgwee": 26000,
  "proofRef": "SYN-PROOF-0001",
  "currency": "ZMW",
  "method": "bank_transfer"
}
```

No credit is released before verification. The submitter cannot verify their own
payment. A payment that cannot be fully allocated to outstanding collected fuel
is rejected with `PAYMENT_EXCEEDS_OUTSTANDING` and remains pending. Holds block
new bookings, gate checks and collections but not cancellation or settlement.

Blacklist entries are append-only. `scope` is `driver` or `vehicle`, and matching
ignores case, spacing and punctuation. A blocked driver or vehicle rejects new
bookings with `DRIVER_BLACKLISTED` or `VEHICLE_BLACKLISTED` and blocks gate
checks. Station Managers only see and trigger checks for organisations that have
tickets at their assigned stations.

### 15.5 Rates

| Method | Path | Behaviour |
|---|---|---|
| GET | `/rates` | Rates visible to the caller's role and stations |
| POST | `/rates` | Publish a rate; `Idempotency-Key` |
| GET | `/rates/policy?stationId=…&product=…` | Approved reference price and ±10% band |

A Station Manager may publish a pump price only inside ±10% of the latest
Admin-published reference rate for the same station and fuel. The manager cannot
change `vatBp` or `vatMode`, cannot publish outside an assigned station, and
cannot create the first rate for a station. Out-of-band changes return
`RATE_OUT_OF_BAND`; a missing reference returns `RATE_UNAVAILABLE`.

### 15.6 Operator reports and exports

| Method | Path | Behaviour |
|---|---|---|
| GET | `/admin/overview?days=30` | Sales totals, leading stations, organisation credit |
| GET | `/admin/audit?before=…` | Hash-chained audit page |
| GET | `/admin/notification-intents?before=…` | Queued notification intents |
| GET | `/admin/notification-deliveries?before=…` | Delivery attempts, status and provider errors |
| GET | `/admin/reports/demographics` | Sector and province demographics |
| GET | `/admin/reports/ageing` | Receivables buckets and oldest balances |
| GET | `/admin/reports/station-performance?days=30` | Volume, gross, variance days per station |
| GET | `/admin/exports/:report.csv?days=30` | Audited CSV for `overview`, `demographics`, `ageing`, `station-performance` |

Only `super_admin` and `admin` may call these routes. Notification intents are
created from transactional audit events. The delivery worker claims them through
`moil.claim_notification_jobs`, records attempts in
`moil.notification_deliveries`, and retries with backoff. Delivery stays disabled
until Graph and WhatsApp credentials are configured. CSV cells neutralise
spreadsheet formula prefixes and use CRLF line endings.

### 15.7 Statement import

| Method | Path | Behaviour |
|---|---|---|
| POST | `/payments/statement` | Operator imports up to 200 synthetic statement lines |
| GET | `/payments/statement?orgId=…&status=…` | Imported lines, optionally filtered by match status |

```json
{
  "orgId": "uuid",
  "importKey": "unique-import-key-0001",
  "lines": [{ "reference": "SYN-PAY-0001", "amountNgwee": 26000, "paidAt": "2026-12-02T09:00:00Z" }]
}
```

Matching a statement line to a pending payment never releases credit; an
operator must still verify the payment. Replaying the same `importKey` returns
the original result, while reusing the key with different lines returns
`IDEMPOTENCY_CONFLICT`.

### 15.8 Evidence and document limits

The photo is validated as a complete single-scan baseline JPEG, is encrypted with
AES-256-GCM under a key derived from `MOIL_AUTH_KEY`, and is bound to the
collection ID. The signature is stored as bounded normalised vector strokes.
There is no public evidence URL, no unauthenticated certificate endpoint, and no
PDF renderer in the current slice. The `staging-pdf` helper only produces an
ASCII staging preview and is not exposed as a public document service.

## 16. Private USD prototype

Migration `0013` enables this contract on an empty private database. Existing
ZMW staging records cannot be converted by that migration. The API still uses
`/api/v1`; all monetary fields previously ending in `Ngwee` now end in `Cents`
and carry integer USD cents. Volumes remain integer millilitres.

| Method | Path | Prototype behaviour |
|---|---|---|
| POST | `/rates` | Admin/Super Admin only; zero test VAT. Station Managers can read their station's rates. |
| POST | `/credit/:id/limit` | Sets the limit immediately by default; with `MOIL_DUAL_CREDIT_APPROVAL=1` another operator must approve. |
| GET, POST | `/organisations/:id/payments` | List organisation payments or, as a recently authenticated operator, record `{ reference, amountCents }` with an `Idempotency-Key`. References must be synthetic and unique per organisation. No invoice allocation. |
| POST | `/organisations/:id/hold` | `{ active, reason, hardBlock? }`. A normal hold blocks only new bookings; a Super Admin hard block also cancels open tickets. |
| PATCH | `/users/:id/station` | Operator sets `{ stationId }` for a Station Manager; changing the sole assignment revokes sessions. |
| POST | `/users/:id/password-reset` | A recently authenticated administrator issues a reset token for an authorised active account. Private handoff only. |
| POST | `/auth/password-reset/complete` | `{ token, password, code? }`. Single-use 30-minute token, fresh code for enrolled MFA, revokes sessions. |
| POST | `/station/collections` | Meter difference must match the booked volume. The response and evidence are for synthetic accounting only. |
| GET | `/tickets/:id/print` | A5 staging PDF with ticket-number QR. |
| GET | `/tickets/:id/collection/documents/:kind` | `certificate` or `invoice` (a no-VAT staging statement). The QR references the authenticated collection record. Station users use `/station/collections/:id/documents/:kind`. |

The legacy payment submission, verification, statement import and rate-policy
routes are not served by the USD prototype. The prototype still queues email
intents and records WhatsApp opt-in at organisation creation. It suppresses
organisation WhatsApp intents without opt-in. Sending remains opt-in at the
worker configuration level; no production sender is configured here.
