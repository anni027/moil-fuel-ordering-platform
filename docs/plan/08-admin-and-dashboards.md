# 08 - Admin Console and Dashboards

The business asked for: user logs, role management, credit system, station manager
management, financial sales, a dashboard of which stations have the most fuel, how
much has been sold, how much credit remains per client, client demographics, who
has paid and who is overdue, and the ability to blacklist a client or organisation.

---

## 1. Admin console map

```text
Overview            executive KPIs, alerts, today at a glance
Operations          live tickets, collections, station day status, variance cases
Stations            stations, tanks, managers, rates, stock
Customers           organisations, users, vehicles, drivers, credit, blacklist
Finance             invoices, payments, receipts, credit notes, ledger, ageing
Reports             volume, sales, credit exposure, demographics, exports
Users & Roles       create, assign, suspend, reset, sessions, audit
Notifications       templates, delivery log, failures, channel settings
Settings            pricing, tolerances, cut-offs, security, integrations
Audit               searchable, hash-verified event log
```

Navigation is permission-driven. The server enforces every action regardless of
what the UI shows.

---

## 2. Executive overview

Cards (today / MTD / YTD, with comparison to previous period):

| KPI | Definition |
|---|---|
| Fuel sold (litres) | Sum of `collections.dispensed_litres` in period |
| Fuel sold (ZMK) | Sum of invoice gross in period |
| Tickets | Created / collected / cancelled / expired |
| Active organisations | Organisations with >= 1 collection in the period |
| Credit extended | Sum of active limits |
| Credit used | Sum of invoiced, not yet paid |
| Credit available | Limit + payments + adjustments - invoiced - reservations |
| Collections today | Count and litres, live |
| Avg collection value | Gross / collections |
| Variance value | Sum of absolute EOD variance in ZMK at bulk rate |
| Payment queue | Pending payments, total value, oldest age |
| Overdue receivables | Invoices past due, by bucket |
| Stations open / closed | Day status counts |

Charts:
- Litres per day for the last 30/90 days, stacked by product.
- ZMK collected vs invoiced per week.
- Top 10 stations by litres (the "which stations have the most fuel" ask).
- Top 10 organisations by litres and by outstanding balance.
- Credit utilisation distribution.

Alerts panel: unopened days, unreconciled days, variance cases, pending payments
older than 4 h, OTP lockouts, WhatsApp/email failure spikes, low stock, expiring
tickets.

---

## 3. Station performance

Per station, selectable period:

| Metric | Formula / source |
|---|---|
| Litres dispensed | Sum of collections |
| Litres billed | Sum of invoice lines |
| Billed vs dispensed gap | Billed - dispensed, per product |
| Revenue | Invoice gross |
| Average rate | Revenue / litres |
| Tickets | Count by status |
| Avg turnaround | Confirm time - gate check time |
| OTP failure rate | Failed verifications / attempts |
| Variance count and value | From reconciliations |
| Days not opened on time | Count |
| Stock turn | Dispensed / average stock |
| Current stock | Latest tank reading |
| Days of cover | Current stock / avg daily dispensed (30 d) |
| Top customers | By litres at this station |

Views: table, map by province, trend chart, drill-down to a station day.

"Which stations have the most fuel" is answered two ways, because the phrase is
ambiguous and both are useful:
- **Stock on hand**: current litres in tanks per station (operations view).
- **Throughput**: litres sold per station in the period (sales view).

Both are shown, clearly labelled.

---

## 4. Credit exposure per client

Table, one row per organisation:

| Column | Definition |
|---|---|
| Organisation | Name, sector, province |
| Limit ZMK / litres | Current active limit |
| Invoiced (used) | Sum of unpaid invoice balances + paid? (show both "outstanding" and "used this period") |
| Reserved | Active reservations |
| Available | Derived |
| Utilisation % | (Invoiced + Reserved) / Limit |
| Overdue | Sum of balances past due |
| Oldest overdue days | Max days past due |
| Avg days to pay | Weighted by invoice value, last 12 months |
| Last payment | Date and amount |
| Payment reliability | On-time % over last 12 months |
| Collections (period) | Litres and ZMK |
| Days of credit left | Available / avg daily credit burn (30 d) |
| Status | Active / On hold / Blacklisted |
| Risk flag | Computed: low / medium / high |

Risk flag rules (transparent, shown in a tooltip):
- **High**: any invoice 60+ days, or on hold, or utilisation > 95% with overdue.
- **Medium**: any invoice 30+ days, or 3+ late payments in 12 months.
- **Low**: otherwise.

Drill-down: organisation profile with credit history, ledger, invoices, payments,
tickets, users, vehicles, drivers, blacklist history, activity feed.

---

## 5. Client demographics

Aggregations over organisations:

- By sector (mining, logistics, agriculture, construction, reseller, other).
- By province / region.
- By fleet size band (1-5, 6-20, 21-50, 51-100, 100+ trucks).
- By tenure (new < 3 months, developing 3-12, established 1-3 y, long-term 3 y+).
- By average monthly litres band.
- By payment behaviour (early, on time, late, chronic).
- New vs churned organisations per month.
- Concentration: top 10 organisations as % of revenue (a risk metric).

All charts export to CSV/PNG and respect the Admin's scope.

---

## 6. Finance screens

### Invoices
Filters: status, date range, organisation, station, overdue bucket. Columns:
number, date, due, organisation, station, net, VAT, gross, paid, balance, status.
Actions: view, download PDF, credit note (with approval), send reminder.

### Payments
Queue sorted by age. Columns: reference, organisation, amount, method, value date,
submitted by, age, status, proof link.
Actions: verify (opens a checklist modal), reject (reason), request info.
Controls: cannot verify your own submission; second approver above threshold;
step-up auth.

### Receipts
Number, date, organisation, amount, allocations, balance after, PDF.

### Ledger
Per organisation, running balance, entry type, reference, actor, date. Export CSV.

### Ageing
Buckets with totals and per-organisation breakdown; drill to invoices.

### Pricing / rate cards
Current global rates, station overrides, organisation overrides, effective dates,
history. Create a new rate with an effective date; never edit history.

---

## 7. User logs and audit

The audit log records: timestamp, actor (id, email, role), action, entity type and
id, before/after summary, IP, user agent, request id, and a hash chain link.

Searchable by actor, action, entity, date range, IP. Filters for sensitive actions
(login, MFA, password, credit, payment, rate, blacklist, export, restore).

Views:
- **Per user**: everything a person did, with session ids.
- **Per entity**: the full history of a ticket, invoice, organisation or station.
- **Security events**: failed logins, lockouts, MFA changes, new devices,
  permission changes.
- **Exports**: who exported what, when, how many rows.

Chain verification runs on demand and nightly; a break raises an urgent alert and
freezes exports until reviewed.

---

## 8. Blacklisting

### Entry

| Field | Notes |
|---|---|
| Scope | organisation, driver, or vehicle |
| Target | org id, driver id, or vehicle id |
| Reason code | non-payment, fraud, safety, abuse, other |
| Reason text | required, visible to Admin, shown to the org in neutral wording |
| Effective from | now or a date |
| Expires | date or permanent |
| Author | Admin/Super Admin |
| Second approver | required for permanent organisation blocks |
| Status | active, lifted, expired |

### Effect

| Scope | Effect |
|---|---|
| Organisation (soft) | No new bookings; existing tickets can still collect |
| Organisation (hard) | No new bookings and gate check refuses; Super Admin only |
| Driver | Cannot be named on a new ticket; gate check refuses |
| Vehicle | Cannot be named on a new ticket; gate check refuses |

### Workflow

1. Admin selects the target and reason, sees the impact preview ("3 open tickets,
   1 truck at a station now").
2. Confirms with step-up auth; a second approver is required for permanent
   organisation blocks.
3. Entry is written, audit recorded, org admins notified with a neutral message and
   the appeals contact.
4. Lifting requires a reason and is audited; the org is notified.
5. Expired entries are closed by a nightly job.

The organisation can still see and pay invoices while blacklisted.

---

## 9. Station manager management

- Create, assign to stations/regions, suspend, reset credentials/MFA.
- See last login, device, current session, open day status.
- Coverage view: which stations have no active manager, which managers cover too
  many stations, who is on shift (from day-open activity).
- Reassign a station's manager with an effective date; history retained.

---

## 10. Reports and exports

| Report | Format | Notes |
|---|---|---|
| Sales by station/product/period | CSV, XLSX, PDF | |
| Credit exposure | CSV, XLSX | |
| Ageing | CSV, XLSX, PDF | |
| Payments and receipts | CSV | |
| Ledger per organisation | CSV | |
| Collections detail | CSV | Includes variance |
| Stock reconciliation | CSV, PDF | Per station/day |
| Audit extract | CSV, JSON | Hash + signature |
| Tax pack (invoices issued) | CSV, PDF | For the accountant |

Exports are permissioned, audited, watermarked with the requester and timestamp,
and rate-limited. Large exports run as a job and are delivered as a signed link
that expires.

CSV injection protection: any cell starting with `=`, `+`, `-`, `@`, tab or CR is
prefixed with a single quote.

---

## 11. Settings (Admin read, Super Admin write)

| Group | Settings |
|---|---|
| Pricing | VAT rate and mode, default rates, override band |
| Tolerances | Meter variance %, hard cap, dip variance %, rounding |
| Time | Station cut-offs, grace periods, OTP expiry, confirmation token TTL |
| Credit | Default limit, approval threshold, on-hold rules |
| Security | Password policy, MFA requirements, session timeouts, IP allowlist |
| Notifications | Channel toggles, quiet hours, digest times |
| Integrations | Graph mailbox, WhatsApp number/templates, webhook URLs |
| Backups | Schedule, retention, DR target |

Every change is audited with before/after and requires step-up auth for security
settings.

---

## 12. Acceptance criteria

- Every KPI on the overview matches the underlying ledger and invoice data for a
  seeded period (golden-number test).
- Station litres sold equals the sum of its collections, not the sum of tickets.
- Credit available per organisation equals the ledger-derived value.
- An Admin cannot verify their own payment or approve their own credit adjustment.
- A permanent organisation blacklist requires a second approver.
- Blacklisting an organisation does not cancel existing tickets (soft) and does
  cancel gate checks (hard).
- Exports contain no secrets and neutralise formula injection.
- The audit chain verifies clean on a fresh database and reports a specific broken
  row when tampered.
