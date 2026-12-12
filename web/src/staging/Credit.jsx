import React, { useState } from 'react';
import { Card, Chip, Kpi, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { money } from './booking-values.js';
import { litresToMoneyText, moneyToLitresText, toMillilitres } from './credit-values.js';
import { LabeledField, Message } from './controls.jsx';
import { toCents } from './report-values.js';
import { DataState, DirectorySelect, Form, WriteState } from './workspace-controls.jsx';
import { useData, useWrite } from './workspace-data.js';

const orgLabel = (o) => `${o.legalName} — ${o.province}`;
const litres = (ml) => `${Number(ml / 1000).toLocaleString('en-ZM')} L`;

export default function Credit({ onSessionExpired }) {
  const [orgId, setOrgId] = useState('');
  const [moneyText, setMoneyText] = useState('');
  const [volumeText, setVolumeText] = useState('');
  const rates = useData('/rates', onSessionExpired);
  const position = useData(orgId ? `/credit/${encodeURIComponent(orgId)}` : null, onSessionExpired);
  const requests = useData(orgId ? `/credit/${encodeURIComponent(orgId)}/limit-requests` : null, onSessionExpired);
  const write = useWrite(onSessionExpired);
  const approve = useWrite(onSessionExpired);

  const publishedRates = Array.isArray(rates.result?.data) ? rates.result.data : [];
  const validPriceCents = (rate) => {
    const price = Number(rate?.unitPriceCents);
    return Number.isInteger(price) && price > 0 ? price : null;
  };
  const latestRateFor = (product) => {
    let best = null;
    let bestTime = -Infinity;
    for (const rate of publishedRates) {
      if (rate.product !== product || validPriceCents(rate) === null) continue;
      const time = Date.parse(rate.publishedAt ?? '');
      const comparable = Number.isNaN(time) ? -Infinity : time;
      if (!best || comparable > bestTime) {
        best = rate;
        bestTime = comparable;
      }
    }
    return best;
  };
  const referenceRate = latestRateFor('DIESEL') ?? latestRateFor('PETROL');
  const referencePriceCents = referenceRate ? validPriceCents(referenceRate) : null;

  const handleMoneyChange = (e) => {
    const value = e.target.value;
    setMoneyText(value);
    if (!value.trim()) {
      setVolumeText('');
      return;
    }
    if (referencePriceCents === null) return;
    const converted = moneyToLitresText(value, referencePriceCents);
    if (converted !== null) setVolumeText(converted);
  };

  const handleVolumeChange = (e) => {
    const value = e.target.value;
    setVolumeText(value);
    if (!value.trim()) {
      setMoneyText('');
      return;
    }
    if (referencePriceCents === null) return;
    const converted = litresToMoneyText(value, referencePriceCents);
    if (converted !== null) setMoneyText(converted);
  };

  const request = (fields) => write.submit(async () => {
    const moneyCents = toCents(fields.get('money'));
    const volumeMl = toMillilitres(fields.get('volume'));
    if (moneyCents === null || volumeMl === null) {
      throw new Error('Enter a money limit in USD and a volume limit in litres.');
    }
    const { data } = await post(`/credit/${encodeURIComponent(orgId)}/limit`, {
      moneyCents,
      volumeMl,
      reason: String(fields.get('reason') ?? '').trim(),
    });
    requests.reload();
    position.reload();
    return data.status === 'approved' ? 'Credit limit updated.' : 'Credit request submitted. A different operator must approve it.';
  });

  const approveRequest = (id) => approve.submit(async () => {
    await post(`/credit/limit-requests/${encodeURIComponent(id)}/approve`);
    requests.reload();
    position.reload();
    return 'Credit limit approved.';
  });

  const credit = position.result?.data;
  const pending = requests.result?.data ?? [];

  return <div className="grid">
    <Message tone="info">Credit limits apply to test bookings only. If dual approval is enabled, another operator must approve changes.</Message>
    <Card title="Organisation credit">
      <DirectorySelect path="/organisations" label="Organisation" value={orgId}
        display={orgLabel} onChange={(e) => setOrgId(e.target.value)} onSessionExpired={onSessionExpired} />
      {!orgId && <p className="muted">Choose an organisation to review its limit, reservations and outstanding balance.</p>}
    </Card>

    {orgId && <Card title="Current position" actions={
      <button type="button" className="btn ghost" onClick={position.reload} disabled={position.loading}>Refresh</button>
    }>
      <DataState state={position} label="credit position" />
      {credit && <div className="grid staging-kpis">
        <Kpi label="Approved limit" value={money(credit.limitCents)} sub={litres(credit.limitMl)} />
        <Kpi label="Reserved" value={money(credit.reservedCents)} sub={litres(credit.reservedMl)} />
        <Kpi label="Outstanding" value={money(credit.outstandingCents)} sub="Net organisation charges" />
        <Kpi label="Available" value={money(credit.availableCents)} sub={litres(credit.availableMl)} />
      </div>}
    </Card>}

    {orgId && <Card title="Request a limit change">
      <Form label="Request credit limit" onSubmit={request} disabled={write.busy}>
        <LabeledField label="Money limit (USD)" hint="Maximum outstanding plus reserved value for this organisation.">
          <input name="money" value={moneyText} onChange={handleMoneyChange} required inputMode="decimal" placeholder="250000.00" />
        </LabeledField>
        <LabeledField label="Volume limit (litres)" hint="Maximum volume that can be reserved across open tickets.">
          <input name="volume" value={volumeText} onChange={handleVolumeChange} required inputMode="decimal" placeholder="10000" />
        </LabeledField>
        <p className="muted" aria-live="polite">
          {rates.loading && !rates.result
            ? 'Loading published fuel rates…'
            : referenceRate && referencePriceCents !== null
              ? `Converted at ${money(referencePriceCents)}/L (latest ${referenceRate.product === 'DIESEL' ? 'diesel' : 'petrol'} rate). Edit either amount.`
              : 'No published fuel rate yet, so amounts cannot be converted automatically.'}
        </p>
        <LabeledField label="Reason" hint="Recorded in the audit trail and shown on the request.">
          <input name="reason" required minLength={4} maxLength={300} />
        </LabeledField>
        <button className="btn" disabled={write.busy}>{write.busy ? 'Submitting…' : 'Submit request'}</button>
      </Form>
      <WriteState write={write} />
    </Card>}

    {orgId && <Card title="Limit requests" actions={
      <button type="button" className="btn ghost" onClick={requests.reload} disabled={requests.loading}>Refresh</button>
    }>
      <DataState state={requests} label="limit requests" />
      <WriteState write={approve} />
      {requests.result && <Table rows={pending} empty="No limit requests for this organisation." cols={[
        { h: 'Requested', f: (r) => dt(r.requestedAt) },
        { h: 'Money', f: (r) => money(r.moneyCents), num: true },
        { h: 'Volume', f: (r) => litres(r.volumeMl), num: true },
        { h: 'Reason', f: (r) => r.reason },
        { h: 'Status', f: (r) => r.approvedAt
          ? <Chip tone="ok">Approved {dt(r.approvedAt)}</Chip>
          : <Chip tone="warn">Pending</Chip> },
        { h: 'Decision', f: (r) => r.approvedAt ? <span className="muted">—</span> : (
          <button type="button" className="btn sm" disabled={approve.busy} onClick={() => approveRequest(r.id)}>
            Approve
          </button>) },
      ]} />}
      <p className="muted">The operator who requested a change cannot approve it.</p>
    </Card>}
  </div>;
}
