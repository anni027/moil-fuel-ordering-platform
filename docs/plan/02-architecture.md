# 02 - Target Architecture

---

## 1. Design goals

| Goal | Consequence |
|---|---|
| Always-on | Stateless app tier, managed Postgres with standby, no local disk state |
| Correct money and stock | One transaction per state change, append-only ledger, idempotent writes |
| Auditability | Every privileged action and every collection produces an immutable record |
| Zambia-realistic connectivity | Small payloads, compressed images, resilient retries, optional offline draft |
| Multi-tenant safety | `org_id` on every tenant row + PostgreSQL row-level security |
| Operable by a small team | Managed services, infrastructure as code, one deploy pipeline |

---

## 2. Component map

```text
                    React PWA (existing, re-pointed to /api/v1)
                                    |
                          HTTPS  TLS 1.3, WAF
                                    |
        +---------------------------+---------------------------+
        |                    API (Fastify)                     |
        |  auth  |  org  |  tickets  |  station  |  finance     |
        |  admin |  media|  webhooks |  sse      |  health      |
        +---------------------------+---------------------------+
             |            |            |             |
      PostgreSQL       Redis      Object store    BullMQ queues
      (system of      (session,   (photos,       (mail, whatsapp,
       record, RLS)    limits,     signatures,     pdf, reconcile,
                       nonces,     PDFs, exports)  alerts, exports)
                       queues)
                          |
                  Outbound integrations
             Microsoft Graph / SES  |  Meta WhatsApp Cloud API
             Bank statement import  |  Mobile-money aggregator (Phase 3)
             SMS fallback           |  Alert webhook / paging
```

Layering inside the API:

```
routes/        HTTP shape, validation, auth guards        (thin)
services/      business rules, transactions              (the domain)
repositories/  SQL, one place per aggregate              (typed)
events/        domain event names + outbox writer
jobs/          queue consumers
lib/           money, litres, dates, ids, errors
```

Rule: routes never contain business logic; services never build SQL strings from
request data; repositories never call other services.

---

## 3. Technology choices and why

| Concern | Choice | Why | Rejected |
|---|---|---|---|
| Language | TypeScript (strict) | Money/stock logic benefits from types; safer refactors | Plain JS |
| HTTP | Fastify | Schema validation built in, fast, good plugin model | Express (kept in prototype), NestJS (heavy) |
| Validation | Zod (or Fastify JSON schema) | One source of truth for request types | Manual checks |
| DB | PostgreSQL 16 | Transactions, RLS, JSONB, mature managed offerings | MySQL, SQLite, Mongo |
| SQL | Kysely or Drizzle (typed query builder) | Explicit SQL, no hidden N+1, easy migrations | Heavy ORM |
| Migrations | Versioned SQL files + a runner | Reviewable, reversible, works in CI | Auto-sync |
| Cache/queue | Redis + BullMQ | Sessions, rate limits, CAPTCHA nonces, durable jobs | In-process timers (prototype) |
| Files | S3-compatible object storage | Durable, versioned, signed URLs, immutable buckets | Local disk |
| PDFs | Headless Chromium or a PDF lib in a worker | Certificates and invoices must not block requests | In-request render |
| Email | Microsoft Graph (existing M365) | Already configured, auditable sent items | SMTP relay |
| WhatsApp | Meta WhatsApp Cloud API via a BSP | Official, template approval, delivery receipts | Unofficial gateways |
| Auth | Server sessions (opaque token in HttpOnly cookie), Redis-backed | Revocable instantly, no JWT revocation problem | JWT-only |
| Observability | OpenTelemetry + pino -> managed logs/metrics | Trace a collection end to end | Ad-hoc console logs |
| IaC | Terraform (or vendor-native Bicep) | Reproducible environments and DR | Click-ops |

If the team prefers to stay on Express to reduce rewrite risk, keep Fastify's
validation discipline with Zod middleware. The architecture does not depend on the
framework.

---

## 4. Request path (a collection confirmation)

```text
1  Tablet POST /api/v1/collections/:id/confirm
     headers: session cookie, Idempotency-Key, x-requested-with
2  WAF -> load balancer -> app instance
3  Session lookup in Redis -> user, role, station scope
4  Guard: role = station_manager|station_attendant, station matches ticket
5  Guard: station day is open, all tanks have an opening reading
6  Validate body (meter readings, signature object key, photo object keys, note)
7  BEGIN
     a  SELECT ticket FOR UPDATE, verify status = OtpVerified, otp_generation matches
     b  Verify confirm token signature + expiry + generation
     c  Recompute dispensed = closing - opening, check tolerance
     d  Reserve/verify stock in tank, insert stock_movement
     e  Insert collection row (unique on ticket_id)      <- idempotency backstop
     f  Mark ticket Collected, set otp_consumed_at
     g  Post credit ledger invoice_debit + release reservation
     h  Allocate invoice number, insert invoice
     i  Insert document rows (certificate + invoice) as "pending render"
     j  Insert outbox events: collection_confirmed, invoice_issued, certificate_ready
   COMMIT
8  Enqueue PDF render jobs, mail/WhatsApp fan-out
9  Emit SSE event to customer, station and admin channels
10 Return 200 with collection, invoice number, certificate status
```

Failure handling:
- Duplicate `Idempotency-Key` -> return the original result.
- Unique violation on `collection.ticket_id` -> return the existing collection.
- Stock below zero -> 409 with tank and available litres; no partial write.
- Tolerance exceeded -> 422 unless an Admin override token is present.
- PDF render fails -> collection still stands; document retried by a worker and
  the UI shows "document pending".

---

## 5. Module boundaries

| Module | Owns | Key tables |
|---|---|---|
| Identity | users, sessions, MFA, password policy, invitations | `users`, `sessions`, `mfa_factors`, `invitations` |
| Tenancy | organisations, memberships, vehicles, drivers, blacklist | `organisations`, `memberships`, `vehicles`, `drivers`, `blacklist_entries` |
| Catalogue | products, rate cards, station config | `products`, `rate_cards`, `stations`, `tanks` |
| Ticketing | booking, OTP, cancellation, reschedule | `tickets`, `ticket_events`, `otp_challenges` |
| Station ops | station days, readings, receipts, collections, reconciliation | `station_days`, `tank_readings`, `station_receipts`, `collections`, `reconciliations` |
| Finance | credit ledger, invoices, payments, receipts, credit notes | `credit_ledger`, `invoices`, `payments`, `payment_allocations`, `receipts`, `credit_notes` |
| Documents | certificate and invoice rendering, hashing, verification | `documents`, `document_hashes` |
| Notifications | outbox, templates, channel deliveries, preferences | `outbox_events`, `notification_deliveries`, `notification_preferences` |
| Admin/BI | dashboards, exports, audit viewer, settings | `audit_log`, materialised views |
| Platform | health, jobs, feature flags, settings | `settings`, `job_runs` |

Cross-module writes happen through services inside one transaction, not by direct
table access from another module.

---

## 6. Tenancy and scoping

Three scopes:

```text
super_admin   -> everything
admin         -> everything except platform-level destructive ops
station_*     -> one or more stations (a "region" is just a named set of stations)
org_*         -> one organisation
```

Enforcement layers (all three, always):
1. Role/permission check in the route guard.
2. Scope predicate injected by the repository (`org_id = :org` or
   `station_id = ANY(:stations)`).
3. PostgreSQL RLS policy using session variables set per transaction
   (`SET LOCAL app.org_id`, `SET LOCAL app.station_ids`).

A bug in one layer should be caught by the next. Tests must include "user A tries
to read user B's ticket" for every collection endpoint.

---

## 7. Money and volume handling

- Money: integer **ngwee** in the database (`BIGINT`), formatted to ZMK at the
  edge. Never floats. Rounding half-up to 2 decimals only at invoice time.
- Volume: integer **millilitres** (`BIGINT`), displayed as litres. Meter readings
  are entered in litres with 2 decimals and stored as ml.
- Rates: stored as ngwee per litre, integer.
- All calculations have unit tests with boundary values (0, 1 ml, rounding at
  .005, negative adjustments).

This is a change from the prototype's `REAL` columns. It removes a whole class of
reconciliation drift.

---

## 8. Dates and business day

- All timestamps `timestamptz`, stored UTC.
- "Business date" is computed in `Africa/Lusaka` (UTC+2, no DST) and stored
  explicitly on `station_days`, `invoices`, `payments`.
- A station day is identified by `(station_id, business_date)` and is unique.
- Cut-off times are per station, stored as local time + timezone.

---

## 9. Async work and scheduling

| Job | Trigger | Retry |
|---|---|---|
| Render certificate PDF | collection confirmed | 5 attempts, exponential |
| Render invoice PDF | invoice issued | 5 attempts |
| Send email | outbox event | 6 attempts over ~17 h, then DLQ + alert |
| Send WhatsApp | outbox event | 6 attempts, respect provider rate limits |
| Refresh WhatsApp template status | daily | 3 attempts |
| Payment reminder / overdue notices | daily 07:00 CAT | idempotent per day |
| Tank opening reminder | per station, 07:30 and 09:00 | idempotent |
| EOD close reminder + escalation | cut-off, +2 h, next 07:00 | idempotent |
| Nightly credit recompute | 01:00 CAT | alert on mismatch |
| Bank statement import (Phase 3) | on upload / scheduled | idempotent by reference |
| Audit export to WORM bucket | monthly | alert on failure |
| Backup verification | daily | alert on failure |

Queues: `critical` (money/stock side effects), `documents`, `notifications`,
`maintenance`. Critical jobs get dedicated workers so a mail backlog cannot delay
an invoice PDF needed for a collection.

---

## 10. Environments and deploy pipeline

```text
PR -> lint + typecheck + unit tests + migration check
   -> build container image (signed, SBOM)
   -> deploy to staging, run integration + e2e
   -> manual approval
   -> production: expand migration -> rolling deploy -> contract migration
```

Rules:
- Migrations are additive for one release. Never drop a column in the same release
  that stops using it.
- Feature flags for anything customer-visible and risky (offline mode, WhatsApp
  channel, auto credit release).
- Every deploy records the image digest in the audit log.
- Rollback is "deploy the previous image"; migrations must be backward compatible
  so this always works.

---

## 11. Observability

Metrics that matter:

| Area | Metric |
|---|---|
| API | request rate, p50/p95/p99, 5xx rate, saturation |
| DB | connections, slow queries > 200 ms, lock waits, replication lag |
| Queue | depth, age of oldest job, failure rate, DLQ size |
| Business | tickets created, collections confirmed, OTP failures, variance events, payments pending |
| Channels | email sent/failed, WhatsApp sent/delivered/read/failed |
| Storage | upload failures, bytes/day |

Every request carries a `request_id`; every job carries the originating
`request_id` or `event_id`; every log line is JSON and redacts OTPs, passwords,
tokens and phone numbers beyond the last 3 digits.

Dashboards: one "is it up" board, one "is the business flowing" board, one per
station for operations.

---

## 12. Migration from the prototype

Strangler pattern, not a big bang:

1. Keep the prototype running as the demo and reference.
2. Build the new schema and services alongside; port the domain rules and the
   existing tests first (they encode real decisions: credit in ZMK and litres,
   FIFO allocation, VAT treatment, OTP lockout).
3. Add a compatibility layer so the current React app can talk to either backend
   during the transition (an API base URL switch, not a fork).
4. Migrate reference data (stations, tanks, products, organisations, users) with a
   script; do not migrate demo orders.
5. Flip traffic per module behind flags: auth, catalogue, tickets, station,
   finance.
6. Decommission SQLite and the custom backup engine once Postgres PITR is proven.

What we deliberately carry over: the business rules, the state names customers
already know, the UI screens, the security posture (CSRF header, SameSite,
scrypt/AES-GCM primitives, audit chain idea), and the test intent.

What we deliberately drop: the in-process cron, the change-log journal, the
single-file database, the demo seed, and the `ALLOW_DEMO_IN_PROD` escape hatch.
