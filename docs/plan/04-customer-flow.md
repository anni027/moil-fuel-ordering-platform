# 04 - Customer Organisation Flow

Who this is for: a company with trucks that buys fuel from MOIL. In the business's
words, "the client is basically an organisation which books the truck".

---

## 1. Onboarding

Done by a MOIL Admin (or Super Admin). There is no self-registration.

### Step 1 - Organisation record

| Field | Required | Notes |
|---|---|---|
| Legal name | yes | As it appears on the invoice |
| Trading name | no | |
| TPIN | yes | Required on Zambian tax invoices |
| VAT number | if registered | Determines VAT treatment |
| Registration number | yes | PACRA |
| Sector | yes | Mining, logistics, agriculture, construction, fuel reseller, other |
| Registered address | yes | |
| Billing address | yes | If different |
| Province / region | yes | For demographics dashboards |
| Primary contact | yes | Name, role, email, phone |
| Credit limit (ZMK and litres) | yes | Set by Admin, needs second approver above threshold |
| Payment terms (days) | yes | Default 30 |
| Products allowed | yes | Diesel, petrol (a customer may be diesel-only) |
| Price tier | yes | Global, station, or organisation-specific rate card |
| Collection stations allowed | yes | Default all, can be restricted |
| Status | yes | `active`, `on_hold`, `blacklisted` |

### Step 2 - First org admin

The Admin creates the first user with `org_admin`. That person receives an
invitation, sets a password, enrols MFA, verifies their phone, and can then create
the rest of the organisation's users.

If the Admin wants to hand over without holding credentials, the invitation link
flow is used. Temporary passwords are shown once and never emailed in clear.

### Step 3 - Vehicles and drivers

Either the org admin/fleet manager enters them, or they are imported from CSV.

**Vehicle**: registration number (unique per org), make/model, tank capacity,
compartment count, product compatibility, tare weight, GPS provider optional,
active flag, photo optional.

**Driver**: full name, national ID number, licence number and expiry, phone,
photo, active flag. A driver can be shared across vehicles. Drivers do not get a
login at launch (Q10); they are identified at the gate and by the OTP.

### Step 4 - Credit line

The Admin sets the limit after checking the organisation's payment history. The
first limit for a new organisation is usually zero until the first payment is
verified. Limits are expressed in both ZMK and litres because a customer can be
limited by money or by volume. See `06-credit-and-payments.md`.

### Step 5 - Welcome pack

Email + WhatsApp to the org admin: portal link, how to book, how the OTP works,
who to call, and the payment instructions with the organisation's unique payment
reference.

---

## 2. Organisation user roles

| Role | Typical person | Can do |
|---|---|---|
| `org_admin` | Owner / GM | Everything in the org, including users and credit visibility |
| `org_booker` | Dispatch / operations | Create, reschedule and cancel tickets, reveal OTP |
| `org_finance` | Accountant | Submit payment proof, view invoices, receipts, ledger, export |
| `org_fleet` | Fleet supervisor | Manage vehicles and drivers |
| `org_viewer` | Auditor / management | Read-only |

An org admin can hold several roles at once through multiple memberships, but the
UI shows one primary role. Multiple org admins are allowed; the last one cannot be
deactivated.

---

## 3. Booking a ticket

### 3.1 Wizard steps

1. **Product and volume** - diesel or petrol (only products the org is allowed),
   litres, or "fill the truck" using the vehicle's capacity.
2. **Station and window** - station (restricted to the allowed list), collection
   date, time window (for example 08:00-12:00 CAT).
3. **Vehicle and driver** - pick from the org's list; a one-off vehicle/driver can
   be added with a reason (flagged for Admin review).
4. **Review** - rate, gross, VAT, discount vs pump price, credit before and after,
   available credit in ZMK and litres, shortfall if any.
5. **Confirm** - creates the ticket, reserves credit, generates the ticket number
   and the OTP.

### 3.2 Preview is a server call, not client maths

`POST /api/v1/tickets/preview` returns the exact numbers the confirm will use:
locked rate, VAT split, gross, credit position, shortfall in ZMK and litres,
whether the collection window is valid, and whether the vehicle/driver is
blacklisted. The UI must not compute credit locally.

### 3.3 Credit check (hard block)

The confirm fails with `409 CREDIT_INSUFFICIENT` when either dimension is short:

```text
available_zmk    = limit + approved_payments + adjustments - invoiced - active_reservations
available_litres = limit_l + approved_payment_litres + adjustments_l - invoiced_l - reserved_l
```

The error body includes limit, used, reserved, available, required and shortfall so
the UI can show the "Upload payment" action. Pending payments never unlock credit.

### 3.4 Reservation

On confirm, a `reservation` ledger entry is written for the full ticket value. It
is released when:
- the ticket is cancelled, or
- the ticket expires without collection, or
- the collection is confirmed (converted to an invoice debit), with any
  under-delivery difference released automatically (Q11).

### 3.5 Ticket number

Format: `TKT-<STATION>-<YYYY>-<sequence>`, e.g. `TKT-LSK-2026-000142`.
Human-readable, unique per station per year, never reused. Printed on the ticket
PDF and encoded in a QR code that the station can scan.

### 3.6 OTP delivery

The OTP is generated at confirm and is **shown once** in the portal, with a
countdown. It is also:

- emailed to the booker (masked in logs, never in analytics),
- sent on WhatsApp to the booker if the org enabled WhatsApp OTP delivery,
- never sent to the driver directly unless the customer chooses "send to driver".

The booker gives the code to the driver. The customer can regenerate it at any
time while the ticket is open; regeneration invalidates the old code **and any
station confirmation token already issued**. The old code's attempts counter is
reset and an audit entry is written.

### 3.7 Ticket document

A PDF/A ticket with: ticket number and QR, organisation, station, product, litres,
locked rate, gross, collection window, vehicle, driver, OTP instructions (not the
code), terms, and support contacts. Available immediately after booking.

---

## 4. Managing tickets

| Action | Who | Rules |
|---|---|---|
| View | org users | Own organisation only |
| Reveal OTP | booker, org admin | Audited; rate-limited; never shown in list views |
| Regenerate OTP | booker, org admin | Only while `Booked` / `CheckedIn` / `OtpVerified`; invalidates tokens |
| Reschedule | booker, org admin | Before collection starts; new window must be valid; credit stays reserved |
| Cancel | booker, org admin | Before OTP verification; releases reservation; after verification, Admin approval needed |
| Dispute | any org user | Opens a case, freezes invoice ageing for that invoice pending review |

Statuses the customer sees:

```text
Booked -> CheckedIn -> OtpVerified -> Collected
   \-> Cancelled     \-> Expired
   \-> Disputed (from Collected)
```

Plain-language labels in the UI: "Booked", "Truck at gate", "Code verified",
"Fuel collected", "Cancelled", "Expired", "Under review".

### No-show and expiry

If the truck does not arrive by the end of the collection window + grace:

1. Ticket moves to `Expired`.
2. Reservation is released.
3. Customer and Admin are notified.
4. A no-show counter increments on the organisation; repeated no-shows feed the
   Admin dashboard and can trigger a credit review.

Grace period default: 4 hours after window end. Configurable per station.

### Partial collection

If the truck can only take less than booked (compartment limit, product shortage),
the station records the dispensed litres. The difference:

- is released from the reservation,
- is not invoiced,
- appears on the certificate and in the notification as "ordered X, dispensed Y".

If the customer needs the remainder, they book a new ticket. There is no automatic
split ticket in Phase 1.

### Over-delivery

Dispensing more than booked is blocked beyond a hard cap (default 2%) unless an
Admin grants a one-time override with a reason. This protects the credit line.

---

## 5. Payments (customer side)

Detailed in `06-credit-and-payments.md`. Customer-facing summary:

1. Finance uploads proof (bank slip, mobile-money confirmation, PDF or image) with
   amount, method, reference, value date and payer name.
2. Status is `Pending verification`.
3. Admin verifies against the statement, then posts the credit.
4. Customer gets email + WhatsApp: "Payment received, credit replenished" with the
   new available balance.
5. If rejected, the customer gets the reason and can re-submit.

Customers can see: credit limit, used, reserved, available, outstanding invoices,
ageing, receipts and a running ledger, exportable to CSV.

---

## 6. Organisation dashboard

The org landing page shows:

- available credit (ZMK and litres) with a 30-day burn-down and "days remaining at
  current consumption";
- open tickets and their status;
- upcoming collection windows today/tomorrow;
- outstanding invoices, overdue amount, next due date;
- fuel collected this month by product and station;
- price vs pump saving for the month;
- alerts: OTP expiring, ticket expiring, invoice overdue, blacklist notice.

---

## 7. Edge cases and rules

| Case | Behaviour |
|---|---|
| Two bookers submit at the same moment | Transactional credit check; one succeeds, one gets `CREDIT_INSUFFICIENT` |
| Rate changes between preview and confirm | Confirm uses the rate effective at commit; if it differs from preview by more than a threshold, return `409 RATE_CHANGED` and ask to re-review |
| Vehicle/driver blacklisted after booking | Ticket is flagged; gate check blocks; customer is told why and can substitute |
| Organisation blacklisted after booking | Existing tickets can still collect (Q8) unless hard block |
| Ticket for a station the org is not allowed at | `403 STATION_NOT_ALLOWED` |
| Collection window in the past | `422 WINDOW_INVALID` |
| Product not allowed for the org | `422 PRODUCT_NOT_ALLOWED` |
| Duplicate submit (double click) | `Idempotency-Key` returns the first result |
| Customer loses the OTP | Regenerate; old code and tokens die |
| Customer wants to change litres after booking | Cancel and rebook; editing a booked ticket would break the reservation and OTP binding |
| Driver arrives with the wrong truck | Gate check records the substitution, requires a reason, notifies the org admin and Admin |
| Driver arrives without the OTP | Station cannot proceed; customer can reveal it in the portal |

---

## 8. Acceptance criteria

- A booking that exceeds available credit in either ZMK or litres is refused, and
  no reservation row is created.
- The preview and the confirm return identical money figures for the same inputs.
- The OTP is displayed once, is not present in any list response or log, and a
  regenerated OTP invalidates any previously issued station token.
- Cancelling before verification releases the reservation exactly once.
- Expiry releases the reservation exactly once and is idempotent under retries.
- An org user from organisation A receives 404 for every organisation B resource.
- Partial collection releases only the undelivered value.
- Every ticket action appears in the org's activity feed and the audit log.
