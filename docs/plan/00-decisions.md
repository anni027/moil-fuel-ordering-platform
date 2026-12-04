# 00 - Decision Log and Open Questions

Two lists: decisions we are proposing (each needs a yes/no from you), and open
questions that block build if unanswered.

Status values: **Proposed** (needs your sign-off), **Accepted**, **Superseded**,
**Deferred**.

---

## A. Architecture decisions

### ADR-001 - Build a new backend service rather than extend the prototype
**Status:** Proposed

The prototype is Express + SQLite + in-process timers + a custom journal backup
engine. Every one of those blocks horizontal scaling and always-on operation.
We build a new service and keep the domain rules and test suite as the reference
implementation.

- Target: TypeScript, Node 22 LTS, Fastify, PostgreSQL 16, Redis 7,
  S3-compatible object storage, BullMQ workers.
- The React app is kept; its API client is re-pointed from `/api/*` to `/api/v1/*`.
- The prototype stays runnable as a demo until the new service is live.

Rejected alternatives: extending SQLite with Litestream (still single-writer,
no multi-AZ), staying on one VPS with failover (cannot meet 99.9%).

### ADR-002 - Hosting: Zambia primary; other countries for recovery only
**Status:** Accepted for the primary country and the backup-only role of other
countries. Provider, site, recovery tier and data-transfer approval are pending.

- Primary: Zambia, with Lusaka as the first location to quote. Keep the
  production portal, API, primary PostgreSQL and evidence storage in Zambia.
- First standby: a separate Zambian facility, preferably in a different metro.
  Quote Kitwe as a candidate and require evidence of independent power and
  carrier paths.
- Additional recovery: Johannesburg first to evaluate, Cape Town as an
  alternative. No real MOIL data is copied outside Zambia until MOIL and its
  advisers approve the destination, data classes, processors and retention.
- Railway is not eligible for the primary because it has no published Zambia
  region. It can be considered separately for private synthetic-data staging.

See [hosting design](01-hosting-and-availability.md) and
[launch checklist](14-africa-launch.md) for the quote and failover requirements.

### ADR-003 - Stateless app tier, minimum two instances
**Status:** Proposed

No sessions on disk, no local uploads, no in-process cron. Sessions in Redis,
files in object storage, scheduled work in BullMQ. Two instances minimum, spread
across availability zones, behind a managed load balancer with health checks.

### ADR-004 - Ticket is the business word; order is the internal name
**Status:** Proposed

Staff say "ticket". We keep `ticket` in the UI, API paths and notification copy,
and use `orders` as the database table name only to preserve continuity with the
prototype's tests. One mapping table in `09-data-model.md`.

### ADR-005 - OTP rules
**Status:** Proposed

- 6 digits, CSPRNG, shown once to the booking user.
- Stored only as `HMAC-SHA256(otp_pepper, ticket_id || generation || code)`.
- Bound to the ticket and to a monotonically increasing `otp_generation`.
- Expires at the earlier of: end of the collection window + grace period
  (default 12 h), or `collection_date + 24 h`.
- Single use: `consumed_at` set atomically with collection confirmation.
- 5 wrong attempts -> 15-minute lock + Admin alert. Unlock is an Admin action.
- Regenerate or unlock increments `otp_generation`; any outstanding station
  confirmation token becomes invalid immediately.
- Never logged, never in analytics, masked everywhere it is displayed
  (`******12`).

### ADR-006 - Credit is an append-only ledger with reservations
**Status:** Proposed

No code path may write a balance directly. Every change is a ledger entry.

```
available_zmk = limit_zmk
              + sum(payment_credits)
              + sum(adjustments)
              - sum(invoice_debits)
              - sum(active_reservations)
```

The same calculation runs in litres using each product's locked rate. A nightly
job recomputes from the ledger and raises an alert if the cached balance differs.

### ADR-007 - Versioned rate cards, locked onto the ticket
**Status:** Proposed

- Scope: `global` | `station` | `organisation`.
- Precedence: organisation override > station rate > global rate.
- Fields: product, bulk rate, pump rate, VAT mode, effective from/to, who set it.
- Editing a rate never changes an existing ticket.
- A Station Manager may set a rate for their own station only. Rates outside the
  Admin-configured band (default +/-10% of global) require Admin approval.
- Every rate change notifies Admin and is audited.

### ADR-008 - Daily tank opening is a hard gate
**Status:** Proposed

A Station Manager cannot open a collection screen until the current station day
exists with an opening reading for every active tank. On first login of a new
business date the UI forces the "Open day" flow. Opening readings are append-only
history; corrections are new entries with a reason, not edits.

### ADR-009 - End-of-day reconciliation is mandatory, with escalation
**Status:** Proposed

- Cut-off per station (default 20:00 CAT).
- After cut-off the Station Manager records closing readings and submits.
- Expected closing = opening + receipts - dispensed (metered) +/- adjustments.
- Variance above tolerance (default 0.5%) requires a note and alerts Admin.
- A missed close alerts Admin at cut-off + 2 h and again next morning.
- The next day can still be opened, but the station is flagged "unreconciled"
  on the Admin dashboard and in the station header until resolved.

### ADR-010 - Notifications are a transactional outbox
**Status:** Proposed

Domain events write to an outbox in the same database transaction. Workers fan
out to email and WhatsApp with per-channel delivery rows, retries, backoff,
dead-letter queue and provider delivery receipts. No notification is sent inline
in a request handler.

### ADR-011 - Three immutable artefacts per collection
**Status:** Proposed

1. **Collection certificate** - PDF: ticket, organisation, station, tank, product,
   litres authorised vs dispensed, meter readings, timestamps, attendant, driver
   name, signature image, photo references, hash of evidence bundle, QR verify link.
2. **Tax invoice** - ZMK, VAT treatment per rate card, sequential number, TPIN.
3. **Stock movement** - tank debit tied to the collection ID.

All three are written in the confirm transaction and can never be edited. A
correction is a credit note / reversal, not a rewrite.

### ADR-012 - One operator, many organisations, row-level isolation
**Status:** Proposed

Single MOIL operator. Every tenant-owned row carries `org_id`; PostgreSQL Row
Level Security enforces it in addition to application checks. Station users are
scoped by station, not org.

### ADR-013 - Login identifier is email or phone, never a username
**Status:** Proposed

- One unique `login_id` per user, normalised (lowercase email, E.164 phone).
- Password + TOTP. WebAuthn/passkeys as an optional second factor in Phase 4.
- No self-registration. Creation is hierarchical: Super Admin -> Admin ->
  Station Manager -> Attendant. Organisations are created by Admin; the first
  org admin then invites the rest.
- Mandatory MFA for Super Admin, Admin, Station Manager and org admins.
  Optional but encouraged for other roles.
- Step-up authentication (password + fresh TOTP) for: credit limit changes,
  blacklisting, password/MFA resets of others, rate changes, refunds, exports.

### ADR-014 - Blacklisting is scoped and reversible
**Status:** Proposed

Blacklist entries exist at three levels: organisation, driver, vehicle. Effect:
- Organisation: block new bookings; existing tickets can still collect (do not
  strand fuel already paid for), unless a Super Admin chooses full block.
- Driver / vehicle: block new tickets that name them; gate check refuses them.
Every entry has a reason, an author, an expiry (or permanent), and is audited and
notified to the organisation's admins.

### ADR-015 - Document and audit retention
**Status:** Proposed

- Financial documents (invoices, receipts, credit notes): 7 years, WORM storage.
- Collection certificates and evidence: 7 years.
- Audit log: 7 years, hash-chained, exported monthly to object lock.
- Operational PII (driver ID scans): 24 months after last use, then purged.
- Session and notification logs: 12 months.
Final periods to be confirmed against Zambia Revenue Authority and data
protection guidance (Q9).

### ADR-016 - Environments and data separation
**Status:** Proposed

`dev` (local docker compose), `staging` (same topology as prod, synthetic data),
`prod`. No production data in staging except approved, redacted copies. Secrets in
a managed vault per environment. Separate WhatsApp and email sender identities for
staging.

### ADR-017 - Offline behaviour at stations
**Status:** Proposed

Phase 1-3: collection confirmation requires connectivity. The tablet keeps a local
draft of photos, signature and meter readings so a dropped connection does not lose
captured evidence, and retries submission with an idempotency key.
Phase 4 (optional): allow the whole collection to be completed offline and synced
later, only for stations with a signed offline policy, because it weakens OTP
single-use guarantees. Default is off.

### ADR-018 - Payments: manual verification first, automation later
**Status:** Proposed

Phase 1-2: customer uploads proof, Admin verifies against the bank/mobile-money
statement, then posts a credit entry. Phase 3: payment tickets with a unique
reference and automated matching from bank statement imports or aggregator
webhooks. No card data ever touches our servers.

### ADR-019 - API style
**Status:** Proposed

REST, JSON, `/api/v1`, cursor pagination, `Idempotency-Key` on all writes that
move money or stock, RFC 7807 problem responses, SSE for live updates (WebSocket
only if the UI later needs bidirectional), signed webhooks out for integrations.

### ADR-020 - Fail closed in production
**Status:** Proposed

Startup refuses to run in production when: demo seed enabled, `CAPTCHA=off`,
weak or missing secrets, default passwords present, TLS not terminated, or the
database is not the managed instance. Every refusal names the variable to fix.

---

## B. Open questions (blocking or shaping)

### B.1 Answers recorded 4 December 2026

Current posture is a **prototype**. Decisions are recorded so the build stops
guessing, but several production-grade items are deliberately deferred (B.2).

| # | Question | Decision |
|---|---|---|
| Q1 | Which data may be copied to an approved backup site outside Zambia? | **Zambia only.** Cross-border recovery is tested with synthetic data only. |
| Q2 | Uptime target and recovery objectives? | **99.9% monthly, RTO 30 min, RPO 5 min.** |
| Q3 | Expected scale in 12 months? | **~10 stations, ~100 organisations, ~500 tickets/day.** |
| Q4 | Monthly infrastructure budget ceiling? | **Not fixed.** Get Zambian quotes first, then choose. |
| Q5 | Fuel VAT treatment? | **Deferred for the prototype.** Rates use `vatBp: 0` as a test setting; statements omit VAT and are not tax documents. Confirm with a tax adviser before issuing real invoices. |
| Q6 | Payment methods at launch? | **Manual.** Customer pays the organisation; an Admin updates the payment/credit record. No aggregator or bank integration for now. |
| Q7 | Who may set rates? | **Admin/Super Admin publish the rate.** Station Managers have read-only rate access for their station in the prototype. |
| Q8 | Do existing tickets still collect after an org is blacklisted? | **Default allow; a Super Admin can hard-block a specific organisation.** New bookings always blocked. |
| Q9 | Retention periods? | **Keep everything** for the prototype. Retention policy is a pre-production task. |
| Q10 | Driver login? | **OTP only.** No driver account. |
| Q11 | Partial collections? | **Exact volume only.** A short or over collection is rejected, not partially posted. |
| Q12 | Can one Station Manager run more than one station? | **One station per manager**, and an Admin can change the assignment. |
| Q13 | Who signs off an end-of-day variance? | **Station Manager submits, Admin resolves.** |
| Q14 | WhatsApp sender and opt-in? | **MOIL business number**, consent captured at organisation onboarding. |
| Q15 | USD or multi-currency? | **USD only for now.** Keep a `currency` field so ZMW can return. |
| Q16 | Existing prototype data? | **Demo only.** Migrate real organisations/users/stations if any exist. |
| Q17 | Printed ticket? | **Digital with QR**, optional A5 PDF print. |
| Q18 | Payment verification SLA? | **One business day**, alert at 4 h once a submission queue exists. The prototype records already-confirmed payments and does not start an SLA clock. |

Prototype defaults: single-operator credit-limit changes unless
`MOIL_DUAL_CREDIT_APPROVAL=1`; manual payments add USD cents to organisation
credit without matching invoices. Existing ZMW staging data is not converted.

### B.2 Explicitly deferred for the prototype

These are acknowledged gaps, not forgotten work. They must close before
production:

- VAT/tax correctness (Q5).
- Automated payment capture and reconciliation (Q6).
- Production retention and WORM storage (Q9).
- Zambian provider contract, quotes and DR drill (Q1, Q4).
- CAPTCHA, verified recovery and invitation delivery, HTTPS/secure cookies.
  The prototype uses assisted token handoff and keeps any enrolled MFA.
- Tax-authorised documents and object-storage evidence. Prototype PDFs and QR
  codes are private and not valid for fuel dispensing or tax.
- Penetration test, load test and pilot.

---

## C. Sign-off block

Production launch requires these checks; local development can continue without
provisioning or transferring production data:

- [ ] Production ADR-001 to ADR-020 signed off; prototype decisions are in B.1
- [x] Q1, Q2, Q3, Q4 answered
- [ ] Q5 and Q9 confirmed with advisers (deferred for the prototype)
- [ ] Hosting quote received for the recommended topology
- [ ] Phase 1 scope and acceptance criteria in `12-delivery-roadmap.md` agreed
