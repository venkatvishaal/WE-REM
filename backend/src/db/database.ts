import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { AsyncLocalStorage } from 'async_hooks';
import { Pool, types } from 'pg';

const envPaths = [
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve('.env'),
];
for (const p of envPaths) {
  if (fs.existsSync(p)) dotenv.config({ path: p });
}

const SCHEMA_PATH = fs.existsSync(path.resolve(__dirname, 'schema.sql'))
  ? path.resolve(__dirname, 'schema.sql')
  : path.resolve(__dirname, '../../src/db/schema.sql');

// COUNT(*) is bigint and AVG is numeric; pg returns both as strings by default
types.setTypeParser(20, (v) => parseInt(v, 10));
types.setTypeParser(1700, (v) => parseFloat(v));

type QueryFn = (sql: string, params: any[]) => Promise<{ rows: any[] }>;

interface Driver {
  query: QueryFn;
  exec(sql: string): Promise<unknown>;
  /** Runs fn with a query function bound to one transaction (COMMIT on success, ROLLBACK on error). */
  transaction<T>(fn: (query: QueryFn) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Inside dbTx, dbRun/dbGet/dbAll use the transaction's connection
const txQuery = new AsyncLocalStorage<QueryFn>();

let _driver: Driver | null = null;

/**
 * Guards against a PGlite WASM WAL-recycle race where an un-checkpointed WAL segment
 * was renamed ahead of global/pg_control before an abrupt Windows process exit.
 */
function ensurePGliteWalConsistent(dataDir: string): void {
  try {
    if (!dataDir || dataDir === 'memory://') return;
    const ctrlPath = path.join(dataDir, 'global', 'pg_control');
    const walDir = path.join(dataDir, 'pg_wal');
    if (!fs.existsSync(ctrlPath) || !fs.existsSync(walDir)) return;

    const ctrl = fs.readFileSync(ctrlPath);
    if (ctrl.length < 64) return;
    const ckptLo = ctrl.readUInt32LE(32);
    const ckptHi = ctrl.readUInt32LE(36);
    const tli = ctrl.readUInt32LE(56) || 1;
    const targetSeg = (BigInt(ckptHi) << 8n) + BigInt(ckptLo >>> 24);

    const tliHex = tli.toString(16).padStart(8, '0').toUpperCase();
    const segHiHex = Number(targetSeg >> 32n).toString(16).padStart(8, '0').toUpperCase();
    const segLoHex = Number(targetSeg & 0xffffffffn).toString(16).padStart(8, '0').toUpperCase();
    const expectedName = `${tliHex}${segHiHex}${segLoHex}`;
    const expectedPath = path.join(walDir, expectedName);
    if (fs.existsSync(expectedPath)) return;

    const files = fs.readdirSync(walDir).filter(f => /^[0-9A-Fa-f]{24}$/.test(f));
    const header = Buffer.alloc(16);
    for (const f of files) {
      const candidatePath = path.join(walDir, f);
      const fd = fs.openSync(candidatePath, 'r');
      try {
        if (fs.readSync(fd, header, 0, 16, 0) < 16) continue;
      } finally {
        fs.closeSync(fd);
      }
      const pageLo = header.readUInt32LE(8);
      const pageHi = header.readUInt32LE(12);
      const fileSeg = (BigInt(pageHi) << 8n) + BigInt(pageLo >>> 24);
      if (fileSeg === targetSeg) {
        fs.copyFileSync(candidatePath, expectedPath);
        console.warn(`[DB] Restored PGlite WAL segment ${expectedName} from ${f}`);
        return;
      }
    }
  } catch (err: any) {
    console.warn('[DB] WAL consistency check skipped:', err?.message || err);
  }
}

/** Neon (or any Postgres) when DATABASE_URL is set; otherwise an embedded PGlite database on disk. */
export async function initDb(dataDir = process.env.PGLITE_DIR || path.resolve(__dirname, '../../data/pglite')): Promise<void> {
  if (_driver) return;

  if (process.env.DATABASE_URL) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
    pool.on('connect', (c) => { c.query(`SET TIME ZONE 'UTC'`).catch(() => {}); });
    _driver = {
      query: (sql, params) => pool.query(sql, params),
      exec: (sql) => pool.query(sql),
      transaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn((sql, params) => client.query(sql, params));
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
    console.log('[DB] Connected to Postgres (DATABASE_URL)');
  } else {
    ensurePGliteWalConsistent(dataDir);
    const { PGlite } = await import('@electric-sql/pglite');
    const db = dataDir === 'memory://' ? new PGlite() : new PGlite(dataDir);
    await db.exec(`SET TIME ZONE 'UTC'`);
    // PGlite returns int8 as BigInt; match the pg driver's numbers
    const numbers = (rows: any[]) => rows.map((row: any) => { for (const k in row) if (typeof row[k] === 'bigint') row[k] = Number(row[k]); return row; });
    _driver = {
      query: async (sql, params) => ({ rows: numbers((await db.query(sql, params)).rows) }),
      exec: (sql) => db.exec(sql),
      transaction: (fn) => db.transaction((tx) => fn(async (sql, params) => ({ rows: numbers((await tx.query(sql, params)).rows) }))),
      close: async () => {
        await db.exec('CHECKPOINT').catch(() => {});
        await db.close();
      },
    };
    console.log(`[DB] Embedded PGlite at ${dataDir}`);
  }

  await _driver.exec(fs.readFileSync(SCHEMA_PATH, 'utf-8'));
  // Ensure checkpoint advances cleanly on disk after startup schema checks
  if (!process.env.DATABASE_URL && dataDir !== 'memory://') {
    await _driver.exec('CHECKPOINT').catch(() => {});
  }
}

export async function closeDb(): Promise<void> {
  await _driver?.close();
  _driver = null;
}

function driver(): Driver {
  if (!_driver) throw new Error('[DB] Database not initialized. Call initDb() first.');
  return _driver;
}

/** Turns SQLite-style `?` placeholders into Postgres `$1, $2…`, skipping quoted strings. */
export function toPgParams(sql: string): string {
  let n = 0, out = '', quoted = false;
  for (const ch of sql) {
    if (ch === "'") quoted = !quoted;
    out += ch === '?' && !quoted ? `$${++n}` : ch;
  }
  return out;
}

// ── Convenience helpers ──────────────────────────────────────────
const q = (): QueryFn => txQuery.getStore() || driver().query;

/** Runs fn in one transaction; dbRun/dbGet/dbAll inside it share that transaction. Nested calls join the outer one. */
export async function dbTx<T>(fn: () => Promise<T>): Promise<T> {
  if (txQuery.getStore()) return fn();
  return driver().transaction((query) => txQuery.run(query, fn));
}

export async function dbRun(sql: string, params: any[] = []): Promise<void> {
  await q()(toPgParams(sql), params);
}

export async function dbGet<T = Record<string, unknown>>(sql: string, params: any[] = []): Promise<T | undefined> {
  return (await q()(toPgParams(sql), params)).rows[0] as T | undefined;
}

export async function dbAll<T = Record<string, unknown>>(sql: string, params: any[] = []): Promise<T[]> {
  return (await q()(toPgParams(sql), params)).rows as T[];
}
