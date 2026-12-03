# Security and operations notes

Status key: **Done** = implemented and covered by tests. **Infra** = needs a deployment decision outside the code. **Gap** = not done.

## Access and authentication

| Requirement | Status | Notes |
|---|---|---|
| Server-side RBAC | Done | Every route is checked in `server/perm.js`; customers are scoped to their own company, station users to their own plant in SQL, not in the UI. |
| Mandatory Admin 2FA | Done | TOTP (RFC 6238) with replay protection. Admin cannot reach any admin screen until enrolled. Optional switches for station and customer users. |
| Password policy | Done | Min 10, upper, lower, number, symbol; 90-day expiry for Admin; scrypt hashes. |
| Lockout | Done | 5 failures locks the account for 15 minutes and raises an alert. |
| Session timeout and single session | Done | 30 minutes idle (configurable 5 to 120). A new sign-in ends the old session. Opaque HttpOnly SameSite=Strict cookie, only a hash is stored. |
| Admin-only B2B account creation | Done | No registration route exists. |
| Admin IP allowlist | Done | Includes a guard that refuses to save a list that excludes the Admin's current IP. Needs `TRUST_PROXY=true` behind a proxy so the real IP is seen. |

## Data protection

| Requirement | Status | Notes |
|---|---|---|
| TLS 1.3 in transit | Infra | Caddy config enforces TLS 1.3 only, or set `TLS_CERT_FILE` and `TLS_KEY_FILE` for the app to do it. Not exercised in the build environment. |
| AES-256 at rest | Infra | The live SQLite file is not encrypted by the app. Put `DATA_DIR` on an encrypted volume (LUKS, EBS encryption, encrypted persistent disk). Backups ARE encrypted by the app with AES-256-GCM. 2FA secrets are additionally encrypted per field. |
| OTPs and passwords never in plain text | Done | OTP is a keyed hash bound to the order, single use, expires, rate limited. |
| Full audit log | Done | Append-only and hash-chained. Database triggers block update and delete. The UI verifies the chain. |
| Rate limiting | Done | Login, OTP verification (per user and per order), uploads, and a global limit. |
| CSRF and headers | Done | Custom header plus Origin check on writes, strict CSP, HSTS in production, no framing. |
| Uploads | Done | Proof files are judged by content (PDF, PNG, JPG), 5 MB cap, stored by hash outside the web root, served with a sandboxing CSP. |
| CSV injection | Done | Exports neutralise cells that start with `=`, `+`, `-`, `@`. |

## Backup

| Requirement | Status | Notes |
|---|---|---|
| Continuous backup separate from the live DB | Done | Change journal shipped about every 2 seconds. Separate store. In production use a different volume or S3. A backup directory inside the data directory is refused at startup. |
| Encrypted | Done | AES-256-GCM, key derived from `BACKUP_KEY`, which should live outside the app server. |
| 30-day retention, point-in-time restore | Done | Newest snapshot at or before the target, plus journal replay. |
| Monthly restore test | Done | Scheduled and manual, results shown in the UI, failures alert. |
| Exportable full CSV | Done | Admin only, audited, excludes password hashes, 2FA secrets and OTP hashes. |
| S3 store | **Gap (untested)** | Implemented but never run against a real bucket. Test it against a staging bucket before relying on it. |
| Backup monitoring | Done | Health status in the UI plus alerts to `ALERT_WEBHOOK_URL`. |

## Operational

| Requirement | Status | Notes |
|---|---|---|
| Separate prod, staging, backup environments | Infra | Use separate deployments with their own `APP_SECRET` and `BACKUP_KEY`. Restores in the UI go to a staging copy. |
| Least-privilege DB user | Partial | SQLite has no database users. The app runs through a restricted facade: no DDL or PRAGMA, DELETE only on three tables, no writes to system tables. This is a code-level control, not a database-level one. On PostgreSQL create a dedicated role with `GRANT SELECT, INSERT, UPDATE` on app tables, `DELETE` only on `sessions`, `vehicles`, `customer_prices`, and `REVOKE UPDATE, DELETE` on `audit_log`, `invoices`, `receipts`. |
| Data residency | Infra | This document describes the prototype. For production, follow the [Zambia-first launch plan](plan/14-africa-launch.md); off-country backup copies require separate approval. |

## Field capture, live updates and email

- Images are judged by content (JPEG or PNG signature), not file name, capped in size, stored by SHA-256, and served only through authorised routes with `nosniff` and a sandbox CSP. A customer can only open proof for its own orders; a station only its own plant.
- Delivery proof is bound to the signed confirm token of the verifying user and is locked by a database trigger once the order is Collected; it cannot be edited or deleted afterwards, and every change is audited.
- The live stream carries order ids and status only, is scoped by role, rechecks the session on every heartbeat, and is capped at 5 connections per user.
- Email goes only to the customer's registered address and the order creator (plus an optional Admin copy). Customer text is HTML-escaped. The Microsoft 365 client secret lives in the environment only. Restrict the app to one mailbox with an Exchange application access policy (see MICROSOFT365.md).
- The service worker never caches `/api`, so orders, photos and readings are never stored on the device by the app shell.

## Human verification

Sign-in requires a CAPTCHA (built-in picture challenge or Cloudflare Turnstile). The built-in one is signed with a key derived from `APP_SECRET`, expires in 3 minutes and is single use even after a wrong answer; used ids are held in memory, so with several app servers use Turnstile. A picture challenge slows scripted guessing but does not stop a determined attacker with a solving service, so keep the lockout, rate limits and 2FA.

## Known limits of this prototype

- SQLite on one server is right for a pilot, not for high availability. Plan a move to PostgreSQL if you need multiple app servers.
- The restore-to-production path is deliberately a command-line step, not a button.
- Pump and bulk rates and the company TPIN are placeholders until Admin and the environment set them.
- Completion and reminder emails use Microsoft Graph and have been tested against a mocked Graph only, not a live tenant. Temporary passwords are still shown once to Admin and OTPs once to the customer; there is no SMS.
- Reminders reach the Station Manager inside the app (banner, inbox, browser pop-up while the app is open) and by email. True background push to a closed phone is not built.
- The station app needs a connection to save a collection or reading. There is no offline queue.
- No external penetration test has been done. Commission one before handling real customers.
