import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFileSync } from 'child_process';
import * as dotenv from 'dotenv';
import { AsyncLocalStorage } from 'async_hooks';
import { Pool, types } from 'pg';
import { runMigrations } from './migrations';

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

/** Neon over WebSockets (port 443) for hosts that block outbound 5432, e.g. Hugging Face Spaces. Same API as pg's Pool. */
function neonWebSocketPool(): Pool {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const neon = require('@neondatabase/serverless');
  neon.types.setTypeParser(20, (v: string) => parseInt(v, 10));
  neon.types.setTypeParser(1700, (v: string) => parseFloat(v));
  return new neon.Pool({ connectionString: process.env.DATABASE_URL, max: 5 }) as Pool;
}

type QueryFn = (sql: string, params: any[]) => Promise<{ rows: any[] }>;
export type DbDialect = 'postgres' | 'pglite';

interface Driver {
  dialect: DbDialect;
  query: QueryFn;
  exec(sql: string): Promise<unknown>;
  /** Runs fn with a query function bound to one transaction (COMMIT on success, ROLLBACK on error). */
  transaction<T>(fn: (query: QueryFn) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// Inside dbTx, dbRun/dbGet/dbAll use the transaction's connection
const txQuery = new AsyncLocalStorage<QueryFn>();

export class PGliteLockError extends Error {
  constructor(
    message: string,
    public readonly pid?: number,
    public readonly command?: string,
  ) {
    super(message);
    this.name = 'PGliteLockError';
  }
}

interface LockPayload {
  pid: number;
  pidStartMs?: number | null;
  startedAt: string;
  hostname: string;
  command: string;
  nonce: string;
  forcedAt?: string;
  forcedPid?: number;
}

interface ActiveDriverEntry {
  driver: Driver;
  canonicalDir: string; // 'memory://' | 'postgres' | realpath on disk
  lockHandle: LockHandle | null;
  refCount: number;
}

interface LockHandle {
  lockFile: string;
  nonce: string;
  release: () => void;
  /** Heartbeat: bumps the lock file mtime if we still own it. */
  touch: () => void;
}

// Heartbeat = lock-file mtime, bumped every 10 s. It is a diagnostic, not a lease: a live local PID is never
// stolen on heartbeat age (a CHECKPOINT on a slow disk or a cold WASM load can stall well past 60 s).
// Its only automatic use is the tie-break when a live holder's OS start time can't be read.
const HEARTBEAT_MS = 10_000;
const HEARTBEAT_STALE_MS = 60_000;

function lockAges(lockFile: string, holder: LockPayload): { heartbeatSec: number; lockSec: number } {
  let mtimeMs = Date.now();
  try { mtimeMs = fs.statSync(lockFile).mtimeMs; } catch { /* gone */ }
  const startMs = Date.parse(holder.startedAt || '') || mtimeMs;
  return { heartbeatSec: Math.max(0, Math.round((Date.now() - mtimeMs) / 1000)), lockSec: Math.max(0, Math.round((Date.now() - startMs) / 1000)) };
}

function fmtAge(sec: number): string {
  return sec < 120 ? `${sec} s` : sec < 7200 ? `${Math.round(sec / 60)} minutes` : `${Math.round(sec / 3600)} hours`;
}

const LOCK_FILENAME = '.jt-lock';
const CLAIM_DIRNAME = '.jt-lock.claim';
const HARDLINK_FALLBACK_ERRNOS = new Set([
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EISDIR',
  'EPERM',
  'EACCES',
  'EXDEV',
]);
type LockMechanism = 'hardlink' | 'wx';
const _linkMechanismByDir = new Map<string, LockMechanism>();
const _driversByDir = new Map<string, ActiveDriverEntry>();
let _driver: Driver | null = null;
let _activeDirKey: string | null = null;
let _initPromise: Promise<void> | null = null;
let _closePromise: Promise<void> | null = null;
let _signalsRegistered = false;
let _cachedSelfStartMs: number | null | undefined = undefined;

/** Canonicalises a filesystem path so symlink/junction aliases share a single lock (1.7). */
export function canonicalizeDataDir(dataDir: string): string {
  if (!dataDir || dataDir === 'memory://') return 'memory://';
  const resolved = path.resolve(dataDir);
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

/**
 * Queries OS process creation time in epoch ms (8):
 * - Linux: /proc/<pid>/stat field 22 + btime from /proc/stat
 * - macOS: ps -o lstart= -p <pid>
 * - Windows: Get-CimInstance Win32_Process -> CreationDate
 */
export function getProcessStartMs(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const statLine = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const rparen = statLine.lastIndexOf(')');
      if (rparen === -1) return null;
      const fields = statLine.slice(rparen + 2).trim().split(/\s+/);
      // field 22 is index 19 after comm
      const startTicks = Number(fields[19]);
      const procStat = fs.readFileSync('/proc/stat', 'utf-8');
      const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
      if (!btimeMatch || Number.isNaN(startTicks)) return null;
      return Number(btimeMatch[1]) * 1000 + Math.round((startTicks / 100) * 1000);
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
      }).toString('utf-8').trim();
      const parsed = Date.parse(out);
      return Number.isNaN(parsed) ? null : parsed;
    }
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `try { [System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().ToString('o') } catch { (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CreationDate.ToUniversalTime().ToString('o') }`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      ).toString('utf-8').trim();
      if (!out) return null;
      const parsed = Date.parse(out);
      return Number.isNaN(parsed) ? null : parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/** 9 Strict errno switch: ESRCH -> dead, EPERM -> alive, anything else -> alive + warning. */
export function probePidLiveness(pid: number): 'alive' | 'dead' {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err: any) {
    const code = err?.code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    console.warn(`[DB] Unexpected errno "${code || err?.message}" checking PID ${pid}; treating as alive conservatively.`);
    return 'alive';
  }
}

/** Feature-probes hardlink vs 'wx' once per directory unless --force-wx / JT_FORCE_WX=1 is set (10). */
export function resolveLockMechanism(canonicalDir: string): LockMechanism {
  const forceWx = process.argv.includes('--force-wx') || process.env.JT_FORCE_WX === '1';
  if (forceWx) {
    console.info(`[DB] Lock mechanism for ${canonicalDir}: wx (forced)`);
    return 'wx';
  }
  const cached = _linkMechanismByDir.get(canonicalDir);
  if (cached) return cached;

  const probeSrc = path.join(canonicalDir, `.jt-lock.probe-src.${process.pid}.${Date.now()}`);
  const probeDst = path.join(canonicalDir, `.jt-lock.probe-dst.${process.pid}.${Date.now()}`);
  let mechanism: LockMechanism = 'hardlink';
  try {
    fs.writeFileSync(probeSrc, 'probe', 'utf-8');
    fs.linkSync(probeSrc, probeDst);
    mechanism = 'hardlink';
  } catch (err: any) {
    if (HARDLINK_FALLBACK_ERRNOS.has(err?.code)) {
      mechanism = 'wx';
    } else {
      throw err;
    }
  } finally {
    safeUnlink(probeSrc);
    safeUnlink(probeDst);
  }
  _linkMechanismByDir.set(canonicalDir, mechanism);
  console.info(`[DB] Lock mechanism for ${canonicalDir}: ${mechanism} (probed)`);
  return mechanism;
}

/** Evaluates whether an existing lock holder blocks startup or can be reclaimed (8, 9, 11). */
function evaluateHolderBlock(canonicalDir: string, holder: LockPayload, lockFile: string): { reclaimable: boolean; reason?: string; forced?: boolean } {
  // 11 Remote hostname check: skip local PID checks entirely
  if (holder.hostname && holder.hostname !== os.hostname()) {
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(lockFile).mtimeMs; } catch { /* ignore */ }
    const startMs = Date.parse(holder.startedAt || '') || mtimeMs || Date.now();
    const ageSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
    if (process.env.JT_LOCK_REMOTE === '1') {
      return { reclaimable: true, reason: `remote reclaim (JT_LOCK_REMOTE=1, was held by ${holder.hostname})`, forced: true };
    }
    throw new PGliteLockError(
      `PGlite directory ${canonicalDir} is held by ${holder.hostname} (PID ${holder.pid}, age ${ageSec}s). Stop that remote process or set JT_LOCK_REMOTE=1 to reclaim.`,
      holder.pid,
      holder.command,
    );
  }

  // Local host: strict errno check (9)
  const liveness = probePidLiveness(holder.pid);
  if (liveness === 'dead') {
    return { reclaimable: true, reason: `dead PID ${holder.pid}` };
  }

  if (process.env.JT_LOCK_FORCE === '1') {
    return { reclaimable: true, reason: `forced override (JT_LOCK_FORCE=1) over PID ${holder.pid}`, forced: true };
  }

  const { heartbeatSec, lockSec } = lockAges(lockFile, holder);
  const held = `held by PID ${holder.pid} (${holder.command || 'unknown command'}) on ${holder.hostname}, heartbeat ${fmtAge(heartbeatSec)} old, lock ${fmtAge(lockSec)} old`;
  const forceHint = `If that process is wedged (heartbeat minutes old), stop it, or run with JT_LOCK_FORCE=1 (e.g. \`JT_LOCK_FORCE=1 npm run dev\`) after confirming nothing else uses this directory.`;

  // 8 PID reuse check via OS start time (±2s tolerance)
  const actualStartMs = getProcessStartMs(holder.pid);
  if (typeof holder.pidStartMs === 'number' && actualStartMs !== null) {
    if (Math.abs(actualStartMs - holder.pidStartMs) > 2000) {
      return {
        reclaimable: true,
        reason: `PID ${holder.pid} reused (lock start=${holder.pidStartMs}, actual=${actualStartMs})`,
      };
    }
    throw new PGliteLockError(
      `PGlite directory ${canonicalDir} is ${held}. Stop that process or switch to Postgres DATABASE_URL. ${forceHint}`,
      holder.pid,
      holder.command,
    );
  }

  // 8 Unreadable start time on a live PID: the heartbeat breaks the tie. Silent for >60 s → treat as a reused PID.
  if (heartbeatSec * 1000 > HEARTBEAT_STALE_MS) {
    return { reclaimable: true, reason: `PID ${holder.pid} alive but start time unreadable and heartbeat ${fmtAge(heartbeatSec)} old` };
  }
  throw new PGliteLockError(
    `PGlite directory ${canonicalDir} is ${held}; OS start time is unreadable. Set JT_LOCK_FORCE=1 only after confirming no PGlite instance is running. ${forceHint}`,
    holder.pid,
    holder.command,
  );
}

function readLockPayload(filePath: string): LockPayload | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.pid !== 'number') return null;
    return parsed as LockPayload;
  } catch {
    return null;
  }
}

function sleepSyncMs(ms: number): void {
  const end = Date.now() + ms;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < end) {
    Atomics.wait(buf, 0, 0, Math.min(25, end - Date.now()));
  }
}

function safeUnlink(p: string): void {
  try { fs.unlinkSync(p); } catch { /* best-effort */ }
}

function releaseClaimDir(claimDir: string, claimOwnerFile: string): void {
  safeUnlink(claimOwnerFile);
  try { fs.rmdirSync(claimDir); } catch { /* best-effort */ }
}

/**
 * Acquires an exclusive in-directory `.jt-lock` file without stealing live locks.
 * Uses a `.jt-lock.waiting.<pid>.<nonce>` payload and a `mkdir` `.jt-lock.claim` election
 * on stale locks with TOCTOU claim-path validation (1.2, 1.3, 1.7).
 */
function acquireDirLock(canonicalDir: string): LockHandle {
  const lockFile = path.join(canonicalDir, LOCK_FILENAME);
  const claimDir = path.join(canonicalDir, CLAIM_DIRNAME);
  const nonce = crypto.randomBytes(12).toString('hex');
  const waitingFile = path.join(canonicalDir, `${LOCK_FILENAME}.waiting.${process.pid}.${nonce}`);
  if (_cachedSelfStartMs === undefined) {
    _cachedSelfStartMs = getProcessStartMs(process.pid);
  }
  const payload: LockPayload = {
    pid: process.pid,
    pidStartMs: _cachedSelfStartMs,
    startedAt: new Date().toISOString(),
    hostname: os.hostname(),
    command: process.argv.join(' ').slice(0, 240),
    nonce,
  };
  const writeWaiting = () => fs.writeFileSync(waitingFile, JSON.stringify(payload), 'utf-8');
  writeWaiting();
  const mechanism = resolveLockMechanism(canonicalDir);

  let released = false;
  let beat: NodeJS.Timeout | undefined;
  const touch = () => {
    if (released) return;
    const cur = readLockPayload(lockFile);
    if (cur && cur.nonce === nonce && cur.pid === process.pid) {
      const now = new Date();
      try { fs.utimesSync(lockFile, now, now); } catch { /* best-effort */ }
    }
  };
  const makeHandle = (): LockHandle => {
    beat = setInterval(touch, HEARTBEAT_MS);
    beat.unref();
    return {
      lockFile,
      nonce,
      touch,
      release: () => {
        if (released) return;
        released = true;
        if (beat) clearInterval(beat);
        const cur = readLockPayload(lockFile);
        if (cur && cur.nonce === nonce && cur.pid === process.pid) {
          safeUnlink(lockFile);
        }
      },
    };
  };

  const tryAtomicCreateLock = (): boolean => {
    if (mechanism === 'wx') {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        try { fs.writeFileSync(fd, JSON.stringify(payload), 'utf-8'); } finally { fs.closeSync(fd); }
        return true;
      } catch (wxErr: any) {
        if (wxErr?.code === 'EEXIST') return false;
        throw wxErr;
      }
    }
    // 10 Hardlink with explicit fallback errno classifier; EEXIST stays fatal to creation (genuine contention)
    try {
      fs.linkSync(waitingFile, lockFile);
      return true;
    } catch (err: any) {
      if (err?.code === 'EEXIST') return false;
      if (HARDLINK_FALLBACK_ERRNOS.has(err?.code)) {
        _linkMechanismByDir.set(canonicalDir, 'wx');
        try {
          const fd = fs.openSync(lockFile, 'wx');
          try { fs.writeFileSync(fd, JSON.stringify(payload), 'utf-8'); } finally { fs.closeSync(fd); }
          return true;
        } catch (wxErr: any) {
          if (wxErr?.code === 'EEXIST') return false;
          throw wxErr;
        }
      }
      throw err;
    }
  };

  try {
    for (let attempt = 0; attempt < 25; attempt++) {
      const linked = tryAtomicCreateLock();
      if (linked) {
        const verified = readLockPayload(lockFile);
        if (verified && verified.nonce === nonce && verified.pid === process.pid) {
          return makeHandle();
        }
        // Contention or move detected -> retry whole election scan (1.3)
        continue;
      }

      // 2. Inspect existing holder (8, 9, 11)
      const holder = readLockPayload(lockFile);
      let reclaimReason = 'corrupt/empty stale lock';
      if (!holder) {
        let ageMs = 0;
        try { ageMs = Date.now() - fs.statSync(lockFile).mtimeMs; } catch { /* gone -> retry */ continue; }
        if (ageMs < 250) {
          sleepSyncMs(25);
          continue;
        }
      } else {
        const decision = evaluateHolderBlock(canonicalDir, holder, lockFile);
        if (decision.reason) reclaimReason = decision.reason;
        if (decision.forced) {
          payload.forcedAt = new Date().toISOString();
          payload.forcedPid = holder.pid;
          writeWaiting();
        }
      }

      // 3. Stale/reclaimable lock reclaim via atomic mkdir election (1.2, 1.3)
      const claimOwnerFile = path.join(claimDir, 'owner.json');
      try {
        fs.mkdirSync(claimDir);
      } catch (mkErr: any) {
        if (mkErr?.code === 'EEXIST') {
          const claimOwner = readLockPayload(claimOwnerFile);
          if (claimOwner && probePidLiveness(claimOwner.pid) === 'dead') {
            releaseClaimDir(claimDir, claimOwnerFile);
          } else {
            sleepSyncMs(15 + Math.floor(Math.random() * 20));
          }
          continue;
        }
        throw mkErr;
      }

      try {
        fs.writeFileSync(claimOwnerFile, JSON.stringify({ pid: process.pid, nonce, at: new Date().toISOString() }), 'utf-8');
        if (!fs.existsSync(waitingFile)) continue;
        const currentHolder = readLockPayload(lockFile);
        if (currentHolder) {
          const recheck = evaluateHolderBlock(canonicalDir, currentHolder, lockFile);
          if (recheck.forced) {
            payload.forcedAt = new Date().toISOString();
            payload.forcedPid = currentHolder.pid;
            writeWaiting();
          }
        }
        safeUnlink(lockFile);
        if (!tryAtomicCreateLock()) continue;

        const postClaim = readLockPayload(lockFile);
        const ownerStillUs = readLockPayload(claimOwnerFile);
        if (!postClaim || postClaim.nonce !== nonce || !ownerStillUs || ownerStillUs.nonce !== nonce) {
          continue;
        }
        console.info(`[DB] Reclaimed PGlite lock (${reclaimReason}) in ${canonicalDir}`);
        return makeHandle();
      } finally {
        releaseClaimDir(claimDir, claimOwnerFile);
      }
    }
    throw new PGliteLockError(`Failed to acquire PGlite lock in ${canonicalDir} after contention retries.`);
  } finally {
    safeUnlink(waitingFile);
  }
}

function registerExitCleanup(): void {
  if (_signalsRegistered) return;
  _signalsRegistered = true;

  const releaseAllSync = () => {
    for (const entry of _driversByDir.values()) {
      try { entry.lockHandle?.release(); } catch { /* ignore */ }
    }
  };

  process.on('exit', releaseAllSync);

  const handleSignal = (sig: NodeJS.Signals) => {
    closeDb()
      .catch(() => {})
      .finally(() => {
        releaseAllSync();
        process.exit(sig === 'SIGINT' ? 130 : 143);
      });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as NodeJS.Signals[]) {
    try { process.once(sig, () => handleSignal(sig)); } catch { /* platform unsupported */ }
  }
  process.once('uncaughtException', (err) => {
    console.error('[DB] Uncaught exception, releasing PGlite lock:', err);
    releaseAllSync();
    process.exit(1);
  });
}

function stripLockFilesInDir(dir: string): void {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f === LOCK_FILENAME || f.startsWith(`${LOCK_FILENAME}.waiting.`) || f.startsWith(`${LOCK_FILENAME}.probe`)) {
        safeUnlink(path.join(dir, f));
      } else if (f === CLAIM_DIRNAME) {
        fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      }
    }
  } catch { /* ignore */ }
}

function moveTreeBestEffort(srcDir: string, dstDir: string, unmovable: string[]): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'RECOVERY.json') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.name === LOCK_FILENAME || entry.name.startsWith(`${LOCK_FILENAME}.waiting.`) || entry.name === CLAIM_DIRNAME) {
      try { fs.rmSync(srcPath, { recursive: true, force: true }); } catch { /* ignore */ }
      continue;
    }
    if (entry.isDirectory()) {
      moveTreeBestEffort(srcPath, dstPath, unmovable);
      try { fs.rmdirSync(srcPath); } catch { /* leave if locked child */ }
      continue;
    }
    let moved = false;
    for (const delay of [0, 50, 150]) {
      if (delay > 0) sleepSyncMs(delay);
      try {
        fs.renameSync(srcPath, dstPath);
        moved = true;
        break;
      } catch {
        try {
          fs.copyFileSync(srcPath, dstPath);
          fs.unlinkSync(srcPath);
          moved = true;
          break;
        } catch { /* retry */ }
      }
    }
    if (!moved) unmovable.push(path.relative(srcDir, srcPath) || entry.name);
  }
}

/**
 * 12/13 Quarantine that survives open file handles & never inherits locks:
 * 1. Retry dir rename 5x with 50-500ms backoff.
 * 2. If open handles block directory rename, reset in-place file-by-file with RECOVERY.json.
 * 3. Delete `.jt-lock*` inside quarantined dir and write QUARANTINED.json metadata.
 */
function quarantineCorruptDir(canonicalDir: string, cause: unknown): void {
  if (!fs.existsSync(canonicalDir)) return;
  const corruptDir = `${canonicalDir}.corrupt.${Date.now()}`;
  const rawReason = String((cause as any)?.message || cause || 'unknown integrity error');
  const firstPanicLine = rawReason.split(/\r?\n/)[0].slice(0, 240);
  console.error(
    `[DB] PGlite directory ${canonicalDir} failed integrity open (${firstPanicLine}). Quarantining to ${corruptDir}.`,
  );

  let renamed = false;
  const backoffs = [50, 100, 200, 350, 500];
  for (let i = 0; i < backoffs.length; i++) {
    try {
      fs.renameSync(canonicalDir, corruptDir);
      renamed = true;
      break;
    } catch {
      sleepSyncMs(backoffs[i]);
    }
  }

  if (renamed) {
    fs.mkdirSync(canonicalDir, { recursive: true });
    stripLockFilesInDir(corruptDir);
  } else {
    const unmovable: string[] = [];
    moveTreeBestEffort(canonicalDir, corruptDir, unmovable);
    stripLockFilesInDir(corruptDir);
    fs.writeFileSync(
      path.join(canonicalDir, 'RECOVERY.json'),
      JSON.stringify({
        recoveredAt: new Date().toISOString(),
        quarantinedTo: corruptDir,
        reason: firstPanicLine,
        inPlaceFallback: true,
        unmovableFiles: unmovable,
      }, null, 2),
      'utf-8',
    );
  }

  // 13 Write QUARANTINED.json so the copied dir carries provenance and never looks held
  try {
    fs.writeFileSync(
      path.join(corruptDir, 'QUARANTINED.json'),
      JSON.stringify({
        originalPath: canonicalDir,
        timestamp: new Date().toISOString(),
        reason: rawReason.slice(0, 500),
        firstPanicLine,
      }, null, 2),
      'utf-8',
    );
  } catch { /* best-effort */ }
}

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
  if (_initPromise) {
    await _initPromise;
  }

  const usePg = Boolean(process.env.DATABASE_URL);
  if (!usePg && process.env.NODE_ENV === 'production' && process.env.ALLOW_PGLITE_SINGLE_USER !== '1') {
    throw new Error(
      '[DB] Postgres DATABASE_URL is required in production. Set ALLOW_PGLITE_SINGLE_USER=1 only for single-user local mode.',
    );
  }

  const canonicalDir = usePg ? 'postgres' : canonicalizeDataDir(dataDir);
  const existing = _driversByDir.get(canonicalDir);
  if (existing) {
    existing.refCount += 1;
    _driver = existing.driver;
    _activeDirKey = canonicalDir;
    return;
  }

  const doInit = async (): Promise<void> => {
    registerExitCleanup();
    let lockHandle: LockHandle | null = null;
    let builtDriver: Driver | null = null;

    try {
      if (usePg) {
        const pool = process.env.DATABASE_OVER_WEBSOCKET === 'true' ? neonWebSocketPool() : new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
        pool.on('connect', (c) => { c.query(`SET TIME ZONE 'UTC'`).catch(() => {}); });
        builtDriver = {
          dialect: 'postgres',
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
        const { PGlite } = await import('@electric-sql/pglite');
        // PGlite returns int8 as BigInt; match the pg driver's numbers
        const numbers = (rows: any[]) =>
          rows.map((row: any) => {
            for (const k in row) if (typeof row[k] === 'bigint') row[k] = Number(row[k]);
            return row;
          });

        const openPgliteInstance = async (dir: string) => {
          if (dir !== 'memory://') {
            ensurePGliteWalConsistent(dir);
          }
          const db = dir === 'memory://' ? new PGlite() : new PGlite(dir);
          await db.exec(`SET TIME ZONE 'UTC'`);
          return db;
        };

        if (canonicalDir !== 'memory://') {
          lockHandle = acquireDirLock(canonicalDir);
        }

        let db: any;
        try {
          db = await openPgliteInstance(canonicalDir);
        } catch (openErr: any) {
          const hasExistingDbFiles =
            canonicalDir !== 'memory://' &&
            (fs.existsSync(path.join(canonicalDir, 'PG_VERSION')) ||
              fs.existsSync(path.join(canonicalDir, 'global')));
          if (!hasExistingDbFiles) throw openErr;

          // 1.6 Never wipe silently on PANIC / Aborted(); quarantine and boot empty
          lockHandle?.release();
          lockHandle = null;
          quarantineCorruptDir(canonicalDir, openErr);
          lockHandle = acquireDirLock(canonicalDir);
          db = await openPgliteInstance(canonicalDir);
        }
        lockHandle?.touch(); // cold WASM load can be long; re-touch right after

        builtDriver = {
          dialect: 'pglite',
          query: async (sql, params) => ({ rows: numbers((await db.query(sql, params)).rows) }),
          exec: (sql) => db.exec(sql),
          transaction: (fn) =>
            db.transaction((tx: any) =>
              fn(async (sql, params) => ({ rows: numbers((await tx.query(sql, params)).rows) })),
            ),
          close: async () => {
            try {
              if (canonicalDir !== 'memory://') {
                await db.exec('CHECKPOINT').catch(() => {});
              }
            } finally {
              await db.close();
            }
          },
        };
        console.log(`[DB] Embedded PGlite at ${canonicalDir}`);
      }

      await builtDriver.exec(fs.readFileSync(SCHEMA_PATH, 'utf-8'));
      await runMigrations(builtDriver);
      // 18 Dialect guard: CHECKPOINT only applies on file-backed PGlite
      if (builtDriver.dialect === 'pglite' && canonicalDir !== 'memory://') {
        await builtDriver.exec('CHECKPOINT').catch(() => {});
      }
      lockHandle?.touch();

      _driversByDir.set(canonicalDir, {
        driver: builtDriver,
        canonicalDir,
        lockHandle,
        refCount: 1,
      });
      _driver = builtDriver;
      _activeDirKey = canonicalDir;
    } catch (err) {
      try { await builtDriver?.close(); } catch { /* ignore */ }
      lockHandle?.release();
      throw err;
    }
  };

  _initPromise = doInit();
  try {
    await _initPromise;
  } finally {
    _initPromise = null;
  }
}

export async function closeDb(): Promise<void> {
  if (_closePromise) {
    await _closePromise;
    return;
  }
  const dirKey = _activeDirKey;
  if (!dirKey) return;
  const entry = _driversByDir.get(dirKey);
  if (!entry) {
    _driver = null;
    _activeDirKey = null;
    return;
  }

  // 1.4 Only tear down when the last active handle closes; close() is idempotent
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount > 0) return;

  const doClose = async (): Promise<void> => {
    try {
      await entry.driver.close();
    } finally {
      // 1.5 Null handles and release lock strictly AFTER awaits, never before
      entry.lockHandle?.release();
      _driversByDir.delete(dirKey);
      if (_activeDirKey === dirKey) {
        _driver = null;
        _activeDirKey = null;
      }
    }
  };

  _closePromise = doClose();
  try {
    await _closePromise;
  } finally {
    _closePromise = null;
  }
}

function driver(): Driver {
  if (!_driver) throw new Error('[DB] Database not initialized. Call initDb() first.');
  return _driver;
}

export function getDialect(): DbDialect {
  return driver().dialect;
}

/** Runs PGlite CHECKPOINT when on pglite; logs explicit no-op on Postgres (§18). */
export async function checkpointIfPglite(): Promise<void> {
  const d = driver();
  if (d.dialect !== 'pglite') {
    console.info('[DB] Skipping PGlite-only CHECKPOINT on postgres dialect');
    return;
  }
  if (_activeDirKey && _activeDirKey !== 'memory://') {
    await d.exec('CHECKPOINT').catch(() => {});
    _driversByDir.get(_activeDirKey)?.lockHandle?.touch();
  }
}

/**
 * 15 SQL tokenizer: translates unquoted `?` placeholders to `$1, $2…`.
 * Skips `'...'` (with `''` / E`'\\'` escapes), `"..."` identifiers, `$$...$$` / `$tag$...$tag$`,
 * `-- ...` line comments, and nested `/* ... *\/` block comments.
 * Rejects mixing `?` and `$n` positional placeholders in the same query.
 */
export function toPgParams(sql: string): string {
  let out = '';
  let n = 0;
  let sawQ = false;
  let sawDollarParam = false;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // 1. Line comment --
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      const end = nl === -1 ? len : nl + 1;
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    // 2. Block comment /* ... */ (supports nesting)
    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; }
        else if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; }
        else j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // 3. Single-quoted string literal (handle '' and E'...\'' escapes)
    if (ch === "'") {
      // E'...' only when E starts a token: `time'1'` is a typed literal, not an escape string
      const isEsc = i > 0 && (sql[i - 1] === 'e' || sql[i - 1] === 'E') && !(i > 1 && /[A-Za-z0-9_$]/.test(sql[i - 2]));
      let j = i + 1;
      while (j < len) {
        if (isEsc && sql[j] === '\\' && j + 1 < len) { j += 2; continue; }
        if (sql[j] === "'") {
          if (j + 1 < len && sql[j + 1] === "'") { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // 4. Double-quoted identifier
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (j + 1 < len && sql[j + 1] === '"') { j += 2; continue; }
          j++;
          break;
        }
        j++;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // 5. Dollar-quoted string ($tag$...$tag$) OR positional parameter ($1, $2...)
    if (ch === '$') {
      const paramMatch = sql.slice(i).match(/^\$(\d+)\b/);
      if (paramMatch) {
        sawDollarParam = true;
        out += paramMatch[0];
        i += paramMatch[0].length;
        continue;
      }
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, i + tag.length);
        const end = closeIdx === -1 ? len : closeIdx + tag.length;
        out += sql.slice(i, end);
        i = end;
        continue;
      }
    }

    // 6. Placeholder ?
    if (ch === '?') {
      sawQ = true;
      out += `$${++n}`;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  if (sawQ && sawDollarParam) {
    throw new Error('SQL query mixes ? placeholders and $n parameters; use jsonb_exists() instead of ? operator and pick one placeholder style.');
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

/** Runs a multi-statement SQL script as-is (no placeholders). */
export async function dbExec(sql: string): Promise<void> {
  await driver().exec(sql);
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
