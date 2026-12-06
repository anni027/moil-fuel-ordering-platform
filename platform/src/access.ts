import type { PoolClient } from 'pg';

export const roles = ['super_admin', 'admin', 'station_manager', 'org_admin',
  'org_booker', 'org_finance', 'org_fleet', 'org_viewer'] as const;
export type Role = (typeof roles)[number];
export type Actor = { id: string; name: string; role: Role; orgId: string | null };
export const isOperator = (role: Role) => role === 'super_admin' || role === 'admin';
export const requiresMfa = (role: Role) => process.env.MOIL_DEMO_NO_MFA !== '1'
  && (isOperator(role) || role === 'station_manager' || role === 'org_admin');
export const orgRole = (role: Role) => role.startsWith('org_');

// Platform hierarchy and org-local invitations are deliberately independent.
export function mayInvite(actor: Actor, role: Role, orgId: string | null) {
  if (role === 'super_admin' || orgRole(role) !== (orgId !== null)) return false;
  if (actor.role === 'super_admin') return true;
  if (actor.role === 'admin') return role === 'station_manager' || role === 'org_admin';
  return actor.role === 'org_admin' && orgRole(role) && actor.orgId === orgId;
}

export async function setActor(db: PoolClient, actor: Actor) {
  await db.query(`SELECT set_config('moil.actor_role', $1, true),
    set_config('moil.actor_org', $2, true), set_config('moil.actor_id', $3, true)`,
    [actor.role, actor.orgId ?? '', actor.id]);
}

export type AuditContext = { actor?: Actor; requestId?: string; ip?: string | null; userAgent?: string | null };

export async function audit(db: PoolClient, ctx: AuditContext, action: string, entityId: string | null = null,
    detail: Record<string, unknown> = {}) {
  await db.query('SELECT moil.append_audit($1::jsonb)', [JSON.stringify({
    action, entityId, actorId: ctx.actor?.id ?? null, actorRole: ctx.actor?.role ?? null,
    orgId: ctx.actor?.orgId ?? null, requestId: ctx.requestId ?? null,
    ip: ctx.ip ?? null, userAgent: ctx.userAgent ?? null, detail,
  })]);
}
