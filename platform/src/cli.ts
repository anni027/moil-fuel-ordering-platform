import { issueInvitation, issuePasswordReset, renewInvitation } from './accounts.js';
import { normalizeIdentifier } from './credentials.js';
import { migrate, pool, transaction, verifyAudit } from './db.js';

const [command, identifierInput, nameInput] = process.argv.slice(2);
const url = process.env.MOIL_OWNER_DATABASE_URL;

if (!url || !['migrate', 'bootstrap', 'password:reset', 'audit:verify', 'prune'].includes(command)) {
  console.error('Set MOIL_OWNER_DATABASE_URL and choose migrate, bootstrap, password:reset, audit:verify, or prune.');
  process.exitCode = 1;
} else if (process.env.NODE_ENV === 'production') {
  console.error('The platform foundation is not ready for production.');
  process.exitCode = 1;
} else {
  const db = pool(url);
  db.on('error', () => process.stderr.write('An idle database connection failed.\n'));
  try {
    if (command === 'migrate') {
      await migrate(db);
      console.log('Migrations are up to date.');
    } else if (command === 'audit:verify') {
      const brokenAt = await verifyAudit(db);
      if (brokenAt !== null) {
        console.error(`Audit verification failed at row ${brokenAt}.`);
        process.exitCode = 1;
      } else {
        console.log('Audit row hashes and links verified.');
      }
    } else if (command === 'prune') {
      await transaction(db, async (client) => {
        await client.query(`DELETE FROM moil.sessions WHERE expires_at <= now()`);
        await client.query(`DELETE FROM moil.rate_buckets WHERE expires_at <= now()`);
      });
      console.log('Expired sessions and throttle buckets removed.');
    } else if (command === 'password:reset') {
      const identifier = normalizeIdentifier(identifierInput ?? '');
      if (!identifier) throw new Error('Usage: npm run password:reset -- <super-admin-email-or-phone>.');
      const credential = await transaction(db, async (client) => {
        const { rows: [user] } = await client.query<{ id: string }>(`SELECT id FROM moil.users
          WHERE identifier = $1 AND role = 'super_admin' AND status = 'active' FOR UPDATE`, [identifier]);
        if (!user) throw new Error('No active Super Admin matches that identifier.');
        return issuePasswordReset(client, {}, user.id);
      });
      console.log(JSON.stringify(credential));
    } else {
      const identifier = normalizeIdentifier(identifierInput ?? '');
      const name = nameInput?.trim();
      if (!identifier || !name || name.length > 120) throw new Error('Usage: npm run bootstrap -- <email-or-phone> "<name>".');
      const credential = await transaction(db, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(3445721, 3)');
        const { rows: [first] } = await client.query<{ id: string; identifier: string; status: string }>(
          `SELECT id, identifier, status FROM moil.users WHERE role = 'super_admin' FOR UPDATE`,
        );
        if (!first) return issueInvitation(client, {}, { identifier, name, role: 'super_admin', orgId: null });
        if (first.status !== 'invited' || first.identifier !== identifier) throw new Error('The Super Admin is already configured.');
        return renewInvitation(client, {}, first.id);
      });
      console.log(JSON.stringify(credential));
    }
  } catch (error) {
    const err = error as Error & { code?: string };
    console.error(err.code ? `Command failed (${err.code}).` : err.message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}
