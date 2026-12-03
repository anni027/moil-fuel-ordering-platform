# MOIL Energies Zambia: B2B Fuel Ordering (live prototype)

A working prototype with a real backend. Customers place bulk fuel orders against a hard credit limit, drivers collect with a one-time OTP at the station, an invoice is issued automatically at the bulk rate, and Admin approves payments, which unlocks credit and issues receipts.

Stack: Node 22, Express, SQLite (WAL) with an encrypted continuous backup, React 18 + Vite front-end served by the same process.

## Run it in 2 minutes

```bash
npm install
npm run build                      # builds the React app into web/dist
SEED_DEMO=true npm start           # http://localhost:8080 with demo data
```

Development with hot reload: `npm run dev:server` in one terminal and `npm run dev:web` in another (http://localhost:5173).

### Demo accounts (only when `SEED_DEMO=true`)

Sign in with an **email address or a phone number** — both work as the login ID.

| Role | Email | Password |
|---|---|---|
| Super Admin (creates and manages Admins) | admin@moilzambia.com | `Kasupe#Ops!2026` (2FA enrolment is forced at first sign-in) |
| Admin (operations; manages stations and customers) | ops.admin@moilzambia.com | `Kasupe#Ops!2026` |
| Customer (Kabwe Fuels, Primary) | mwansa.kabaso@kabwefuels.co.zm | `Lusaka#Fuel!2026` |
| Station (Lusaka Depot manager) | grace.banda@moilzambia.com | `Depot#Fuel!2026` |

Demo orders you can collect right now at Lusaka Depot: `MOIL-LSK-<year>-0142` with OTP `482913`, and at Ndola Depot `MOIL-NDL-<year>-0138` with OTP `193847`.

Try this path: sign in as Kabwe Fuels, create an order for 90,000 L (it is blocked, showing limit, used, available and shortfall, with an Upload Payment button), upload a payment, sign in as Admin and approve it under Accounting, Payments Approval, then watch the credit open up.

## What is built (mapped to the spec)

| Spec item | Where |
|---|---|
| Admin Accounting: Overview, Invoices, Payments Approval, Receipts, Pricing | Admin, Accounting |
| Revenue, receivables, aging (Current, 1-30, 31-60, 61-90, 90+), overdue, per-customer bulk-rate overrides | Accounting Overview and Pricing |
| Auto invoice on OTP-verified collection (bulk rate, pump rate shown, discount saved, VAT 16%, station, truck, driver, Order No, OTP mask) | Station, Verify Collection, then Invoices |
| Receipt on payment approval, applied to oldest invoices first | Accounting, Receipts |
| Hard credit block in ZMK and litres with shortfall and Upload Payment action; pending payments never unlock credit | Customer, New Order |
| Security & Backup centre: live backup status, restore points, restore test, point-in-time restore, full CSV export, 2FA, session timeout, password policy, IP allowlist, sessions, alerts, audit log | Admin, Security & Backup and Audit log |
| Pump meter photo, opening and closing meter readings and the driver's on-screen signature at collection; fuel cannot be released without them | Station, Verify Collection (steps 3 and 4) |
| Live order status for customer, station and admin with no refresh, so both sides see the same record at the same moment | Server-Sent Events, `server/routes.js` `/api/stream` |
| Completion email to the client through Microsoft 365: order summary, pump reading photo, driver signature, delivery receipt and tax invoice PDF | `server/services/outbox.js`, `server/mail.js`; Admin, Email log |
| Tank dip entry (morning and evening) converted to litres through the uploaded dip chart, with an automatic daily tally against received, collected and adjusted stock | Station, Tank Dips; Admin, Tanks & Dips |
| Daily reminders to the Station Manager before each cut-off, at it, and an Admin alert if still missing; times set per station | `server/services/reminders.js`; Admin, Tanks & Dips, Reminder times |
| Installable app for Android, iPhone, iPad and tablets (PWA) | Open the site in Chrome or Safari and choose Install or Add to Home Screen |
| Server-side RBAC (customer sees own company, station manager own station, Admin all) | `server/perm.js`, enforced on every route |
| Super Admin above Admin: only a Super Admin creates or manages Admin accounts; Admins manage station staff and customers | Admin, Users & Roles; `server/perm.js` `isSuperAdmin` |
| Sign in with email **or phone number** as the unique login ID | `server/auth.js` `findByIdentifier` |
| Blacklist an organisation (blocks sign-in, booking and collection; audited reason; reversible) | Admin, Customers; `server/services/admin.js` |
| Station Manager publishes the fuel rate for their own station; Admin/Super Admin can set any station or the global rate | Station, Fuel Rates; Admin, Accounting, Pricing |
| Email **and WhatsApp** notifications at booking (ticket + OTP), collection (signature + invoice) and payment approval (credit replenished) | `server/services/outbox.js`, `server/mail.js`; Admin, Notifications |
| No self-registration; Admin creates B2B accounts | Admin, Customers |

Details of every security control, including what is NOT covered, are in [docs/SECURITY.md](docs/SECURITY.md).

The production backend, roles, collection flow, credit, notifications and delivery plan are in [docs/plan/README.md](docs/plan/README.md). That folder is the implementation contract; this prototype is the reference for the business rules, not the target architecture.

Development of the replacement backend has started in [`platform/`](platform/README.md). It uses PostgreSQL and exposes `/api/v1` without changing how this prototype runs.

## Business rules worth knowing

- Credit available = limit + approved payments - (open orders + collected orders). Checked in ZMK and in litres; either one short blocks the order.
- A payment's litre equivalent is its amount divided by the customer's diesel bulk rate at the moment of approval.
- Rates and VAT treatment are locked on the order when it is created. Rate changes affect new orders only.
- Rates are treated as VAT-inclusive by default (Security, Orders, OTP and pricing). Switch it off to add VAT on top.
- The OTP is shown once at order creation and stored only as a keyed hash. The customer can regenerate it. It expires at the end of the collection day plus 12 hours. Five wrong attempts lock the order for 15 minutes and raise an alert.
- Collection is four steps at the station: verify the OTP, review, capture the pump photo and driver signature with the meter readings, then confirm. Confirm reduces stock, issues the invoice and queues the completion email. The proof is locked once the order is Collected.
- If the metered litres differ from the ordered litres by more than the tolerance (default 1%, Security settings), the station must write a reason and Admin is alerted. The customer sees the note in the proof and the email.
- Dip charts are two columns (dip, litres). Readings between rows are interpolated and readings outside the chart are refused. Expected closing = morning dip + received - collected +/- adjustments; a gap above the dip tolerance (default 0.5%) is flagged to Admin.
- Photos are shrunk on the device to about 1600 px before upload, and the server rejects anything over 3 MB for proof or 6 MB for dips.
- The completion email always attaches the PDF (Delivery Receipt and Tax Invoice). The pump photo and signature are shown inside the email when they are small enough, otherwise they are in the PDF. Failed sends retry for about 17 hours, then alert Admin. The payment receipt is a separate document issued when Admin approves a payment.

## Configuration

Copy `.env.example` to `.env`. In production `APP_SECRET`, `BACKUP_KEY` and `COMPANY_TPIN` are required and the app refuses to start without the two secrets. Placeholder pump and bulk rates are seeded (Diesel 35.00 / 32.50, Petrol 36.90 / 34.20); set the real ones in Accounting, Pricing.

First admin on a fresh production database:

```bash
node scripts/create-admin.js --email you@moilzambia.com --name "Your Name"
```

## Human verification at sign-in

Every sign-in (customers, station staff and Admin) must pass a human check before the password is even looked at. By default this is a built-in picture challenge: five letters, valid for 3 minutes, single use, with the answer never sent to the browser. To use Cloudflare Turnstile instead, set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY`. `CAPTCHA=off` exists for automated tests only. The existing lockout, rate limits and 2FA still apply on top.

## Field app (phones and tablets)

The station screens are an installable web app (PWA), so there is nothing to publish to an app store. On an Android phone or tablet open the site in Chrome and choose Install app. On iPhone or iPad open it in Safari, Share, Add to Home Screen. The camera opens directly for the pump photo, the signature is drawn with a finger or stylus, and the screen updates live. The app needs a connection to save a collection; it does not queue work offline. HTTPS is required for installation and the camera (use the Caddy setup in `deploy/`).

## Email setup

Step by step for Microsoft 365 (Azure app registration, Mail.Send permission and restricting it to one mailbox) is in [docs/MICROSOFT365.md](docs/MICROSOFT365.md).

## Deploy

1. **Prototype on a test VM:** set `.env`, set `DOMAIN`, run `docker compose up -d --build`. Caddy issues the certificate and serves TLS 1.3 only (`deploy/Caddyfile`). Do not use this single-server setup for production.
2. **Render test instance:** `render.yaml` is a blueprint that deploys with demo data on a persistent disk. Demo only.
3. **Production hosting for the replacement:** see the [Zambia-first launch plan](docs/plan/14-africa-launch.md). Zambia is the primary; other countries are for approved disaster recovery only.

The Docker, Compose, Caddy and Render files are written but were NOT run in the build environment (no Docker daemon was available). The app itself was run in production mode and tested.

## Backup and restore runbook

- Every database change is journalled and shipped (AES-256-GCM) to the backup store about every 2 seconds. Encrypted snapshots are taken hourly. Retention is 30 days minimum, always keeping one snapshot older than the window as a base.
- A restore test runs monthly (and on demand in the UI): it rebuilds the database from the backup into a throwaway file and checks integrity, the audit chain and row counts. Failures raise an alert.
- List restore points: `node scripts/restore.js --list`
- Build a restored copy at a point in time without touching production: `node scripts/restore.js --target 2026-11-20T09:00:00Z`
- Replace the live database (stop the app first): `node scripts/restore.js --target latest --apply --yes`. The old database is kept as `pre-restore-*.db`.
- The browser UI only ever restores into a staging copy.

## Tests

`npm test` runs 57 tests against a real server and real SQLite: credit blocking, invoicing, FIFO receivables, RBAC, lockout, 2FA, sessions, CSRF, IP allowlist, OTP rules, backup, point-in-time restore, tamper detection and the restore test, plus delivery proof rules, the Microsoft Graph request, email retries, dip charts and tally, reminders, the live stream and restore of the new tables.
