# 11 - Security, Privacy and Compliance

This document has three parts: the threat model, the controls we will build, and
the Zambian legal/tax items that need confirmation. It also lists every defect found
in the prototype review and where the new design closes it.

Nothing here is legal advice. Items marked **[counsel]** or **[tax]** need a
qualified Zambian adviser before go-live.

---

## 1. Assets and what an attacker wants

| Asset | Why it matters |
|---|---|
| Credit balances | Direct money: book fuel without paying |
| OTPs and confirmation tokens | Release fuel without the customer's authorisation |
| Payment proofs and bank references | Fraudulent credit top-ups |
| Collection evidence (photo, signature) | Dispute leverage, forgery |
| Invoices and certificates | Tax fraud, double claiming |
| Driver ID and phone data | Personal data, harassment, identity theft |
| Admin accounts | Full control of money and data |
| Audit log | Covering tracks |
| Backups and keys | Ransomware, total loss |

---

## 2. Threat model (STRIDE, abbreviated)

| Threat | Scenario | Primary controls |
|---|---|---|
| **Spoofing** | Stolen admin password; fake station tablet | MFA, device binding, step-up auth, new-device alerts |
| **Tampering** | Station edits meter readings or reuses a photo | Append-only readings, evidence hashes, variance alerts, immutable collections |
| **Repudiation** | Customer claims fuel was not delivered | Signed certificate with hashes, driver signature, timestamped photo, audit chain |
| **Information disclosure** | Org A reads Org B invoices; leaked OTP | RLS + scope checks, no OTP in logs, encrypted storage, signed URLs |
| **Denial of service** | Login flood; WhatsApp flood | WAF, rate limits, queue isolation, provider backoff |
| **Elevation of privilege** | Station user calls admin API; org booker verifies payments | Permission catalogue, separation of duties, server-side checks |
| **Insider fraud** | Admin creates credit; manager inflates dispensed litres | Second approver, ledger, EOD reconciliation, variance alerts, audit |
| **Supply chain** | Compromised dependency | Lockfiles, SCA scanning, signed images, SBOM, minimal base image |
| **Ransomware** | Encrypted database/backups | Managed PITR, immutable object lock, separate keys, tested restore |
| **SIM swap** | Attacker receives WhatsApp OTP | Never use SMS/WhatsApp as the *only* factor for admin; TOTP primary |

Specific to this business:

| Scenario | Control |
|---|---|
| Driver shares the OTP with someone else | Single use, short window, gate check ties it to a vehicle and driver, photo + signature |
| Station confirms a collection that never happened | Meter photo, EOD stock variance, invoice vs dispensed reconciliation, Admin review of variances |
| Customer books with stolen credit | Credit only from verified payments; second approver on limits; blacklist |
| Reused meter photo from a previous collection | Perceptual hash + EXIF/GPS/time checks; flag near-duplicates |
| Certificate forged | Server-generated PDF, SHA-256 stored, QR verification endpoint, immutable bucket |
| Fake payment screenshot | Magic-byte validation, hash, duplicate reference detection, manual bank check |
| Admin account takeover | Mandatory TOTP, step-up for money actions, session binding, alerts, IP allowlist optional |
| Data exfiltration by an employee | Least privilege, export auditing, watermarks, rate limits, DLP on exports |

---

## 3. Controls

### 3.1 Identity

- Argon2id or scrypt with tuned parameters; benchmark on production hardware.
- Password policy per `03-roles-and-permissions.md`; breached-password check via
  k-anonymity (optional, Phase 3).
- Mandatory TOTP for privileged roles; recovery codes hashed.
- MFA enrolment requires password **plus** an out-of-band code. This closes the
  prototype defect where a password alone could install a new factor.
- New-device and new-country login alerts.
- Session tokens: 256-bit random, stored hashed, rotated on privilege change,
  revoked on password/MFA change and on deactivation.
- Optional IP allowlist for Admin, validated with `net.isIP()` and pinned proxy
  CIDRs.

### 3.2 Authorisation

- Permission catalogue checked server-side on every route.
- Scope predicate in every repository query.
- PostgreSQL RLS as a second layer.
- Object-level checks (e.g. ticket belongs to org/station) before any mutation.
- Return `404` rather than `403` when revealing existence would leak data.
- Tests: a negative test per endpoint per role.

### 3.3 Money and stock integrity

- Integer ngwee/ml, no floats.
- Append-only ledger and stock movements.
- Unique constraints as idempotency backstops (`collections.ticket_id`).
- Transactional credit check; `SELECT ... FOR UPDATE` on the organisation balance
  row.
- Second approver and step-up for limits, adjustments, credit notes, refunds.
- Nightly recompute and drift alert.
- Immutable invoices/receipts enforced by database rules, not just app code.

### 3.4 OTP and collection tokens

- 6-digit CSPRNG, HMAC with a pepper from the key vault.
- Bound to ticket + generation.
- Single use, time-boxed, attempt-limited.
- Confirmation token bound to `{ticket, generation, user, device, expiry}` and
  invalidated by regeneration, unlock, or expiry.
- OTP never logged, never in analytics, masked in documents.
- Constant-time comparison.

### 3.5 Files and documents

- Pre-signed uploads; server validates content type by magic bytes, size and hash.
- Images re-encoded to strip EXIF and malicious payloads.
- PDFs scanned before storage and served with `Content-Disposition: attachment`
  and `X-Content-Type-Options: nosniff`.
- Private buckets; short-lived signed URLs; no public listing.
- Immutable/object-lock bucket for invoices, certificates, receipts.
- SHA-256 stored for every document; verification endpoint.

### 3.6 Secrets and keys

- Key vault, not `.env` on disk.
- Separate keys per purpose: session signing, OTP pepper, field encryption,
  document signing, backup encryption.
- Strict base64 + minimum entropy validation at startup; reject known-weak values.
- Rotation runbook; old keys kept for decrypt-only during a transition.
- No secrets in logs, error messages, client bundles or CI output.
- Database credentials rotated; least-privilege database roles (app role cannot
  `DROP`, cannot read `audit_log` outside the audit service).

### 3.7 Network and edge

- TLS 1.3 only, HSTS, secure ciphers.
- WAF with managed OWASP rules and rate limiting.
- Admin endpoints optionally restricted by IP allowlist.
- `trust proxy` pinned to the load balancer CIDR; inbound `X-Forwarded-For`
  stripped at the edge.
- Database and Redis in private subnets, no public endpoint.
- Egress allowlist for Graph, Meta, and the payment provider.

### 3.8 Audit

- Append-only table with a hash chain covering **all** fields, including role and
  user agent.
- Nightly verification; monthly signed export to WORM storage.
- Sensitive actions recorded with before/after, request id, IP, user agent.
- A break in the chain raises an urgent alert and blocks exports.

### 3.9 Backups and DR

- PostgreSQL PITR with proposed 35-day retention, encrypted at rest with
  customer-managed keys where supported and audited.
- Encrypted database backups and versioned evidence copies in a separate
  Zambian facility and security account (or equivalent isolation).
- Off-country copies only after the destination, access, retention, and
  failover rules are approved. See [Zambia-first launch](14-africa-launch.md).
- Monthly restore drill with checksum and row-count verification.
- Quarterly full DR game day.
- Restore leaves foreign keys enabled on the restored database.

### 3.10 Application hardening

- Strict CSP, no inline scripts, `frame-ancestors 'none'`.
- CSRF: custom header + Origin check + SameSite=Strict.
- Input validation on every endpoint; output encoding in React.
- Dependency scanning (SCA), container scanning, secret scanning in CI.
- No stack traces to clients; structured errors with request ids.
- Security headers via helmet-equivalent.
- Feature flags for risky features; kill switches for WhatsApp and offline mode.

---

## 4. Prototype defects and where they are closed

| # | Defect found in the prototype | New design |
|---|---|---|
| 1 | Production blueprint ships demo credentials and `ALLOW_DEMO_IN_PROD` | No demo seed in any production path; startup fails if enabled |
| 2 | `TRUST_PROXY=true` allows IP spoofing outside the documented proxy | Pinned trusted CIDRs; edge strips inbound XFF |
| 3 | TOTP self-enrolment defeats 2FA on password-only compromise | Enrolment requires password + OOB code; alert on enrolment |
| 4 | OTP regeneration does not revoke issued confirmation tokens | Token bound to `otp_generation`; regeneration invalidates |
| 5 | `CAPTCHA=off` accepted in production | Startup refuses in production |
| 6 | Built-in CAPTCHA nonce is process-local | Nonces in Redis; Turnstile recommended when scaled |
| 7 | Weak base64 secrets accepted | Strict decoding + entropy check + vault |
| 8 | IP allowlist validator accepts non-addresses | `net.isIP()` validation |
| 9 | Audit hash omits role and user agent | Hash covers every stored field |
| 10 | Backup journal gaps undetected | Managed PITR + continuity checks on any custom export |
| 11 | Orphaned uploads on rejected proof | Validate before store; link-on-confirm with a cleanup job |
| 12 | Restore leaves `foreign_keys=OFF` | Restore re-enables FKs and verifies |
| 13 | Invoice filter label mismatch (`Partially Paid` vs `Part paid`) | Single status enum shared by API and UI |
| 14 | Alerts table reads the wrong field | Typed API client; no ad-hoc field names |
| 15 | In-process cron and single session assumptions | Durable queue; multi-instance safe jobs |
| 16 | No schema migration path | Versioned migrations with expand/contract |
| 17 | `REAL` money/volume columns | Integer ngwee/ml |
| 18 | Uploads served from the app process | Object storage + signed URLs |

---

## 5. Privacy

### Data minimisation

Collect only what the flow needs. Driver national ID and licence are needed for
gate verification and disputes; store them encrypted, restrict access to
Admin/Station Manager, and purge after the retention period.

### Lawful basis and consent

- Contractual necessity for account, ticket, collection and invoice data.
- Consent for WhatsApp notifications (recorded, revocable).
- Legitimate interest for fraud prevention and security logging, documented in a
  DPIA.

### Data subject rights

- Access: export of a user's own profile and activity.
- Correction: profile edits with audit.
- Deletion: account deactivation and PII purge where no legal retention applies;
  financial records are retained and pseudonymised where possible.
- Objection: opt out of non-essential notifications.

### Breach response

1. Detect (alert, report, anomaly).
2. Contain (revoke sessions, rotate keys, isolate).
3. Assess scope and affected data subjects.
4. Notify the Data Protection Commissioner and affected individuals within the
   period required by law **[counsel]**.
5. Remediate and write a post-incident report.
6. Update the register of breaches.

### Cross-border transfer

Normal production will be hosted in Zambia. A foreign backup, replica, recovery
deployment, or overseas vendor with access can still involve a cross-border
transfer. Before enabling any of these, confirm the applicable rules with
Zambian counsel, document the approved data classes and legal basis, sign
processor agreements, and record the transfer and access limits in the DPIA.
Do not treat encryption alone as transfer approval. **[counsel]**

---

## 6. Zambian legal and tax items

| Item | Why it matters | Action |
|---|---|---|
| Data Protection Act No. 3 of 2021 | Registration as a data controller, lawful processing, cross-border transfer, breach notification | Register with the Data Protection Commissioner; DPIA; privacy notice; processor agreements **[counsel]** |
| Cyber Security and Cyber Crimes Act No. 2 of 2021 | Security obligations, incident reporting, prohibited acts | Confirm obligations for a private operator; incident playbook **[counsel]** |
| Electronic Communications and Transactions Act No. 4 of 2021 | Validity of electronic records and signatures | Confirm that a drawn signature + audit trail meets the required standard for fuel delivery evidence; consider a digital signature (PKI) for certificates **[counsel]** |
| VAT Act (Chapter 351) and ZRA rules | Invoice content, 16% standard rate, TPIN/VAT numbers, sequential numbering | Confirm fuel VAT treatment (standard/zero/exempt) before building invoice maths **[tax]** |
| ZRA Smart Invoice / electronic invoicing | Possible obligation to transmit invoices to ZRA | Check applicability and integration requirements before Phase 2 **[tax]** |
| PACRA | Company registration details on invoices | Capture at onboarding |
| Records retention | ZRA and company law periods | Confirm exact years; default 7 in the design **[tax]** |
| Consumer protection / competition | Fair terms, no misleading pricing | Terms reviewed by counsel |
| Employment / data | Station staff monitoring, device location | Disclose in staff policy |

The invoice engine must be configurable for VAT mode and rate, because the answer
to the VAT question changes the numbers on every document.

---

## 7. Security testing plan

| Test | When | Scope |
|---|---|---|
| SAST + SCA + secret scan | every PR | whole repo |
| Dependency and container scan | every build | images |
| DAST (authenticated) | weekly in staging | API |
| Authorisation matrix tests | every PR | every endpoint x role |
| Tenant isolation tests | every PR | org and station scoping, RLS |
| Idempotency and concurrency tests | every PR | ticket create, collection confirm, payment post |
| Independent penetration test | before go-live, then annually | external + internal |
| Red-team scenario: insider fraud | before go-live | station + finance |
| Restore and DR drill | monthly / quarterly | backups, failover |
| Load test | before go-live | 5x expected peak |
| WhatsApp/email failure drill | quarterly | provider outage |

Target baseline: OWASP ASVS Level 2 for the API and admin console, Level 3 for
authentication, money movement and audit.

---

## 8. Security acceptance criteria

- No demo credentials, default passwords or seed data can exist in production.
- A password alone cannot enrol a new MFA factor.
- Regenerating an OTP invalidates any issued confirmation token within one request.
- Cross-tenant access returns 404 for every resource type, verified by tests and by
  direct SQL under RLS.
- Every money/stock write is idempotent and concurrency-tested.
- Audit chain verification covers role and user agent and detects a single-field
  tamper.
- Secrets are absent from the repository, images, logs and client bundles
  (verified by scanning in CI).
- A restored backup has foreign keys enabled and passes checksum verification.
- An external penetration test has no open high or critical findings at go-live.
