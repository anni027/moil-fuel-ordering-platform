# 06 - Credit and Payments

The rule from the business: a customer has a credit line, uses it to book fuel,
and when it runs out they pay MOIL. Admin verifies the payment, replenishes the
credit, and the customer is notified by email and WhatsApp.

This document defines exactly how credit is calculated, how money moves, and how
the future "payment ticket" feature will work.

---

## 1. Credit model

### 1.1 Two dimensions, both hard limits

Credit is tracked in **ZMK** and in **litres**, because either can bind:

```text
available_zmk    = limit_zmk
                 + sum(approved payment credits)
                 + sum(credit adjustments)
                 - sum(invoiced amounts)
                 - sum(active reservations)

available_litres = limit_litres
                 + sum(approved payment litre equivalents)
                 + sum(litre adjustments)
                 - sum(invoiced litres)
                 - sum(active reserved litres)
```

A booking is allowed only if **both** are sufficient. The API returns the binding
dimension and the shortfall in both.

### 1.2 Append-only ledger

There is no `credit_balance` column that anyone can update. There is a ledger:

| Entry kind | Effect | Created by |
|---|---|---|
| `limit_set` | sets the baseline (a new entry supersedes, never edits) | Admin, second approver above threshold |
| `payment_credit` | + | Payment verification |
| `payment_reversal` | - | Payment rejection after posting, or chargeback |
| `reservation` | - available | Ticket booking |
| `reservation_release` | + available | Cancel, expire, or partial-collection difference |
| `invoice_debit` | - available, converts reservation | Collection confirm |
| `credit_note` | + available | Approved correction |
| `adjustment` | +/- | Super Admin with reason and second approver |
| `write_off` | + available (removes receivable, not credit) | Admin approval |

Every entry has: organisation, product (nullable), amount in ngwee, litres,
currency, reference type + id, actor, reason, created_at, and an idempotency key.

Balance is derived. A cached snapshot (`credit_balances`) is maintained in the
same transaction for speed, and a nightly job recomputes from the ledger and alerts
on any drift above 1 ngwee.

### 1.3 Reservations

A reservation is money set aside, not money spent.

```text
book ticket        -> reservation (value = ticket gross)
cancel / expire    -> reservation_release (full)
partial collect    -> invoice_debit (dispensed value) + reservation_release (difference)
full collect       -> invoice_debit (full value), reservation closed
```

Reservations expire with the ticket. A reservation cannot outlive its ticket; a
nightly job releases orphans and alerts.

### 1.4 Limit changes

- Setting or increasing a limit requires Admin or Super Admin.
- Above a configurable threshold (default ZMK 500,000), a second approver is
  required. The requester cannot be the approver.
- A limit decrease is allowed even if the customer is over the new limit; it just
  blocks new bookings until they pay down.
- Every change is notified to the org admins and appears on the credit history.

### 1.5 Credit scoring inputs (dashboard, not automatic blocking)

- Payment history: average days to pay, count of late payments, largest overdue.
- Utilisation: average credit used vs limit.
- Collection behaviour: no-shows, cancellations, variances attributed to them.
- Volume trend and seasonality.
- Blacklist status.

Phase 1: these are shown to Admins to inform manual limit decisions. Phase 4 can
add an automatic recommended limit, but never an automatic increase.

---

## 2. Payment lifecycle

```text
                    +-------------+
  Customer uploads ->|  Pending    |
                    +-------------+
                       |       |
             Admin verifies  Admin rejects
                       |       |
                       v       v
                 +---------+ +----------+
                 | Verified| | Rejected |
                 +---------+ +----------+
                       |
                 posts credit, allocates
                 to invoices FIFO, issues receipt
                       |
                       v
                 +-----------+
                 |  Posted   |
                 +-----------+
                       |
             reversal / chargeback (rare)
                       v
                 +-----------+
                 | Reversed  |
                 +-----------+
```

### 2.1 What the customer submits

| Field | Required | Notes |
|---|---|---|
| Amount | yes | ZMK, > 0 |
| Method | yes | bank transfer, mobile money, cash, cheque, card (card only via a provider later) |
| Reference | yes | bank/mobile-money transaction reference |
| Value date | yes | when the money left the payer |
| Payer name | yes | may differ from the organisation |
| Proof file | yes for bank/mobile money | PDF/PNG/JPEG, max 5 MB, magic-byte validated |
| Note | no | |

Controls:
- Duplicate non-rejected reference per organisation is refused.
- The file is stored in object storage; only the hash and key are in the database.
- The uploader cannot verify it.
- Pending payments do not affect available credit.

### 2.2 Admin verification

Checklist shown to the Admin:

1. Money is visible in the MOIL bank/mobile-money account (manual in Phase 1-2).
2. Amount matches (partial payments allowed; the remainder stays outstanding).
3. Payer is the organisation or an approved related entity.
4. Reference is unique and not already posted.
5. Value date is plausible (not future-dated).
6. Sanctions/blacklist screen if the organisation is flagged.

Actions: **Verify** (posts credit), **Reject** (reason required, notifies the
customer), **Request more info** (notifies, keeps pending).

### 2.3 Posting (atomic)

1. Payment -> `Posted`, `verified_by`, `verified_at`.
2. Compute litre equivalent using the organisation's effective diesel bulk rate at
   posting time (stored on the payment so it never changes later).
3. Write `payment_credit` ledger entry.
4. Allocate to open invoices oldest-first (FIFO by issue date, then invoice id):

```text
for each invoice with balance > 0, oldest first:
    applied = min(remaining_payment, invoice.balance)
    invoice.balance -= applied
    remaining_payment -= applied
if remaining_payment > 0: record as unapplied credit (prepayment)
```

5. Issue a receipt with the allocation snapshot and the balance after.
6. Update invoice statuses (`Paid`, `Part paid`, `Unpaid`).
7. Outbox: `payment_verified` to the organisation (email + WhatsApp), `receipt_issued`.
8. Audit.

Rounding: work in ngwee; apply a 0.004 threshold before treating a balance as
zero, exactly as the prototype does, to avoid 1-ngwee residue.

### 2.4 Rejection

Reason codes: `not_received`, `amount_mismatch`, `wrong_reference`,
`duplicate`, `illegible_proof`, `third_party_payer`, `other`. The customer sees the
reason and can resubmit. Rejection does not affect credit.

### 2.5 Reversal and refunds

- A posted payment can be reversed by Super Admin with a reason (bounced cheque,
  chargeback, fraud). This writes a negative ledger entry and can push the
  organisation into arrears; new bookings are blocked until cured.
- Refunds are out of scope for Phase 1-2; the business rule is credit-only. If a
  refund is ever needed, it is a Super Admin action with finance approval and an
  audit trail.

### 2.6 Overpayment

Any surplus after FIFO allocation becomes **unapplied credit** and is available
for future bookings. It is shown separately on the ledger so the customer can see
"paid but not yet invoiced".

---

## 3. Invoices, receipts and credit notes

### Invoice

- Issued automatically at collection confirm (never at booking).
- Numbered per station series, sequential and gap-free: `INV-LSK-2026-000142`.
- Locked rates from the ticket; VAT treatment from the rate card.
- Due date = issue date + organisation payment terms.
- Immutable. Corrections are credit notes.

### Receipt

- Issued at payment posting.
- Shows allocations, unapplied credit and the running balance.
- Immutable.

### Credit note

- Used for: partial collection already invoiced incorrectly, price correction,
  disputed quantity, goodwill.
- Requires Admin + second approver above threshold.
- References the original invoice; reduces the receivable and the credit used.
- Never deletes or edits the invoice.

### Ageing buckets

`Current`, `1-30`, `31-60`, `61-90`, `90+`, computed on the Lusaka business date
against the due date. Used by the dashboard, dunning and credit review.

---

## 4. Dunning and arrears

| Stage | Trigger | Action |
|---|---|---|
| Reminder | 3 days before due | Email + WhatsApp to finance and org admin |
| Due | On due date | Notification |
| Overdue 1 | 1 day after | Notification, dashboard flag |
| Overdue 7 | 7 days | Finance + Admin task, org admin notified |
| Overdue 30 | 30 days | Credit review, possible hold on new bookings |
| Overdue 60 | 60 days | Automatic `on_hold` (configurable), Admin notified |
| Overdue 90 | 90 days | Escalate to Super Admin, consider blacklist |

`on_hold` blocks new bookings but allows existing tickets to collect. It is
reversible by Admin with a note.

---

## 5. Payment tickets (the future feature)

The business said: "after the credit is depleted he has to pay the company... he
will do that by raising a ticket or we will work on that feature after."

Design now so it slots in later without rework.

### 5.1 Concept

A **payment ticket** is a declared intent to pay, with a unique reference the
customer uses on their bank/mobile-money transfer. It lets the platform match money
to an organisation automatically instead of relying on screenshot review.

```text
Customer: "I want to pay ZMK 2,000,000"
   -> Payment ticket PAY-2026-000871 created, status AwaitingPayment
   -> Reference: MOIL-871-KABWE  (unique, quoted in the transfer)
   -> Customer pays by bank or mobile money using that reference
   -> Statement import / webhook sees the reference
   -> Auto-match -> Verified -> credit posted -> receipt -> notifications
```

### 5.2 Data

`payment_tickets`: id, org_id, amount_zmk, method, reference (unique), status
(`awaiting_payment`, `part_paid`, `paid`, `expired`, `cancelled`), expires_at,
created_by, matched_payment_id, timestamps.

`bank_transactions`: imported statement lines with date, amount, reference,
narrative, counterparty, matched_payment_ticket_id, match_confidence.

### 5.3 Matching

1. Exact reference match -> auto-verify if amount equals or exceeds the ticket.
2. Amount + payer name fuzzy match -> suggest to Admin, never auto-post.
3. No match -> lands in an "unmatched money" queue for Admin.

### 5.4 Phasing

- Phase 1-2: manual proof upload and Admin verification (what the business asked
  for now).
- Phase 3: payment tickets with a reference and CSV/OFX statement import; admin
  confirms matches in one click.
- Phase 4: direct integrations with Zambian mobile-money and bank APIs via an
  aggregator, with webhooks. Provider selection needs a separate evaluation; do not
  hard-code a vendor in the schema.

### 5.5 Card payments

If cards are ever added, use a hosted checkout from a PCI-compliant provider. Card
numbers must never reach our servers, logs or database.

---

## 6. Cash and station payments

If cash is accepted at a station:

- The Station Manager records a cash receipt against the organisation, with a
  receipt number and a photo of the cash slip.
- It stays `Pending` until Admin verifies it against the daily banking.
- Station cash is reconciled in the end-of-day flow as a separate line.
- A Station Manager can never post credit directly; only Admin can.

---

## 7. Controls and fraud prevention

| Risk | Control |
|---|---|
| Customer edits a screenshot | Hash + magic-byte validation, manual bank check, duplicate reference detection |
| Same payment submitted twice | Unique reference per org, idempotency keys |
| Admin self-approves | Server-side rule: submitter != verifier |
| Admin creates credit from nothing | Ledger requires a payment or an approved adjustment with a second approver |
| Station manager inflates dispensed litres | Meter photo + opening/closing readings + EOD variance + Admin alerts |
| Customer books beyond credit | Transactional check in both dimensions |
| Reservation leak | Expiry job + nightly reconciliation |
| Invoice tampering | Immutable table + hash + audit |
| Rounding drift | Integer ngwee/ml, property tests |
| Insider changes a limit | Step-up auth, second approver, notification to Super Admin, audit |

---

## 8. Reports

- Credit exposure by organisation: limit, used, reserved, available, overdue.
- Payments pending verification with age.
- Receipts by day, method and station.
- Ageing summary and detail.
- Unapplied credit.
- Ledger per organisation, exportable CSV/PDF.
- Reconciliation of bank deposits to posted payments (Phase 3).

---

## 9. Acceptance criteria

- A booking that exceeds either ZMK or litre credit is refused and leaves no
  reservation.
- Pending payments never change available credit.
- Verifying a payment allocates FIFO across invoices and produces a receipt whose
  balance equals the ledger-derived balance.
- A payment cannot be verified by its submitter.
- A duplicate reference is refused.
- Cancelling or expiring a ticket releases the reservation exactly once.
- Partial collection invoices the dispensed value and releases the difference.
- Nightly recompute finds zero drift on a clean ledger; an injected drift raises an
  alert.
- Every ledger entry is traceable to a payment, ticket, invoice, or approved
  adjustment with an actor and a reason.
