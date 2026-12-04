# MOIL Energies Zambia - Backend & Platform Plan

Status: **private USD prototype implemented locally**. The
[local backend foundation](../../platform/README.md) now covers the role model,
bookings and credit, station opening and collection, stock reconciliation,
manual test-payment recording, blacklists, operator-published rates,
operator reports/exports, notification plumbing, assisted reset and printable
documents. Production hosting, real money movement, tax documents and provider
delivery are still **not** approved or configured. The remaining scope and
production decisions in this folder are proposals, not deployment approval.

Owner: MOIL Energies Zambia
Prepared: December 2026
Scope: replace the single-server prototype backend with an always-on, multi-tenant
B2B fuel ordering platform, and design every flow the business has described.

---

## 1. What this plan is for

The existing repository is a working prototype: Node 22 + Express + SQLite + a
React PWA, single process, 57 tests, encrypted change-log backups. It proves the
core idea (credit-limited B2B ordering, OTP collection, automatic invoicing) but it
cannot meet the real requirement:

- it runs as one process on one disk, so it is not "always-on";
- it has no Super Admin / Admin / Station Manager hierarchy as described;
- it has no daily tank-opening gate, no end-of-day reconciliation, no collection
  certificate;
- it has no WhatsApp channel, no payment-ticket flow, no blacklisting, no
  organisation-level customer roles, no executive dashboards;
- several security defects were found in review that must be designed out, not
  patched later (see `11-security-and-compliance.md`).

So this is a **full backend design**, with a pragmatic migration path that keeps
the parts of the prototype that are genuinely good (the domain rules, the test
suite, the UI patterns) and replaces the parts that block production.

---

## 2. Read in this order

| # | Document | What it decides |
|---|---|---|
| 0 | [`00-decisions.md`](00-decisions.md) | The decision log (ADR-001..) and the open questions blocking build |
| 1 | [`01-hosting-and-availability.md`](01-hosting-and-availability.md) | Where it runs, why, latency and DR plan, cost model |
| 2 | [`02-architecture.md`](02-architecture.md) | Target system design, components, deployment topology |
| 3 | [`03-roles-and-permissions.md`](03-roles-and-permissions.md) | Super Admin / Admin / Station Manager / customer org roles |
| 4 | [`04-customer-flow.md`](04-customer-flow.md) | Organisation onboarding, booking, ticket + OTP, cancellation |
| 5 | [`05-station-collection-flow.md`](05-station-collection-flow.md) | Day open, gate check, OTP, dispense, signature, photo, certificate, EOD |
| 6 | [`06-credit-and-payments.md`](06-credit-and-payments.md) | Credit ledger, reservations, payment verification, payment tickets |
| 7 | [`07-notifications.md`](07-notifications.md) | Email + WhatsApp matrix, templates, consent, retries |
| 8 | [`08-admin-and-dashboards.md`](08-admin-and-dashboards.md) | Dashboards, metric formulas, user logs, blacklisting |
| 9 | [`09-data-model.md`](09-data-model.md) | Every table, key, index, constraint, retention rule |
| 10 | [`10-api-contract.md`](10-api-contract.md) | REST surface, errors, idempotency, events, webhooks |
| 11 | [`11-security-and-compliance.md`](11-security-and-compliance.md) | Threats, controls, audit fixes, Zambia legal items |
| 12 | [`12-delivery-roadmap.md`](12-delivery-roadmap.md) | Phases, exit criteria, effort, migration and go-live |
| 13 | [`13-flows-at-a-glance.md`](13-flows-at-a-glance.md) | Sequence diagrams for every main flow, for review meetings |
| 14 | [`14-africa-launch.md`](14-africa-launch.md) | Zambia-first deployment, offsite recovery, and security gates |

---

## 3. The business in one page

MOIL Energies Zambia sells bulk diesel and petrol to organisations that run truck
fleets. There is one operator (MOIL) and many customer organisations. MOIL staff
run stations; each station has tanks and a Station Manager. Customers pre-fund a
credit line, book fuel, and send a truck and driver to collect it. The station
verifies the truck, the driver and a one-time code, dispenses the fuel, captures
the driver's signature and a photo of the meter, and issues a certificate and a
tax invoice. Every evening the station reconciles tank stock against what was
dispensed and billed.

```text
  Super Admin ──creates──> Admin ──creates──> Station Manager
       │                                        │
       │ creates / manages                      │ runs
       ▼                                        ▼
  Customer Organisation ──books──> Ticket ──collect──> Station
   (own admins + roles)              + OTP              + tanks
       │                              │
       └──── credit line, payments ───┘
```

### Roles in the customer's words

| Business term used | System role | Notes |
|---|---|---|
| Super Admin | `super_admin` | Everything, across all organisations and stations. Only role that can create Admins. |
| Admin | `admin` | MOIL staff. Creates Station Managers, verifies payments, manages credit, rates, dashboards. |
| Station Manager | `station_manager` | Also called "session manager" or "staff manager" in earlier notes. Scoped to a station or region. Opens the day, updates tank quantity, runs collections, closes the day. |
| Station Attendant | `station_attendant` | Optional. Can run a collection but cannot open/close the day or change rates. |
| Customer Organisation Admin | `org_admin` | Primary account holder. Manages the organisation's users, vehicles, drivers, payment tickets. |
| Authorised Person | `org_booker` | Books fuel and issues OTPs. |
| Accountant / Finance | `org_finance` | Uploads payment proof, sees invoices, receipts, ledger. Cannot book. |
| Fleet Manager | `org_fleet` | Manages vehicles and drivers. |
| Viewer | `org_viewer` | Read-only dashboards and documents. |

---

## 4. Headline design decisions (full list in `00-decisions.md`)

1. **New backend service**, TypeScript + Fastify, PostgreSQL 16, Redis, S3-compatible
   object storage, BullMQ workers. The React front end is kept and re-pointed at
   `/api/v1`.
2. **Hosted in Zambia.** Lusaka is the primary candidate, with a separate Zambian
   standby site. Johannesburg is a candidate for disaster recovery only, subject
   to approval for cross-border copies.
3. **Designed for high availability**: 2+ stateless app instances across
   independent failure domains, PostgreSQL with a standby and point-in-time
   recovery, and no state on the app disk. Availability and recovery require tests.
4. **A daily tank opening is a hard gate.** A Station Manager cannot run a
   collection until today's opening quantity is recorded. Every reading is kept,
   forever, as history.
5. **One ticket, one OTP, one collection.** The OTP is single-use, time-boxed, and
   anything it authorised is revoked when it is regenerated or unlocked.
6. **Credit is an append-only ledger**, not an editable number. Limits, payments,
   reservations, invoices and adjustments are entries; balances are derived.
7. **Rates are versioned rate cards**, locked onto the ticket at booking. Station
   Managers may set rates for their own station, always audited and notified.
8. **Every collection produces three artefacts**: a signed collection certificate
   (hashed, verifiable by QR), a tax invoice, and a stock movement. All immutable.
9. **End-of-day reconciliation is a first-class workflow**, not a report: expected
   closing = opening + receipts - dispensed, compared to the physical dip, with a
   variance note and Admin sign-off.
10. **Email and WhatsApp are a transactional outbox**, not fire-and-forget calls,
    with templates, retries, dead-letter handling and delivery receipts.
11. **No demo data, default passwords or `CAPTCHA=off` in production.** Startup
    fails closed.
12. **Documents and audit are tamper-evident**: hash-chained audit, hashed PDFs,
    object-lock retention.

---

## 5. Glossary

| Term | Meaning |
|---|---|
| Organisation / customer | A company that buys fuel. Has its own users, vehicles, drivers and credit line. |
| Ticket | The customer's booking. Carries the ticket number, amount, window, truck, driver, rate and OTP state. Internally an order. |
| OTP | 6-digit one-time code the customer gives the driver. Single use, expires. |
| Collection | The physical dispense event at a station, with meter readings, photo and signature. |
| Certificate | PDF proving the collection: who, when, how much, meter readings, signature, hashes. |
| Reservation | Credit held against a booked-but-not-collected ticket. |
| Dispensed litres | Closing meter reading minus opening meter reading for that collection. |
| Billed litres | Litres on the ticket / invoice. Variance is the difference. |
| Station day | One business date at one station: opening readings, all movements, closing readings, reconciliation. |
| Rate card | Versioned price for a product at a scope (global, station, organisation). |
| Payment ticket | The future self-service flow where a customer declares a payment and gets a reference to pay against. |

Conventions used throughout: money in **ZMK** with 2 decimals, volumes in **litres**
with 2 decimals, all business timestamps in **Africa/Lusaka (CAT, UTC+2, no DST)**,
all API timestamps in ISO-8601 UTC with an explicit `Z`, IDs are opaque strings with
a human-readable prefix (`TKT-`, `ORG-`, `COL-`, `INV-`, `PAY-`, `CERT-`).

---

## 6. What this plan does *not* claim

- It does not contain final prices, final latency numbers or signed vendor quotes.
  Those are listed as measurements to run before contract signature.
- It does not assert Zambian legal conclusions. Data protection, electronic
  signature and VAT invoicing requirements are flagged for local counsel and a tax
  adviser in `11-security-and-compliance.md`.
- It does not contain code. See the [foundation guide](../../platform/README.md)
  for implemented work. Deployment remains subject to the decisions in
  `00-decisions.md`.

---

## 7. How to review this plan

1. Read `00-decisions.md` first and mark each ADR **accepted** or **change**.
   Nothing else matters until those are settled.
2. Answer Q1-Q4 (residency, SLO, scale, budget) - they change hosting and cost.
3. Read `03-roles-and-permissions.md` and confirm the role matrix matches how MOIL
   actually works. This is the document most likely to need business edits.
4. Read `05-station-collection-flow.md` with a Station Manager in the room. Walk
   through a real morning: opening tanks, a truck, a lost OTP, a variance, closing.
5. Read `06-credit-and-payments.md` with finance. Confirm the credit formula, the
   FIFO allocation and who may approve what.
6. Skim `07-notifications.md` and tick which events really need WhatsApp.
7. Sign the checklist at the end of `00-decisions.md`, then Phase 0 starts.

Comments can be left inline in the Markdown. Once agreed, these files become the
acceptance criteria for the build.
