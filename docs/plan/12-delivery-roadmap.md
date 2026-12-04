# 12 - Delivery Roadmap

Effort ranges assume a team of 3-4 engineers (one senior/lead, one backend, one
frontend, one QA/DevOps part-time) and the decisions in `00-decisions.md` being
answered on time. They are planning ranges, not commitments.

---

## 1. Phase overview

```text
Phase 0  Decisions and discovery           1-2 weeks
Phase 1  Foundation                        4-6 weeks
Phase 2  Ticketing + collection + money    6-8 weeks
Phase 3  Payments + notifications + BI     5-7 weeks
Phase 4  Automation + integrations         4-6 weeks
Phase 5  Hardening + migration + go-live   3-4 weeks
                                             -----------
                                             23-33 weeks
```

Phases 1 and 2 can partly overlap once the schema is stable. Phase 4 items are
optional for launch; Phase 5 is not.

---

## 2. Phase 0 - Decisions and discovery (1-2 weeks)

**Goal:** remove ambiguity before building.

Deliverables:
- Answers to Q1-Q18 in `00-decisions.md`.
- Signed-off role matrix and permission catalogue.
- Hosting quote for the recommended topology and a latency probe report.
- Confirmed VAT treatment and invoice content (tax adviser).
- Confirmed data-residency position (counsel).
- Agreed SLO/RTO/RPO and budget.
- Wireframes for the six critical screens: open day, gate check, OTP, dispense,
  close day, payment verification.

Exit criteria:
- ADRs accepted.
- No open question blocks Phase 1.
- Budget approved.

---

## 3. Phase 1 - Foundation (4-6 weeks)

**Goal:** a deployed, secure, empty platform with identity and tenancy.

Scope:
- Infrastructure as code: network, Postgres, Redis, object storage, load balancer,
  WAF, key vault, logging, alerting.
- CI/CD: build, test, scan, migrate, deploy, rollback.
- Database schema v1 + migrations + RLS + seeds for products/stations/tanks.
- Identity: users, identifiers (email/phone), password policy, sessions, MFA with
  the safe enrolment flow, recovery codes, invitations, lockout, audit.
- Tenancy: organisations, memberships, station assignments, regions.
- Permission catalogue and guards.
- API skeleton, error contract, OpenAPI, health checks, rate limits, CSRF.
- Admin: create organisation, create users, assign stations.
- React app re-pointed to `/api/v1`, login and shell working.
- Audit log with full-field hash chain.

Exit criteria:
- A Super Admin can create an Admin, who creates a Station Manager and an
  organisation with an org admin.
- Every role can log in with email or phone, enrol MFA safely, and sees only its
  navigation.
- Cross-tenant access tests pass, including under RLS.
- Staging is deployed by pipeline only; no manual server changes.
- Uptime probe and alerting are live.

---

## 4. Phase 2 - Ticketing, collection and money (6-8 weeks)

**Goal:** the full fuel flow works end to end, with correct money and stock.

Scope:
- Catalogue: stations, tanks, calibrations, rate cards, approvals.
- Ticketing: preview, create, reservation, OTP, regenerate, reschedule, cancel,
  expiry, PDF, timeline.
- Station: day open (hard gate), readings, receipts, gate check, OTP verify,
  dispense, evidence upload, confirm, day close, reconciliation.
- Documents: collection certificate, tax invoice, delivery note, hashing, QR
  verification, immutable storage.
- Credit ledger, balances, limits, adjustments, second approver.
- Invoices, receipts, credit notes, ageing.
- Payment submission and Admin verification (manual), FIFO allocation.
- Live updates (SSE) for ticket and day status.
- Notification outbox with email (Graph) only; WhatsApp in Phase 3.
- Tests: authorisation matrix, idempotency, concurrency, money rounding, variance,
  OTP lifecycle, reconciliation.

Exit criteria:
- Book -> gate -> OTP -> dispense -> sign -> photo -> confirm -> certificate +
  invoice works in staging on a tablet.
- Double confirm produces one collection.
- Regenerating the OTP invalidates an issued confirmation token.
- Day cannot open a collection without opening readings.
- Closing a day produces correct expected vs actual and flags variance.
- Credit never goes negative in either dimension under concurrent bookings.
- Invoice and certificate PDFs verify by hash and QR.

---

## 5. Phase 3 - Payments, notifications and dashboards (5-7 weeks)

**Goal:** the business can operate and see itself.

Scope:
- WhatsApp channel: Meta business account, number, templates, consent, webhooks,
  delivery status, DLQ, admin template management.
- Full notification matrix and preferences.
- Payment queue UX, rejection reasons, request-info, receipts.
- Admin dashboards: overview, station performance, credit exposure, demographics,
  operations, alerts.
- Blacklisting (org, driver, vehicle) with approvals and notifications.
- User logs, audit search, exports with formula-injection protection.
- Reports and CSV/XLSX exports as jobs.
- Dunning and reminder jobs.
- Email + WhatsApp end-to-end tests in staging.

Exit criteria:
- Every event in the notification matrix delivers on both channels to a real test
  number and mailbox, with delivery receipts visible.
- Dashboard numbers reconcile to the ledger for a seeded month (golden test).
- Blacklisting blocks new bookings and gate checks as specified.
- An Admin cannot verify their own payment; a second approver is enforced above
  threshold.
- Exports are audited and contain no secrets.

---

## 6. Phase 4 - Automation and integrations (4-6 weeks, partly optional)

Scope, in priority order:
1. Payment tickets with unique references and statement import + matching.
2. Mobile-money/bank integration via an aggregator (after a separate vendor
   evaluation).
3. Offline collection draft (if the business accepts the risk).
4. WebAuthn/passkeys for station tablets and admins.
5. Customer ERP webhooks.
6. Automated credit recommendations (never automatic increases).
7. ZRA e-invoicing integration if required.

Exit criteria per item, agreed at the start of the phase. None of these block a
successful launch except a legal requirement (ZRA e-invoicing).

---

## 7. Phase 5 - Hardening, migration and go-live (3-4 weeks)

Scope:
- External penetration test; fix all high/critical; retest.
- Load test at 5x expected peak; tune pools and indexes.
- DR game day: kill primary, fail over, restore, measure RTO/RPO.
- Data migration from any real prototype data (organisations, users, stations,
  vehicles; not demo orders).
- Runbooks: incident, restore, key rotation, provider outage, station outage.
- Training: Admins, Station Managers, org admins; short videos and a one-page
  card per role.
- Support process and on-call rota.
- Go-live checklist (below).
- Pilot at one or two stations for 2 weeks before full rollout.

Exit criteria:
- Pen test clean of high/critical.
- DR drill meets RTO 30 min / RPO 5 min.
- Pilot completes 2 weeks with no P1 and reconciled stock every day.
- Support and on-call are staffed.
- Rollback plan tested.

---

## 8. Go-live checklist

**Platform**
- [ ] Production secrets in vault, rotated from any staging value
- [ ] Demo seed and `ALLOW_DEMO_IN_PROD` impossible in production (startup fails)
- [ ] TLS 1.3, HSTS, WAF, rate limits verified
- [ ] Backups running; a restore has been performed this week
- [ ] Monitoring, paging and status page live
- [ ] Error budget and SLO dashboards live

**Data**
- [ ] Stations, tanks, calibrations and opening stock loaded and verified
- [ ] Products, rate cards and VAT settings approved
- [ ] Organisations, users, vehicles, drivers imported and spot-checked
- [ ] Credit limits approved by two people
- [ ] Number sequences start at the agreed values

**People**
- [ ] Every Admin and Station Manager has enrolled MFA and signed in
- [ ] Station tablets provisioned, charged, camera and signature tested
- [ ] WhatsApp templates approved and a test message received
- [ ] Email sending verified to external domains
- [ ] Support numbers published in the app

**Process**
- [ ] Payment verification rota agreed
- [ ] EOD cut-off times agreed per station
- [ ] Variance tolerance and override authority agreed
- [ ] Blacklist policy and appeals contact agreed
- [ ] Incident contacts and escalation tree published

**Cutover**
- [ ] Freeze old system, export, import, reconcile counts
- [ ] Smoke test every critical path in production
- [ ] Announce to customers with the new portal link and payment reference
- [ ] Keep the old system read-only for 30 days

---

## 9. Test strategy

| Layer | What | Tooling |
|---|---|---|
| Unit | money, litres, dates, state machines, permissions | Vitest |
| Integration | services against a real Postgres | Vitest + testcontainers |
| Contract | OpenAPI vs routes; provider payloads | schema tests |
| E2E | book -> collect -> invoice -> pay -> dashboard | Playwright |
| Security | authz matrix, tenant isolation, idempotency, CSRF, uploads | Vitest + custom |
| Performance | 5x peak, 100 concurrent confirms | k6 |
| Resilience | kill DB, kill Redis, provider 500s | chaos scripts |
| Accessibility | keyboard, contrast, screen reader on key screens | axe + manual |
| Device | Android tablet, iPad, low-end Android phone, 3G | manual + BrowserStack |

The prototype's 57 tests are the seed for the domain suite. Port them before
writing new features; they encode decisions that are easy to break.

---

## 10. Team and responsibilities

| Role | Responsibility |
|---|---|
| Tech lead | architecture, schema, security, reviews |
| Backend engineer(s) | services, API, jobs, integrations |
| Frontend engineer | React migration, tablet UX, dashboards |
| QA/automation | test suite, E2E, release verification |
| DevOps (part-time) | IaC, pipeline, observability, DR |
| Product owner (MOIL) | decisions, priorities, acceptance |
| Finance SME | credit, payments, VAT, reconciliation rules |
| Operations SME | station flow, cut-offs, variance policy |

---

## 11. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Decisions delayed (residency, VAT, budget) | High | High | Phase 0 with named owners and dates |
| Scope creep into ERP features | High | Medium | Phase 4 backlog; launch scope frozen |
| Poor connectivity at stations | Medium | High | Image compression, draft capture, retries, optional offline |
| WhatsApp template rejection | Medium | Medium | Submit early, email fallback, SMS fallback |
| Station staff resistance | Medium | High | Tablet UX, training, pilot, champion at each station |
| Data migration surprises | Medium | Medium | Early profiling, dry runs, reconciliation counts |
| Key person dependency | Medium | High | Documentation, pairing, runbooks |
| Fraud at the station | Medium | High | Meter + photo + variance + reconciliation + audits |
| Provider outage (Meta/Graph) | Medium | Low | Queue, retry, fallback channel |
| Legal requirement discovered late (e-invoicing) | Low | High | Ask in Phase 0; design invoice engine configurable |

---

## 12. Definition of done (per feature)

- Acceptance criteria in the plan met.
- Unit + integration + at least one E2E test.
- Permission and scope tests (positive and negative).
- Audit entries for privileged actions.
- Error states and empty states designed.
- Documented in the API spec and the user guide.
- Reviewed by a second engineer.
- Deployed to staging and demonstrated to the product owner.
