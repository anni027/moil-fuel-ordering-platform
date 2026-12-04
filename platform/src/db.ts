import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Pool, PoolClient } from 'pg';

export function pool(connectionString: string) {
  return new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 });
}

export async function transaction<T>(pool: Pool, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let unusable = false;
  try {
    await db.query('BEGIN');
    const value = await fn(db);
    await db.query('COMMIT');
    return value;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch {
      unusable = true;
    }
    throw error;
  } finally {
    db.release(unusable);
  }
}

export async function migrate(owner: Pool) {
  const dir = new URL('../migrations/', import.meta.url);
  const filenames = (await readdir(dir)).filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const files = await Promise.all(filenames.map(async (name) => {
    const sql = (await readFile(new URL(name, dir), 'utf8')).replace(/\r\n/g, '\n');
    return { name, sql, hash: createHash('sha256').update(sql).digest('hex') };
  }));
  await transaction(owner, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(3445721, 1)');
    await db.query('CREATE SCHEMA IF NOT EXISTS moil');
    await db.query(`CREATE TABLE IF NOT EXISTS moil.schema_migrations (
      name text PRIMARY KEY, hash text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await db.query<{ name: string; hash: string }>(
      'SELECT name, hash FROM moil.schema_migrations ORDER BY name',
    );
    for (const [i, row] of rows.entries()) {
      if (row.name !== files[i]?.name || row.hash !== files[i]?.hash) {
        throw new Error(`Migration history does not match the files at ${row.name}.`);
      }
    }
    for (const file of files.slice(rows.length)) {
      await db.query(file.sql);
      await db.query('INSERT INTO moil.schema_migrations (name, hash) VALUES ($1,$2)', [file.name, file.hash]);
    }
  });
}

export async function checkRuntime(db: Pool) {
  // Probe actual schema/table access and make sure the runtime does not bypass RLS.
  const { rows: [role] } = await db.query<{ allowed: boolean; bypasses: boolean; owns_schema: boolean }>(
    `SELECT pg_has_role(current_user, 'moil_runtime', 'USAGE') AS allowed,
       (r.rolsuper OR r.rolbypassrls) AS bypasses,
       pg_has_role(current_user, n.nspowner, 'USAGE') AS owns_schema
     FROM pg_roles r CROSS JOIN pg_namespace n WHERE r.rolname = current_user AND n.nspname = 'moil'`,
  );
  if (!role || !role.allowed || role.bypasses || role.owns_schema) {
    throw new Error('Run the migrations first, then use a restricted moil_runtime database login.');
  }
  await db.query('SELECT id FROM moil.manual_credit_payments LIMIT 0');
}

export async function verifyAudit(db: Pool) {
  const result = await db.query<{ id: string }>(`
    WITH chained AS (
      SELECT *, lag(hash, 1, repeat('0',64)) OVER (ORDER BY id) AS expected_previous
      FROM moil.audit_log
    )
    SELECT id FROM chained WHERE previous_hash <> expected_previous
      OR hash <> encode(sha256(convert_to(previous_hash || payload::text,'UTF8')),'hex')
    ORDER BY id LIMIT 1
  `);
  return result.rows[0]?.id ?? null;
}
