import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, isOperator, mayInvite, roles, type Actor, type Role } from './access.js';
import { issueInvitation, issuePasswordReset, renewInvitation } from './accounts.js';
import { asUser, throttle } from './auth.js';
import { context, denied, missing, objectSchema, Problem, text, uuid } from './http.js';
import { parseEmailTransport, parseTransportConfig, sendEmail, sendSms } from './notifications.js';

type Site = { db: Pool; authKey: Buffer };
type Page = { after?: string };
type Id = { id: string };
type Organisation = { legalName: string; tpin: string; sector: string; province: string; email: string; phone: string; whatsappOptIn?: boolean };
type Station = { code: string; name: string; province: string };
type UserInvite = { identifier: string; name: string; role: Role; orgId?: string; stationIds?: string[]; notifyEmail?: string };

const pageSchema = objectSchema({ after: uuid }, []);
const idSchema = objectSchema({ id: uuid });
const organisationColumns = 'id, legal_name AS "legalName", tpin, sector, province, email, phone, whatsapp_opt_in_at AS "whatsappOptInAt"';
const stationColumns = 'id, code, name, province';
const userColumns = `id, name, identifier, role, status, org_id AS "orgId", contact_email AS "contactEmail",
  (SELECT a.station_id FROM moil.station_assignments a WHERE a.user_id = users.id) AS "stationId"`;
function noBlank(s: string) {
  const value = s.trim();
  if (!value) throw new Problem(422, 'VALIDATION_FAILED', 'Fields cannot be blank.');
  return value;
}
// Organisation contact details are mandatory and stored normalised: lowercase
// email, phone in international format without spaces or hyphens.
function contactEmail(value: string) {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Problem(422, 'VALIDATION_FAILED', 'Enter a valid notification email address.');
  }
  return email;
}
function orgEmail(value: string) {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Problem(422, 'VALIDATION_FAILED', 'Enter a valid organisation email address.');
  }
  return email;
}
function orgPhone(value: string) {
  const phone = value.replace(/[\s-]/g, '');
  if (!/^\+[1-9][0-9]{6,14}$/.test(phone)) {
    throw new Problem(422, 'VALIDATION_FAILED', 'Enter the phone number in international format, for example +260971234567.');
  }
  return phone;
}
const page = <T extends { id: string }>(rows: T[]) => ({
  data: rows.slice(0, 100),
  page: { nextCursor: rows.length > 100 ? rows[99].id : null },
});

function requireOperator(actor: Actor) {
  if (!isOperator(actor.role)) throw denied();
}

// Invitations and resets are emailed when an email transport is configured. The
// token stays in the response as a fallback so an admin can always deliver it.
async function deliverCredential(kind: 'invitation' | 'reset', identifier: string, token: string,
    contact?: string | null) {
  const origin = (process.env.MOIL_ORIGIN ?? `http://127.0.0.1:${process.env.MOIL_PORT ?? 8081}`).replace(/\/+$/, '');
  const subject = kind === 'invitation' ? 'Your MOIL portal invitation' : 'Your MOIL password reset';
  const text = kind === 'invitation'
    ? `You have been invited to the MOIL portal.\n\nOpen ${origin} and choose "Accept an invitation", then paste this one-time token:\n\n${token}\n\nIt can be used once and expires soon.`
    : `A password reset was requested for your MOIL account.\n\nOpen ${origin} and choose "Reset password", then paste this one-time token:\n\n${token}\n\nIf you did not request it, ignore this email.`;
  // Email identifiers get the credential by email; phone sign-ins fall back to
  // their contact email, then to SMS (which needs a paid Twilio account to
  // carry custom text such as the token).
  const emailTo = identifier.includes('@') ? identifier : contact?.trim().toLowerCase();
  if (emailTo) {
    let transport;
    try {
      transport = parseEmailTransport(process.env);
    } catch {
      return { emailed: false };
    }
    if (transport.kind === 'disabled' || transport.kind === 'dry-run') return { emailed: false };
    try {
      await sendEmail({ email: transport, whatsapp: { kind: 'disabled' }, sms: { kind: 'disabled' } },
        { to: emailTo, subject, text });
      return { emailed: true, emailedTo: emailTo };
    } catch (error) {
      console.error(JSON.stringify({ event: 'credential_email_failed', kind,
        message: error instanceof Error ? error.message : String(error) }));
      return { emailed: false };
    }
  }
  if (!identifier.startsWith('+')) return { emailed: false };
  try {
    const config = parseTransportConfig(process.env);
    if (config.sms.kind === 'disabled' || config.sms.kind === 'dry-run') return { emailed: false, texted: false };
    // Trial Twilio accounts only accept predefined template names as the body;
    // those templates cannot carry the token, so say so to the caller.
    const template = config.sms.kind === 'twilio' ? config.sms.inviteTemplate : undefined;
    await sendSms(config, { to: identifier, text: template ?? `${subject}\n\n${text}` });
    return { emailed: false, texted: true, tokenSent: !template };
  } catch (error) {
    console.error(JSON.stringify({ event: 'credential_sms_failed', kind, to: identifier,
      message: error instanceof Error ? error.message : String(error) }));
    return { emailed: false, texted: false };
  }
}

async function checkOrg(db: PoolClient, id: string) {
  const { rowCount } = await db.query('SELECT id FROM moil.organisations WHERE id = $1', [id]);
  if (!rowCount) throw missing();
}

export function registerDirectory(api: FastifyInstance, site: Site) {
  api.get<{ Querystring: Page }>('/organisations', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && !actor.orgId) throw denied();
      const result = await db.query(`SELECT ${organisationColumns} FROM moil.organisations
        WHERE ($1::uuid IS NULL OR id > $1) AND ($2::uuid IS NULL OR id = $2) ORDER BY id LIMIT 101`,
        [req.query.after ?? null, actor.orgId]);
      return page(result.rows);
    }));

  api.post<{ Body: Organisation }>('/organisations', {
    schema: { body: objectSchema({
      legalName: text(160), tpin: { type: 'string', pattern: '^[0-9]{10}$' }, sector: text(80), province: text(80),
      email: text(254), phone: text(32), whatsappOptIn: { type: 'boolean' },
    }, ['legalName', 'tpin', 'sector', 'province', 'email', 'phone']) },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { legalName, tpin, sector, province, email, phone, whatsappOptIn = false } = req.body;
      const { rows: [org] } = await db.query(`INSERT INTO moil.organisations (id,legal_name,tpin,sector,province,email,phone,whatsapp_opt_in_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8 THEN statement_timestamp() END) RETURNING ${organisationColumns}`,
      [randomUUID(), noBlank(legalName), tpin, noBlank(sector), noBlank(province), orgEmail(email), orgPhone(phone), whatsappOptIn]);
      await audit(db, context(req, actor), 'organisation.created', org.id, { whatsappOptIn });
      return org;
    });
    return reply.code(201).send({ data });
  });

  api.patch<{ Params: Id; Body: { email?: string; phone?: string } }>('/organisations/:id', {
    schema: { params: idSchema, body: objectSchema({ email: text(254), phone: text(32) }, []) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    const { email, phone } = req.body;
    if (email === undefined && phone === undefined) {
      throw new Problem(422, 'VALIDATION_FAILED', 'Provide an email and/or phone number to update.');
    }
    const setEmail = email === undefined ? null : orgEmail(email);
    const setPhone = phone === undefined ? null : orgPhone(phone);
    const { rows: [org] } = await db.query(`UPDATE moil.organisations SET
        email = COALESCE($2, email), phone = COALESCE($3, phone)
      WHERE id = $1 RETURNING ${organisationColumns}`, [req.params.id, setEmail, setPhone]);
    if (!org) throw missing();
    await audit(db, context(req, actor), 'organisation.updated', org.id,
      { ...(setEmail ? { email: setEmail } : {}), ...(setPhone ? { phone: setPhone } : {}) });
    return { data: org };
  }, 10));

  api.get<{ Params: Id }>('/organisations/:id', { schema: { params: idSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.orgId !== req.params.id) throw missing();
      const { rows: [org] } = await db.query(`SELECT ${organisationColumns} FROM moil.organisations WHERE id = $1`, [req.params.id]);
      if (!org) throw missing();
      return { data: org };
    }));

  api.get<{ Params: Id; Querystring: Page }>('/organisations/:id/users', {
    schema: { params: idSchema, querystring: pageSchema },
  }, async (req) => asUser(site, req, async (db, actor) => {
    if (!isOperator(actor.role) && actor.orgId !== req.params.id) throw missing();
    if (!isOperator(actor.role) && actor.role !== 'org_admin') throw denied();
    await checkOrg(db, req.params.id);
    const { rows } = await db.query(`SELECT ${userColumns} FROM moil.users
      WHERE org_id = $1 AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT 101`,
      [req.params.id, req.query.after ?? null]);
    return page(rows);
  }));

  api.get<{ Querystring: Page }>('/users', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { rows } = await db.query(`SELECT ${userColumns} FROM moil.users
        WHERE ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT 101`, [req.query.after ?? null]);
      return page(rows);
    }));

  api.post<{ Body: UserInvite }>('/users', {
    schema: { body: objectSchema({
      identifier: text(254), name: text(120), role: { type: 'string', enum: roles }, orgId: uuid,
      stationIds: { type: 'array', items: uuid, minItems: 1, maxItems: 1 },
      notifyEmail: text(254),
    }, ['identifier', 'name', 'role']) },
  }, async (req, reply) => {
    await throttle(site, 'user-invite-ip', req.ip, 25, 60);
    const data = await asUser(site, req, async (db, actor) => {
      const { identifier, name, role, orgId = null, stationIds, notifyEmail } = req.body;
      const contact = notifyEmail?.trim() ? contactEmail(notifyEmail) : null;
      if (!mayInvite(actor, role, orgId)) {
        if (actor.role === 'org_admin' && orgId && orgId !== actor.orgId) throw missing();
        throw denied();
      }
      if ((role === 'station_manager') !== Boolean(stationIds?.length)) {
        throw new Problem(422, 'VALIDATION_FAILED', 'Assign exactly one station to a Station Manager only.');
      }
      if (orgId) {
        await checkOrg(db, orgId);
        if (role === 'org_admin') {
          await db.query('SELECT pg_advisory_xact_lock(3445723, hashtext($1))', [orgId]);
          if (actor.role === 'admin') {
            const installed = await db.query(`SELECT 1 FROM moil.users WHERE org_id = $1 AND role = 'org_admin' LIMIT 1`, [orgId]);
            if (installed.rowCount) {
              throw new Problem(409, 'ORG_ADMIN_EXISTS', 'This organisation already has an administrator or a pending invitation.');
            }
          }
        }
      }
      if (stationIds?.length) {
        const stations = await db.query('SELECT id FROM moil.stations WHERE id = ANY($1::uuid[])', [stationIds]);
        if (stations.rowCount !== stationIds.length) throw missing();
      }
      const invite = await issueInvitation(db, context(req, actor),
        { identifier, name, role, orgId, stationIds, contactEmail: contact });
      return { ...invite, ...await deliverCredential('invitation', invite.identifier, invite.activationToken, contact) };
    });
    return reply.code(201).send({ data });
  });

  api.post<{ Params: Id }>('/users/:id/invitations', { schema: { params: idSchema } },
    async (req) => {
      await throttle(site, 'user-invite-ip', req.ip, 25, 60);
      return await asUser(site, req, async (db, actor) => {
        if (!isOperator(actor.role) && actor.role !== 'org_admin') throw denied();
        const { rows: [user] } = await db.query<{ role: Role; org_id: string | null; status: string; identifier: string; contact_email: string | null }>(`
          SELECT role, org_id, status, identifier, contact_email FROM moil.users WHERE id = $1 AND ($2::uuid IS NULL OR org_id = $2) FOR UPDATE`,
          [req.params.id, actor.orgId]);
        if (!user || !mayInvite(actor, user.role, user.org_id)) throw missing();
        if (user.status !== 'invited') throw new Problem(409, 'INVITE_ALREADY_ACCEPTED', 'The user has already been activated.');
        const credential = await renewInvitation(db, context(req, actor), req.params.id);
        return { data: { ...credential, ...await deliverCredential('invitation', user.identifier, credential.activationToken, user.contact_email) } };
      });
    });

  api.post<{ Params: Id }>('/users/:id/password-reset', { schema: { params: idSchema } }, async (req) => {
    await throttle(site, 'password-reset-issue-ip', req.ip, 20, 60);
    return asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.role !== 'org_admin') throw denied();
      const { rows: [user] } = await db.query<{ role: Role; org_id: string | null; status: string; identifier: string; contact_email: string | null }>(`
        SELECT role,org_id,status,identifier,contact_email FROM moil.users WHERE id = $1 AND ($2::uuid IS NULL OR org_id = $2) FOR UPDATE`,
      [req.params.id, actor.orgId]);
      if (!user || actor.id === req.params.id || !mayInvite(actor, user.role, user.org_id)
          || (actor.role === 'org_admin' && user.role === 'org_admin')) throw missing();
      if (user.status !== 'active') throw new Problem(409, 'ACCOUNT_NOT_ACTIVE', 'Only active accounts can reset their password.');
      const credential = await issuePasswordReset(db, context(req, actor), req.params.id);
      return { data: { ...credential, ...await deliverCredential('reset', user.identifier, credential.resetToken, user.contact_email) } };
    }, 10);
  });

  api.patch<{ Params: Id; Body: { status: 'active' | 'suspended' } }>('/users/:id/status', {
    schema: { params: idSchema, body: objectSchema({ status: { type: 'string', enum: ['active', 'suspended'] } }, ['status']) },
  }, async (req) => {
    await throttle(site, 'user-status-ip', req.ip, 20, 60);
    return asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.role !== 'org_admin') throw denied();
      const { rows: [user] } = await db.query<{ role: Role; org_id: string | null; status: string; identifier: string; password_hash: string | null }>(`
        SELECT role,org_id,status,identifier,password_hash FROM moil.users WHERE id = $1 AND ($2::uuid IS NULL OR org_id = $2) FOR UPDATE`,
      [req.params.id, actor.orgId]);
      // Removal is suspension: history and audit attribution stay, sign-in and
      // existing sessions stop. Super admins and oneself are never removable.
      if (!user || actor.id === req.params.id || user.role === 'super_admin'
          || !mayInvite(actor, user.role, user.org_id)
          || (actor.role === 'org_admin' && user.role === 'org_admin')) throw missing();
      const { status } = req.body;
      if (status === 'active' && user.status === 'invited') {
        throw new Problem(409, 'INVITATION_PENDING', 'This user has not activated their invitation yet.');
      }
      // A user suspended before ever activating has no password: reactivating
      // them to 'active' would strand them, so restore 'invited' instead.
      const target = status === 'active' && !user.password_hash ? 'invited' : status;
      if (user.status === target) return { data: { id: req.params.id, identifier: user.identifier, role: user.role, status } };
      const { rows: [updated] } = await db.query<{ identifier: string; role: Role; status: string }>(`
        UPDATE moil.users SET status = $2 WHERE id = $1 RETURNING identifier, role, status`,
      [req.params.id, target]);
      if (status === 'suspended') await db.query('DELETE FROM moil.sessions WHERE user_id = $1', [req.params.id]);
      await audit(db, context(req, actor), status === 'suspended' ? 'user.suspended' : 'user.reactivated',
        req.params.id, { role: user.role });
      return { data: { id: req.params.id, ...updated } };
    }, 10);
  });

  // Move an existing Organisation Admin to another organisation (used when
  // onboarding a new company under an admin who already exists).
  api.patch<{ Params: Id; Body: { orgId: string } }>('/users/:id/organisation', {
    schema: { params: idSchema, body: objectSchema({ orgId: uuid }, ['orgId']) },
  }, async (req) => {
    await throttle(site, 'user-status-ip', req.ip, 20, 60);
    return asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { orgId } = req.body;
      await checkOrg(db, orgId);
      const { rows: [user] } = await db.query<{ role: Role; org_id: string | null; status: string; identifier: string }>(`
        SELECT role,org_id,status,identifier FROM moil.users WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (!user || user.role !== 'org_admin') throw missing();
      const current = { id: req.params.id, identifier: user.identifier, role: user.role, status: user.status };
      if (user.org_id === orgId) return { data: { ...current, orgId } };
      if (actor.role === 'admin') {
        const installed = await db.query(
          `SELECT 1 FROM moil.users WHERE org_id = $1 AND role = 'org_admin' AND id <> $2 LIMIT 1`, [orgId, req.params.id]);
        if (installed.rowCount) throw new Problem(409, 'ORG_ADMIN_EXISTS', 'This organisation already has an administrator.');
      }
      await db.query('UPDATE moil.users SET org_id = $2 WHERE id = $1', [req.params.id, orgId]);
      await db.query('DELETE FROM moil.sessions WHERE user_id = $1', [req.params.id]);
      await audit(db, context(req, actor), 'user.organisation_changed', req.params.id,
        { fromOrgId: user.org_id, toOrgId: orgId, role: user.role });
      return { data: { ...current, orgId } };
    }, 10);
  });

  api.patch<{ Params: Id; Body: { stationId: string } }>('/users/:id/station', {
    schema: { params: idSchema, body: objectSchema({ stationId: uuid }) },
  }, async (req) => asUser(site, req, async (db, actor) => {
    requireOperator(actor);
    const id = req.params.id;
    const { stationId } = req.body;
    const manager = await db.query(`SELECT id FROM moil.users WHERE id = $1 AND role = 'station_manager' FOR UPDATE`, [id]);
    if (!manager.rowCount || !(await db.query('SELECT id FROM moil.stations WHERE id = $1', [stationId])).rowCount) throw missing();
    const { rows: [previous] } = await db.query<{ station_id: string }>(
      'SELECT station_id FROM moil.station_assignments WHERE user_id = $1', [id]);
    if (previous?.station_id !== stationId) {
      await db.query('DELETE FROM moil.station_assignments WHERE user_id = $1', [id]);
      await db.query('INSERT INTO moil.station_assignments (user_id,station_id) VALUES ($1,$2)', [id, stationId]);
      await db.query('DELETE FROM moil.sessions WHERE user_id = $1', [id]);
      await audit(db, context(req, actor), 'user.station_reassigned', id, { stationId, previousStationId: previous?.station_id ?? null });
    }
    return { data: { id, stationId } };
  }, 10));

  api.get<{ Querystring: Page }>('/stations', { schema: { querystring: pageSchema } },
    async (req) => asUser(site, req, async (db, actor) => {
      if (!isOperator(actor.role) && actor.role !== 'station_manager') throw denied();
      const { rows } = await db.query(`SELECT ${stationColumns} FROM moil.stations s
        WHERE ($1::uuid IS NULL OR id > $1)
        AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM moil.station_assignments a
          WHERE a.user_id = $2 AND a.station_id = s.id))
        ORDER BY id LIMIT 101`, [req.query.after ?? null, isOperator(actor.role) ? null : actor.id]);
      return page(rows);
    }));

  api.post<{ Body: Station }>('/stations', {
    schema: { body: objectSchema({
      code: { type: 'string', pattern: '^[A-Z0-9-]{2,12}$' }, name: text(160), province: text(80),
    }) },
  }, async (req, reply) => {
    const data = await asUser(site, req, async (db, actor) => {
      requireOperator(actor);
      const { code, name, province } = req.body;
      const { rows: [station] } = await db.query(`INSERT INTO moil.stations (id,code,name,province)
        VALUES ($1,$2,$3,$4) RETURNING ${stationColumns}`, [randomUUID(), code, noBlank(name), noBlank(province)]);
      await audit(db, context(req, actor), 'station.created', station.id);
      return station;
    });
    return reply.code(201).send({ data });
  });
}
