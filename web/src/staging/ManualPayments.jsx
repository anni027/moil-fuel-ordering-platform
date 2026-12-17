import React, { useState } from 'react';
import { Card, Table, dt } from '../ui.jsx';
import { money } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { latestReferenceRate, litresToMoneyText, moneyToLitresText } from './credit-values.js';
import { toCents } from './payment-values.js';
import { DirectoryCard, DirectorySelect, Form, WriteState, usePagedData } from './workspace-controls.jsx';
import { byId, useData, useIdempotentWrite } from './workspace-data.js';
import { operators } from './roles.js';

export default function ManualPayments({ actor, onSessionExpired }) {
  const operator = operators.includes(actor.role);
  const [selected, setSelected] = useState('');
  const [locked, setLocked] = useState(false);
  const orgId = operator ? selected : actor.orgId;
  return <div className="grid">
    <Message tone="info">Payments happen outside this portal. Only synthetic payment records belong in the prototype.</Message>
    {operator && <Card title="Payment organisation">
      <DirectorySelect path="/organisations" label="Organisation" value={selected} disabled={locked}
        display={(o) => `${o.legalName} (${o.province})`} onChange={(e) => setSelected(e.target.value)}
        onSessionExpired={onSessionExpired} />
    </Card>}
    {orgId && <PaymentLedger key={orgId} orgId={orgId} operator={operator} onLock={setLocked} onSessionExpired={onSessionExpired} />}
  </div>;
}

function PaymentLedger({ orgId, operator, onLock, onSessionExpired }) {
  const path = `${byId('/organisations', orgId)}/payments`;
  const list = usePagedData(path, onSessionExpired);
  const write = useIdempotentWrite(onSessionExpired, 'The payment response was not received. Retry the same record before switching organisations.');
  const rates = useData('/rates', onSessionExpired);
  const referenceRate = latestReferenceRate(rates.result?.data);
  const referencePriceCents = referenceRate ? Number(referenceRate.unitPriceCents) : null;
  const [amount, setAmount] = useState('');
  const [volume, setVolume] = useState('');
  const [reference, setReference] = useState('');
  React.useEffect(() => {
    onLock(write.busy || write.pending);
    return () => onLock(false);
  }, [onLock, write.busy, write.pending]);
  const changeAmount = (value) => {
    setAmount(value);
    if (!value.trim()) {
      setVolume('');
      return;
    }
    const converted = referencePriceCents === null ? null : moneyToLitresText(value, referencePriceCents);
    if (converted !== null) setVolume(converted);
  };
  const changeVolume = (value) => {
    setVolume(value);
    if (!value.trim()) {
      setAmount('');
      return;
    }
    const converted = referencePriceCents === null ? null : litresToMoneyText(value, referencePriceCents);
    if (converted !== null) setAmount(converted);
  };
  // Fill the other side if the published rate arrives after typing.
  React.useEffect(() => {
    if (referencePriceCents === null) return;
    if (amount.trim() && !volume.trim()) {
      const converted = moneyToLitresText(amount, referencePriceCents);
      if (converted !== null) setVolume(converted);
    } else if (volume.trim() && !amount.trim()) {
      const converted = litresToMoneyText(volume, referencePriceCents);
      if (converted !== null) setAmount(converted);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referencePriceCents]);
  const save = () => write.send(path, () => {
    const amountCents = toCents(amount);
    if (!amountCents || amountCents > 10_000_000_000) throw new Error('Enter a positive USD amount with at most two decimal places.');
    return { amountCents, reference: reference.trim() };
  }, (record) => {
    setAmount('');
    setVolume('');
    setReference('');
    list.reload();
    return `${money(record.amountCents)} recorded and applied to organisation credit.`;
  });

  return <>
    {operator && <Card title="Record a payment">
      <p className="muted">Record it only after confirming the organisation received it. The full amount increases its credit without matching invoices.</p>
      <WriteState write={write} />
      <Form label="Record a payment" onSubmit={save} disabled={write.busy || write.pending}>
        <div className="grid g2">
          <LabeledField label="Amount (USD)">
            <input required inputMode="decimal" value={amount} onChange={(e) => changeAmount(e.target.value)} placeholder="125.00" />
          </LabeledField>
          <LabeledField label="Volume (litres)" hint="Enter either amount; the other is calculated at the latest fuel rate.">
            <input inputMode="decimal" value={volume} onChange={(e) => changeVolume(e.target.value)} placeholder="50" />
          </LabeledField>
          <LabeledField label="Payment reference" hint="Use a unique test reference starting with SYN-.">
            <input required maxLength={80} minLength={5} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="SYN-PAY-001" />
          </LabeledField>
        </div>
        <p className="muted" aria-live="polite">
          {rates.loading && !rates.result ? 'Loading published fuel rates…'
            : referencePriceCents === null ? 'No published fuel rate yet, so litres cannot be converted.'
              : `Converting at ${money(referencePriceCents)}/L. Edit either amount.`}
        </p>
        {!write.pending && <div><button className="btn">Record payment</button></div>}
      </Form>
      {write.pending && <button type="button" className="btn mt" disabled={write.busy} onClick={save}>
        {write.busy ? 'Recording…' : 'Retry payment record'}
      </button>}
    </Card>}
    <DirectoryCard title="Recorded payments" state={list} empty="No payments have been recorded for this organisation.">
      {(rows) => <Table rows={rows} cols={[
        { h: 'Reference', f: (row) => row.reference },
        { h: 'Amount', f: (row) => money(row.amountCents), num: true },
        { h: 'Recorded (CAT)', f: (row) => dt(row.recordedAt) },
      ]} />}
    </DirectoryCard>
  </>;
}
