import React, { useState } from 'react';
import { Card, Chip, Table, dt } from '../ui.jsx';
import { post, request } from './api.js';
import { fuel, litres } from './booking-values.js';
import { LabeledField, Message } from './controls.jsx';
import { inviteRoles, roleLabels } from './roles.js';
import { scaledInteger } from './station-values.js';
import { DataState, DirectoryCard, DirectorySelect, Form, WriteState, usePagedData } from './workspace-controls.jsx';
import { byId, useData, useWrite } from './workspace-data.js';

const value = (fields, name) => String(fields.get(name) ?? '').trim();
const stationTitle = (s) => `${s.name} (${s.code})`;
const inputCode = { minLength: 2, maxLength: 12, pattern: String.raw`[A-Z0-9\-]{2,12}`, autoCapitalize: 'characters', required: true };
const CodeField = ({ hint }) => <LabeledField label="Code" hint={hint}><input name="code" {...inputCode} /></LabeledField>;
const adminEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function focusCreateForm(id) {
  const wrapper = document.getElementById(id);
  if (!wrapper) return;
  wrapper.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  wrapper.querySelector('input, select, textarea')?.focus();
}

function textField(name, label, maxLength) {
  return <LabeledField label={label}><input name={name} maxLength={maxLength} required /></LabeledField>;
}

function CreateCard({ title, label, write, submit, children }) {
  return <Card title={title}>
    <WriteState write={write} />
    <Form label={title} disabled={write.busy} onSubmit={(fields, form) => write.submit(async () => {
      const message = await submit(fields);
      form.reset();
      return message;
    })}>{children}
      <div><button className="btn">{write.busy ? 'Saving…' : label}</button></div>
    </Form>
  </Card>;
}

export function Organisations({ onSessionExpired }) {
  const list = usePagedData('/organisations', onSessionExpired);
  const write = useWrite(onSessionExpired);
  const users = useData('/users', onSessionExpired);
  const existingAdmins = (users.result?.data ?? []).filter((u) => u.role === 'org_admin');
  const [adminMode, setAdminMode] = useState('invite');
  const [editingContact, setEditingContact] = useState(null);
  const updateContact = (fields) => write.submit(async () => {
    const { data } = await request(byId('/organisations', editingContact.id), {
      method: 'PATCH',
      body: { email: value(fields, 'email'), phone: value(fields, 'phone') },
    });
    const legalName = data?.legalName ?? editingContact.legalName;
    setEditingContact(null);
    list.reload();
    return `Updated contact for ${legalName}.`;
  });
  return <>
    <div className="row wrap gap-s">
      <button type="button" className="btn ghost sm" onClick={() => focusCreateForm('org-create-form')}>+ Organisation</button>
    </div>
    <DirectoryCard title="Organisations" state={list} empty="No organisations on this page.">
      {(rows) => <Table rows={rows} cols={[
        { h: 'Legal name', f: (row) => row.legalName }, { h: 'TPIN', f: (row) => row.tpin },
        { h: 'Sector', f: (row) => row.sector }, { h: 'Province', f: (row) => row.province },
        { h: 'Email', f: (row) => row.email }, { h: 'Phone', f: (row) => row.phone },
        { h: 'WhatsApp opt-in', f: (row) => row.whatsappOptInAt ? dt(row.whatsappOptInAt) : 'Not recorded' },
        { h: 'Contact', f: (row) => <button type="button" className="btn ghost sm" disabled={Boolean(editingContact) || write.busy}
          onClick={() => setEditingContact(row)}>Edit contact</button> },
      ]} />}
    </DirectoryCard>
    {editingContact && <Card key={editingContact.id} title={`Edit contact for ${editingContact.legalName}`}>
      <WriteState write={write} />
      <Form label="Edit contact" disabled={write.busy} onSubmit={updateContact}>
        <div className="grid g2">
          <LabeledField label="Email">
            <input name="email" type="email" maxLength={254} defaultValue={editingContact.email ?? ''} required />
          </LabeledField>
          <LabeledField label="Phone" hint="International format, for example +260971234567.">
            <input name="phone" type="tel" placeholder="+260971234567" defaultValue={editingContact.phone ?? ''} required />
          </LabeledField>
        </div>
        <div className="row wrap gap-s">
          <button className="btn">{write.busy ? 'Saving…' : 'Save contact'}</button>
          <button type="button" className="btn ghost" disabled={write.busy} onClick={() => setEditingContact(null)}>Cancel</button>
        </div>
      </Form>
    </Card>}
    {!editingContact && <div id="org-create-form"><CreateCard title="Create organisation" label="Create organisation" write={write} submit={async (fields) => {
      const mode = value(fields, 'adminMode') || adminMode;
      const adminName = value(fields, 'adminName');
      const adminEmail = value(fields, 'adminEmail');
      const existingAdminId = value(fields, 'existingAdminId');
      const existingAdmin = existingAdmins.find((u) => u.id === existingAdminId);
      const movedAdminName = existingAdmin?.name || existingAdmin?.identifier || 'The selected admin';
      if (mode === 'invite') {
        if (!adminName) throw new Error('Enter the organisation admin’s name.');
        if (!adminEmail || !adminEmailPattern.test(adminEmail)) throw new Error('Enter a valid email address for the organisation admin.');
      }
      if (mode === 'existing' && !existingAdminId) throw new Error('Select an existing admin for this organisation.');
      const body = Object.fromEntries(['legalName', 'tpin', 'sector', 'province', 'email', 'phone'].map((n) => [n, value(fields, n)]));
      body.whatsappOptIn = fields.get('whatsappOptIn') === 'on';
      const { data: org } = await post('/organisations', body);
      list.reload();
      setAdminMode('invite');
      if (mode === 'invite') {
        try {
          const inviteResponse = await post('/users', { identifier: adminEmail, name: adminName, role: 'org_admin', orgId: org.id });
          const emailed = inviteResponse?.data?.emailed ?? inviteResponse?.emailed;
          if (emailed === false) return `Created ${org.legalName}. Invitation could not be emailed to ${adminEmail} (email could not be sent - use Replace invitation in Users).`;
          return `Created ${org.legalName}. Invitation emailed to ${adminEmail}.`;
        } catch (error) {
          return `Created ${org.legalName}. The organisation was created but the admin invite failed: ${error.message}`;
        }
      }
      if (mode === 'existing') {
        try {
          await request(`${byId('/users', existingAdminId)}/organisation`, { method: 'PATCH', body: { orgId: org.id } });
          return `Created ${org.legalName}. ${movedAdminName} moved to this organisation.`;
        } catch (error) {
          return `Created ${org.legalName}. The organisation was created but moving the admin failed: ${error.message}`;
        }
      }
      return `Created ${org.legalName}.`;
    }}>
      <div className="grid g2">
        {textField('legalName', 'Legal name', 160)}
        <LabeledField label="TPIN" hint="10 digits. Use synthetic staging data.">
          <input name="tpin" inputMode="numeric" pattern="[0-9]{10}" maxLength={10} required />
        </LabeledField>
        {textField('sector', 'Sector', 80)}
        {textField('province', 'Province', 80)}
        <LabeledField label="Email">
          <input name="email" type="email" maxLength={254} required />
        </LabeledField>
        <LabeledField label="Phone" hint="International format, for example +260971234567.">
          <input name="phone" type="tel" placeholder="+260971234567" required />
        </LabeledField>
      </div>
      <label className="staging-check"><input type="checkbox" name="whatsappOptIn" />
        This test organisation opted in to updates from MOIL’s WhatsApp business number.
      </label>
      <LabeledField label="Organisation admin">
        <select name="adminMode" value={adminMode} onChange={(e) => setAdminMode(e.target.value)}>
          <option value="invite">Invite a new admin</option>
          <option value="existing">Assign an existing admin</option>
          <option value="none">No admin yet</option>
        </select>
      </LabeledField>
      {adminMode === 'invite' && <div className="grid g2">
        <LabeledField label="Admin name">
          <input name="adminName" maxLength={120} required />
        </LabeledField>
        <LabeledField label="Admin email">
          <input name="adminEmail" type="email" maxLength={254} required />
        </LabeledField>
      </div>}
      {adminMode === 'existing' && <div>
        <LabeledField label="Existing admin">
          <select name="existingAdminId" required>
            <option value="">Choose an admin</option>
            {existingAdmins.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.identifier})</option>)}
          </select>
        </LabeledField>
        {!users.loading && existingAdmins.length === 0 && <p className="muted">No existing admins are available.</p>}
      </div>}
    </CreateCard></div>}
  </>;
}

export function Stations({ onSessionExpired }) {
  const list = usePagedData('/stations', onSessionExpired);
  const write = useWrite(onSessionExpired);
  const [stationId, setStationId] = useState('');
  return <>
    <DirectoryCard title="Stations" state={list} empty="No stations on this page.">
      {(rows) => <Table rows={rows} cols={[
        { h: 'Station', f: (s) => s.name }, { h: 'Code', f: (s) => s.code }, { h: 'Province', f: (s) => s.province },
        { h: 'Tanks', f: (s) => <button type="button" className="btn ghost sm" onClick={() => setStationId(s.id)}
          aria-pressed={stationId === s.id} aria-label={`Manage tanks at ${s.name}`}>Manage tanks</button> },
      ]} />}
    </DirectoryCard>
    {stationId && <Tanks key={stationId} stationId={stationId} onSessionExpired={onSessionExpired} />}
    <CreateCard title="Create station" label="Create station" write={write} submit={async (fields) => {
      const body = Object.fromEntries(['name', 'code', 'province'].map((n) => [n, value(fields, n)]));
      const { data } = await post('/stations', body);
      list.reload();
      setStationId(data.id);
      return `Created ${data.name}.`;
    }}>
      <div className="grid g3">
        {textField('name', 'Station name', 160)}
        <CodeField hint="2–12 uppercase letters, digits or hyphens." />
        {textField('province', 'Province', 80)}
      </div>
    </CreateCard>
  </>;
}

export function FuelSelect() {
  return <LabeledField label="Fuel">
    <select name="product" defaultValue="" required>
      <option value="">Choose fuel</option><option value="DIESEL">Diesel</option><option value="PETROL">Petrol</option>
    </select>
  </LabeledField>;
}

function Tanks({ stationId, onSessionExpired }) {
  const path = `${byId('/stations', stationId)}/tanks`;
  const list = useData(path, onSessionExpired);
  const write = useWrite(onSessionExpired);
  return <>
    <Card title="Tanks at the selected station">
      <DataState state={list} label="tanks" />
      {list.result && <Table rows={list.result.data} cols={[
        { h: 'Code', f: (tank) => tank.code }, { h: 'Fuel', f: (tank) => fuel(tank.product) },
        { h: 'Capacity', f: (tank) => litres(tank.capacityMl), num: true },
      ]} empty="No tanks are configured at this station." />}
    </Card>
    <CreateCard title="Add tank to the selected station" label="Add tank" write={write} submit={async (fields) => {
      const capacityMl = scaledInteger(fields.get('capacity'), 3, 1, 10_000_000_000, 'Tank capacity');
      const { data } = await post(path, { code: value(fields, 'code'), product: value(fields, 'product'), capacityMl });
      list.reload();
      return `Added tank ${data.code}.`;
    }}>
      <p className="muted">Tanks can be added before the station day opens.</p>
      <div className="grid g3">
        <CodeField hint="2–12 uppercase letters, digits or hyphens." />
        <FuelSelect />
        <LabeledField label="Capacity (litres)">
          <input name="capacity" type="number" inputMode="decimal" min="0.001" max="10000000" step="0.001" required />
        </LabeledField>
      </div>
    </CreateCard>
  </>;
}

export function Users({ actor, onSessionExpired }) {
  const team = actor.role === 'org_admin';
  const list = usePagedData(team ? `${byId('/organisations', actor.orgId)}/users` : '/users', onSessionExpired);
  const write = useWrite(onSessionExpired);
  const [role, setRole] = useState('');
  const [orgId, setOrgId] = useState('');
  const [assigned, setAssigned] = useState('');
  const [token, setToken] = useState(null);
  const [renew, setRenew] = useState(null);
  const [reset, setReset] = useState(null);
  const [remove, setRemove] = useState(null);
  const [reassign, setReassign] = useState(null);
  const allowedRoles = inviteRoles(actor.role);
  const invite = (fields, form) => write.submit(async () => {
    if (role.startsWith('org_') && !team && !orgId) throw new Error('Select an organisation for this user.');
    if (role === 'station_manager' && !assigned) throw new Error('Assign one station.');
    const notifyEmail = value(fields, 'notifyEmail');
    const { data } = await post('/users', {
      name: value(fields, 'name'), identifier: value(fields, 'identifier'), role,
      ...(notifyEmail && { notifyEmail }),
      ...(role.startsWith('org_') && { orgId: team ? actor.orgId : orgId }),
      ...(role === 'station_manager' && { stationIds: [assigned] }),
    });
    setToken({ ...data, identifier: data.identifier });
    form.reset();
    setRole('');
    setOrgId('');
    setAssigned('');
    list.reload();
  });
  const regenerate = () => write.submit(async () => {
    const { data } = await post(`${byId('/users', renew.id)}/invitations`);
    setToken({ ...data, identifier: renew.identifier });
    setRenew(null);
  });
  const issueReset = () => write.submit(async () => {
    const { data } = await post(`${byId('/users', reset.id)}/password-reset`);
    setToken({ ...data, identifier: reset.identifier });
    setReset(null);
  });
  const changeStation = (fields) => write.submit(async () => {
    await request(`${byId('/users', reassign.id)}/station`, { method: 'PATCH', body: { stationId: fields.get('stationId') } });
    setReassign(null);
    list.reload();
    return 'Station assignment updated.';
  });
  const suspendUser = () => write.submit(async () => {
    await request(`${byId('/users', remove.id)}/status`, { method: 'PATCH', body: { status: 'suspended' } });
    setRemove(null);
    list.reload();
    return `Removed ${remove.name}.`;
  });
  const reactivateUser = (u) => write.submit(async () => {
    await request(`${byId('/users', u.id)}/status`, { method: 'PATCH', body: { status: 'active' } });
    list.reload();
    return `Reactivated ${u.name}.`;
  });
  const showingAction = Boolean(renew || reset || remove || reassign);
  const canManage = (u) => u.id !== actor.id && u.role !== 'super_admin' && allowedRoles.includes(u.role)
    && (!team || u.role !== 'org_admin');
  const canReset = (u) => u.status === 'active' && u.id !== actor.id && allowedRoles.includes(u.role)
    && (!team || u.role !== 'org_admin');
  const canRemove = (u) => (u.status === 'active' || u.status === 'invited') && canManage(u);
  const canReactivate = (u) => u.status === 'suspended' && canManage(u);

  return <>
    {token && <Card title={token.resetToken ? 'Password reset token' : 'Invitation token'}>
      {token.emailed
        ? <p>The {(token.resetToken ? 'password reset' : 'invitation')} was emailed to <strong>{token.emailedTo ?? token.identifier}</strong>. The token below is a fallback if it does not arrive.</p>
        : token.texted
          ? token.tokenSent === false
            ? <p>An invitation SMS was sent to <strong>{token.identifier}</strong> using the trial template, which cannot include the activation token — share the token below privately. It expires {dt(token.expiresAt)} (Zambia time).</p>
            : <p>The invitation was sent by SMS to <strong>{token.identifier}</strong>. The token below is a fallback.</p>
          : <p>No email or SMS was sent to <strong>{token.identifier}</strong> — share this token privately with them. It expires {dt(token.expiresAt)} (Zambia time) and will not appear in the user list.</p>}
      <output className="mono staging-wrap" aria-label={token.resetToken ? 'Password reset token' : 'Activation token'}>
        {token.resetToken ?? token.activationToken}
      </output>
      <div className="mt"><button type="button" className="btn" onClick={() => setToken(null)}>Done — hide token</button></div>
    </Card>}
    <div className="row wrap gap-s">
      <button type="button" className="btn ghost sm" onClick={() => focusCreateForm('user-create-form')}>+ User</button>
    </div>
    <DirectoryCard title={team ? 'Organisation users' : 'Users'} state={list} empty="No users on this page.">
      {(rows) => <Table rows={rows} cols={[
        { h: 'Name', f: (u) => u.name }, { h: 'Sign-in identifier', f: (u) => u.identifier },
        { h: 'Role', f: (u) => roleLabels[u.role] ?? u.role },
        { h: 'Status', f: (u) => <Chip tone={u.status === 'active' ? 'ok' : u.status === 'suspended' ? 'bad' : 'info'}>{u.status}</Chip> },
        { h: 'Invitation', f: (u) => u.status === 'invited' && allowedRoles.includes(u.role)
          ? <button type="button" className="btn ghost sm" disabled={showingAction || write.busy} onClick={() => setRenew(u)}
             aria-label={`Replace invitation for ${u.name}`}>Replace invitation</button> : '—' },
        { h: 'Account', f: (u) => <div className="row wrap gap-s">
          {canReset(u) && <button type="button" className="btn ghost sm" disabled={showingAction || write.busy}
            onClick={() => setReset(u)} aria-label={`Reset password for ${u.name}`}>Reset password</button>}
          {!team && u.role === 'station_manager' && <button type="button" className="btn ghost sm" disabled={showingAction || write.busy}
            onClick={() => setReassign(u)} aria-label={`Change station for ${u.name}`}>Change station</button>}
          {canRemove(u) && <button type="button" className="btn ghost sm" disabled={showingAction || write.busy}
            onClick={() => setRemove(u)} aria-label={`Remove ${u.name}`}>Remove</button>}
          {canReactivate(u) && <button type="button" className="btn ghost sm" disabled={showingAction || write.busy}
            onClick={() => reactivateUser(u)} aria-label={`Reactivate ${u.name}`}>Reactivate</button>}
        </div> },
      ]} />}
    </DirectoryCard>
    {renew && <Card title={`Replace invitation for ${renew.name}`}>
      <p>Publishing a new activation token invalidates the previous token and clears unfinished authenticator setup.</p>
      <WriteState write={write} />
      <div className="row wrap">
        <button type="button" className="btn" disabled={write.busy} onClick={regenerate}>{write.busy ? 'Replacing…' : 'Replace invitation token'}</button>
        <button type="button" className="btn ghost" disabled={write.busy} onClick={() => setRenew(null)}>Back</button>
      </div>
    </Card>}
    {reset && <Card title={`Reset password for ${reset.name}`}>
      <p>Verify the user’s identity before sharing the token. It expires in 30 minutes. Their existing authenticator remains in place.</p>
      <WriteState write={write} />
      <div className="row wrap gap-s">
        <button type="button" className="btn" disabled={write.busy} onClick={issueReset}>Create reset token</button>
        <button type="button" className="btn ghost" disabled={write.busy} onClick={() => setReset(null)}>Back</button>
      </div>
    </Card>}
    {remove && <Card title={`Remove ${remove.name}`}>
      <p className="muted">They will not be able to sign in until reactivated. Their booking and audit history is kept.</p>
      <WriteState write={write} />
      <div className="row wrap gap-s">
        <button type="button" className="btn" disabled={write.busy} onClick={suspendUser}>Remove user</button>
        <button type="button" className="btn ghost" disabled={write.busy} onClick={() => setRemove(null)}>Back</button>
      </div>
    </Card>}
    {reassign && <Card title={`Change station for ${reassign.name}`}>
      <WriteState write={write} />
      <StationReassignment user={reassign} onSubmit={changeStation} onCancel={() => setReassign(null)}
        busy={write.busy} onSessionExpired={onSessionExpired} />
    </Card>}
    {!showingAction && !token && <div id="user-create-form"><Card title="Invite user">
      <WriteState write={write} />
      <Form label="Invite user" onSubmit={invite} disabled={write.busy}>
        <div className="grid g2">
          {textField('name', 'Full name', 120)}
          {textField('identifier', 'Email or international phone number', 254)}
          <LabeledField label="Contact email (optional)"
            hint="Used to email the invitation when the sign-in identifier is a phone number.">
            <input name="notifyEmail" type="email" maxLength={254} autoComplete="off" />
          </LabeledField>
          <LabeledField label="Role">
            <select name="role" value={role} onChange={(e) => { setRole(e.target.value); setAssigned(''); setOrgId(''); }} required>
              <option value="">Choose role</option>
              {allowedRoles.map((r) => <option key={r} value={r}>{roleLabels[r]}</option>)}
            </select>
          </LabeledField>
          {!team && role.startsWith('org_') && <DirectorySelect path="/organisations" label="Organisation" value={orgId} display={(o) => o.legalName}
            onChange={(e) => setOrgId(e.target.value)} onSessionExpired={onSessionExpired} required />}
        </div>
        {role === 'station_manager' && <DirectorySelect path="/stations" label="Station" value={assigned}
          onChange={(e) => setAssigned(e.target.value)} display={stationTitle} onSessionExpired={onSessionExpired} required />}
        <div><button className="btn">{write.busy ? 'Issuing invitation…' : 'Create invitation'}</button></div>
      </Form>
    </Card></div>}
  </>;
}

function StationReassignment({ user, onSubmit, onCancel, busy, onSessionExpired }) {
  const [stationId, setStationId] = useState(user.stationId ?? '');
  return <Form label="Change station assignment" onSubmit={onSubmit} disabled={busy}>
    <p className="muted">The manager loses access to the old station and must sign in again.</p>
    <DirectorySelect path="/stations" name="stationId" label="Station" value={stationId}
      onChange={(e) => setStationId(e.target.value)} display={stationTitle} onSessionExpired={onSessionExpired} required />
    <div className="row wrap gap-s">
      <button className="btn" disabled={!stationId || stationId === user.stationId}>Save station</button>
      <button type="button" className="btn ghost" onClick={onCancel}>Back</button>
    </div>
  </Form>;
}
