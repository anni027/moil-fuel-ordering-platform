# 05 - Station and Collection Flow

This is the operational heart of the system. It covers the Station Manager's day
from opening the tanks to closing the reconciliation, and every step between a
truck arriving and an invoice leaving.

The business described it as: log in, update how much fuel is in the tank, verify
the truck/driver/company/ticket, take the OTP, dispense, sign on the tablet, photo
of the amount dispensed, certificate, invoice, and an end-of-day check of how much
fuel actually went out.

---

## 1. The station day

Every station has a **business day** record: `(station_id, business_date)` in
`Africa/Lusaka`. It is the anchor for opening stock, receipts, collections,
adjustments and closing stock.

```text
       07:00                 throughout                20:00            20:30
         |                        |                       |                |
   OPEN DAY                 COLLECTIONS              CLOSE DAY       RECONCILE
   opening readings         gate -> OTP ->           closing          expected vs
   per tank (hard gate)     dispense -> confirm      readings         actual, note
```

### 1.1 The new-day prompt (explicit requirement)

"Whenever he logs in, if it's a new day, he has to be notified and update the tank
quantity."

Implementation:

1. On every station login, the app calls `GET /api/v1/station/day/today`.
2. If no day exists, the response is `{ requiresOpening: true, tanks: [...] }`.
3. The UI blocks the station dashboard with a full-screen "Open today's tanks"
   modal. Navigation to collections is disabled until it is submitted.
4. The API enforces the same rule server-side: any collection endpoint returns
   `409 DAY_NOT_OPEN` if today's day is missing or any active tank lacks an
   opening reading.
5. If the Station Manager dismisses the modal, a reminder is scheduled and Admin
   is alerted after the configured grace (default 09:00).
6. Opening can be done from a phone before arriving at the station, but the
   reading must be confirmed with a photo of the physical dip or gauge.

### 1.2 Opening readings

For each active tank: product, capacity, previous closing reading (shown, not
editable), current physical reading (litres or dip cm converted via the tank's
calibration chart), optional photo, optional note. The variance against the
previous closing is displayed live; a large variance requires a note and alerts
Admin, but does not block the day (fuel evaporates, meters drift, deliveries
happen after close).

All readings are append-only. A correction is a new reading with
`kind = 'correction'`, a reason, and an audit entry; the original is never edited.

### 1.3 Closing and reconciliation

At cut-off (per station, default 20:00):

- Closing reading per tank.
- The system computes, per tank:

```text
expected_closing = opening
                 + receipts
                 - dispensed_metered
                 + adjustments
variance_l       = actual_closing - expected_closing
variance_pct     = |variance_l| / max(opening + receipts, 1) * 100
```

- Within tolerance (default 0.5%): status `balanced`.
- Outside tolerance: status `variance`, a note is mandatory, Admin is alerted, and
  the station is flagged until an Admin resolves it.
- The day is locked after close. Reopening requires Admin action and is audited.

Two reconciliations are produced:

1. **Tank reconciliation** - physical stock vs book stock (above).
2. **Sales reconciliation** - litres dispensed by meter vs litres billed on
   invoices, per product. Any gap is listed per ticket.

The second one is what catches "fuel went out but no ticket was confirmed".

---

## 2. Collection state machine

```text
                    +-----------+
   Booked --------->| CheckedIn |   gate check passed (truck, driver, ticket)
     |              +-----------+
     |                    |
     |                    v
     |              +-------------+
     |              | OtpVerified |  OTP accepted, 30-min confirmation token issued
     |              +-------------+
     |                    |
     |                    v
     |              +-----------+
     |              | Dispensed |   meter readings + photo + signature captured
     |              +-----------+
     |                    |
     |                    v
     |              +-----------+
     |              | Collected |   stock posted, invoice + certificate issued
     |              +-----------+
     |
     +--> Cancelled
     +--> Expired (window + grace, reservation released)
     +--> Disputed (from Collected, invoice ageing frozen)
```

Transitions are guarded and audited. Illegal transitions return `409` with the
current state, never silently succeed.

| From | To | Actor | Guard |
|---|---|---|---|
| Booked | CheckedIn | station | day open, ticket at this station, window valid, not blacklisted |
| Booked/CheckedIn | Cancelled | org user / admin | before OTP verification |
| CheckedIn | OtpVerified | station | OTP valid, not locked, not expired, generation matches |
| OtpVerified | Dispensed | station | meter readings, photo, signature, variance rule |
| Dispensed | Collected | station | confirm token valid, generation matches, stock available |
| OtpVerified/Dispensed | Booked | system | confirmation token expired (30 min) -> re-verify OTP |
| Booked | Expired | system | window end + grace passed |

---

## 3. Step-by-step at the station

### Step 0 - Day open (once)

Covered above. Until done, the collection screen shows "Tanks not opened today"
with a button, not an error page.

### Step 1 - Gate check

The truck arrives. The Station Manager (or attendant) opens **Collections -> New**
and either scans the ticket QR or types the ticket number.

Capture and validate:

| Check | Rule |
|---|---|
| Ticket exists | else `404 TICKET_NOT_FOUND` |
| Belongs to this station | else `403 WRONG_STATION` |
| Status is `Booked` | else show current state |
| Collection window | now within window, or within early/late grace (default 30 min early, 2 h late, configurable) |
| Organisation status | not hard-blacklisted |
| Vehicle | matches the booked vehicle; substitution allowed with a reason + org/Admin notification |
| Driver | matches the booked driver; ID and licence captured; substitution allowed with reason |
| Driver blacklist | blocks |
| Vehicle blacklist | blocks |
| Duplicate collection | a collection row already exists for this ticket -> show it, do not create another |

Recorded: gate check time, station user, ticket, vehicle reg (entered + booked),
driver name/ID/licence, company name as presented, seal numbers optional, queue
number, photo of the truck plate optional, substitution reason if any.

This is the step the business described as "verify the truck, driver credentials,
company name and ticket number". It is separate from the OTP so that a mismatch is
caught before the code is consumed.

### Step 2 - OTP verification

The driver gives the code; the Station Manager enters it (or the driver enters it
on the tablet, at the station's choice).

- 6 digits, numeric keypad, large touch targets.
- Server checks: hash matches for the current `otp_generation`, not expired, not
  consumed, attempts < 5, ticket not locked.
- Wrong code: generic "Code not valid" (never reveals whether the ticket exists),
  attempt counter increments, 5 wrong -> 15-minute lock + Admin alert.
- Success: ticket -> `OtpVerified`, a signed **confirmation token** is issued,
  bound to `{ticket_id, otp_generation, station_user_id, expires_at}` with a
  30-minute life.
- The OTP itself is now spent for authorisation purposes. It cannot be used again
  even if the collection is abandoned; the customer must regenerate.

Explicit requirement: **the OTP expires after use**. Enforced by
`otp_consumed_at` set at collection confirm, plus the generation check on the
token, plus a time expiry. Regenerating the OTP bumps the generation, which
invalidates any token already issued.

### Step 3 - Pre-dispense review

A single screen the manager must acknowledge:

- Organisation, ticket number, product.
- Litres authorised, rate, value.
- Tank selected (default: the tank with the most of that product; overridable).
- Current book stock in that tank, and whether it covers the authorised litres.
- Vehicle and driver as checked in.
- Credit status: "Reserved" (no live credit check needed at this point; the
  reservation already covers it).
- Variance tolerance for this station.
- Any notes from the customer.

If stock is insufficient: block with the available litres and offer "partial
dispense" (records the lower amount, releases the difference) or "abort".

### Step 4 - Dispense and capture

The physical dispensing happens at the pump. The system captures:

| Field | Required | Notes |
|---|---|---|
| Opening meter (totaliser) | yes | litres, 2 decimals |
| Closing meter | yes | must be > opening |
| Dispensed litres | derived | closing - opening; not typed by the user |
| Nozzle / pump number | yes | |
| Tank | yes | |
| Start time / end time | auto + editable | |
| Temperature / density | optional | for later reconciliation accuracy |
| Product | from ticket | must match tank product |

`dispensed = closing - opening`. If it differs from authorised litres by more than
the tolerance (default 1%):

- the manager must enter a reason (minimum 8 characters),
- an alert goes to Admin,
- if it exceeds the hard cap (default 2% over, or any amount over the authorised
  litres), an Admin override is required before confirm.

Under-delivery within tolerance is allowed and invoices the dispensed amount.

### Step 5 - Signature and evidence

On the tablet:

1. **Driver signature** - canvas with pointer/stylus, minimum ink threshold,
   stored as PNG with a transparent background, plus the typed driver name and ID.
2. **Attendant signature** - optional but recommended; the Station Manager signs
   as the MOIL witness.
3. **Photo of the meter / dispensed amount** - camera capture, compressed to
   ~1600 px, max 3 MB, EXIF stripped, GPS and device timestamp recorded separately.
4. **Photo of the delivery note / pump display** - optional second photo.
5. **Declaration** - a checkbox the driver (or manager on the driver's behalf)
   confirms: "I confirm the quantity shown was delivered to this vehicle."

Evidence rules:
- Images are validated by magic bytes, not file extension, before storage.
- Hashes (SHA-256) are computed and stored.
- Evidence is uploaded to object storage; the database stores only keys + hashes.
- The signature must be at least ~1.5 KB of PNG data (blank canvas is rejected).
- The whole evidence bundle is hashed into the certificate.

### Step 6 - Confirm (the atomic moment)

`POST /api/v1/collections/:id/confirm` with `Idempotency-Key`.

Inside one database transaction:

1. Lock the ticket row; verify state and `otp_generation`.
2. Verify the confirmation token signature, expiry and binding.
3. Recompute dispensed litres; re-check tolerance and stock.
4. Insert the `collections` row (unique on `ticket_id`).
5. Decrement tank stock and insert a `stock_movements` row.
6. Ticket -> `Collected`, set `otp_consumed_at`, clear the confirmation token.
7. Convert the credit reservation into an invoice debit (release + debit).
8. Allocate the invoice number, insert the `invoices` row with locked rates.
9. Insert `documents` rows for the certificate and invoice (status `pending`).
10. Insert outbox events: `collection_confirmed`, `invoice_issued`,
    `certificate_ready`, `stock_low` if applicable.
11. Audit entry with the evidence hashes.

After commit: enqueue PDF rendering, send notifications, emit SSE to the customer,
station and Admin dashboards.

If any step fails, nothing is written. A retry with the same idempotency key
returns the original result. A retry with a new key hits the unique constraint and
returns the existing collection, not a second one.

### Step 7 - Documents

**Collection certificate** (PDF/A), content:

- Certificate number, issue timestamp, verification QR/link.
- MOIL details, station, TPIN/VAT numbers.
- Organisation, ticket number, order reference.
- Product, litres authorised, litres dispensed, variance and reason.
- Tank, pump/nozzle, opening and closing meter readings.
- Gate check details: vehicle, driver name, ID, licence, company as presented.
- Attendant name and signature image.
- Driver signature image.
- Timestamped photo references (embedded thumbnails or links).
- Hash of the evidence bundle and of the PDF itself.
- A statement that the certificate is verifiable at the QR link.

**Tax invoice**: organisation billing details, TPIN, invoice number (sequential,
gap-free per series), date, due date, product lines, quantity, unit rate, net, VAT,
gross, discount vs pump price, ticket and certificate references, payment terms.

**Delivery note** (optional): a one-page plain document for the driver to carry.

All three are immutable. Corrections are credit notes or reissued documents with a
new number and a reference to the original, never edits.

### Step 8 - Notifications at collection

Triggered by the confirm transaction, not inline:

- Customer org admins + booker: "Fuel collected" with litres, station, vehicle,
  invoice and certificate links (email + WhatsApp).
- MOIL Admin: collection summary; immediate alert if variance or override.
- Station manager: receipt copy for their records.
- Finance: invoice issued.

See `07-notifications.md` for the full matrix and templates.

### Step 9 - End of day

Covered in section 1.3. The Station Manager:

1. Enters closing readings (with photos optional).
2. Reviews the system's per-ticket list: ticket, litres billed, litres metered,
   variance.
3. Reviews receipts and adjustments for the day.
4. Submits. The system computes variances and either marks the day balanced or
   raises a variance case.
5. Prints/exports a day sheet PDF for the station file.

Admin view: all stations, today's status (`open`, `closed`, `variance`,
`unreconciled`), variance value, who closed it, time.

---

## 4. Screens

| Screen | Purpose | Key elements |
|---|---|---|
| Station home | Today at a glance | Day status, tanks, open tickets, alerts, "New collection" |
| Open day | Opening readings | Per-tank cards, previous closing, variance, photo |
| New collection | Gate check | QR scan, ticket lookup, vehicle/driver form |
| Verify | OTP | Numeric pad, attempt counter, lock state |
| Dispense | Meter + evidence | Opening/closing, nozzle, photos, signature pad |
| Review & confirm | Final check | Variance, declaration, confirm button |
| Collection detail | After the fact | Certificate, invoice, evidence, timeline |
| Close day | Reconciliation | Closing readings, per-ticket list, variance, submit |
| Day history | Audit | Every day, every reading, every close, exportable |

Tablet-first design: large touch targets, no hover-only actions, works in
landscape, camera capture, signature canvas, readable in sunlight (high contrast).

---

## 5. Failure modes and how the system behaves

| Failure | Behaviour |
|---|---|
| Network drops after OTP verify | Confirmation token lives 30 min; captured evidence is kept locally as a draft; retry submit with the same idempotency key |
| Network drops during confirm | Client retries; unique constraint guarantees one collection |
| Tablet battery dies | Draft (photos, signature, readings) is persisted locally before confirm; the manager can resume on another device by re-verifying the OTP (the old token is device-bound) |
| OTP lost | Customer regenerates; old token invalid |
| OTP locked (5 wrong) | Admin unlocks; unlocking bumps generation; the customer is notified |
| Ticket already collected | Show the existing collection with certificate and invoice |
| Wrong station | 403 with the correct station name (only if the user is allowed to know it) |
| Tank stock insufficient | Block; offer partial dispense or abort |
| Meter rollover | Explicit "meter rolled over" flag; dispensed = (max - opening) + closing; requires note |
| Signature pad fails | Cannot confirm; fallback is a paper signature photographed and uploaded, flagged for Admin review |
| Printer unavailable | Documents are digital; the customer gets them by email/WhatsApp; station can reprint later |
| Power cut | Draft persists; day remains open; Admin alerted if no activity during opening hours |
| Duplicate gate check | Returns the existing gate check, does not create a second |
| Clock drift on tablet | Server timestamps are authoritative; device time is recorded for forensics only |

---

## 6. Offline policy

Default (Phase 1-3): **online required to confirm**. The tablet keeps a local
draft of evidence so nothing captured is lost, and retries automatically.

Phase 4 optional: full offline collection for specific stations, gated by a signed
policy, because it weakens OTP single-use guarantees:

- The ticket must be pre-downloaded while online (with its OTP already verified).
- The device stores an encrypted local queue with a device-bound key.
- On reconnect, the server accepts the queued collection only if the ticket is
  still `OtpVerified` for that device and no other collection exists.
- Any conflict is resolved in favour of the server and flagged for Admin.

Do not enable this by default. It is a business risk decision, not a technical one.

---

## 7. Data captured per collection (summary)

```text
collection
  id, ticket_id (unique), station_id, tank_id, product
  gate_check: at, by, vehicle_reg, vehicle_booked_reg, driver_name, driver_id_no,
              driver_licence, company_as_presented, seal_numbers, substitution_reason
  otp: generation, verified_at, verified_by
  meter: opening, closing, dispensed, rollover_flag, nozzle
  times: started_at, ended_at
  variance: litres, pct, reason, override_by, override_reason
  evidence: photo_keys[], signature_key, attendant_signature_key, bundle_hash
  documents: certificate_id, invoice_id
  actor: confirmed_by, confirmed_at
```

---

## 8. Acceptance criteria

- A station cannot confirm any collection until the day is open and every active
  tank has an opening reading.
- An OTP works exactly once; a second attempt returns `409 OTP_ALREADY_USED`.
- Regenerating an OTP invalidates an outstanding confirmation token immediately
  (test: verify, regenerate, then try to confirm -> 409).
- A confirmation token older than 30 minutes is rejected.
- Confirming twice with different idempotency keys produces exactly one collection,
  one stock movement, one invoice and one certificate.
- A variance above tolerance without a note is refused.
- A variance above the hard cap without an Admin override is refused.
- The certificate PDF hash matches the stored hash and the QR verification page
  reports "valid" for the collection.
- Closing a day with a variance above tolerance creates a variance case and an
  Admin alert, and the station shows as flagged until resolved.
- Every reading, gate check, OTP event, confirm and close appears in the audit log
  with the acting user, station and timestamp.
