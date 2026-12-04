# 09 - Data Model

PostgreSQL 16. Money in **ngwee** (`BIGINT`), volume in **millilitres** (`BIGINT`),
rates in **ngwee per litre** (`BIGINT`). Timestamps `timestamptz` in UTC, business
dates as `date` in Africa/Lusaka.

This is the target schema. The prototype's tables are a useful reference but are
not carried over as-is (see `02-architecture.md` section 12).

---

## 1. Conventions

| Rule | Detail |
|---|---|
| Primary keys | `id` text with prefix, e.g. `TKT-01J...` (ULID-based, sortable) |
| Human numbers | separate columns (`ticket_no`, `invoice_no`) for display |
| Tenant column | `org_id` on every tenant-owned row, `NOT NULL` |
| Soft delete | `deleted_at` only where business requires; financial rows never deleted |
| Audit columns | `created_at`, `created_by`, `updated_at`, `updated_by` |
| Optimistic locking | `version int` on mutable aggregates (tickets, organisations) |
| Idempotency | `idempotency_keys(key, endpoint, request_hash, response_json, created_at)` |
| Enums | PostgreSQL enums or check constraints; prefer check constraints for easy evolution |
| JSONB | only for snapshots and provider payloads, never for queryable business fields |

---

## 2. Enumerations

```text
user_role            super_admin | admin | station_manager | station_attendant
                     | org_admin | org_booker | org_finance | org_fleet | org_viewer

org_status           active | on_hold | blacklisted_soft | blacklisted_hard | closed

ticket_status        booked | checked_in | otp_verified | dispensed | collected
                     | cancelled | expired | disputed

day_status           open | closed | variance | unreconciled

reading_kind         opening | closing | spot | correction

ledger_kind          limit_set | payment_credit | payment_reversal | reservation
                     | reservation_release | invoice_debit | credit_note
                     | adjustment | write_off

payment_status       pending | verified | posted | rejected | reversed
payment_method       bank_transfer | mtn_momo | airtel_money | zamtel_kwacha
                     | cash | cheque | card | other

invoice_status       unpaid | part_paid | paid | written_off | disputed
doc_status           pending | ready | failed
doc_kind             certificate | invoice | receipt | credit_note | ticket
                     | day_sheet | statement

channel              email | whatsapp | sms | in_app
delivery_status      queued | sent | delivered | read | failed | suppressed

blacklist_scope      organisation | driver | vehicle
blacklist_mode       soft | hard
```

---

## 3. Identity and access

### `users`
`id`, `login_id` (unique, normalised), `login_type` (`email`|`phone`),
`email` (unique, nullable), `phone_e164` (unique, nullable), `email_verified_at`,
`phone_verified_at`, `name`, `password_hash`, `password_changed_at`,
`must_change_password`, `status` (`invited|active|suspended|deactivated|locked`),
`failed_logins`, `locked_until`, `last_login_at`, `created_at`, `updated_at`.

Indexes: unique lower(email), unique phone_e164, status.

### `user_roles`
`user_id`, `role`, `org_id` (nullable), `granted_by`, `granted_at`.
A user may hold multiple roles (e.g. org_admin + org_finance). Unique on
`(user_id, role, coalesce(org_id,''))`.

### `station_assignments`
`user_id`, `station_id`, `role` (`manager|attendant`), `from_date`, `to_date`,
`assigned_by`. Unique active assignment per `(user_id, station_id)`.

### `regions`, `region_stations`
`regions(id, name, province)`, `region_stations(region_id, station_id)`.
A region is a named set of stations for reporting and manager assignment.

### `sessions`
`id`, `user_id`, `token_hash` (unique), `created_at`, `last_seen_at`,
`expires_at`, `absolute_expires_at`, `ip`, `user_agent`, `mfa_ok`,
`device_label`, `revoked_at`, `revoke_reason`.

### `mfa_factors`
`id`, `user_id`, `type` (`totp`|`webauthn`), `secret_encrypted` (nullable for
WebAuthn), `public_key` (nullable), `label`, `confirmed_at`, `last_used_step`,
`created_at`, `disabled_at`.

### `recovery_codes`
`id`, `user_id`, `code_hash`, `used_at`.

### `invitations`
`id`, `user_id`, `token_hash`, `expires_at`, `accepted_at`, `created_by`.

### `login_attempts`
`id`, `identifier_hash`, `ip`, `success`, `reason`, `created_at`.
Used for throttling and security analytics; no plaintext identifier.

---

## 4. Tenancy and fleet

### `organisations`
`id`, `legal_name`, `trading_name`, `tpin`, `vat_number`, `registration_no`,
`sector`, `province`, `address`, `billing_address`, `status`, `payment_terms_days`,
`allowed_products` (text[]), `allowed_station_ids` (text[] nullable = all),
`notes`, `created_at`, `created_by`, `version`.

### `organisation_settings`
`org_id` (pk), `whatsapp_opt_in`, `otp_to_driver`, `require_order_approval`,
`auto_topup_threshold`, `default_cost_centre`, `updated_at`.

### `vehicles`
`id`, `org_id`, `registration` (unique per org), `make`, `model`, `year`,
`tank_capacity_ml`, `compartments`, `products` (text[]), `tare_kg`, `gps_provider`,
`photo_key`, `active`, `created_at`.

### `drivers`
`id`, `org_id`, `full_name`, `national_id`, `licence_no`, `licence_expiry`,
`phone_e164`, `photo_key`, `active`, `created_at`.

Index: `(org_id, national_id)` unique where active.

### `blacklist_entries`
`id`, `scope`, `mode`, `org_id`, `driver_id`, `vehicle_id`, `reason_code`,
`reason_text`, `effective_from`, `expires_at`, `status`, `created_by`,
`approved_by`, `lifted_at`, `lifted_by`, `lift_reason`.

Constraint: exactly one target set according to scope.

---

## 5. Catalogue, stations, tanks

### `products`
`code` (`DIESEL`|`PETROL`), `name`, `unit` (`litre`), `active`.

### `stations`
`id`, `code` (unique, e.g. `LSK`), `name`, `province`, `address`, `lat`, `lng`,
`timezone` (`Africa/Lusaka`), `cutoff_time`, `grace_minutes`,
`variance_tolerance_pct`, `hard_cap_pct`, `active`, `opened_at`, `created_at`.

### `tanks`
`id`, `station_id`, `code`, `product`, `capacity_ml`, `calibration_id`,
`low_stock_threshold_ml`, `active`, `created_at`.

### `tank_calibrations`
`id`, `tank_id`, `version`, `effective_from`, `points` (JSONB array of
`{dip_cm, litres}`), `created_by`. Readings between points are interpolated;
outside range is refused.

### `rate_cards`
`id`, `scope` (`global|station|org`), `org_id`, `station_id`, `product`,
`bulk_rate_ngwee_per_l`, `pump_rate_ngwee_per_l`, `vat_mode`
(`inclusive|exclusive`), `vat_rate_bp`, `effective_from`, `effective_to`,
`status` (`draft|pending_approval|active|superseded`), `created_by`,
`approved_by`, `created_at`.

Constraint: no overlapping active ranges for the same scope + product.

---

## 6. Station operations

### `station_days`
`id`, `station_id`, `business_date`, `status`, `opened_by`, `opened_at`,
`closed_by`, `closed_at`, `notes`. Unique `(station_id, business_date)`.

### `tank_readings`
`id`, `station_day_id`, `tank_id`, `kind`, `litres_ml`, `dip_cm`,
`photo_key`, `note`, `recorded_by`, `recorded_at`, `supersedes_id`.

Append-only. A correction points at the reading it supersedes.

### `station_receipts`
`id`, `station_id`, `station_day_id`, `tank_id`, `product`, `litres_ml`,
`supplier`, `truck_reg`, `driver_name`, `delivery_note_no`, `seal_numbers`,
`temperature_c`, `density`, `photo_key`, `received_by`, `received_at`.

### `stock_movements`
`id`, `station_id`, `tank_id`, `kind` (`receipt|collection|adjustment|opening`),
`litres_ml` (signed), `ref_type`, `ref_id`, `balance_after_ml`, `created_by`,
`created_at`.

Append-only. This is the stock ledger.

### `reconciliations`
`id`, `station_day_id`, `status` (`balanced|variance|resolved`), `computed_at`,
`submitted_by`, `submitted_at`, `resolved_by`, `resolved_at`, `resolution_note`,
`total_variance_ml`, `total_variance_pct`.

### `reconciliation_lines`
`id`, `reconciliation_id`, `tank_id`, `opening_ml`, `receipts_ml`,
`dispensed_ml`, `adjustments_ml`, `expected_closing_ml`, `actual_closing_ml`,
`variance_ml`, `variance_pct`, `note`.

### `reconciliation_sales`
`id`, `reconciliation_id`, `ticket_id`, `billed_ml`, `dispensed_ml`,
`variance_ml`, `status`.

---

## 7. Ticketing and collection

### `tickets`
`id`, `ticket_no` (unique), `org_id`, `station_id`, `product`,
`authorised_ml`, `rate_card_id`, `bulk_rate_ngwee_per_l`, `pump_rate_ngwee_per_l`,
`vat_mode`, `vat_rate_bp`, `net_ngwee`, `vat_ngwee`, `gross_ngwee`,
`window_start`, `window_end`, `business_date`, `vehicle_id`, `driver_id`,
`status`, `otp_generation`, `otp_hash`, `otp_expires_at`, `otp_attempts`,
`otp_locked_until`, `otp_consumed_at`, `reservation_id`, `created_by`,
`created_at`, `version`.

Indexes: `(org_id, status)`, `(station_id, business_date)`, `(ticket_no)`.

### `ticket_events`
`id`, `ticket_id`, `type`, `actor_id`, `detail` (JSONB), `created_at`.
Append-only timeline.

### `otp_challenges`
`id`, `ticket_id`, `generation`, `hash`, `expires_at`, `attempts`, `locked_until`,
`consumed_at`, `created_at`, `created_by`.

Keeps history of regenerations. The active challenge is the highest generation
that is not consumed/expired.

### `gate_checks`
`id`, `ticket_id` (unique), `station_id`, `checked_by`, `checked_at`,
`vehicle_reg_presented`, `vehicle_id`, `driver_name_presented`, `driver_id_no`,
`driver_licence`, `company_presented`, `seal_numbers`, `queue_no`,
`substitution_reason`, `photo_key`.

### `collections`
`id`, `ticket_id` (unique), `station_id`, `station_day_id`, `tank_id`, `product`,
`opening_meter_ml`, `closing_meter_ml`, `dispensed_ml`, `rollover`,
`nozzle`, `started_at`, `ended_at`, `variance_ml`, `variance_pct`,
`variance_reason`, `override_by`, `override_reason`,
`photo_keys` (text[]), `signature_key`, `attendant_signature_key`,
`bundle_hash`, `certificate_document_id`, `invoice_id`,
`confirmed_by`, `confirmed_at`, `created_at`.

Constraint: unique `ticket_id`. Append-only after insert.

### `collection_evidence`
`id`, `collection_id`, `kind` (`meter_photo|pump_photo|signature|attendant_signature|note_photo`),
`object_key`, `sha256`, `bytes`, `content_type`, `captured_at`, `device_id`.

---

## 8. Finance

### `credit_ledger`
`id`, `org_id`, `kind`, `product`, `amount_ngwee` (signed), `litres_ml` (signed),
`ref_type`, `ref_id`, `reason`, `actor_id`, `idempotency_key` (unique),
`created_at`.

Append-only. Never updated or deleted.

### `credit_balances`
`org_id` (pk), `limit_ngwee`, `limit_ml`, `used_ngwee`, `used_ml`,
`reserved_ngwee`, `reserved_ml`, `available_ngwee`, `available_ml`,
`as_of_ledger_id`, `updated_at`.

Cache only; recomputed nightly; drift alert.

### `invoices`
`id`, `invoice_no` (unique), `org_id`, `station_id`, `ticket_id`, `collection_id`,
`issue_date`, `due_date`, `business_date`, `net_ngwee`, `vat_ngwee`, `gross_ngwee`,
`paid_ngwee`, `balance_ngwee`, `status`, `currency` (`ZMW`), `notes`,
`document_id`, `created_at`.

Immutable after issue (trigger blocks update/delete except `paid_ngwee`/`balance`/
`status` via a controlled function, or better: keep those in a separate
`invoice_balances` table to keep `invoices` fully immutable).

Recommended: `invoices` immutable; `invoice_balances(invoice_id, paid, balance,
status, updated_at)`.

### `invoice_lines`
`id`, `invoice_id`, `product`, `description`, `quantity_ml`, `unit_rate_ngwee`,
`net_ngwee`, `vat_ngwee`, `gross_ngwee`.

### `payments`
`id`, `payment_no`, `org_id`, `amount_ngwee`, `method`, `reference`,
`value_date`, `payer_name`, `proof_key`, `proof_sha256`, `status`,
`submitted_by`, `submitted_at`, `verified_by`, `verified_at`, `rejected_reason`,
`litres_equiv_ml`, `rate_used_ngwee`, `note`.

Unique `(org_id, reference)` where status <> 'rejected'.

### `payment_allocations`
`id`, `payment_id`, `invoice_id` (nullable for unapplied), `amount_ngwee`,
`created_at`.

### `receipts`
`id`, `receipt_no`, `payment_id`, `org_id`, `amount_ngwee`,
`balance_after_ngwee`, `issued_at`, `document_id`.

### `credit_notes`
`id`, `credit_note_no`, `invoice_id`, `org_id`, `amount_ngwee`, `reason`,
`status`, `requested_by`, `approved_by`, `issued_at`, `document_id`.

### `payment_tickets` (Phase 3)
`id`, `payment_ticket_no`, `org_id`, `amount_ngwee`, `method`, `reference`
(unique), `status`, `expires_at`, `matched_payment_id`, `created_by`,
`created_at`.

### `bank_transactions` (Phase 3)
`id`, `source`, `value_date`, `amount_ngwee`, `reference`, `narrative`,
`counterparty`, `matched_payment_ticket_id`, `match_confidence`, `raw` (JSONB).

---

## 9. Documents

### `documents`
`id`, `kind`, `org_id`, `ref_type`, `ref_id`, `number`, `status`,
`object_key`, `sha256`, `bytes`, `content_type`, `version`, `generated_at`,
`superseded_by`, `immutable_until`.

Certificates, invoices, receipts, tickets, day sheets. Stored in an
object-lock/immutable bucket.

---

## 10. Notifications

### `notification_templates`
`key`, `channel`, `locale`, `category`, `subject`, `body`, `variables` (text[]),
`version`, `status`, `provider_template_id`, `approved_at`.

### `outbox_events`
`id`, `type`, `org_id`, `payload` (JSONB), `dedupe_key` (unique), `created_at`,
`processed_at`.

### `notification_deliveries`
`id`, `event_id`, `channel`, `recipient_type`, `recipient_id`, `address`,
`template_key`, `status`, `attempts`, `next_attempt_at`, `provider_message_id`,
`error_code`, `error_detail`, `sent_at`, `delivered_at`, `read_at`.

Unique `(event_id, channel, recipient_id)`.

### `notification_preferences`
`org_id`, `user_id`, `channel`, `category`, `enabled`, `updated_at`.

### `consent_records`
`id`, `org_id`, `user_id`, `channel`, `granted`, `source`, `evidence`,
`created_at`.

---

## 11. Platform

### `audit_log`
`id` (bigserial), `ts`, `actor_id`, `actor_email`, `actor_role`, `action`,
`entity_type`, `entity_id`, `detail` (JSONB), `ip`, `user_agent`, `request_id`,
`prev_hash`, `hash`.

Append-only. Hash covers all fields including role and user agent (a defect in the
prototype). Verified nightly; exported monthly to WORM storage.

### `alerts`
`id`, `kind`, `severity`, `title`, `body`, `entity_type`, `entity_id`, `status`
(`open|ack|resolved`), `created_at`, `ack_by`, `resolved_by`, `dedupe_key`.

### `settings`
`key` (pk), `value` (JSONB), `updated_by`, `updated_at`.

### `feature_flags`
`key`, `enabled`, `scope`, `updated_at`.

### `job_runs`
`id`, `job`, `started_at`, `finished_at`, `status`, `detail` (JSONB).

### `idempotency_keys`
`key`, `endpoint`, `request_hash`, `response_status`, `response_json`,
`created_at`, `expires_at`.

### `exports`
`id`, `kind`, `requested_by`, `filters` (JSONB), `status`, `object_key`,
`rows`, `created_at`, `expires_at`.

---

## 12. Relationships (core)

```text
organisations 1--n memberships n--1 users
organisations 1--n vehicles, drivers, tickets, payments, invoices
stations      1--n tanks, station_days, tickets, rate_cards
station_days  1--n tank_readings, reconciliations, collections
tickets       1--1 gate_checks, collections
tickets       1--n otp_challenges, ticket_events
collections   1--n collection_evidence, documents
payments      1--n payment_allocations n--1 invoices
invoices      1--1 documents, 1--n invoice_lines
```

---

## 13. Indexes that matter

```sql
-- tenant + time access
create index on tickets (org_id, created_at desc);
create index on tickets (station_id, business_date, status);
create index on collections (station_id, confirmed_at desc);
create index on invoices (org_id, status, due_date);
create index on credit_ledger (org_id, created_at desc);
create index on payments (org_id, status, submitted_at desc);
create index on notification_deliveries (status, next_attempt_at);
create index on outbox_events (processed_at) where processed_at is null;
create index on audit_log (actor_id, ts desc);
create index on audit_log (entity_type, entity_id, ts desc);
create index on tank_readings (station_day_id, tank_id, kind);
create index on stock_movements (station_id, created_at desc);
```

Partial indexes on `status = 'pending'` for queues and on `deleted_at is null`.

---

## 14. Row-level security

```sql
alter table tickets enable row level security;

create policy tickets_org on tickets
  using (org_id = current_setting('app.org_id', true));

create policy tickets_station on tickets
  using (station_id = any (string_to_array(current_setting('app.station_ids', true), ',')));

create policy tickets_admin on tickets
  using (current_setting('app.role', true) in ('super_admin','admin'));
```

The app sets these per transaction:

```sql
set local app.user_id = 'USR-...';
set local app.role = 'org_booker';
set local app.org_id = 'ORG-...';
set local app.station_ids = 'STN-LSK-01,STN-NDL-01';
```

Policies are tested directly with a restricted database role, not only through the
app, so an application bug cannot silently bypass tenancy.

---

## 15. Numbering

`number_sequences(scope, period, next_value)` with an atomic
`UPDATE ... RETURNING`.

| Document | Format | Scope |
|---|---|---|
| Ticket | `TKT-<STN>-<YYYY>-000001` | station + year |
| Invoice | `INV-<STN>-<YYYY>-000001` | station + year |
| Receipt | `RCP-<YYYY>-000001` | global + year |
| Credit note | `CRN-<YYYY>-000001` | global + year |
| Certificate | `CERT-<STN>-<YYYY>-000001` | station + year |
| Payment | `PAY-<YYYY>-000001` | global + year |
| Payment ticket | `PT-<YYYY>-000001` | global + year |

Gap-free within a scope. Numbers are allocated inside the same transaction as the
document insert, so a rollback does not consume a number.

---

## 16. Retention

| Data | Retention | Mechanism |
|---|---|---|
| Invoices, receipts, credit notes, certificates | 7 years | Immutable bucket + DB |
| Collection evidence (photos, signatures) | 7 years | Object lifecycle + lock |
| Audit log | 7 years | Monthly export to WORM |
| Driver ID data | 24 months after last collection | Purge job |
| Sessions, login attempts | 12 months | Partition + drop |
| Notification deliveries | 12 months | Partition + drop |
| Job runs | 90 days | Delete |
| Idempotency keys | 30 days | Delete |

Confirm financial retention against Zambia Revenue Authority requirements before
go-live (Q9).

---

## 17. Migration strategy

- Versioned SQL migrations in `db/migrations/NNNN_name.sql`, applied by a runner
  with an advisory lock so two instances cannot migrate at once.
- Expand -> migrate -> contract across releases. Never drop a column the running
  version still reads.
- Reference data (products, stations, tanks, calibrations, rate cards) seeded by
  migration, not by demo code.
- No demo users, no default passwords, no `SEED_DEMO` in production.
- A `schema_migrations` table records checksum, applied_at, duration, actor.
- CI runs migrations against an empty database and against a production-shaped
  snapshot.

---

## 18. Acceptance criteria

- `\d+` on every table shows the tenant column and the intended constraints.
- RLS policies block cross-tenant reads even when the app queries without a filter.
- Inserting a collection twice for the same ticket fails at the database level.
- Updating or deleting an invoice, receipt, collection, stock movement or ledger
  entry fails at the database level.
- Money and volume columns are integer types; a test fails if a float appears.
- Number sequences are gap-free under concurrent inserts (test with 100 parallel
  transactions).
