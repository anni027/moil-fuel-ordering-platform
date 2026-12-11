import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { audit, requiresMfa, setActor, type Actor, type Role } from './access.js';
import { comparePassword, createMfaSecret, decryptMfa, encryptMfa, hashPassword, mfaStep, mfaUri,
  newToken, normalizeIdentifier, passwordAllowed, privateHash, tokenHash, withPasswordBudget } from './credentials.js';
import { transaction } from './db.js';
import { authRequired, context, missing, objectSchema, Problem, text, uuid } from './http.js';

export const cookie = 'moil_platform_sid';
const cookiePath = '/api/v1';
const credentialError = () => new Problem(401, 'INVALID_CREDENTIALS', 'The identifier or password is incorrect.');
const invalidInvitation = () => new Problem(410, 'INVITATION_UNAVAILABLE', 'This invitation is invalid, expired, or already accepted.');
const invalidMfa = () => new Problem(401, 'MFA_INVALID', 'Enter an unused code from your authenticator.');
const invalidReset = () => new Problem(410, 'RESET_UNAVAILABLE', 'This reset code is invalid, expired, or already used.');
const limitError = (retryAfter: number) => new Problem(429, 'RATE_LIMITED', 'Too many attempts. Try again shortly.', retryAfter);

type User = {
  id: string; identifier: string; name: string; role: Role; org_id: string | null;
  status: string; password_hash: string | null; mfa_secret: string | null; mfa_last_step: string | null;
};
type Invitation = User & { pending_mfa_secret: string | null };
type Session = User & { authenticated: boolean; auth_started_at: Date };
type Site = { db: Pool; authKey: Buffer };

function userActor(user: User): Actor {
  return { id: user.id, name: user.name, role: user.role, orgId: user.org_id };
}

export async function throttle(site: Site, scope: string, key: string, limit: number, seconds: number) {
  const bucket = privateHash(site.authKey, `${scope}:${key}`);
  const { rows } = await site.db.query(`
    INSERT INTO moil.rate_buckets (bucket,hits,expires_at)
    VALUES ($1,1,statement_timestamp() + $2 * interval '1 second')
    ON CONFLICT (bucket) DO UPDATE
      SET hits = CASE WHEN moil.rate_buckets.expires_at <= statement_timestamp()
        THEN 1 ELSE moil.rate_buckets.hits + 1 END,
      expires_at = CASE WHEN moil.rate_buckets.expires_at <= statement_timestamp()
        THEN EXCLUDED.expires_at ELSE moil.rate_buckets.expires_at END
    WHERE moil.rate_buckets.expires_at <= statement_timestamp() OR moil.rate_buckets.hits < $3
    RETURNING hits
  `, [bucket, seconds, limit]);
  if (!rows.length) throw limitError(seconds);
}

async function currentInvitation(db: PoolClient, token: string) {
  const hash = tokenHash(token);
  if (!hash) throw invalidInvitation();
  // Account management, prepare and activation all acquire the user lock first.
  const { rows: [user] } = await db.query<User>(`SELECT u.* FROM moil.users u
    JOIN moil.invitations i ON i.user_id = u.id WHERE i.token_hash = $1 FOR UPDATE OF u`, [hash]);
  if (!user || user.status !== 'invited') throw invalidInvitation();
  const { rows: [invite] } = await db.query<Pick<Invitation, 'pending_mfa_secret'>>(`
    SELECT pending_mfa_secret FROM moil.invitations WHERE token_hash = $1
    AND accepted_at IS NULL AND expires_at > statement_timestamp()`, [hash]);
  if (!invite) throw invalidInvitation();
  return { ...user, ...invite };
}

async function sessionUser(db: PoolClient, hash: string, authenticated: boolean, lockUser = false) {
  const { rows: [session] } = await db.query<Session>(`SELECT u.*, s.authenticated, s.created_at AS auth_started_at FROM moil.sessions s
    JOIN moil.users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.authenticated = $2 AND u.status = 'active'
      AND s.expires_at > statement_timestamp()
      AND (NOT s.authenticated OR s.last_seen_at > statement_timestamp() -
        CASE WHEN u.role IN ('super_admin','admin') THEN interval '30 minutes' ELSE interval '60 minutes' END)
    ${lockUser ? 'FOR UPDATE OF u, s' : ''}`, [hash, authenticated]);
  if (!session) throw authRequired();
  return session;
}

export async function asUser<T>(site: Site, req: FastifyRequest, run: (db: PoolClient, actor: Actor) => Promise<T>,
    freshMinutes?: number, options?: { lockAccount?: boolean }) {
  const hash = tokenHash(req.cookies[cookie] ?? '');
  if (!hash) throw authRequired();
  return await transaction(site.db, async (db) => {
    let session = await sessionUser(db, hash, true);
    if (options?.lockAccount || session.role === 'station_manager') {
      // Session issuance locks the user before touching sessions. Recheck the
      // caller after waiting, before updating any session row.
      await db.query('SELECT id FROM moil.users WHERE id = $1 FOR UPDATE', [session.id]);
      session = await sessionUser(db, hash, true);
    }
    const actor = userActor(session);
    if (freshMinutes !== undefined && Date.now() - session.auth_started_at.getTime() > freshMinutes * 60_000) {
      throw new Problem(403, 'FRESH_LOGIN_REQUIRED', 'Sign in again to perform this sensitive action.');
    }
    await db.query(`UPDATE moil.sessions SET last_seen_at = now() WHERE token_hash = $1
      AND last_seen_at < now() - interval '1 minute'`, [hash]);
    await setActor(db, actor);
    return await run(db, actor);
  });
}

async function newSession(db: PoolClient, userId: string, authenticated: boolean) {
  const token = newToken();
  const maxAge = authenticated ? 12 * 60 * 60 : 5 * 60;
  await db.query(`INSERT INTO moil.sessions (token_hash,user_id,authenticated,expires_at)
    VALUES ($1,$2,$3,now() + $4 * interval '1 second')`, [tokenHash(token), userId, authenticated, maxAge]);
  return { token, maxAge };
}

export function registerAuth(api: FastifyInstance, site: Site, secure: boolean) {
  const cookieOptions = { path: cookiePath, sameSite: 'strict' as const, httpOnly: true, secure };
  function sessionCookie(reply: FastifyReply, session: { token: string; maxAge: number }) {
    reply.setCookie(cookie, session.token, { ...cookieOptions, maxAge: session.maxAge });
  }

  api.post<{ Body: { token: string; password: string; code?: string } }>('/auth/password-reset/complete', {
    schema: { body: objectSchema({ token: text(43, 43), password: text(256, 12), code: text(6, 6) }, ['token', 'password']) },
  }, async (req, reply) => {
    const { token, password, code } = req.body;
    await throttle(site, 'reset-ip', req.ip, 20, 60);
    await throttle(site, 'reset-token', token, 8, 300);
    const hash = tokenHash(token);
    if (!hash) throw invalidReset();
    if (!passwordAllowed(password)) throw new Problem(422, 'PASSWORD_POLICY', 'Choose a less common password of 12–128 characters.');
    await transaction(site.db, async (db) => {
      const { rows: [user] } = await db.query<User>(`SELECT u.* FROM moil.users u
        JOIN moil.password_resets r ON r.user_id = u.id
        WHERE r.token_hash = $1 AND r.expires_at > statement_timestamp() AND u.status = 'active' FOR UPDATE OF u`, [hash]);
      if (!user) throw invalidReset();
      let step: number | null = null;
      if (requiresMfa(user.role) || (process.env.MOIL_DEMO_NO_MFA !== '1' && user.mfa_secret)) {
        if (!user.mfa_secret || !code) throw invalidMfa();
        step = mfaStep(decryptMfa(site.authKey, user.id, user.mfa_secret), code);
        if (step === null || step <= Number(user.mfa_last_step)) throw invalidMfa();
      }
      const passwordHash = await withPasswordBudget(() => hashPassword(password));
      if (!passwordHash) throw limitError(1);
      const used = await db.query(`DELETE FROM moil.password_resets WHERE user_id = $1 AND token_hash = $2
        AND expires_at > statement_timestamp()`, [user.id, hash]);
      if (!used.rowCount) throw invalidReset();
      await db.query(`UPDATE moil.users SET password_hash = $2,
        mfa_last_step = coalesce($3::bigint,mfa_last_step) WHERE id = $1`, [user.id, passwordHash, step]);
      await db.query('DELETE FROM moil.sessions WHERE user_id = $1', [user.id]);
      await audit(db, context(req, userActor(user)), 'auth.password_reset_completed', user.id);
    });
    return reply.code(204).send();
  });

  api.post<{ Body: { token: string } }>('/auth/invitations/prepare', {
    schema: { body: objectSchema({ token: text(43, 43) }) },
  }, async (req) => {
    await throttle(site, 'invite-prepare-ip', req.ip, 30, 60);
    const data = await transaction(site.db, async (db) => {
      const invite = await currentInvitation(db, req.body.token);
      if (!requiresMfa(invite.role)) return { mfaRequired: false };
      let secret: string;
      if (invite.pending_mfa_secret) {
        secret = decryptMfa(site.authKey, invite.id, invite.pending_mfa_secret);
      } else {
        secret = createMfaSecret();
        await db.query('UPDATE moil.invitations SET pending_mfa_secret = $1 WHERE user_id = $2',
          [encryptMfa(site.authKey, invite.id, secret), invite.id]);
      }
      return { mfaRequired: true, otpAuthUri: mfaUri(secret, invite.identifier) };
    });
    return { data };
  });

  api.post<{ Body: { token: string; password: string; code?: string } }>('/auth/invitations/accept', {
    schema: { body: objectSchema({ token: text(43, 43), password: text(256, 12), code: text(6, 6) }, ['token', 'password']) },
  }, async (req, reply) => {
    const { token, password, code } = req.body;
    await throttle(site, 'invite-accept-ip', req.ip, 20, 60);
    await throttle(site, 'invite-accept-token', token, 8, 300);
    if (!passwordAllowed(password)) throw new Problem(422, 'PASSWORD_POLICY', 'Choose a less common password of 12–128 characters.');
    await transaction(site.db, async (db) => {
      const invite = await currentInvitation(db, token);
      let step: number | null = null;
      if (requiresMfa(invite.role)) {
        if (!invite.pending_mfa_secret || !code) throw invalidMfa();
        step = mfaStep(decryptMfa(site.authKey, invite.id, invite.pending_mfa_secret), code);
        if (step === null) throw invalidMfa();
      }
      const passwordHash = await withPasswordBudget(() => hashPassword(password));
      if (!passwordHash) throw limitError(1);
      const result = await db.query(`UPDATE moil.invitations SET accepted_at = now(), pending_mfa_secret = NULL
        WHERE user_id = $1 AND expires_at > statement_timestamp()`, [invite.id]);
      if (result.rowCount !== 1) throw invalidInvitation();
      const needsSqlMfa = ['super_admin', 'admin', 'station_manager', 'org_admin'].includes(invite.role);
      const mfaSecret = step !== null ? invite.pending_mfa_secret : needsSqlMfa ? encryptMfa(site.authKey, invite.id, createMfaSecret()) : null;
      const mfaLastStep = step !== null ? step : (needsSqlMfa ? 0 : null);
      await db.query(`UPDATE moil.users SET status = 'active', password_hash = $2, mfa_secret = $3,
        mfa_last_step = $4, verified_at = now() WHERE id = $1`,
        [invite.id, passwordHash, mfaSecret, mfaLastStep]);
      await audit(db, context(req, userActor(invite)), 'user.activated', invite.id, { mfaEnrolled: step !== null });
    });
    return reply.code(204).send();
  });

  api.post<{ Body: { identifier: string; password: string } }>('/auth/login', {
    schema: { body: objectSchema({ identifier: text(254), password: text(256) }) },
  }, async (req, reply) => {
    const { identifier, password } = req.body;
    await throttle(site, 'login-ip', req.ip, 30, 60);
    const normalized = normalizeIdentifier(identifier);
    await throttle(site, 'login-identifier', normalized ?? identifier.trim().toLowerCase(), 8, 300);
    const { rows: [user] } = await site.db.query<User>(`SELECT * FROM moil.users
      WHERE identifier = $1 AND status = 'active'`, [normalized]);
    const valid = await withPasswordBudget(() => comparePassword(password, user?.password_hash ?? null));
    if (valid === null) throw limitError(1);
    if (!valid) {
      await transaction(site.db, (db) => audit(db, context(req), 'auth.login_failed'));
      throw credentialError();
    }
    const done = !requiresMfa(user.role) || !user.mfa_secret;
    const session = await transaction(site.db, async (db) => {
      // Re-check account state after the KDF, before issuing a session.
      const check = await db.query(`SELECT id FROM moil.users WHERE id = $1 AND status = 'active'
        AND password_hash = $2 AND mfa_secret IS NOT DISTINCT FROM $3 FOR UPDATE`, [user.id, user.password_hash, user.mfa_secret]);
      if (!check.rowCount) throw credentialError();
      const oldHash = tokenHash(req.cookies[cookie] ?? '');
      if (oldHash) await db.query('DELETE FROM moil.sessions WHERE token_hash = $1', [oldHash]);
      const created = await newSession(db, user.id, done);
      await audit(db, context(req, userActor(user)), done ? 'auth.login' : 'auth.password_verified', user.id);
      return created;
    });
    sessionCookie(reply, session);
    return { data: { step: done ? 'done' : 'mfa_verify' } };
  });

  api.post<{ Body: { code: string } }>('/auth/mfa/verify', {
    schema: { body: objectSchema({ code: text(6, 6) }) },
  }, async (req, reply) => {
    const hash = tokenHash(req.cookies[cookie] ?? '');
    if (!hash) throw authRequired();
    await throttle(site, 'mfa-ip', req.ip, 30, 60);
    const preAuth = await sessionUserForThrottle(site.db, hash);
    await throttle(site, 'mfa-account', preAuth, 8, 300);
    const session = await transaction(site.db, async (db) => {
      await db.query('SELECT id FROM moil.users WHERE id = $1 FOR UPDATE', [preAuth]);
      const user = await sessionUser(db, hash, false, true);
      if (!user.mfa_secret) throw invalidMfa();
      const step = mfaStep(decryptMfa(site.authKey, user.id, user.mfa_secret), req.body.code);
      if (step === null || step <= Number(user.mfa_last_step)) throw invalidMfa();
      await db.query('UPDATE moil.users SET mfa_last_step = $2 WHERE id = $1', [user.id, step]);
      await db.query('DELETE FROM moil.sessions WHERE token_hash = $1', [hash]);
      const created = await newSession(db, user.id, true);
      await audit(db, context(req, userActor(user)), 'auth.login', user.id);
      return created;
    });
    sessionCookie(reply, session);
    return { data: { step: 'done' } };
  });

  api.get('/auth/me', async (req) => asUser(site, req, async (_db, actor) => ({ data: actor })));

  api.get('/auth/sessions', async (req) => asUser(site, req, async (db, actor) => {
    const { rows } = await db.query(`SELECT id, created_at AS "createdAt", last_seen_at AS "lastSeenAt",
        expires_at AS "expiresAt", token_hash = $2 AS current
      FROM moil.sessions WHERE user_id = $1 AND authenticated AND expires_at > statement_timestamp()
        AND last_seen_at > statement_timestamp() - CASE WHEN $3 IN ('super_admin','admin')
          THEN interval '30 minutes' ELSE interval '60 minutes' END
      ORDER BY (token_hash = $2) DESC, last_seen_at DESC, id LIMIT 100`,
    [actor.id, tokenHash(req.cookies[cookie] ?? ''), actor.role]);
    return { data: rows };
  }));

  api.delete<{ Params: { id: string } }>('/auth/sessions/:id', {
    schema: { params: objectSchema({ id: uuid }) },
  }, async (req, reply) => {
    const current = await asUser(site, req, async (db, actor) => {
      const { rows: [session] } = await db.query<{ current: boolean }>(`DELETE FROM moil.sessions
        WHERE id = $1 AND user_id = $2 AND authenticated
        RETURNING token_hash = $3 AS current`, [req.params.id, actor.id, tokenHash(req.cookies[cookie] ?? '')]);
      if (!session) throw missing();
      await audit(db, context(req, actor), 'auth.session_revoked', req.params.id);
      return session.current;
    }, undefined, { lockAccount: true });
    if (current) reply.clearCookie(cookie, cookieOptions);
    return reply.code(204).send();
  });

  api.post('/auth/logout-all', async (req, reply) => {
    await asUser(site, req, async (db, actor) => {
      const { rowCount } = await db.query('DELETE FROM moil.sessions WHERE user_id = $1', [actor.id]);
      await audit(db, context(req, actor), 'auth.sessions_revoked', actor.id, { sessions: rowCount });
    }, undefined, { lockAccount: true });
    return reply.clearCookie(cookie, cookieOptions).code(204).send();
  });

  api.post('/auth/logout', async (req, reply) => {
    const hash = tokenHash(req.cookies[cookie] ?? '');
    if (hash) {
      await transaction(site.db, async (db) => {
        const { rows: [session] } = await db.query<{ user_id: string }>(`
          DELETE FROM moil.sessions WHERE token_hash = $1 RETURNING user_id`, [hash]);
        if (session) await audit(db, context(req), 'auth.logout', session.user_id);
      });
    }
    return reply.clearCookie(cookie, cookieOptions).code(204).send();
  });
}

async function sessionUserForThrottle(db: Pool, hash: string) {
  const { rows: [row] } = await db.query<{ user_id: string }>(`SELECT user_id FROM moil.sessions
    WHERE token_hash = $1 AND NOT authenticated AND expires_at > statement_timestamp()`, [hash]);
  if (!row) throw authRequired();
  return row.user_id;
}
