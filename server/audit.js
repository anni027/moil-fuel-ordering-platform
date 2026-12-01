import { sha256 } from './crypto.js';
import { nowIso, clientIp } from './lib.js';

// Every row carries the hash of the row before it. Editing or removing any historical row breaks
// the chain from that point on, and verifyChain() reports where.
export function audit(db, actor, action, entity = '', entityId = '', detail = {}) {
  const ts = nowIso();
  const prev = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get()?.hash || 'GENESIS';
  const d = JSON.stringify(detail ?? {});
  const a = actor || {};
  const hash = sha256([prev, ts, a.userId || '', action, entity, entityId, d, a.ip || ''].join('|'));
  db.prepare(
    `INSERT INTO audit_log(ts,user_id,user_email,role,action,entity,entity_id,detail,ip,user_agent,prev_hash,hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(ts, a.userId || null, a.email || null, a.role || null, action, entity, String(entityId || ''), d, a.ip || null,
    (a.ua || '').slice(0, 200), prev, hash);
}

export function actorOf(req) {
  const u = req.user;
  return { userId: u?.id, email: u?.email, role: u ? (u.sub_role ? `${u.role}:${u.sub_role}` : u.role) : 'anonymous', ip: clientIp(req), ua: req.get('user-agent') || '' };
}

export function verifyChain(db) {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all();
  let prev = 'GENESIS';
  for (const r of rows) {
    const expect = sha256([prev, r.ts, r.user_id || '', r.action, r.entity || '', r.entity_id || '', r.detail, r.ip || ''].join('|'));
    if (r.prev_hash !== prev || r.hash !== expect) return { ok: false, brokenAtId: r.id, checked: rows.length };
    prev = r.hash;
  }
  return { ok: true, checked: rows.length };
}
