# Live staging browser test

Playwright drives the deployed staging portal with three real browser sessions:
a Super Admin (audit log), an Organisation Admin (books fuel), and a Station
Manager (station queue). It asserts that a booking appears on the other two
screens without anyone pressing Refresh.

This is a staging demo, not production. The test creates synthetic records and
accounts in the staging database through the public API.

## One-time setup

```powershell
npm install
npx playwright install chromium
```

## Run

The first run activates the pending Super Admin invitation. Supply the current
43-character invitation token and a password for the synthetic accounts:

```powershell
$env:MOIL_E2E_BASE_URL = 'https://frontend-production-25159472.up.railway.app'
$env:MOIL_E2E_OWNER_TOKEN = '<super-admin-invitation-token>'
$env:MOIL_E2E_PASSWORD = '<12-128 character staging password>'
npx playwright test
```

After the first run the token is no longer needed. `e2e/harness.mjs` stores the
synthetic account details, including authenticator secrets, in
`.qa/e2e-state.json`, which is gitignored. Treat that file as a credential.
Subsequent runs only need `MOIL_E2E_PASSWORD` if the state file is removed.

Optional environment variables:

| Variable | Meaning |
| --- | --- |
| `MOIL_E2E_BASE_URL` | Portal origin. Defaults to the US West staging frontend. |
| `MOIL_E2E_OWNER_TOKEN` | Super Admin invitation token. Required only while the owner is still invited. |
| `MOIL_E2E_OWNER_PASSWORD` | Owner password when provisioning without a token. |
| `MOIL_E2E_OWNER` | Owner identifier. Defaults to `staging-owner@example.test`. |
| `MOIL_E2E_PASSWORD` | Password for the two synthetic organisation/station accounts. |

## What it proves, and what it does not

- Proven: authenticated writes reach the station queue and admin audit log on
  the next 30-second poll while each tab is visibly active, and polling keeps
  working for a second write.
- Not proven: instant server push (there is none), WhatsApp delivery, email
  delivery, station collection, reconciliation, or payments.

Reports and exports intentionally do not poll; only the first audit page does.
