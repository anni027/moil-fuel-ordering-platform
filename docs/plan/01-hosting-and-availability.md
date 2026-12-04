# 01 - Hosting, Latency and Always-On

Goal: run normal production in Zambia and recover if a server, facility, or
country-level connection fails. A foreign recovery site must not carry normal
production traffic.

> Provider availability, network performance, and contract terms have not been
> measured or quoted. Recovery and uptime figures are design targets, not commitments.

---

## 1. Location shortlist

Zambia is a requirement for normal production, not a factor to trade for price or
latency. South Africa is an additional disaster-recovery option only.

| Role | Candidate | What is verified or still open |
|---|---|---|
| Primary (Lusaka) | [Paratus Zambia](https://paratus.africa/zambia/business-solutions/data-center-and-cloud-services/) | Advertises colocation, IaaS and disaster recovery. Confirm the physical address, hosting architecture, PostgreSQL support and application SLA. |
| Primary (Lusaka) | [INFRATEL](https://infratel.co.zm/) | Advertises Zambian data centres, cloud and managed services. Confirm site, available capacity and contract scope. |
| First standby (separate Zambian city) | [INFRATEL Kitwe](https://www.peeringdb.com/fac/9286) | Listed as a recovery facility. Confirm it can host a warm standby and prove independence from the primary's power, transit and control systems. |
| Country-level recovery | Johannesburg (Azure South Africa North or Google Cloud `africa-south1`); AWS `af-south-1` (Cape Town) as an alternative | Choose one after cost, legal and restore checks. No real data moves there without approval. |
| Private non-production | [Railway](https://docs.railway.com/deployments/regions) | No published region in Zambia or Africa; synthetic data only if separately approved. |

Quote both Lusaka options against the same requirements. A data-centre uptime
guarantee covers what the contract says, not necessarily the API, database, or a
station's internet connection.

---

## 2. What both quotes must include

| Requirement | Evidence to request |
|---|---|
| Location and independence | Named facilities, where replicas/copies and monitoring run, independent carrier paths and power, shared services and dependencies. Two racks in a single facility do not count as two sites. |
| PostgreSQL operations | PostgreSQL version, encrypted replication, patching owner, backup cadence, point-in-time recovery, failover procedure and 24/7 escalation. If PostgreSQL is supplied on VMs, contract for operations rather than assuming IaaS includes a DBA. |
| Application and object storage | Two app instances and private database network, supported interfaces, immutable backup retention and API readiness checks. |
| Performance and cost | Trial endpoint, written service-level terms, public and private bandwidth, VM/storage/backup pricing, support and restore charges. |
| Exit and recovery | Documented PostgreSQL and object export, capacity at the standby site, transfer and restore test, and secure deletion at contract end. |

---

## 3. Recommended production topology

```text
                      [ DNS + HTTPS edge + WAF ]
                                 |
                                 v
    Lusaka, Zambia        [ App A + App B, workers ]
                          [ PostgreSQL writer, private evidence store ]
                                 |
                                 | private encrypted replication + backup
                                 v
    Second site, Zambia  [ Standby app, PostgreSQL replica, evidence copies ]
                                 |
                                 | only after legal and operational approval
                                 v
    South Africa         [ Encrypted recovery copy; optional warm standby ]
```

Minimum production footprint:

| Component | Spec | Why |
|---|---|---|
| App | Size from load test; two active instances on separate hosts at the primary, tested capacity at the standby | Survive instance or facility loss |
| Postgres | Managed by the provider or contracted operators; one writer, private standby, PITR | The system of record |
| Shared sessions and jobs | PostgreSQL for the current local slice; scope HA cache/queue with the provider before introducing it | No state on app instances |
| Object storage | Versioned, private, lifecycle rules, immutable bucket for invoices/certificates | Photos, signatures, PDFs |
| Workers | 1-2 small instances or container jobs | Never block a request on email/WhatsApp/PDF |
| Load balancer + WAF | Managed | TLS, health checks, basic OWASP rules |
| Key vault | Managed | All secrets, rotation |
| Monitoring | Managed metrics + logs + uptime probes + paging | Detect failure before customers do |

Sizing assumption: ~2,000 tickets/day, ~6,000 images/day, ~40 stations. That is
small. The cost driver is availability, not throughput.

---

## 4. Always-on design rules

1. **Separate failure domains.** Two active app instances are necessary but do
   not replace a tested second facility.
2. **No state on app disks.** Uploads go to object storage; sessions to Redis;
   scheduled work to the queue.
3. **Separate liveness and readiness.** `/healthz` checks the process;
   `/api/v1/health` checks readiness. Extend readiness for dependencies needed
   to serve a given deployment.
4. **Graceful shutdown.** Stop accepting, finish in-flight requests, release
   queue locks, then exit.
5. **Retries with jitter** on every outbound call (database, storage, email,
   WhatsApp), plus circuit breakers so one slow dependency cannot exhaust the
   connection pool.
6. **Idempotency everywhere money or stock moves.** A retried confirm must not
   dispense twice.
7. **Database failover tested, not assumed.** Quarterly game day: kill the
   primary, verify reconnect and no data loss beyond RPO.
8. **Deploy without downtime.** Rolling or blue/green, migrations that are
   backward compatible for one release (expand, migrate, contract).
9. **Backups are not a strategy until restored.** Automated PITR plus a monthly
   restore drill into an isolated environment with row-count and checksum proof.
10. **Alert on the business, not only the server.** No collection confirmed in
    2 hours during opening hours, payment queue older than 4 hours, tank opening
    missing after 08:00, WhatsApp failure rate above 2%.

### Targets

| Metric | Target | How measured |
|---|---|---|
| Availability (API) | 99.9% monthly | Load balancer 5xx + synthetic probes |
| p95 API latency (Lusaka) | < 400 ms | RUM + synthetic |
| p95 ticket confirm | < 1.5 s | Server timing |
| RPO, local-site failure | <= 5 min proposed | Actual replay lag and recoverable evidence |
| RTO, local-site failure | <= 30 min proposed | Drill from outage to successful station transaction |
| RPO/RTO, country-level failure | To agree for cold backups vs. a warm standby | Separate end-to-end recovery drill |
| Error budget | 43 min/month | Derived |

---

## 5. Latency measurement plan (do this before signing)

Run from at least three Zambian networks (Lusaka fibre, Lusaka mobile, Copperbelt)
for 7 days:

```bash
# ICMP + path
mtr -rwzc 200 <region-endpoint>
# HTTP time to first byte, 200 samples
for i in $(seq 1 200); do
  curl -o /dev/null -s -w "%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}\n" \
    https://<region-endpoint>/health
done
```

Compare both Lusaka providers and the Zambian standby from real station networks;
probe Johannesburg or Cape Town separately for recovery. Record p50/p95/p99,
packet loss, jitter, and end-to-end workflow latency. Reachability is not proof
that a site meets the application uptime target.

Also measure the two things that actually hurt: **mobile upload time for a 1.5 MB
photo** and **DNS resolution time** on the networks stations actually use.

---

## 6. Disaster recovery

| Scenario | Response | Target |
|---|---|---|
| App instance dies | Load balancer removes it, auto-heal replaces it | < 2 min, no data loss |
| Primary facility loss | Fence the original writer, promote the Zambian standby, switch traffic | Proposed RTO <= 30 min, RPO <= 5 min |
| Database primary failure | Promote a healthy standby after fencing the old writer | Confirm timing, lag and detection in a drill |
| Database corruption | PITR to last known good | < 30 min |
| Both Zambian sites unavailable | Restore or promote at the approved foreign recovery site | Separate recovery budget and targets; not automatic |
| Accidental deletion of documents | Object storage versioning + soft delete | < 1 h |
| Ransomware / key compromise | Rotate keys, restore from immutable backups | < 8 h |

Only one site can accept writes. A timed-out connection is not proof the original
writer is stopped: require a verified fencing procedure (make the original
writer unable to accept writes) before promotion. If the team cannot guarantee
that, pause bookings and collections instead of operating two writers.
Reverse replication and reconcile tickets, stock, and proof before failback.

Keep encrypted PostgreSQL recovery material and compatible evidence copies;
restore and verify them together. Quote separately for backup-only recovery
and pre-provisioned standby. A nightly copy alone cannot meet a five-minute
data-loss target. Encrypt backups with separately controlled keys; keep
offsite copies and recovery access disabled for real data until approved.

See the failover rehearsal and go-live criteria in the [delivery roadmap](12-delivery-roadmap.md).

---

## 7. Cost model (fill with quotes)

Do not use invented totals. Fill this sheet from vendor calculators and reseller
quotes; the shape matters more than the numbers.

| Line item | Spec | Monthly (USD) | Notes |
|---|---|---|---|
| App compute | 2 x small containers | | Reserved/committed pricing if available |
| Managed Postgres | 2 vCPU, 100 GB, standby, PITR | | Biggest single line |
| Redis | 1 GB managed | | |
| Object storage | 200 GB + requests | | Photos dominate |
| Bandwidth egress | ~300 GB | | Photos to email/WhatsApp |
| Load balancer + WAF | | | |
| Key vault | | | |
| Logs + metrics | | | Watch ingestion cost |
| Backups + recovery | | | Quote in-country standby and optional external recovery separately |
| Email (Graph or SES) | | | Graph included in M365 |
| WhatsApp (Meta) | per conversation | | See `07-notifications.md` |
| SMS fallback | per message | | Optional |
| Monitoring/SaaS | | | |
| **Total** | | | |

Cost levers, in order of impact: image compression before upload (already done in
the prototype), lifecycle rules on evidence photos, committed-use discounts,
backup-only external recovery if its measured recovery time is acceptable, and email-first with WhatsApp only for
events the customer genuinely needs.

---

## 8. What we deliberately are not doing

- **Two production writers.** An active-passive design with a tested promotion
  and failback procedure protects ticket, stock and credit integrity.
- **Kubernetes.** Two containers and a managed database do not justify a cluster.
  Container apps or a managed app service is enough. Revisit above ~10 services.
- **A single VPS or unmanaged database.** If the Zambian provider supplies
  infrastructure only, require named database operators, paging, and restore
  and failover drills before launch.
