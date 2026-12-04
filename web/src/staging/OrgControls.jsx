import React, { useState } from 'react';
import { Card, Chip, Table, dt } from '../ui.jsx';
import { post } from './api.js';
import { LabeledField, Message } from './controls.jsx';
import { DataState, DirectorySelect, Form, WriteState } from './workspace-controls.jsx';
import { useData, useWrite } from './workspace-data.js';

const orgLabel = (o) => `${o.legalName} — ${o.province}`;
const value = (fields, name) => String(fields.get(name) ?? '').trim();

export default function OrgControls({ actor, onSessionExpired }) {
  const [orgId, setOrgId] = useState('');
  const hold = useData(orgId ? `/organisations/${encodeURIComponent(orgId)}/hold` : null, onSessionExpired);
  const blacklist = useData(orgId ? `/organisations/${encodeURIComponent(orgId)}/blacklist` : null, onSessionExpired);
  const holdWrite = useWrite(onSessionExpired);
  const listWrite = useWrite(onSessionExpired);
  const [expiresAt, setExpiresAt] = useState('');

  const setHold = (fields) => holdWrite.submit(async () => {
    const mode = fields.get('mode');
    const active = mode !== 'clear';
    const hardBlock = mode === 'hard';
    if (hardBlock && fields.get('confirmHard') !== 'on') throw new Error('Confirm that open tickets will be cancelled.');
    const reason = value(fields, 'reason');
    await post(`/organisations/${encodeURIComponent(orgId)}/hold`, { active, hardBlock, reason });
    hold.reload();
    return active ? 'Organisation held.' : 'Hold released.';
  });

  const setEntry = (fields) => listWrite.submit(async () => {
    const body = {
      scope: value(fields, 'scope'),
      reference: value(fields, 'reference'),
      active: fields.get('active') === 'on',
      reason: value(fields, 'reason'),
    };
    if (expiresAt) body.expiresAt = new Date(expiresAt).toISOString();
    await post(`/organisations/${encodeURIComponent(orgId)}/blacklist`, body);
    blacklist.reload();
    return body.active ? 'Blacklist entry added.' : 'Blacklist entry cleared.';
  });

  return <div className="grid">
    <Message tone="info">An organisation hold stops new bookings but honours existing tickets. A Super Admin hard block also cancels open tickets and releases their reservations.</Message>
    <Card title="Organisation controls">
      <DirectorySelect path="/organisations" label="Organisation" value={orgId}
        display={orgLabel} onChange={(e) => { setOrgId(e.target.value); setExpiresAt(''); }}
        onSessionExpired={onSessionExpired} />
      {!orgId && <p className="muted">Choose an organisation to review its hold and driver/vehicle blacklist.</p>}
    </Card>

    {orgId && <Card title="Booking hold" actions={
      <button type="button" className="btn ghost" onClick={hold.reload} disabled={hold.loading}>Refresh</button>
    }>
      <DataState state={hold} label="hold" />
      {hold.result && <p>
        Current state: <Chip tone={hold.result.data?.active ? 'bad' : 'ok'}>
          {hold.result.data?.hardBlock ? 'Hard blocked' : hold.result.data?.active ? 'New bookings held' : 'Active'}
        </Chip>
        {hold.result.data?.reason && <span className="muted"> — {hold.result.data.reason}</span>}
      </p>}
      <Form key={orgId} label="Change organisation hold" onSubmit={setHold} disabled={holdWrite.busy || !hold.result
        || (hold.result.data.hardBlock && actor.role !== 'super_admin')}>
        <LabeledField label="Action">
          <select name="mode" defaultValue="" required>
            <option value="">Choose an action</option>
            <option value="hold">Hold new bookings only</option>
            <option value="clear">Release hold</option>
            {actor.role === 'super_admin' && <option value="hard">Hard block and cancel open tickets</option>}
          </select>
        </LabeledField>
        {actor.role === 'super_admin' && <label className="staging-check">
          <input type="checkbox" name="confirmHard" /> For a hard block, confirm cancellation of open tickets.
        </label>}
        <LabeledField label="Reason" hint="Between 4 and 300 characters. Recorded in the audit trail.">
          <input name="reason" required minLength={4} maxLength={300} />
        </LabeledField>
        <button className="btn" disabled={holdWrite.busy}>{holdWrite.busy ? 'Saving…' : 'Apply hold change'}</button>
      </Form>
      <WriteState write={holdWrite} />
    </Card>}

    {orgId && <Card title="Driver and vehicle blacklist" actions={
      <button type="button" className="btn ghost" onClick={blacklist.reload} disabled={blacklist.loading}>Refresh</button>
    }>
      <DataState state={blacklist} label="blacklist" />
      {blacklist.result && <Table rows={blacklist.result.data} empty="No blacklist entries for this organisation." cols={[
        { h: 'Scope', f: (e) => <Chip tone={e.scope === 'driver' ? 'info' : 'warn'}>{e.scope}</Chip> },
        { h: 'Reference', f: (e) => <span className="mono">{e.reference}</span> },
        { h: 'Effective', f: (e) => <Chip tone={e.effective ? 'bad' : 'ok'}>{e.effective ? 'Blocked' : 'Clear'}</Chip> },
        { h: 'Reason', f: (e) => e.reason },
        { h: 'Expires', f: (e) => e.expiresAt ? dt(e.expiresAt) : 'No expiry' },
        { h: 'Recorded', f: (e) => dt(e.createdAt) },
      ]} />}
      <Form label="Add or clear blacklist entry" onSubmit={setEntry} disabled={listWrite.busy}>
        <LabeledField label="Scope">
          <select name="scope" defaultValue="driver">
            <option value="driver">Driver</option>
            <option value="vehicle">Vehicle</option>
          </select>
        </LabeledField>
        <LabeledField label="Reference" hint="Driver name or vehicle registration. Spaces, case and punctuation are ignored when matching.">
          <input name="reference" required minLength={1} maxLength={120} />
        </LabeledField>
        <label className="row gap-s"><input type="checkbox" name="active" defaultChecked /> Block this driver or vehicle</label>
        <LabeledField label="Reason">
          <input name="reason" required minLength={4} maxLength={300} />
        </LabeledField>
        <LabeledField label="Expires (optional)" hint="Leave blank for no expiry. Active entries must expire in the future.">
          <input type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </LabeledField>
        <button className="btn" disabled={listWrite.busy}>{listWrite.busy ? 'Saving…' : 'Save blacklist entry'}</button>
      </Form>
      <WriteState write={listWrite} />
    </Card>}
  </div>;
}
