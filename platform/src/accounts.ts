import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { audit, type AuditContext, type Role } from './access.js';
import { newToken, normalizeIdentifier, tokenHash } from './credentials.js';
import { Problem } from './http.js';

export type Invite = { identifier: string; name: string; role: Role; orgId: string | null; stationIds?: string[]; contactEmail?: string | null };

export async function issueInvitation(db: PoolClient, ctx: AuditContext, invite: Invite) {
  const identifier = normalizeIdentifier(invite.identifier);
  const name = invite.name.trim();
  if (!identifier || !name) throw new Problem(422, 'VALIDATION_FAILED', 'Enter a name and a valid email or international phone number.');

  const id = randomUUID();
  await db.query(`INSERT INTO moil.users (id, identifier, name, role, org_id, status, created_by, contact_email)
    VALUES ($1,$2,$3,$4,$5,'invited',$6,$7)`, [id, identifier, name, invite.role, invite.orgId, ctx.actor?.id ?? null, invite.contactEmail ?? null]);
  for (const stationId of invite.stationIds ?? []) {
    await db.query('INSERT INTO moil.station_assignments (user_id,station_id) VALUES ($1,$2)', [id, stationId]);
  }
  const credential = await renewInvitation(db, ctx, id, 'user.invited', { role: invite.role, orgId: invite.orgId });
  return { id, identifier, name, role: invite.role, orgId: invite.orgId, stationIds: invite.stationIds ?? [], ...credential };
}

// A reissue rotates the credential and clears an unfinished MFA enrollment.
export async function renewInvitation(db: PoolClient, ctx: AuditContext, userId: string,
    action = 'user.invitation_reissued', detail: Record<string, unknown> = {}) {
  const token = newToken();
  const { rows: [row] } = await db.query<{ expires_at: Date }>(`
    INSERT INTO moil.invitations (token_hash,user_id,expires_at)
    VALUES ($1,$2,now() + interval '24 hours')
    ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash,
      pending_mfa_secret = NULL, expires_at = EXCLUDED.expires_at
    WHERE moil.invitations.accepted_at IS NULL
    RETURNING expires_at
  `, [tokenHash(token), userId]);
  if (!row) throw new Problem(409, 'INVITE_ALREADY_ACCEPTED', 'The invitation has already been accepted.');
  await audit(db, ctx, action, userId, detail);
  return { activationToken: token, expiresAt: row.expires_at };
}

// Callers verify the target and hold its user-row lock before issuing.
export async function issuePasswordReset(db: PoolClient, ctx: AuditContext, userId: string) {
  const resetToken = newToken();
  const { rows: [row] } = await db.query<{ expires_at: Date }>(`
    INSERT INTO moil.password_resets (user_id,token_hash,expires_at)
    VALUES ($1,$2,statement_timestamp() + interval '30 minutes')
    ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at
    RETURNING expires_at`, [userId, tokenHash(resetToken)]);
  await audit(db, ctx, 'auth.password_reset_issued', userId);
  return { resetToken, expiresAt: row.expires_at };
}
