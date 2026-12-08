import React, { useEffect, useRef, useState } from 'react';
import { Chip, Icon, dt } from '../ui.jsx';
import { WORKSPACE_REFRESH_MS } from './auto-refresh.js';
import { money } from './booking-values.js';
import { bucketLabel } from './report-values.js';
import { AutoRefreshState, DataState, PageControls, usePagedData } from './workspace-controls.jsx';
import { useData } from './workspace-data.js';
import { AreaChart, ChartLegend, MiniBars, Ring, SERIES_COLORS } from './dashboard-charts.jsx';
import { DetailTable } from './dashboard-table.jsx';
import {
  axisLitres, axisMoney, dayLabel, deltaPct, ranked, rangeLabel, sharePct, sumRows, windowSplit,
} from './dashboard-values.js';
import './dashboard.css';

const litres = (ml) => `${Number(ml / 1000).toLocaleString('en-ZM')} L`;
const tabs = [
  { id: 'stations', label: 'Station performance' },
  { id: 'credit', label: 'Organisation credit' },
  { id: 'demographics', label: 'Client mix' },
  { id: 'deliveries', label: 'Notifications' },
  { id: 'audit', label: 'Audit log' },
];
const SECTOR_COLORS = [
  SERIES_COLORS.flame, SERIES_COLORS.blue, SERIES_COLORS.green,
  SERIES_COLORS.amber, SERIES_COLORS.violet, SERIES_COLORS.slate,
];

function Delta({ value }) {
  if (value === null || value === undefined) return null;
  const direction = value > 0.05 ? 'up' : value < -0.05 ? 'down' : 'flat';
  const shown = Math.abs(value) < 10 ? value.toFixed(1) : Math.round(value);
  return <span className={`delta ${direction}`}>{value > 0 ? '+' : ''}{shown}%</span>;
}

export default function Reports({ onSessionExpired, ledgerTab = 'stations', onLedgerTab = () => {}, ledgerFocus = 0 }) {
  const [days, setDays] = useState(30);
  const [hidden, setHidden] = useState(() => new Set());
  const ledgerRef = useRef(null);
  const lastFocus = useRef(ledgerFocus);

  // A sidebar shortcut asked for a ledger view: bring it into sight once, but
  // never scroll on a plain mount (e.g. coming back from another section).
  useEffect(() => {
    if (ledgerFocus === lastFocus.current) return;
    lastFocus.current = ledgerFocus;
    ledgerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [ledgerFocus]);

  const series = useData(`/admin/overview/series?days=${days * 2}`, onSessionExpired);
  const overview = useData(`/admin/overview?days=${days}`, onSessionExpired);
  const demographics = useData('/admin/reports/demographics', onSessionExpired);
  const ageing = useData('/admin/reports/ageing', onSessionExpired);
  const performance = useData(`/admin/reports/station-performance?days=${days}`, onSessionExpired);
  const deliveries = useData('/admin/notification-deliveries', onSessionExpired);
  const audit = usePagedData('/admin/audit', onSessionExpired, undefined,
    { autoRefreshMs: WORKSPACE_REFRESH_MS, firstPageOnly: true });

  const refresh = () => {
    series.reload();
    overview.reload();
    demographics.reload();
    ageing.reload();
    performance.reload();
    deliveries.reload();
    audit.reload();
  };

  const rows = series.result?.data ?? [];
  const { current, previous } = windowSplit(rows, days);
  const sales = overview.result?.data?.sales;
  const organisations = overview.result?.data?.organisations ?? [];
  const stations = sales?.stations ?? [];
  const outstanding = sumRows(organisations, 'outstandingCents');
  const available = sumRows(organisations, 'availableCents');
  const heldCount = organisations.filter((organisation) => organisation.held).length;
  const performanceRows = performance.result?.data ?? [];
  const performanceVolume = sumRows(performanceRows, 'volumeMl');
  const buckets = ageing.result?.data?.buckets ?? [];
  const ageingTotal = sumRows(buckets, 'outstandingCents');
  const bySector = demographics.result?.data?.bySector ?? [];
  const byProvince = demographics.result?.data?.byProvince ?? [];
  const sectorTotal = sumRows(bySector, 'grossCents');

  const grossTotal = sumRows(current, 'grossCents');
  const volumeTotal = sumRows(current, 'volumeMl');
  const postsTotal = sumRows(current, 'collections');
  const prevGross = sumRows(previous, 'grossCents');
  const prevVolume = sumRows(previous, 'volumeMl');
  const prevPosts = sumRows(previous, 'collections');
  const avgCollection = postsTotal > 0 ? grossTotal / postsTotal : 0;
  const prevAvg = prevPosts > 0 ? prevGross / prevPosts : 0;
  const creditUsed = outstanding + available > 0 ? (outstanding / (outstanding + available)) * 100 : 0;

  const kpis = [
    {
      key: 'gross', label: 'Gross sales', value: money(grossTotal),
      delta: deltaPct(grossTotal, prevGross), hint: `${days}-day window`,
    },
    {
      key: 'volume', label: 'Fuel sold', value: litres(volumeTotal),
      delta: deltaPct(volumeTotal, prevVolume), hint: 'Posted volume',
    },
    {
      key: 'posts', label: 'Collections', value: postsTotal.toLocaleString('en-ZM'),
      delta: deltaPct(postsTotal, prevPosts), hint: 'Posts logged',
    },
    {
      key: 'avg', label: 'Avg collection', value: money(Math.round(avgCollection)),
      delta: deltaPct(avgCollection, prevAvg), hint: 'Per collection',
    },
    {
      key: 'outstanding', label: 'Outstanding', value: money(outstanding),
      hint: `${organisations.length} org${organisations.length === 1 ? '' : 's'} billed`,
    },
    {
      key: 'available', label: 'Credit available', value: money(available),
      hint: heldCount ? `${heldCount} on hold` : 'Credit open',
    },
  ];

  const chartSeries = [
    {
      key: 'gross', name: 'Gross sales', color: SERIES_COLORS.flame, axis: 'left',
      values: current.map((row) => Number(row.grossCents) || 0),
      format: (value) => money(value), axisFormat: axisMoney, hidden: hidden.has('gross'),
    },
    {
      key: 'volume', name: 'Fuel sold', color: SERIES_COLORS.blue, axis: 'right',
      values: current.map((row) => Number(row.volumeMl) || 0),
      format: (value) => litres(value), axisFormat: axisLitres, hidden: hidden.has('volume'),
    },
    {
      key: 'posts', name: 'Collections', color: SERIES_COLORS.slate,
      values: current.map((row) => Number(row.collections) || 0),
      format: (value) => `${Number(value).toLocaleString('en-ZM')} posts`,
      axisFormat: (value) => Number(value).toLocaleString('en-ZM'),
      hidden: hidden.has('posts'),
    },
  ];
  const toggleSeries = (key) => setHidden((active) => {
    const next = new Set(active);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const topStations = ranked(stations, 'volumeMl', 5);
  const sectorSlices = bySector.slice(0, 6).map((row, index) => ({
    key: row.sector || 'unset',
    name: row.sector || 'Unset',
    value: Number(row.grossCents) || 0,
    color: SECTOR_COLORS[index % SECTOR_COLORS.length],
  }));

  return (
    <div className="dash">
      <div className="dash-note">
        <Icon name="shield" size={15} />
        <span><b>Staging only.</b> These figures cover synthetic staging activity and never include production data.</span>
      </div>

      <header className="dash-head">
        <div>
          <h1 className="dash-title">Operations overview</h1>
          <p className="dash-sub">
            {rangeLabel(current) || 'Awaiting history'} · rolling {days}-day window
            {sales ? ` · ${Number(sales.collectionCount || 0).toLocaleString('en-ZM')} posts` : ''}
          </p>
        </div>
        <div className="dash-tools">
          <div className="dash-ranges" role="group" aria-label="Reporting period">
            {[7, 30, 90].map((value) => (
              <button key={value} type="button" className="dash-range" aria-pressed={value === days}
                onClick={() => setDays(value)}>{value}D</button>
            ))}
          </div>
          <button type="button" className="btn ghost sm" onClick={refresh}
            disabled={series.loading || overview.loading}>Refresh</button>
        </div>
      </header>

      <DataState state={series} label="the daily series" />

      <div className="dash-grid">
        <section className="dash-kpis" aria-label="Key figures">
          {kpis.map((kpi) => (
            <div key={kpi.key} className="dash-kpi">
              <div className="label">{kpi.label}</div>
              <div className="line">
                <span className="value">{kpi.value}</span>
                {kpi.delta !== undefined && <Delta value={kpi.delta} />}
              </div>
            </div>
          ))}
        </section>
        <section className="dash-panel dash-trend">
          <div className="dash-panel-head">
            <div>
              <h2>Sales trend</h2>
              <p>Gross sales and posted volume per day, Lusaka time</p>
            </div>
            <div className="dash-panel-actions">
              <span className="muted" style={{ fontSize: 11.5, color: 'var(--muted-2)' }}>
                {rangeLabel(current)}
              </span>
            </div>
          </div>
          <ChartLegend series={chartSeries} onToggle={toggleSeries} />
          <AreaChart
            labels={current.map((row) => dayLabel(row.day))}
            series={chartSeries}
            height={232}
            formatLeft={axisMoney}
            formatRight={axisLitres}
            ariaLabel="Daily gross sales, posted volume and collection counts"
          />
        </section>

      <section className="dash-panel dash-ledger" ref={ledgerRef}>
        <div className="dash-panel-head">
          <div>
            <h2>Ledger</h2>
            <p>Every measurement behind the cards above, with the raw fields on expand</p>
          </div>
        </div>

        <div className="dash-tabs" role="tablist" aria-label="Ledger views">
          {tabs.map((entry) => (
            <button key={entry.id} type="button" role="tab" className="dash-tab"
              aria-selected={ledgerTab === entry.id} onClick={() => onLedgerTab(entry.id)}>
              {entry.label}
            </button>
          ))}
        </div>

        <div className="dash-toolbar">
          <span className="muted">
            {ledgerTab === 'stations' && `${performanceRows.length} station${performanceRows.length === 1 ? '' : 's'} · ${litres(performanceVolume)} posted`}
            {ledgerTab === 'credit' && `${organisations.length} organisation${organisations.length === 1 ? '' : 's'} · ${money(outstanding)} outstanding`}
            {ledgerTab === 'demographics' && `${bySector.length} sectors · ${byProvince.length} provinces`}
            {ledgerTab === 'deliveries' && 'Worker delivery attempts'}
            {ledgerTab === 'audit' && 'Operator actions, newest first'}
          </span>
          {ledgerTab === 'audit' && <AutoRefreshState state={audit} />}
        </div>

        {ledgerTab === 'stations' && <>
          <DataState state={performance} label="station performance" />
          <DetailTable
            cols={[
              { h: 'Station', f: (row) => <span className="strong">{row.name}<span className="sub">{row.code}</span></span> },
              { h: 'Collections', f: (row) => row.collections, num: true },
              { h: 'Volume', f: (row) => litres(row.volumeMl), num: true },
              { h: 'Gross', f: (row) => money(row.grossCents), num: true },
              { h: 'Variance days', f: (row) => <Chip tone={row.varianceDays ? 'bad' : 'ok'}>{row.varianceDays}</Chip>, num: true },
              { h: 'Last collection', f: (row) => dt(row.lastCollectionAt) },
            ]}
            rows={performanceRows}
            empty="No stations."
            detail={(row) => [
              ['Average per collection', row.collections > 0 ? litres(Math.round(Number(row.volumeMl) / row.collections)) : '—'],
              ['Variance days', `${row.varianceDays} of the last ${days}`],
              ['Last collection', dt(row.lastCollectionAt)],
              ['Station id', row.stationId],
            ]}
            ring={(row) => ({
              pct: sharePct(row.volumeMl, performanceVolume),
              color: SERIES_COLORS.flame, caption: 'of window volume',
            })}
          />
        </>}

        {ledgerTab === 'credit' && <>
          <DataState state={overview} label="organisation credit" />
          <DetailTable
            cols={[
              { h: 'Organisation', f: (row) => <span className="strong">{row.legalName}<span className="sub">{row.sector}</span></span> },
              { h: 'State', f: (row) => <Chip tone={row.held ? 'bad' : 'ok'}>{row.held ? 'Held' : 'Active'}</Chip> },
              { h: 'Outstanding', f: (row) => money(row.outstandingCents), num: true },
              { h: 'Reserved', f: (row) => money(row.reservedCents), num: true },
              { h: 'Available', f: (row) => money(row.availableCents), num: true },
              { h: 'Volume left', f: (row) => litres(row.availableMl), num: true },
            ]}
            rows={organisations}
            empty="No organisations."
            detail={(row) => [
              ['Province', row.province],
              ['Recorded payments', money(row.recordedPaymentCents)],
              ['Volume left', litres(row.availableMl)],
              ['Organisation id', row.id],
            ]}
            ring={(row) => ({
              pct: sharePct(row.outstandingCents,
                (Number(row.outstandingCents) || 0) + (Number(row.availableCents) || 0)),
              color: SERIES_COLORS.blue, caption: 'Credit used',
            })}
          />
        </>}

        {ledgerTab === 'demographics' && <>
          <DataState state={demographics} label="client demographics" />
          <h3 style={{ margin: '16px 0 0', fontSize: 13 }}>By sector</h3>
          <DetailTable
            cols={[
              { h: 'Sector', f: (row) => <span className="strong">{row.sector}</span> },
              { h: 'Organisations', f: (row) => row.organisations, num: true },
              { h: 'Volume', f: (row) => litres(row.volumeMl), num: true },
              { h: 'Gross', f: (row) => money(row.grossCents), num: true },
              { h: 'Outstanding', f: (row) => money(row.outstandingCents), num: true },
            ]}
            rows={bySector}
            empty="No sectors."
            detail={(row) => [
              ['Average per client', row.organisations ? money(Number(row.grossCents) / row.organisations) : '—'],
              ['Volume', litres(row.volumeMl)],
            ]}
            ring={(row) => ({
              pct: sharePct(row.grossCents, sectorTotal),
              color: SERIES_COLORS.flame, caption: 'of billed gross',
            })}
          />
          <h3 style={{ margin: '20px 0 0', fontSize: 13 }}>By province</h3>
          <DetailTable
            cols={[
              { h: 'Province', f: (row) => <span className="strong">{row.province}</span> },
              { h: 'Organisations', f: (row) => row.organisations, num: true },
              { h: 'Volume', f: (row) => litres(row.volumeMl), num: true },
              { h: 'Gross', f: (row) => money(row.grossCents), num: true },
              { h: 'Outstanding', f: (row) => money(row.outstandingCents), num: true },
            ]}
            rows={byProvince}
            empty="No provinces."
            detail={(row) => [
              ['Share of billed gross', `${sharePct(row.grossCents, sectorTotal).toFixed(1)}%`],
              ['Volume', litres(row.volumeMl)],
            ]}
          />
        </>}

        {ledgerTab === 'deliveries' && <>
          <DataState state={deliveries} label="notification deliveries" />
          <DetailTable
            cols={[
              { h: 'Event', f: (row) => <span className="mono strong">{row.event}</span> },
              { h: 'Channel', f: (row) => <Chip tone="info">{row.channel}</Chip> },
              { h: 'Recipient', f: (row) => row.recipient || <span className="muted">none</span> },
              { h: 'Status', f: (row) => <Chip tone={row.status === 'sent' ? 'ok' : row.status === 'failed' ? 'bad' : 'warn'}>{row.status}</Chip> },
              { h: 'Attempts', f: (row) => row.attempts, num: true },
              { h: 'Next attempt', f: (row) => dt(row.nextAttemptAt) },
            ]}
            rows={deliveries.result?.data ?? []}
            empty="No delivery attempts yet."
            detail={(row) => [
              ['Entity', row.entityId || '—'],
              ['Audience', row.audience || '—'],
              ['Created', dt(row.createdAt)],
              ['Last error', row.lastError || '—'],
            ]}
          />
          <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>
            Delivery stays disabled until the worker runs with configured email and WhatsApp credentials.
          </p>
        </>}

        {ledgerTab === 'audit' && <>
          <DataState state={audit} label="audit events" />
          <DetailTable
            cols={[
              { h: 'When', f: (row) => dt(row.occurredAt) },
              { h: 'Action', f: (row) => <span className="mono strong">{row.action}</span> },
              { h: 'Role', f: (row) => <Chip tone="info">{row.actorRole}</Chip> },
              { h: 'Actor', f: (row) => <span className="mono">{row.actorId ? `${row.actorId.slice(0, 8)}…` : 'system'}</span> },
              { h: 'Entity', f: (row) => <span className="mono">{row.entityId ? `${row.entityId.slice(0, 8)}…` : '—'}</span> },
            ]}
            rows={audit.result?.data ?? []}
            empty="No audit events yet."
            detail={(row) => [
              ['Action', row.action],
              ['Actor', row.actorId || 'system'],
              ['Role', row.actorRole],
              ['Entity', row.entityId || '—'],
              ['Request', row.requestId || '—'],
              ['Occurred', dt(row.occurredAt)],
            ]}
          />
          <PageControls state={audit} />
        </>}
      </section>

        <aside className="dash-rail">
          <section className="dash-panel">
            <div className="dash-rail-head"><b>Stations</b><span>{days}D</span></div>
            <div className="dash-rail-stat">
              <span className="dash-rail-stat-label">Fuel sold</span>
              <div className="dash-rail-stat-line">
                <b>{litres(volumeTotal)}</b>
                <Delta value={deltaPct(volumeTotal, prevVolume)} />
              </div>
            </div>
            <div className="dash-rail-split">
              <div className="dash-rail-metric">
                <span>Collections</span>
                <b>{postsTotal.toLocaleString('en-ZM')}</b>
                <small>posts in window</small>
              </div>
              <div className="dash-rail-ring">
                <Ring value={creditUsed} color={SERIES_COLORS.flame} label="Credit used" />
                <small>Credit used</small>
              </div>
            </div>
            <div className="dash-facts">
              <div className="dash-fact"><span className="k"><span>Gross sales</span></span><span className="v">{money(grossTotal)}</span></div>
              <div className="dash-fact"><span className="k"><span>Outstanding</span></span><span className="v">{money(outstanding)}</span></div>
              <div className="dash-fact"><span className="k"><span>Credit available</span></span><span className="v">{money(available)}</span></div>
            </div>
            <div className="dash-rail-subhead">Top stations</div>
            {topStations.length ? (
              <div className="dash-rank">
                {topStations.map((station, index) => (
                  <div key={station.stationId} className={`dash-rank-row${index === 0 ? ' top' : ''}`}>
                    <span className="dash-rank-badge">{index + 1}</span>
                    <span className="dash-rank-name">
                      {station.stationName}
                      <small>{station.stationCode}</small>
                    </span>
                    <span className="dash-rank-value">{litres(station.value)}</span>
                    <span className="dash-rank-bar"><i style={{ width: `${Math.max(3, station.share)}%` }} /></span>
                  </div>
                ))}
              </div>
            ) : <p className="dash-empty">No collections in this period.</p>}
          </section>

          <section className="dash-panel">
            <div className="dash-rail-head"><b>Client mix</b><span>by billed gross</span></div>
            {sectorSlices.length ? (
              <>
                <div className="dash-rail-stat">
                  <span className="dash-rail-stat-label">Billed gross</span>
                  <div className="dash-rail-stat-line"><b>{money(sectorTotal)}</b></div>
                </div>
                <MiniBars items={sectorSlices.map((slice) => ({
                  key: slice.key, label: slice.name, value: slice.value, title: money(slice.value),
                }))} />
                <div className="dash-facts">
                  {sectorSlices.map((slice) => (
                    <div key={slice.key} className="dash-fact">
                      <span className="k"><i style={{ background: slice.color }} /><span>{slice.name}</span></span>
                      <span className="v">
                        {money(slice.value)}
                        <small>{sharePct(slice.value, sectorTotal).toFixed(0)}%</small>
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : <p className="dash-empty">No billed clients yet.</p>}
          </section>

          <section className="dash-panel">
            <div className="dash-rail-head"><b>Outstanding by age</b><span>{money(ageingTotal)}</span></div>
            {buckets.length ? (
              <div className="dash-facts">
                {buckets.map((bucket, index) => (
                  <div key={bucket.bucket} className="dash-fact">
                    <span className="k">
                      <i style={{ background: SECTOR_COLORS[index % SECTOR_COLORS.length] }} />
                      <span>{bucketLabel(bucket.bucket)}</span>
                    </span>
                    <span className="v">
                      {money(bucket.outstandingCents)}
                      <small>{bucket.organisations} org</small>
                    </span>
                  </div>
                ))}
              </div>
            ) : <p className="dash-empty">Nothing is overdue.</p>}
          </section>
        </aside>
      </div>
    </div>
  );
}
