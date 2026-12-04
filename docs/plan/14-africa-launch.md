# Zambia-first production launch

**Production status: not deployed.** The replacement backend refuses to run
with `NODE_ENV=production`. [Private Railway staging](../../platform/deploy/railway/README.md)
is for synthetic API testing only. Do not point a cloud service at the root
prototype or its Render demo blueprint as a workaround.

## Hosting decision

**Zambia is the primary.** Normal production traffic and writes stay in Zambia.
Use a second Zambian site for the first failover and evaluate South Africa only
for recovery if both Zambian sites are unavailable.

[Railway's published regions](https://docs.railway.com/deployments/regions) list
Amsterdam, Virginia, California and Singapore. None is in Zambia or elsewhere in
Africa. An African CDN point of presence would not move the Railway application
or database into Zambia.

| Requirement | Practical choice |
|---|---|
| Primary production | Request comparable Lusaka quotes from [Paratus Zambia](https://paratus.africa/zambia/business-solutions/data-center-and-cloud-services/) and [INFRATEL](https://infratel.co.zm/). |
| Local standby | Quote [INFRATEL Kitwe](https://www.peeringdb.com/fac/9286) or another independently powered and connected Zambian site. |
| Offsite disaster recovery | Assess Johannesburg first; Cape Town is an alternative. Keep real data out of the foreign site until written approval covers the replica or backup and any temporary production failover. |
| Keep Railway for internal testing | Use a separately approved Railway environment with synthetic data only, after authenticated staging access is implemented. No shared credentials, production snapshots, payments, or real contact details. |

No production vendor has been selected or contacted for a quote. No production
resources have been provisioned.

## Recommended production shape

Verify the actual facilities and service terms before provisioning. See
[the hosting design](01-hosting-and-availability.md) for the quote comparison,
network probes and recovery targets.

- **Application:** at least two active app instances on separate hosts in Zambia,
  no scale-to-zero, and capacity at the standby site. Use HTTPS ingress and a
  WAF; block direct backend access and trust forwarding headers only from the
  verified ingress. Treat dependency readiness separately from process liveness.
- **Database:** one PostgreSQL writer in Zambia, a private replica in the second
  facility, verified TLS, and point-in-time recovery. Run migrations separately
  with a dedicated role. Keep owner credentials out of application containers.
- **Documents and jobs:** private Zambian object storage, short-lived scoped
  upload/download authorisations, encrypted backups and a durable notification
  queue. Confirm residency for backups, logs, monitoring, and external services
  such as Graph and WhatsApp separately; primary region alone does not guarantee
  where all data is processed.
- **Disaster recovery:** encrypted backup copies in a separate security account
  or equivalent isolation, with keys managed separately. Start with recovery
  tests using synthetic data. Prove the old writer is fenced before enabling
  writes at a second site, and reconcile tickets, stock and credit before
  failing back. A backup that has not been restored is not a failover service.

## Release checklist

- [ ] MOIL chooses the Zambian providers and sites after comparing quotes and test results.
- [ ] Approve the budget, backup and recovery targets, and data locations. Leave off-country replication disabled until explicitly approved.
- [ ] Invitation delivery verifies the recipient independently; recovery, factor reset, and session revocation tested.
- [ ] HTTPS, secure cookies, proxy trust, human verification, rate limiting, and secrets management tested with production settings.
- [ ] Booking, one-time station verification, evidence, stock and invoice posting, and reconciliation pass end-to-end on the target tablet and Zambian networks.
- [ ] Payment verification and double-post prevention pass; tax, retention, and third-party notification rules are approved.
- [ ] Restore database and evidence together; test failover, rehearse rollback, and configure monitoring and on-call ownership.
- [ ] Pilot with synthetic data first. Confirm the real-data go-live separately.

See [the implementation guide](../../platform/README.md) for the current local
scope and [the delivery roadmap](12-delivery-roadmap.md) for remaining work.
