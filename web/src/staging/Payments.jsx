import React, { useState } from 'react';
import { Card, Chip, Empty, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { money, newKey } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { parseStatementCsv, toCents } from './payment-values.js';
import { DataState, DirectorySelect, Form, WriteState, usePagedData } from './workspace-controls.jsx';
import { useData, useIdempotentWrite, useWrite } from './workspace-data.js';

const reasons = [
  ['not_received', 'Funds not received'],
  ['amount_mismatch', 'Amount mismatch'],
  ['wrong_reference', 'Wrong reference'],
  ['duplicate', 'Duplicate payment'],
  ['illegible_proof', 'Illegible proof'],
  ['third_party_payer', 'Third-party payer'],
  ['other', 'Other'],
];

const orgLabel = (o) => `${o.legalName} — ${o.province}`;
const statusTone = (status) => status === 'posted' ? 'ok' : status === 'rejected' ? 'bad' : 'warn';

function Receipt({ paymentId }) {
  const detail = useData(`/payments/${encodeURIComponent(paymentId)}`);
  const receipt = detail.result?.data?.receipt;
  if (detail.error) return <Message>{detail.error}</Message>;
  if (!detail.result) return <p className="muted" role="status">Loading receipt…</p>;
  if (!receipt) return <p className="muted">No receipt has been issued for this payment.</p>;
  return <>
    <dl className="staging-totals">
      <div className="stat-row"><dt>Receipt total</dt><dd>{money(receipt.amountCents)}</dd></div>
      <div className="stat-row"><dt>Outstanding after payment</dt><dd>{money(receipt.outstandingCents)}</dd></div>
    </dl>
    <Table rows={receipt.allocations} empty="No invoice allocations." cols={[
      { h: 'Invoice', f: (a) => <span className="mono">{a.invoiceNo}</span> },
      { h: 'Applied', f: (a) => money(a.amountCents), num: true },
      { h: 'Volume', f: (a) => `${Number(a.volumeMl / 1000).toLocaleString('en-ZM')} L`, num: true },
      { h: 'Status', f: (a) => <Chip tone="ok">{a.status}</Chip> },
    ]} />
  </>;
}

function StatementImport({ onSessionExpired }) {
  const write = useWrite(onSessionExpired);
  const [orgId, setOrgId] = useState('');
  const [importKey, setImportKey] = useState(() => newKey());
  const [text, setText] = useState('reference,amount,paidAt\n');
  const [summary, setSummary] = useState(null);
  const parsed = parseStatementCsv(text);
  const lines = useData(orgId ? `/payments/statement?orgId=${encodeURIComponent(orgId)}` : null, onSessionExpired);

  const submit = () => write.submit(async () => {
    if (!orgId) throw new Error('Choose the organisation whose statement this is.');
    if (parsed.errors.length) throw new Error(parsed.errors[0]);
    const { data } = await post('/payments/statement', { orgId, importKey, lines: parsed.lines });
    setSummary(data);
    lines.reload();
    return `Imported ${data.imported} lines: ${data.matched} matched, ${data.unmatched} unmatched.`;
  });

  return <Card title="Statement import" actions={
    <button type="button" className="btn ghost" onClick={() => { setImportKey(newKey()); setSummary(null); }}>
      New import
    </button>
  }>
    <Message tone="warn">Staging only. Matching a statement line never releases credit; an operator must still verify each payment.</Message>
    <DirectorySelect path="/organisations" label="Organisation" value={orgId} display={orgLabel}
      onChange={(e) => { setOrgId(e.target.value); setSummary(null); }} onSessionExpired={onSessionExpired} />
    <LabeledField label="Import key" hint="Generated once per import and used to replay the exact same batch safely.">
      <input value={importKey} readOnly className="mono" />
    </LabeledField>
    <LabeledField label="Statement lines" hint="One line per row: reference,amountCents,paidAt. Integer cents only.">
      <textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} className="mono" />
    </LabeledField>
    <p className="muted">
      {parsed.lines.length} valid line{parsed.lines.length === 1 ? '' : 's'}
      {parsed.errors.length ? `, ${parsed.errors.length} problem${parsed.errors.length === 1 ? '' : 's'}` : ''}.
    </p>
    {parsed.errors.slice(0, 3).map((error) => <Message key={error}>{error}</Message>)}
    <WriteState write={write} />
    <button type="button" className="btn" onClick={submit}
      disabled={write.busy || !orgId || parsed.errors.length > 0 || !parsed.lines.length}>
      {write.busy ? 'Importing…' : 'Import statement'}
    </button>
    {summary && <Message tone="ok">
      {summary.imported} imported, {summary.matched} matched, {summary.unmatched} unmatched.
    </Message>}
    {orgId && <>
      <h3>Recent statement lines</h3>
      <DataState state={lines} label="statement lines" />
      {lines.result && <Table rows={lines.result.data} empty="No statement lines for this organisation." cols={[
        { h: 'Reference', f: (l) => <span className="mono">{l.reference}</span> },
        { h: 'Amount', f: (l) => money(l.amountCents), num: true },
        { h: 'Paid', f: (l) => dt(l.paidAt) },
        { h: 'Status', f: (l) => <Chip tone={l.status === 'matched' ? 'ok' : 'warn'}>{l.status}</Chip> },
      ]} />}
    </>}
  </Card>;
}

function OperatorPayments({ onSessionExpired }) {
  const queue = usePagedData('/payments?status=pending', onSessionExpired);
  const write = useWrite(onSessionExpired);
  const [selected, setSelected] = useState(null);

  const verify = (id) => write.submit(async () => {
    await post(`/payments/${encodeURIComponent(id)}/verify`);
    queue.reload();
    setSelected(id);
    return 'Payment verified and credit applied.';
  });
  const reject = (id, reason) => write.submit(async () => {
    await post(`/payments/${encodeURIComponent(id)}/reject`, { reason });
    queue.reload();
    setSelected(null);
    return 'Payment rejected.';
  });

  return <>
    <Message tone="warn"><strong>Staging only.</strong> All references and receipts are synthetic; verifying a payment posts credit against synthetic collections.</Message>
    <Card title="Pending payment queue" actions={
      <button type="button" className="btn ghost" onClick={queue.reload} disabled={queue.loading}>Refresh</button>
    }>
      <WriteState write={write} />
      <DataState state={queue} label="payments" />
      {queue.result && <Table rows={queue.result.data} empty="No payments are waiting for verification." cols={[
        { h: 'Reference', f: (p) => <span className="mono">{p.reference}</span> },
        { h: 'Organisation', f: (p) => <span className="mono">{p.orgId.slice(0, 8)}…</span> },
        { h: 'Amount', f: (p) => money(p.amountCents), num: true },
        { h: 'Submitted', f: (p) => dt(p.submittedAt) },
        { h: 'Status', f: (p) => <Chip tone={statusTone(p.status)}>{p.status}</Chip> },
        { h: 'Decision', f: (p) => <div className="row gap-s wrap">
          <button type="button" className="btn sm" disabled={write.busy} onClick={() => verify(p.id)}>Verify</button>
          <form onSubmit={(e) => { e.preventDefault(); reject(p.id, new FormData(e.currentTarget).get('reason')); }}>
            <select name="reason" defaultValue="not_received" aria-label={`Rejection reason for ${p.reference}`}>
              {reasons.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <button type="submit" className="btn ghost sm" disabled={write.busy}>Reject</button>
          </form>
        </div> },
      ]} />}
    </Card>
    {selected && <Card title="Payment receipt" actions={
      <button type="button" className="btn ghost" onClick={() => setSelected(null)}>Close receipt</button>
    }>
      <Receipt paymentId={selected} />
    </Card>}
    <StatementImport onSessionExpired={onSessionExpired} />
  </>;
}

function OrganisationPayments({ actor, onSessionExpired }) {
  const list = usePagedData('/payments', onSessionExpired);
  const write = useIdempotentWrite(onSessionExpired, 'The payment may have been submitted. Retry with the same details.');
  const [receipt, setReceipt] = useState(null);
  const [amount, setAmount] = useState('');

  const submit = (fields) => {
    const amountCents = toCents(fields.get('amount'));
    if (!amountCents) {
      write.submit(async () => { throw new Error('Enter an amount in USD with up to two decimals.'); });
      return;
    }
    write.send('/payments', () => ({
      reference: String(fields.get('reference') ?? '').trim().toUpperCase(),
      amountCents,
      ...(String(fields.get('proofRef') ?? '').trim()
        ? { proofRef: String(fields.get('proofRef')).trim().toUpperCase() } : {}),
    }), (data) => {
      list.reload();
      setReceipt(data.id);
      return 'Payment submitted for verification.';
    });
  };

  return <>
    <Message tone="warn"><strong>Staging only.</strong> Submit synthetic SYN- references only. An Admin verifies each receipt before credit is released.</Message>
    <Card title="Submit a payment">
      <Form label="Submit payment" onSubmit={submit} disabled={write.busy}>
        <LabeledField label="Synthetic reference" hint="For example SYN-ACME-2026-001.">
          <input name="reference" required pattern="SYN-[A-Za-z0-9][A-Za-z0-9-]{3,78}" maxLength={80} />
        </LabeledField>
        <LabeledField label="Amount (USD)">
          <input name="amount" required inputMode="decimal" value={amount}
            onChange={(e) => setAmount(e.target.value)} placeholder="12,500.00" />
        </LabeledField>
        <LabeledField label="Proof reference (optional)">
          <input name="proofRef" maxLength={80} />
        </LabeledField>
        <button className="btn" disabled={write.busy}>
          {write.busy ? (write.pending ? 'Retrying…' : 'Submitting…') : 'Submit payment'}
        </button>
      </Form>
      <WriteState write={write} />
    </Card>
    <Card title="Your payments" actions={<button type="button" className="btn ghost" onClick={list.reload}>Refresh</button>}>
      <DataState state={list} label="payments" />
      {list.result && <Table rows={list.result.data} empty="No payments submitted yet." cols={[
        { h: 'Reference', f: (p) => <span className="mono">{p.reference}</span> },
        { h: 'Amount', f: (p) => money(p.amountCents), num: true },
        { h: 'Submitted', f: (p) => dt(p.submittedAt) },
        { h: 'Status', f: (p) => <Chip tone={statusTone(p.status)}>{p.status}</Chip> },
        { h: 'Receipt', f: (p) => p.status === 'posted'
          ? <button type="button" className="btn ghost sm" onClick={() => setReceipt(p.id)}>View</button> : <span className="muted">—</span> },
      ]} />}
    </Card>
    {receipt && <Card title="Receipt" actions={<button type="button" className="btn ghost" onClick={() => setReceipt(null)}>Close</button>}>
      <Receipt paymentId={receipt} />
    </Card>}
  </>;
}

export default function Payments({ actor, onSessionExpired }) {
  const operator = ['admin', 'super_admin'].includes(actor.role);
  return <div className="grid">
    {operator
      ? <OperatorPayments onSessionExpired={onSessionExpired} />
      : <OrganisationPayments actor={actor} onSessionExpired={onSessionExpired} />}
  </div>;
}
