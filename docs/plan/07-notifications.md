# 07 - Notifications: Email and WhatsApp

Requirement: every meaningful event goes out on email **and** WhatsApp - ticket
creation, each collection stage, credit replenishment, and Admin alerts on new
bookings.

This document defines the event matrix, the provider design, templates, consent,
retries and cost control.

---

## 1. Principles

1. **Transactional outbox.** The business transaction writes an `outbox_event` in
   the same commit. A worker delivers it. A request never waits on Meta or
   Microsoft.
2. **At-least-once delivery, idempotent rendering.** Each delivery row has a unique
   `(event_id, channel, recipient_id)`. Retries reuse the same row.
3. **Templates, not string concatenation.** Every message is a versioned template
   with typed variables. WhatsApp templates must be pre-approved by Meta.
4. **Consent is recorded.** WhatsApp requires opt-in. Store who opted in, when, how,
   and allow opt-out at any time.
5. **Never leak secrets in a notification.** No OTP in logs, no full phone numbers
   in analytics, no payment proofs attached to WhatsApp.
6. **Fail loudly to operators, quietly to customers.** A dead-letter queue alerts
   the Admin; the customer sees a retry, not an error page.
7. **Quiet hours for non-urgent messages.** 21:00-06:00 CAT holds marketing-ish
   messages; transactional messages (collection confirmed, payment verified) send
   immediately.

---

## 2. Channels

| Channel | Provider | Use |
|---|---|---|
| Email | Microsoft Graph (existing M365 tenant) | Documents, invoices, receipts, formal notices |
| WhatsApp | Meta WhatsApp Cloud API (direct or via a BSP) | Time-sensitive status, OTP-adjacent alerts, payment confirmation |
| SMS | Local aggregator (fallback) | If WhatsApp fails and the message is critical |
| In-app | SSE + notification table | Every event, always |
| Admin paging | Email group + webhook (Slack/Teams/PagerDuty) | Operational alerts |

Why Graph: already configured, sends appear in the tenant's Sent Items for audit,
and attachments/PDFs are straightforward. Why Meta Cloud API: official, template
governance, delivery receipts, and it is what Zambian customers actually use.

WhatsApp constraints to design around (verify current policy at build time):
- Business-initiated messages outside an open customer-service window must use an
  approved template.
- Templates are per-language and per-category (utility/authentication/marketing).
  Our messages are **utility** or **authentication**, never marketing.
- Meta pricing is per-message or per-conversation depending on the current model;
  budget from the rate card at launch.
- A business phone number is required, and it cannot be a number already on the
  WhatsApp consumer app without migration.

---

## 3. Event matrix

Recipients: **C** customer org (admin/booker/finance as appropriate), **A** MOIL
Admin, **S** station manager, **F** finance.

| # | Event | When | Recipients | Email | WhatsApp | Priority |
|---|---|---|---|---|---|---|
| 1 | Organisation created | Admin creates org | C (org admin) | yes | yes | normal |
| 2 | User invited | User created | new user | yes | yes | normal |
| 3 | Password reset requested | self-service or admin | user | yes | yes | high |
| 4 | MFA enrolled / reset | factor change | user + A | yes | yes | high |
| 5 | New login from new device | successful login | user | yes | no | normal |
| 6 | Account locked | 5 failed logins | user + A | yes | yes | high |
| 7 | **Ticket booked** | ticket confirm | C, A | yes | yes | high |
| 8 | Ticket booked (station copy) | ticket confirm | S | yes | yes | normal |
| 9 | **OTP generated / regenerated** | booking / regenerate | C (booker) | yes | yes (if enabled) | high |
| 10 | Ticket rescheduled | reschedule | C, S, A | yes | yes | normal |
| 11 | Ticket cancelled | cancel | C, S, A | yes | yes | normal |
| 12 | Ticket expiring soon | 2 h before window end | C | yes | yes | high |
| 13 | Ticket expired / no-show | expiry job | C, A | yes | yes | normal |
| 14 | Truck checked in | gate check | C, A | no | yes | normal |
| 15 | **OTP verified** | verify | C, A | yes | yes | high |
| 16 | OTP locked (5 failures) | lock | C, A | yes | yes | high |
| 17 | **Collection confirmed** | confirm | C, A, F | yes + docs | yes | high |
| 18 | Collection variance / override | confirm | A | yes | yes | urgent |
| 19 | **Certificate ready** | PDF rendered | C | yes (attach) | link | normal |
| 20 | **Invoice issued** | confirm | C, F | yes (attach) | link | normal |
| 21 | Payment submitted | upload | F/A | yes | no | normal |
| 22 | **Payment verified / credit replenished** | posting | C | yes (receipt) | yes | high |
| 23 | Payment rejected | rejection | C | yes | yes | high |
| 24 | Payment pending > 4 h | job | A | yes | yes | urgent |
| 25 | Low credit (20% left) | after booking/collection | C | yes | yes | normal |
| 26 | Credit exhausted | available hits 0 | C, A | yes | yes | high |
| 27 | Invoice due soon (3 days) | daily job | C, F | yes | yes | normal |
| 28 | Invoice overdue | daily job | C, F, A | yes | yes | high |
| 29 | Day not opened by 09:00 | job | S, A | yes | yes | urgent |
| 30 | Day not closed by cut-off + 2 h | job | S, A | yes | yes | urgent |
| 31 | EOD variance above tolerance | close | A, S | yes | yes | urgent |
| 32 | Stock below threshold | after collection/receipt | S, A | yes | yes | high |
| 33 | Organisation blacklisted | action | C org admins, A | yes | yes | high |
| 34 | Blacklist lifted | action | C, A | yes | yes | normal |
| 35 | Credit limit changed | action | C, A | yes | yes | high |
| 36 | Role / permission changed | action | affected user, A | yes | no | high |
| 37 | Daily operations digest | 07:00 CAT | A | yes | no | normal |
| 38 | Weekly executive summary | Monday 07:00 | A, Super | yes | no | normal |

Notes:
- "yes + docs" means the PDF is attached when under the provider's size limit,
  otherwise a signed link is sent.
- WhatsApp messages never carry PDFs; they carry a short status and a secure link.
- The OTP itself is sent to the **booker**, never to the driver by default. If the
  customer enables "send OTP to driver", that is an explicit per-organisation
  setting and is audited.

---

## 4. Templates

Each template has: key, channel, language (`en`), category, variables, body,
subject (email), and version. Rendered examples:

### `ticket_booked` (email + WhatsApp)

> **Subject:** Ticket TKT-LSK-2026-000142 confirmed - 5,000 L diesel
>
> Hello {{org_name}},
> Your ticket **{{ticket_no}}** is confirmed.
> Product: {{product}} - {{litres}} L
> Station: {{station_name}}
> Collection window: {{window_start}} - {{window_end}}
> Vehicle: {{vehicle_reg}} - Driver: {{driver_name}}
> Rate: ZMK {{rate}}/L - Total: ZMK {{gross}}
> Credit available after booking: ZMK {{available}}
>
> Your one-time code is in the portal. Give it to the driver only when the truck
> is at the station. The code expires after use.

### `otp_issued` (WhatsApp, authentication category)

> MOIL: your collection code for {{ticket_no}} is {{otp}}. Give it to the driver at
> the station. It expires {{expiry}}. Never share it before the truck arrives.

(If the business prefers not to send codes over WhatsApp, this template is disabled
and the code is portal-only. The email version contains a link, not the code.)

### `truck_checked_in`

> MOIL: truck {{vehicle_reg}} for ticket {{ticket_no}} checked in at
> {{station_name}} at {{time}}.

### `collection_confirmed`

> MOIL: {{litres}} L of {{product}} collected for ticket {{ticket_no}} at
> {{station_name}}. Invoice {{invoice_no}} and certificate {{cert_no}} are attached.

### `payment_verified`

> MOIL: payment of ZMK {{amount}} verified. New credit available:
> ZMK {{available}} ({{litres}} L). Receipt {{receipt_no}} attached.

### `payment_rejected`

> MOIL: we could not verify payment {{reference}}. Reason: {{reason}}.
> Please re-submit or contact {{support_phone}}.

### `credit_low`

> MOIL: credit for {{org_name}} is at {{pct}}% (ZMK {{available}}). Top up to keep
> booking fuel.

### `day_not_opened` (Admin)

> Station {{station_name}} has not opened tanks for {{date}}. Collections are
> blocked. Manager: {{manager_name}} {{manager_phone}}.

### `variance_alert` (Admin)

> Variance at {{station_name}} on {{date}}: {{variance_l}} L ({{pct}}%).
> Ticket {{ticket_no}}, dispensed {{dispensed}} L vs authorised {{authorised}} L.
> Reason: {{reason}}.

Templates live in the repository as versioned files and are seeded into the
database. WhatsApp templates are submitted to Meta from a script; their approval
status is tracked and shown in the Admin notification settings.

---

## 5. Consent and preferences

- At organisation onboarding, the org admin accepts the terms and chooses channels
  per category: `transactional` (always on for email), `whatsapp` (opt-in),
  `reminders` (opt-in), `marketing` (off by default, not used at launch).
- Every WhatsApp recipient has a `consent` record: granted_at, granted_by, source
  (portal checkbox, signed form), revoked_at.
- Opt-out: reply STOP is handled by the provider webhook and recorded; we never
  re-opt-in automatically.
- Phone numbers are verified by OTP before WhatsApp delivery is enabled.
- The Admin can see, per organisation, which channels are active and which numbers
  are verified.

---

## 6. Delivery pipeline

```text
domain transaction
   -> outbox_events (event, payload, org, recipients resolved)
        |
   -> worker (queue: notifications)
        |
   -> render template per channel + locale
        |
   -> notification_deliveries row (unique per event+channel+recipient)
        |
   -> provider adapter
        |            |
     Graph        Meta Cloud API
        |            |
   -> status: queued -> sent -> delivered -> read / failed
        |
   -> retries (1m, 5m, 15m, 1h, 4h, 12h) with jitter
        |
   -> dead letter + Admin alert
```

Provider adapters implement a common interface: `send(message)`, `parseWebhook()`,
`verifySignature()`. Swapping Graph for SES, or Meta for Twilio, must not touch the
domain.

### Webhooks

- Meta: verify `X-Hub-Signature-256`, handle `sent`, `delivered`, `read`, `failed`
  with error codes, and inbound `STOP`.
- Graph: use change notifications or poll the send result; a failed send is retried.
- All webhook endpoints are idempotent by provider message id.

### Rate limits and backpressure

- Per-provider token bucket, per-recipient throttle (max 1 message per 30 s for
  WhatsApp to the same number).
- Bulk sends (weekly digest) go through a separate low-priority queue.
- If the provider is down, deliveries stay queued; the business transaction is
  unaffected.

---

## 7. Admin notification centre

- Template list with approval status and last edit.
- Delivery log: event, recipient, channel, status, provider id, error, attempts.
- Resend action (audited, rate-limited).
- Suppression list (bounced emails, opted-out numbers).
- Test send to a chosen number/email with sample variables.
- Failure dashboard: failure rate by channel, top error codes, DLQ size.
- Per-organisation channel settings.

---

## 8. What not to send

- No OTPs in email subject lines or analytics.
- No full payment proof images over WhatsApp.
- No personal data beyond what the message needs (first name, org, ticket).
- No invoice PDFs to WhatsApp; link instead.
- No notifications to deactivated users.
- No messages to numbers that failed verification or opted out.

---

## 9. Cost control

| Lever | Effect |
|---|---|
| Email-first for documents | Email is effectively free on M365; WhatsApp is per message |
| WhatsApp only for the 8-10 high-value events | Cuts volume by ~70% vs "everything on both" |
| Batch low-priority events into a daily digest | Fewer messages, same information |
| Compress and link instead of attach | Lower bandwidth, no provider size failures |
| Suppression list hygiene | Stop paying for undeliverable numbers |
| Per-org channel choice | Customers who prefer email do not consume WhatsApp quota |

Estimate the monthly WhatsApp volume as `events x recipients x opt-in rate` and
multiply by the current Meta rate card before go-live. Re-check quarterly.

---

## 10. Testing

- Unit: template rendering with missing/extra variables fails closed.
- Integration: outbox -> worker -> fake provider; retries and DLQ.
- Contract: Graph request shape; Meta template payload shape and signature check.
- E2E: book a ticket, assert email and WhatsApp rows reach `sent` in staging.
- Failure drill: provider returns 500 for 10 minutes; nothing is lost; alert fires.
- Security: webhook signature rejection; no OTP in logs (grep test).

---

## 11. Acceptance criteria

- Every event in the matrix creates exactly one delivery row per channel and
  recipient, and retries do not duplicate the message.
- A WhatsApp send to a non-opted-in number is refused by our own system before it
  reaches Meta.
- A failed send retries with backoff and lands in the DLQ with an Admin alert.
- Webhooks with an invalid signature are rejected with 401 and logged.
- The OTP never appears in application logs, email subjects or analytics events.
- Disabling WhatsApp for an organisation immediately stops WhatsApp deliveries and
  falls back to email.
