# 13 - Flows at a Glance

One page per flow, for review meetings. Details live in the referenced documents.

---

## 1. Organisation onboarding

```text
Admin                System                 Org Admin
  |                    |                       |
  | create org ------->|                       |
  | set limit -------->| (2nd approver)        |
  | create org admin ->| invite + email/WA ---->|
  |                    |                       | set password
  |                    |                       | enrol MFA (password + OOB code)
  |                    |                       | verify phone
  |                    |<---- create users ----|
  |                    |<---- add vehicles ----|
  |                    |<---- add drivers -----|
  |                    |------ welcome pack -->|
```

---

## 2. Booking a ticket

```text
Booker        API                     DB                  Notifications
  |            |                       |                        |
  | preview -->| price + credit check  |                        |
  |<----------|                       |                        |
  | confirm -->| BEGIN                 |                        |
  |            | lock credit row       |                        |
  |            | check ZMK + litres    |                        |
  |            | insert ticket --------|                        |
  |            | reservation ledger ---|                        |
  |            | OTP (hash only) ------|                        |
  |            | outbox events --------|----------------------->| email + WA
  |            | COMMIT                |                        |
  |<----------| ticket no + OTP shown once                     |
```

Blocked path: `409 CREDIT_INSUFFICIENT` with shortfall; UI offers "Upload payment".

---

## 3. Collection (the critical path)

```text
Driver      Station Mgr        API                  DB
  |              |               |                    |
  | arrive ----->|               |                    |
  | ticket+ID -->| gate check -->| validate ticket,   |
  |              |               | vehicle, driver,   |
  |              |               | window, blacklist  |
  |              |               |------------------->| gate_check
  | OTP -------->| verify ------>| hash + attempts    |
  |              |               | generation check   |
  |              |<-- token -----| (30 min, bound)    |
  |              | dispense      |                    |
  |              | meters+photo  |                    |
  | sign ------->| signature     |                    |
  |              | confirm ----->| BEGIN              |
  |              |               | lock ticket        |
  |              |               | recheck token+gen  |
  |              |               | stock + variance   |
  |              |               | insert collection  |--> unique(ticket)
  |              |               | stock movement     |
  |              |               | invoice + docs     |
  |              |               | ledger: release res|
  |              |               | ledger: invoice    |
  |              |               | outbox events      |
  |              |               | COMMIT             |
  |              |<-- invoice ---|                    |
  |<-- certificate (PDF, hash, QR) ------------------|
```

Failure rules: no day open -> `409 DAY_NOT_OPEN`; token expired -> re-verify OTP;
variance above tolerance -> note required; above hard cap -> Admin override.

---

## 4. Payment and credit replenishment

```text
Org Finance        API                 Admin              Bank
  |                 |                    |                  |
  | upload proof -->| pending payment    |                  |
  |                 |------------------->| queue (age)      |
  |                 |                    | check statement->|
  |                 |                    |<---- found ------|
  |                 |<--- verify --------|                  |
  |                 | BEGIN              |                  |
  |                 | payment_credit     |                  |
  |                 | FIFO allocations   |                  |
  |                 | receipt            |                  |
  |                 | invoice balances   |                  |
  |                 | outbox events      |                  |
  |                 | COMMIT             |                  |
  |<-- email+WA ----|--------------------|                  |
  |   "credit replenished, available X" |                  |
```

Rejected path: reason code + notification; credit unchanged.

---

## 5. End of day

```text
20:00 cut-off
   |
   v
Station Manager: closing readings per tank
   |
   v
System: expected = opening + receipts - dispensed + adjustments
        variance = actual - expected
   |
   +--> within tolerance --> day balanced --> lock
   |
   +--> outside tolerance --> note required --> variance case --> Admin alert
                                                   |
                                                   v
                                          Admin resolves / adjusts
```

Also produced: sales reconciliation (billed vs metered per ticket).

---

## 6. OTP lifecycle

```text
booking ──> OTP v1 (hash) ──> verify ──> token v1 ──> confirm ──> consumed
                |                              |
                | customer regenerates         | token expired (30 min)
                v                              v
             OTP v2 (v1 dead)             re-verify OTP
                |
                +--> token v1 now invalid (generation mismatch)
                |
            5 wrong attempts -> locked 15 min -> Admin unlock (v3) -> tokens dead
```

---

## 7. Notification fan-out

```text
business transaction
      |
      +--> outbox_events (same commit)
                |
        +-------+--------+
        |                |
   email worker     whatsapp worker
        |                |
     Graph           Meta Cloud API
        |                |
   delivered/read   delivered/read/failed
        |                |
        +-------+--------+
                |
        delivery log + DLQ + Admin alert
```

---

## 8. Blacklist decision

```text
Admin selects org / driver / vehicle
      |
      +-- soft org: block new bookings, allow existing collections
      +-- hard org: block bookings and gate checks (Super Admin + 2nd approver)
      +-- driver: block new tickets and gate checks
      +-- vehicle: block new tickets and gate checks
      |
   reason + expiry --> audit --> notify org admins --> appeal contact
      |
   lift (reason) --> notify --> audit
```

---

## 9. Day in the life of a Station Manager

```text
07:00  login -> forced "Open tanks" -> opening readings (photo)
07:30  queue: 3 tickets expected today
08:10  truck 1: scan QR -> gate check -> OTP -> dispense 5,000 L
       -> meter photo -> driver signature -> confirm
       -> certificate + invoice auto-issued, customer notified
09:40  tanker delivery: record receipt + delivery note photo
11:20  truck 2: gate check fails (wrong vehicle) -> substitution + reason
       -> org + Admin notified -> OTP -> collect
14:00  truck 3: OTP locked after 5 attempts -> call customer -> Admin unlock
       -> new code -> collect
20:00  close day: closing readings -> variance 0.2% -> balanced
20:10  day sheet PDF filed
```

---

## 10. Admin day

```text
07:00  daily digest email
07:30  check stations not opened -> call managers
08:00  payment queue: verify 4 payments -> credit posted -> receipts sent
10:00  review yesterday's variance cases -> resolve 1, escalate 1
12:00  credit exposure review -> 2 orgs near limit -> notify
15:00  blacklist request -> impact preview -> approve
17:00  collections vs invoices check -> zero gap
18:00  alerts: 1 station unreconciled -> chase
```

---

## 11. Failure paths worth designing a screen for

| Failure | Screen | Action |
|---|---|---|
| Credit insufficient | Booking review | Show shortfall, upload payment, request limit review |
| OTP locked | Verify | Show lock timer, "contact customer", Admin unlock |
| Wrong station | Gate check | Show correct station if allowed, otherwise generic |
| Stock insufficient | Dispense | Offer partial dispense or abort |
| Variance too high | Review & confirm | Require note, or Admin override |
| Network lost | Any | Draft saved locally, retry banner, no data loss |
| Payment rejected | Payments | Reason, resubmit |
| Day not closed | Station home | Prominent banner, one-tap close |
