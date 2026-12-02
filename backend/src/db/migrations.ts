import * as fs from 'fs';
import * as path from 'path';

export interface MigrationDriver {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
  exec(sql: string): Promise<unknown>;
}

const MIGRATIONS_DIR = fs.existsSync(path.resolve(__dirname, 'migrations'))
  ? path.resolve(__dirname, 'migrations')
  : path.resolve(__dirname, '../../src/db/migrations');

/**
 * Applies numbered SQL migrations (0013_*, 0014_*, ...) idempotently on both Postgres and PGlite,
 * tracking applied filenames in schema_migrations.
 */
export async function runMigrations(driver: MigrationDriver): Promise<string[]> {
  await driver.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  `);

  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/i.test(f))
    .sort();

  const existingRows = await driver.query('SELECT id FROM schema_migrations', []);
  const applied = new Set(existingRows.rows.map((r: any) => String(r.id)));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8');
    await driver.exec('BEGIN');
    try {
      await driver.exec(sql);
      await driver.query('INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT DO NOTHING', [file]);
      await driver.exec('COMMIT');
      newlyApplied.push(file);
    } catch (err) {
      await driver.exec('ROLLBACK').catch(() => {});
      throw err;
    }
  }

  return newlyApplied;
}
