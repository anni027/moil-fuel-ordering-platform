import assert from 'node:assert/strict';
import { setActor } from '../dist/access.js';
import { cookie } from '../dist/auth.js';
import { newToken, tokenHash } from '../dist/credentials.js';
import { transaction } from '../dist/db.js';

// Run with a freshly billed organisation in the foundation PostgreSQL suite.
export async function paymentCases({ request, owner, db, admin, orgId, collection, adminSession, orgSession,
  financeSession, otherOrgSession, bookerSession, managerSession }) {
  const body = (response) => response.json().data;
  const problem = (response) => response.json().code;
  const idHeaders = (name) => ({ 'idempotency-key': `test-payment-${name}` });
  const before = body(await request('GET', '/credit/me', { cookie: orgSession }));
  assert.equal(before.outstandingCents, collection.grossCents);
  assert.equal(before.outstandingMl, collection.actualMl);
  const submit = (name, fields, expected = 201, session = financeSession) => request('POST', '/payments', {
    cookie: session, headers: idHeaders(name), payload: { reference: `SYN-TEST-${name}`, ...fields }, expected,
  });
  const read = (id, session = financeSession, expected = 200) =>
    request('GET', `/payments/${id}`, { cookie: session, expected });
  const verify = (id, expected = 200, session = adminSession) =>
    request('POST', `/payments/${id}/verify`, { cookie: session, expected });
  const reject = (id, reason, expected = 200, session = adminSession) =>
    request('POST', `/payments/${id}/reject`, { cookie: session, payload: { reason }, expected });
  const firstInput = { amountCents: 1, proofRef: '  syn-proof-001 ' };

  await submit('booker', firstInput, 403, bookerSession);
  await submit('operator', firstInput, 403, adminSession);
  await submit('negative', { amountCents: -1 }, 422);
  await submit('fraction', { amountCents: 0.5 }, 422);
  await submit('real', { amountCents: 1, reference: 'bank-1234567890' }, 422);
  await submit('unsafe-proof', { amountCents: 1, proofRef: 'https://example.test/file.png' }, 422);
  await submit('raw-proof', { amountCents: 1, proofBase64: 'dGVzdA==' }, 422);
  await request('GET', '/payments', { cookie: bookerSession, expected: 403 });
  await request('GET', '/payments', { cookie: managerSession, expected: 403 });

  const pending = body(await submit('one-cents', firstInput));
  assert.equal(pending.reference, 'SYN-TEST-ONE-CENTS');
  assert.equal(pending.proofRef, 'SYN-PROOF-001');
  assert.equal(pending.status, 'pending');
  assert.equal(body(await read(pending.id)).receipt, null);
  assert.deepEqual(body(await submit('one-cents', { ...firstInput, reference: ' syn-test-one-cents ' }, 200)), pending);
  assert.equal(problem(await submit('one-cents', { ...firstInput, amountCents: 2 }, 409)), 'IDEMPOTENCY_CONFLICT');
  assert.equal(problem(await submit('new-key', { ...firstInput, reference: pending.reference }, 409)), 'PAYMENT_REFERENCE_EXISTS');
  assert.equal(problem(await submit('other-payer', { ...firstInput, reference: pending.reference }, 409, otherOrgSession)),
    'PAYMENT_REFERENCE_EXISTS');
  await read(pending.id, otherOrgSession, 404);
  assert.deepEqual(body(await request('GET', '/payments', { cookie: otherOrgSession })), []);
  await request('GET', `/payments?orgId=${orgId}`, { cookie: otherOrgSession, expected: 403 });
  assert.equal(body(await request('GET', `/payments?orgId=${orgId}&status=pending`, { cookie: adminSession }))[0].id, pending.id);
  assert.deepEqual(body(await request('GET', '/credit/me', { cookie: orgSession })), before);
  await verify(pending.id, 403, orgSession);
  await reject(pending.id, 'not_received', 403, financeSession);

  // Simulate stale and pre-MFA sessions without changing the live MFA-authenticated admin session.
  for (const authenticated of [true, false]) {
    const token = newToken();
    await owner.query(`INSERT INTO moil.sessions (token_hash,user_id,authenticated,created_at,expires_at)
      VALUES ($1,$2,$3,now() - interval '11 minutes',now() + interval '5 minutes')`, [tokenHash(token), admin.id, authenticated]);
    const response = await verify(pending.id, authenticated ? 403 : 401, `${cookie}=${token}`);
    assert.equal(problem(response), authenticated ? 'FRESH_LOGIN_REQUIRED' : 'AUTH_REQUIRED');
  }

  const extra = body(await submit('overpayment', { amountCents: before.outstandingCents + 1 }, 201, orgSession));
  const overpayment = await verify(extra.id, 409);
  assert.equal(problem(overpayment), 'PAYMENT_EXCEEDS_OUTSTANDING');
  assert.equal(overpayment.json().meta.outstandingCents, before.outstandingCents);
  assert.equal(body(await read(extra.id)).status, 'pending');
  assert.deepEqual(body(await request('GET', '/credit/me', { cookie: orgSession })), before);

  await assert.rejects(transaction(db, async (client) => {
    await setActor(client, { ...admin, orgId: null });
    await client.query(`INSERT INTO moil.bank_payment_decisions
      (payment_id,org_id,submitted_by,decided_by,outcome,outstanding_cents) VALUES ($1,$2,$3,$4,'verified',0)`,
    [pending.id, orgId, pending.submittedBy, admin.id]);
  }), { code: '23514' }, 'a verified record cannot commit without allocations');
  assert.equal(body(await read(pending.id)).status, 'pending');

  const [first, repeat] = (await Promise.all([verify(pending.id), verify(pending.id)])).map(body);
  assert.equal(first.status, 'posted');
  assert.deepEqual(first, repeat);
  assert.equal(first.decision.decidedBy, admin.id);
  assert.notEqual(first.submittedBy, first.decision.decidedBy);
  assert.equal(first.receipt.outstandingCents, collection.grossCents - 1);
  const firstVolumeMl = Math.floor(collection.actualMl / collection.grossCents);
  assert.deepEqual(first.receipt.allocations, [{ collectionId: collection.id, invoiceNo: collection.invoiceNo,
    amountCents: 1, volumeMl: firstVolumeMl, status: 'APPLIED' }]);
  assert.deepEqual(body(await submit('one-cents', firstInput, 200)), pending, 'submission replay is stable after posting');
  assert.deepEqual(body(await read(pending.id)), first);
  assert.equal(problem(await reject(pending.id, 'other', 409)), 'PAYMENT_ALREADY_REVIEWED');

  await reject(extra.id, 'invalid', 422);
  const rejected = body(await reject(extra.id, 'amount_mismatch'));
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.decision.reason, 'amount_mismatch');
  assert.equal(rejected.receipt, null);
  assert.deepEqual(body(await reject(extra.id, 'amount_mismatch')), rejected);
  assert.equal(problem(await reject(extra.id, 'other', 409)), 'PAYMENT_ALREADY_REVIEWED');
  assert.equal(problem(await verify(extra.id, 409)), 'PAYMENT_ALREADY_REVIEWED');

  const part = body(await request('GET', '/credit/me', { cookie: orgSession }));
  assert.equal(part.outstandingMl, before.outstandingMl - firstVolumeMl);
  assert.equal(part.outstandingCents, before.outstandingCents - 1);
  const final = body(await submit('final-balance', { amountCents: part.outstandingCents }));
  const finalReceipt = body(await verify(final.id)).receipt;
  assert.equal(finalReceipt.unappliedAmountCents, 0);
  assert.equal(finalReceipt.outstandingCents, 0);
  assert.equal(finalReceipt.allocations[0].volumeMl, before.outstandingMl - firstVolumeMl);
  assert.deepEqual(body(await read(pending.id)), first, 'previous receipts remain unchanged after later payments');
  const settled = body(await request('GET', '/credit/me', { cookie: orgSession }));
  assert.equal(settled.outstandingCents, 0);
  assert.equal(settled.outstandingMl, 0);
  assert.equal(settled.availableCents, before.availableCents + before.outstandingCents);
  assert.equal(settled.availableMl, before.availableMl + before.outstandingMl);

  const { rows: events } = await owner.query(`SELECT payload FROM moil.audit_log WHERE payload->>'entityId' = $1 ORDER BY id`,
    [pending.id]);
  assert.deepEqual(events.map((e) => e.payload.action), ['payment.submitted', 'payment.verified']);
  assert.ok(events.every((e) => e.payload.detail.orgId === orgId && e.payload.detail.amountCents === 1));
  assert.ok(!JSON.stringify(events).includes('SYN-PROOF'));
  await assert.rejects(db.query('UPDATE moil.bank_payment_decisions SET reason = NULL'), { code: '42501' });
  await assert.rejects(db.query('DELETE FROM moil.booking_payment_offsets'), { code: '42501' });
}
