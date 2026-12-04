import React, { useState } from 'react';
import { Card, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { money } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { toCents } from './report-values.js';
import { DataState, DirectorySelect, Form, WriteState } from './workspace-controls.jsx';
import { useData, useWrite } from './workspace-data.js';

const stationLabel = (s) => `${s.name} (${s.code}) — ${s.province}`;

export default function Rates({ actor, onSessionExpired }) {
  const manager = actor.role === 'station_manager';
  const rates = useData('/rates', onSessionExpired);
  const write = useWrite(onSessionExpired);
  const [stationId, setStationId] = useState('');

  const publish = (fields) => write.submit(async () => {
    const unitPriceCents = toCents(fields.get('price'));
    if (!unitPriceCents) throw new Error('Enter a price per litre in USD with up to two decimals.');
    await post('/rates', {
      stationId: String(fields.get('stationId') ?? ''),
      product: String(fields.get('product') ?? ''),
      unitPriceCents,
      vatBp: 0,
      vatMode: 'exclusive',
    });
    rates.reload();
    return `Rate published at ${money(unitPriceCents)} per litre.`;
  });

  return <div className="grid">
    <Message tone="info">Rates are in USD and apply to test bookings only. An Admin publishes rates; Station Managers can view their station’s prices.</Message>
    <Card title="Published rates" actions={<button type="button" className="btn ghost" onClick={rates.reload} disabled={rates.loading}>Refresh</button>}>
      <DataState state={rates} label="rates" />
      {rates.result && <Table rows={rates.result.data} empty="No rates have been published." cols={[
        { h: 'Station', f: (r) => `${r.stationName} (${r.stationCode})` },
        { h: 'Fuel', f: (r) => r.product },
        { h: 'Price / litre', f: (r) => money(r.unitPriceCents), num: true },
        { h: 'Published', f: (r) => dt(r.publishedAt) },
      ]} />}
    </Card>

    {!manager && <Card title="Publish a rate">
      <Form label="Publish rate" onSubmit={publish} disabled={write.busy}>
        <DirectorySelect path="/stations" label="Station" name="stationId" value={stationId}
          display={stationLabel} onChange={(e) => setStationId(e.target.value)} onSessionExpired={onSessionExpired} />
        <LabeledField label="Fuel">
          <select name="product" defaultValue="DIESEL">
            <option value="DIESEL">Diesel</option>
            <option value="PETROL">Petrol</option>
          </select>
        </LabeledField>
        <LabeledField label="Price per litre (USD)">
          <input name="price" required inputMode="decimal" placeholder="1.25" />
        </LabeledField>
        <button className="btn" disabled={write.busy || !stationId}>
          {write.busy ? 'Publishing…' : 'Publish rate'}
        </button>
      </Form>
      <WriteState write={write} />
    </Card>}
  </div>;
}
