import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { migrate, pool, transaction } from '../../dist/db.js';

const { MOIL_STAGING_ADMIN_PASSWORD: adminPassword, MOIL_STAGING_APP_PASSWORD: appPassword } = process.env;
const [command, identifier, name] = process.argv.slice(2);
const initialSetup = command === '--initialize';
if (command && !initialSetup && command !== '--bootstrap') {
  throw new Error('Use --initialize, --bootstrap <name@example.test> "<name>", or no arguments to apply migrations.');
}
if (command === '--bootstrap' && (!/^[a-z0-9][a-z0-9._+-]{0,80}@example\.test$/.test(identifier ?? '') || !name?.trim())) {
  throw new Error('Use a synthetic example.test account and provide its display name.');
}
if (!adminPassword || (initialSetup && !/^[a-f0-9]{64}$/.test(appPassword ?? ''))) {
  throw new Error('Set the staging admin password, and for initial setup generate a 32-byte hex app password.');
}

const dbUrl = new URL('postgresql://postgres@127.0.0.1:55436/moil_staging');
dbUrl.password = adminPassword;
// The local port must be forwarded through Railway SSH to the staging DB.
const admin = pool(dbUrl.href);
try {
  if (initialSetup) {
    await transaction(admin, async (db) => {
      await db.query('CREATE ROLE moil_owner NOLOGIN');
      await db.query('CREATE ROLE moil_runtime NOLOGIN');
      // Strict hex validation above keeps the password safe in this DDL literal.
      await db.query(`CREATE ROLE moil_app LOGIN IN ROLE moil_runtime PASSWORD '${appPassword}'`);
      await db.query('ALTER DATABASE moil_staging OWNER TO moil_owner');
      await db.query('REVOKE ALL ON DATABASE moil_staging FROM PUBLIC');
      await db.query('GRANT CONNECT ON DATABASE moil_staging TO moil_runtime');
    });
  }
  dbUrl.searchParams.set('options', '-c role=moil_owner');
  if (command === '--bootstrap') {
    const cli = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
    const result = spawnSync(process.execPath, [cli, 'bootstrap', identifier, name], {
      stdio: 'inherit',
      env: { ...process.env, MOIL_OWNER_DATABASE_URL: dbUrl.href },
    });
    if (result.status !== 0) throw new Error('Could not issue the staging invitation.');
  } else {
    const owner = pool(dbUrl.href);
    try {
      await migrate(owner);
    } finally {
      await owner.end();
    }
    console.log('Staging schema is up to date.');
  }
} catch (error) {
  // Database errors can include the failed SQL or the connection parameters.
  console.error('Staging database preparation failed.', /^[0-9A-Z]{5}$/.test(error.code) ? error.code : '');
  process.exitCode = 1;
} finally {
  await admin.end();
}
