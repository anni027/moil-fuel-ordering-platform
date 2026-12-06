import React, { useState } from 'react';
import { Card, Chip, Kpi, Table, day as displayDate, dt } from '../ui.jsx';
import { WORKSPACE_REFRESH_MS } from './auto-refresh.js';
import { money } from './booking-values.js';
import { Message } from './controls.jsx';
import { bucketLabel, csvFilename } from './report-values.js';
import { AutoRefreshState, DataState, PageControls, usePagedData } from './workspace-controls.jsx';
import { useData } from './workspace-data.js';

const litres = (ml) => `${Number(ml / 1000).toLocaleString('en-ZM')} L`;
const reportNames = ['overview', 'demographics', 'ageing', 'station-performance'];

export default function Reports({ onSessionExpired }) {
  const [days, setDays] = useState(30);
  const [exporting, setExporting] = useState('');
  const [exportError, setExportError] = useState('');
  const overview = useData(`/admin/overview?days=${days}`, onSessionExpired);
  const demographics = useData('/admin/reports/demographics', onSessionExpired);
  const ageing = useData('/admin/reports/ageing', onSessionExpired);
  const performance = useData(`/admin/reports/station-performance?days=${days}`, onSessionExpired);
  const deliveries = useData('/admin/notification-deliveries', onSessionExpired);
  const audit = usePagedData('/admin/audit', onSessionExpired, undefined,
    { autoRefreshMs: WORKSPACE_REFRESH_MS, firstPageOnly: true });

  const download = async (report) => {
    setExporting(report);
    setExportError('');
    try {
      const response = await fetch(`/api/v1/admin/exports/${report}.csv?days=${days}`, {
        credentials: 'same-origin', headers: { 'X-Requested-With': 'moil' }, cache: 'no-store',
      });
      if (!response.ok) throw new Error('The export could not be generated.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = csvFilename(report, days);
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setExportError(error.message);
    } finally {
      setExporting('');
    }
  };

  const sales = overview.result?.data?.sales;
  const stations = overview.result?.data?.stations ?? [];
  const organisations = overview.result?.data?.organisations ?? [];

  return <div className="grid">
    <Message tone="warn"><strong>Staging only.</strong> Figures cover synthetic staging activity and never include production data.</Message>
    <Card title="Reporting period" actions={
      <div className="row gap-s wrap">
        {[7, 30, 90].map((value) => <button key={value} type="button"
          className={value === days ? 'btn sm' : 'btn ghost sm'} onClick={() => setDays(value)}
          aria-pressed={value === days}>{value} days</button>)}
      </div>
    }>
      <p className="muted">Exports are generated from the same data as the screen and are audited.</p>
      <div className="row gap-s wrap">
        {reportNames.map((report) => <button key={report} type="button" className="btn ghost sm"
          disabled={Boolean(exporting)} onClick={() => download(report)}>
          {exporting === report ? 'Preparing…' : `Export ${report}`}
        </button>)}
      </div>
      {exportError && <Message>{exportError}</Message>}
    </Card>

    <DataState state={overview} label="overview" />
    {sales && <div className="grid staging-kpis">
      <Kpi label="Fuel sold" value={litres(sales.volumeMl)} sub={`${days}-day window`} />
      <Kpi label="Gross sales" value={money(sales.grossCents)} sub="Synthetic collections" />
      <Kpi label="Collections" value={Number(sales.collectionCount).toLocaleString('en-ZM')} sub="Completed posts" />
      <Kpi label="Outstanding" value={money(organisations.reduce((sum, o) => sum + Number(o.outstandingCents), 0))} sub="Across listed organisations" />
    </div>}

    <Card title="Stations with the most fuel">
      {overview.result && <Table rows={stations} empty="No collections in this period." cols={[
        { h: 'Station', f: (s) => `${s.stationName} (${s.stationCode})` },
        { h: 'Collections', f: (s) => Number(s.collectionCount).toLocaleString('en-ZM'), num: true },
        { h: 'Volume', f: (s) => litres(s.volumeMl), num: true },
        { h: 'Gross', f: (s) => money(s.grossCents), num: true },
      ]} />}
    </Card>

    <Card title="Credit and exposure by organisation">
      {overview.result && <Table rows={organisations} empty="No organisations." cols={[
        { h: 'Organisation', f: (o) => o.legalName },
        { h: 'Sector', f: (o) => o.sector },
        { h: 'Province', f: (o) => o.province },
        { h: 'State', f: (o) => <Chip tone={o.held ? 'bad' : 'ok'}>{o.held ? 'Held' : 'Active'}</Chip> },
        { h: 'Outstanding', f: (o) => money(o.outstandingCents), num: true },
        { h: 'Reserved', f: (o) => money(o.reservedCents), num: true },
        { h: 'Available', f: (o) => money(o.availableCents), num: true },
        { h: 'Volume left', f: (o) => litres(o.availableMl), num: true },
      ]} />}
    </Card>

    <Card title="Client demographics">
      <DataState state={demographics} label="demographics" />
      {demographics.result && <>
        <h3>By sector</h3>
        <Table rows={demographics.result.data.bySector} empty="No sectors." cols={[
          { h: 'Sector', f: (r) => r.sector },
          { h: 'Organisations', f: (r) => r.organisations, num: true },
          { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
          { h: 'Gross', f: (r) => money(r.grossCents), num: true },
          { h: 'Outstanding', f: (r) => money(r.outstandingCents), num: true },
        ]} />
        <h3>By province</h3>
        <Table rows={demographics.result.data.byProvince} empty="No provinces." cols={[
          { h: 'Province', f: (r) => r.province },
          { h: 'Organisations', f: (r) => r.organisations, num: true },
          { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
          { h: 'Gross', f: (r) => money(r.grossCents), num: true },
          { h: 'Outstanding', f: (r) => money(r.outstandingCents), num: true },
        ]} />
      </>}
    </Card>

    <Card title="Collection charge ageing">
      <DataState state={ageing} label="ageing" />
      {ageing.result && <>
        <p className="muted">As at {dt(ageing.result.data.asOf)}. Manual credits are not matched against individual collections and are not deducted here. See organisation credit for net balances.</p>
        <Table rows={ageing.result.data.buckets} empty="No outstanding invoices." cols={[
          { h: 'Age', f: (r) => bucketLabel(r.bucket) },
          { h: 'Organisations', f: (r) => r.organisations, num: true },
          { h: 'Outstanding', f: (r) => money(r.outstandingCents), num: true },
          { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
        ]} />
        <h3>Oldest balances</h3>
        <Table rows={ageing.result.data.oldest} empty="No outstanding balances." cols={[
          { h: 'Organisation', f: (r) => r.legalName },
          { h: 'Outstanding', f: (r) => money(r.outstandingCents), num: true },
          { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
          { h: 'Oldest', f: (r) => displayDate(r.oldestAt) },
        ]} />
      </>}
    </Card>

    <Card title="Station performance">
      <DataState state={performance} label="station performance" />
      {performance.result && <Table rows={performance.result.data} empty="No stations." cols={[
        { h: 'Station', f: (r) => `${r.name} (${r.code})` },
        { h: 'Collections', f: (r) => r.collections, num: true },
        { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
        { h: 'Gross', f: (r) => money(r.grossCents), num: true },
        { h: 'Variance days', f: (r) => <Chip tone={r.varianceDays ? 'bad' : 'ok'}>{r.varianceDays}</Chip>, num: true },
        { h: 'Last collection', f: (r) => dt(r.lastCollectionAt) },
      ]} />}
    </Card>

    <Card title="Notification delivery log" actions={
      <button type="button" className="btn ghost" onClick={deliveries.reload} disabled={deliveries.loading}>Refresh</button>
    }>
      <DataState state={deliveries} label="notification deliveries" />
      {deliveries.result && <Table rows={deliveries.result.data} empty="No delivery attempts yet." cols={[
        { h: 'Event', f: (r) => <span className="mono">{r.event}</span> },
        { h: 'Channel', f: (r) => <Chip tone="info">{r.channel}</Chip> },
        { h: 'Recipient', f: (r) => r.recipient || <span className="muted">none</span> },
        { h: 'Status', f: (r) => <Chip tone={r.status === 'sent' ? 'ok' : r.status === 'failed' ? 'bad' : 'warn'}>{r.status}</Chip> },
        { h: 'Attempts', f: (r) => r.attempts, num: true },
        { h: 'Next attempt', f: (r) => dt(r.nextAttemptAt) },
        { h: 'Last error', f: (r) => r.lastError ?? <span className="muted">—</span> },
      ]} />}
      <p className="muted">Delivery stays disabled until the worker runs with configured email and WhatsApp credentials.</p>
    </Card>

    <Card title="Audit log" actions={
      <button type="button" className="btn ghost" onClick={audit.reload} disabled={audit.loading}>Refresh</button>
    }>
      <AutoRefreshState state={audit} />
      <DataState state={audit} label="audit events" />
      {audit.result && <Table rows={audit.result.data} empty="No audit events yet." cols={[
        { h: 'When', f: (r) => dt(r.occurredAt) },
        { h: 'Action', f: (r) => <span className="mono">{r.action}</span> },
        { h: 'Role', f: (r) => <Chip tone="info">{r.actorRole}</Chip> },
        { h: 'Actor', f: (r) => <span className="mono">{r.actorId ? `${r.actorId.slice(0, 8)}…` : 'system'}</span> },
        { h: 'Entity', f: (r) => <span className="mono">{r.entityId ? `${r.entityId.slice(0, 8)}…` : '—'}</span> },
        { h: 'Request', f: (r) => <span className="mono">{r.requestId ? `${r.requestId.slice(0, 8)}…` : '—'}</span> },
      ]} />}
      <PageControls state={audit} />
    </Card>
  </div>;
}
