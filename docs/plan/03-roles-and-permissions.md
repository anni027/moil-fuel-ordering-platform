# 03 - Roles, Permissions and Account Lifecycle

The business described four layers: Super Admin, Admin, Station Manager, and
customer organisations with their own admins and roles. This document turns that
into an enforceable model.

---

## 1. Role hierarchy

```text
super_admin                 platform owner, all organisations, all stations
    |
admin                       MOIL staff; creates station managers; finance + ops
    |
station_manager             one or more stations ("region" = a named set)
    |
station_attendant           optional; can run a collection, cannot open/close day

org_admin                   customer organisation owner
org_booker                  books fuel, holds the OTP
org_finance                 payments, invoices, ledger
org_fleet                   vehicles and drivers
org_viewer                  read-only
```

`auditor` (optional, Phase 5): MOIL staff with read-only access to audit, finance
and compliance exports, no operational rights.

### Creation matrix

| Creator | May create |
|---|---|
| `super_admin` | `admin`, `station_manager`, `station_attendant`, any org user |
| `admin` | `station_manager`, `station_attendant`, `org_admin` (first user of an organisation) |
| `org_admin` | `org_booker`, `org_finance`, `org_fleet`, `org_viewer`, additional `org_admin` |
| `station_manager` | `station_attendant` **only** if the Admin enables "station can add attendants" |
| everyone else | nobody |

Rules:
- Nobody can create a role at or above their own level.
- Nobody can edit or reset a user at or above their own level, except
  `super_admin`.
- A `super_admin` cannot be created through the API at all; only via the
  server-side bootstrap script, and only when no super admin exists.
- Deleting users is not a thing. Users are **deactivated**; history stays.

---

## 2. Scope model

| Role | Data scope |
|---|---|
| `super_admin` | Global |
| `admin` | Global, except platform-destructive operations |
| `station_manager` | Assigned station set |
| `station_attendant` | Assigned station set, collection screens only |
| `org_*` | Exactly one organisation |

A **region** is not a role. It is a named set of stations (`regions` +
`region_stations`) assigned to a Station Manager. This keeps the model simple and
lets one manager cover Lusaka and Ndola without inventing a new role.

Scoping is enforced in three places (route guard, SQL predicate, Postgres RLS).
See `02-architecture.md` section 6.

---

## 3. Permission catalogue

Naming: `module.action`. `own` means scoped to the caller's organisation or
stations.

Legend: `Y` allowed, `-` not allowed, `S` allowed but scoped, `A` requires
step-up authentication, `2P` requires a second approver.

### Identity and users

| Permission | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| `user.create.admin` | Y | - | - | - | - | - | - | - | - |
| `user.create.station` | Y | Y | - | - | - | - | - | - | - |
| `user.create.org` | Y | Y | - | - | Y | - | - | - | - |
| `user.create.attendant` | Y | Y | S | - | - | - | - | - | - |
| `user.read` | Y | Y | S | S | S | S | S | S | S |
| `user.update` | Y | Y | S | - | S | - | - | - | - |
| `user.deactivate` | Y | Y | S | - | S | - | - | - | - |
| `user.reset_password` | Y A | Y A | S A | - | S A | - | - | - | - |
| `user.reset_mfa` | Y A | Y A | - | - | S A | - | - | - | - |
| `user.assign_stations` | Y | Y | - | - | - | - | - | - | - |
| `session.revoke` | Y | Y | S | - | S | - | - | - | - |
| `audit.read` | Y | Y | - | - | S | - | - | - | - |

### Catalogue, stations, tanks

| Permission | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| `station.create` | Y | Y | - | - | - | - | - | - | - |
| `station.update` | Y | Y | - | - | - | - | - | - | - |
| `station.assign_manager` | Y | Y | - | - | - | - | - | - | - |
| `tank.create` | Y | Y | - | - | - | - | - | - | - |
| `tank.update_capacity` | Y | Y | - | - | - | - | - | - | - |
| `rate.read` | Y | Y | S | S | S | S | S | - | S |
| `rate.set.global` | Y A | Y A | - | - | - | - | - | - | - |
| `rate.set.station` | Y A | Y A | S A | - | - | - | - | - | - |
| `rate.set.org` | Y A | Y A | - | - | - | - | - | - | - |
| `day.open` | Y | Y | S | - | - | - | - | - | - |
| `day.close` | Y | Y | S | - | - | - | - | - | - |
| `tank.reading.create` | Y | Y | S | S | - | - | - | - | - |
| `tank.reading.correct` | Y | Y | S A | - | - | - | - | - | - |
| `stock.receive` | Y | Y | S | S | - | - | - | - | - |
| `stock.adjust` | Y A | Y A | - | - | - | - | - | - | - |
| `reconciliation.submit` | Y | Y | S | - | - | - | - | - | - |
| `reconciliation.resolve` | Y | Y | - | - | - | - | - | - | - |

### Ticketing and collection

| Permission | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| `ticket.create` | Y | Y | - | - | Y | Y | - | - | - |
| `ticket.read` | Y | Y | S | S | S | S | S | S | S |
| `ticket.cancel` | Y | Y | - | - | S | S | - | - | - |
| `ticket.reschedule` | Y | Y | - | - | S | S | - | - | - |
| `otp.reveal` | Y | Y | - | - | S | S | - | - | - |
| `otp.regenerate` | Y | Y | - | - | S | S | - | - | - |
| `otp.unlock` | Y A | Y A | - | - | - | - | - | - | - |
| `collection.gate_check` | Y | Y | S | S | - | - | - | - | - |
| `collection.verify_otp` | Y | Y | S | S | - | - | - | - | - |
| `collection.confirm` | Y | Y | S | S | - | - | - | - | - |
| `collection.variance_override` | Y A | Y A | - | - | - | - | - | - | - |
| `collection.read` | Y | Y | S | S | S | S | S | S | S |
| `collection.dispute` | Y | Y | - | - | S | S | S | - | - |

### Finance

| Permission | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| `credit.read` | Y | Y | - | - | S | S | S | - | S |
| `credit.limit.set` | Y A 2P | Y A 2P | - | - | - | - | - | - | - |
| `credit.adjust` | Y A 2P | Y A 2P | - | - | - | - | - | - | - |
| `payment.submit` | Y | Y | - | - | S | - | S | - | - |
| `payment.verify` | Y A | Y A | - | - | - | - | - | - | - |
| `payment.reject` | Y A | Y A | - | - | - | - | - | - | - |
| `invoice.read` | Y | Y | S | - | S | S | S | - | S |
| `invoice.credit_note` | Y A 2P | Y A 2P | - | - | - | - | - | - | - |
| `receipt.read` | Y | Y | - | - | S | - | S | - | S |
| `ledger.read` | Y | Y | - | - | S | - | S | - | S |
| `ledger.export` | Y A | Y A | - | - | S | - | S | - | - |
| `blacklist.read` | Y | Y | S | - | S | - | - | - | - |
| `blacklist.manage` | Y A | Y A | - | - | - | - | - | - | - |

### Dashboards and platform

| Permission | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| `dashboard.exec` | Y | Y | - | - | - | - | - | - | - |
| `dashboard.station` | Y | Y | S | - | - | - | - | - | - |
| `dashboard.org` | Y | Y | - | - | S | S | S | - | S |
| `export.data` | Y A | Y A | - | - | S | - | S | - | - |
| `settings.read` | Y | Y | - | - | - | - | - | - | - |
| `settings.write` | Y A | - | - | - | - | - | - | - | - |
| `backup.manage` | Y A | - | - | - | - | - | - | - | - |

---

## 4. Separation of duties

Hard rules, enforced in the service layer:

| Rule | Reason |
|---|---|
| The person who submits a payment cannot verify it. | Prevents self-credit |
| The person who sets a credit limit cannot also post the matching adjustment, unless Super Admin. | Prevents unaudited credit creation |
| `credit.limit.set` and `credit.adjust` above a threshold need a second approver. | Four-eyes on money |
| A Station Manager cannot confirm a collection they created a variance override for. | Prevents covering a shortfall |
| A user cannot reset their own MFA and continue in the same session. | Prevents takeover persistence |
| A user cannot change their own role or station scope. | Prevents privilege escalation |
| Deleting invoices, receipts, collections, ledger entries is impossible for every role. | Immutability |

---

## 5. Authentication and login identifiers

The business requirement: "each will have their own unique email ID / login ID and
password, which can be an email ID or a number."

### Identifier rules

- Every user has a **primary login identifier**: either an email address or a
  phone number in E.164 (`+260...`).
- Optional **alternate identifier** of the other type (useful for a manager who
  wants to sign in by phone when email is down).
- Both are normalised and unique across the platform. The database enforces
  uniqueness case-insensitively for email and on the canonical phone form.
- Phone must be verified by OTP before it can be used to sign in. Email is
  verified by a link.
- Login accepts either identifier. Lookup is constant-time and returns the same
  error regardless of whether the account exists.
- Display name is separate; there is no username.

### Password policy

| Rule | Value |
|---|---|
| Minimum length | 12 characters |
| Composition | no forced symbol classes; block a list of common and breached patterns |
| Maximum length | 128 |
| Reuse | cannot match the last 5 |
| Expiry | none by default (NIST guidance); optional 90-day policy for admins if auditors require it |
| Reset | single-use token, 30-minute expiry, invalidates all sessions |
| First login | temporary password + forced change + forced MFA enrolment |

Use scrypt or Argon2id. The prototype's scrypt parameters are acceptable; document
the cost and re-benchmark on the target hardware.

### MFA

| Role | MFA |
|---|---|
| `super_admin`, `admin` | Mandatory TOTP, cannot be disabled |
| `station_manager` | Mandatory TOTP |
| `station_attendant` | Optional, recommended on shared tablets |
| `org_admin` | Mandatory TOTP |
| other org roles | Optional, org admin can enforce |

Enrolment rule (fixes a defect found in the prototype): enrolling or re-enrolling
a TOTP secret requires **password + a code sent to the verified email or phone**.
A password alone must never be enough to install a new second factor. Every
enrolment raises an audit entry and a notification to the account owner.

Recovery codes: 10 single-use codes, shown once at enrolment, hashed at rest.

WebAuthn/passkeys: Phase 4, especially for station tablets.

### Sessions

| Setting | Admin / Super | Station | Org users |
|---|---|---|---|
| Idle timeout | 30 min | 60 min | 60 min |
| Absolute lifetime | 12 h | 12 h | 12 h |
| Concurrent sessions | 2 (device + browser) | 2 per station tablet | 3 |
| Re-auth for step-up | yes | yes | yes |
| Remember device | no | kiosk mode only | optional 30 days |

Sessions are opaque random tokens in `HttpOnly; Secure; SameSite=Strict` cookies,
stored hashed in Redis/Postgres, revoked instantly on password change, MFA reset,
deactivation, or "sign out everywhere".

### Station tablet mode (Phase 3)

A station tablet can be bound to a station and run in kiosk mode: the session stays
alive for the shift, the screen locks after 5 minutes of inactivity and unlocks with
a 6-digit station PIN or the manager's TOTP. This avoids a Station Manager typing a
long password 40 times a day without weakening the audit trail.

---

## 6. Account lifecycle

```text
invited -> active -> (suspended | deactivated)
                \-> locked (failed logins) -> active (admin unlock)
```

- **Invite**: created by a permitted role, receives email/WhatsApp with a
  single-use activation link (24 h). No password is ever sent in plain text by
  email; the temporary password is shown once to the creator as an alternative.
- **Activate**: set password, enrol MFA, accept terms, verify phone.
- **Suspend**: immediate session revoke, data retained, reason required.
- **Deactivate**: same, plus removal from assignment lists; cannot be the last
  active Super Admin or the last org admin.
- **Rehire/reinstate**: reactivate the same user record so history stays linked.

Guard rails:
- The system refuses to deactivate the last active `super_admin`.
- The system refuses to deactivate the last `org_admin` of an organisation without
  first naming a replacement.
- A station with no active Station Manager raises an Admin alert.

---

## 7. What each role sees (navigation map)

| Screen | Super | Admin | Stn Mgr | Attendant | Org Admin | Booker | Finance | Fleet | Viewer |
|---|---|---|---|---|---|---|---|---|---|
| Executive dashboard | Y | Y | - | - | - | - | - | - | - |
| Station dashboard | Y | Y | own | - | - | - | - | - | - |
| Book fuel | Y | Y | - | - | Y | Y | - | - | - |
| Tickets | all | all | station | station | own | own | own | own | own |
| Collections / verify | Y | Y | own | own | read | read | read | - | read |
| Day open / tanks | Y | Y | own | read | - | - | - | - | - |
| Credit & payments | Y | Y | - | - | own | read | own | - | read |
| Invoices / receipts | Y | Y | station | - | own | own | own | - | own |
| Users | all | all | station | - | own org | - | - | - | - |
| Blacklist | Y | Y | read | - | read | - | - | - | - |
| Audit log | Y | Y | - | - | own org | - | - | - | - |
| Settings / backup | Y | read | - | - | - | - | - | - | - |

---

## 8. Acceptance criteria for this module

- A created Admin cannot create another Admin (403), and the UI hides the action.
- A Station Manager assigned to Lusaka cannot read, verify or confirm a Ndola
  ticket (404, not 403, to avoid leaking existence).
- An org user cannot read another organisation's ticket, vehicle, payment,
  invoice or ledger row.
- A user with a phone login can sign in by phone after verification and cannot
  sign in by phone before verification.
- Enrolling MFA without the emailed/WhatsApp code fails.
- Deactivating a user kills their sessions within one request.
- The last Super Admin cannot be deactivated.
- Every permission in the catalogue has at least one positive and one negative
  test.
