import assert from 'assert';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalizeDataDir, closeDb, dbAll, dbGet, dbRun, initDb, PGliteLockError, resolveLockMechanism } from './database';

async function runRaceWorker(): Promise<void> {
  const dir = process.argv[process.argv.indexOf('--dir') + 1];
  const holdMs = Number(process.argv[process.argv.indexOf('--hold-ms') + 1] || '120');
  const writeRow = process.argv.includes('--write-row');
  const wedgeMs = process.argv.includes('--wedge-ms') ? Number(process.argv[process.argv.indexOf('--wedge-ms') + 1]) : 0;
  try {
    await initDb(dir);
    process.stdout.write(`LOCKED:${process.pid}\n`);
    if (writeRow) {
      await dbRun(`CREATE TABLE IF NOT EXISTS lock_probe (pid INT NOT NULL, ts TEXT NOT NULL)`);
      await dbRun(`INSERT INTO lock_probe (pid, ts) VALUES (?, ?)`, [process.pid, new Date().toISOString()]);
    }
    // Wedged holder: block the event loop so no heartbeat fires
    if (wedgeMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wedgeMs);
    await new Promise((r) => setTimeout(r, holdMs));
    await closeDb();
    process.stdout.write(`RELEASED:${process.pid}\n`);
    process.exit(0);
  } catch (err: any) {
    if (err instanceof PGliteLockError || err?.name === 'PGliteLockError') {
      process.stdout.write(`CONTENDED:${process.pid}\n`);
      process.exit(2);
    }
    process.stderr.write(`WORKER_ERR:${err?.stack || err}\n`);
    process.exit(1);
  }
}

async function runParentTests(): Promise<void> {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-lock-test-'));
  console.log('[Selfcheck] Running PGlite lock & quarantine checks in', tmpBase);

  try {
    // 1.1 Production guard: PGlite refused in production without ALLOW_PGLITE_SINGLE_USER=1
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevAllow = process.env.ALLOW_PGLITE_SINGLE_USER;
    delete process.env.DATABASE_URL;
    delete process.env.ALLOW_PGLITE_SINGLE_USER;
    process.env.NODE_ENV = 'production';
    let prodRejected = false;
    try {
      await initDb(path.join(tmpBase, 'prod-guard'));
    } catch (e: any) {
      prodRejected = /DATABASE_URL is required in production/i.test(e?.message || '');
    }
    assert.strictEqual(prodRejected, true, '1.1 must reject PGlite in production without ALLOW_PGLITE_SINGLE_USER=1');
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
    if (prevAllow !== undefined) process.env.ALLOW_PGLITE_SINGLE_USER = prevAllow;
    console.log('  [PASS] 1.1 Production DATABASE_URL guard');

    // 1.4 & 1.5 Refcounted single driver in-process & idempotent closeDb()
    const refDir = path.join(tmpBase, 'refcount-db');
    await initDb(refDir);
    await initDb(refDir);
    await closeDb(); // decrements refCount from 2 -> 1; must stay alive
    const stillOpen = await dbGet<{ ok: number }>('SELECT 1 AS ok');
    assert.strictEqual(stillOpen?.ok, 1, '1.4 First closeDb() must not close shared in-process driver');
    await closeDb(); // decrements 1 -> 0; closes + removes lock
    await closeDb(); // idempotent third call
    assert.strictEqual(fs.existsSync(path.join(refDir, '.jt-lock')), false, '1.5 .jt-lock removed on final close');
    console.log('  [PASS] 1.4/1.5 Refcounted in-process driver & idempotent closeDb');

    // 1.7 Canonical path + 1.2 Live PID lock refusal naming PID & command
    const realTarget = path.join(tmpBase, 'canonical-real');
    fs.mkdirSync(realTarget, { recursive: true });
    const aliasDir = path.join(tmpBase, 'canonical-alias');
    let aliasCreated = false;
    try {
      fs.symlinkSync(realTarget, aliasDir, 'junction');
      aliasCreated = true;
    } catch {
      // Fallback if filesystem denies junctions/symlinks
    }
    if (aliasCreated) {
      assert.strictEqual(
        canonicalizeDataDir(aliasDir),
        canonicalizeDataDir(realTarget),
        '1.7 Symlink/junction alias must canonicalize to the same realpath',
      );
    }

    const holderProc = spawn(
      process.execPath,
      [__filename, '--race-worker', '--dir', realTarget, '--hold-ms', '4000'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Holder timed out')), 30000);
      holderProc.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED:')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      holderProc.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Holder exited unexpectedly with code ${code}`));
      });
    });

    let caughtLockErr: any = null;
    try {
      await initDb(aliasCreated ? aliasDir : realTarget);
    } catch (e) {
      caughtLockErr = e;
    }
    assert.ok(caughtLockErr instanceof PGliteLockError, '1.2 Live holder must trigger PGliteLockError');
    assert.ok(
      String(caughtLockErr.message).includes(String(holderProc.pid)),
      '1.2 Lock error message must name live PID',
    );
    holderProc.kill('SIGKILL');
    await new Promise((r) => holderProc.once('exit', r));
    console.log('  [PASS] 1.2/1.7 Canonical symlink lock & live-PID refusal');

    // 5 Wedged holder (event loop blocked, no heartbeat for 45 s) keeps the lock; once killed it is reclaimed
    const wedgeDir = path.join(tmpBase, 'wedge-db');
    const wedged = spawn(process.execPath, [__filename, '--race-worker', '--dir', wedgeDir, '--hold-ms', '100', '--wedge-ms', '60000'], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Wedged holder timed out')), 30000);
      wedged.stdout.on('data', (c) => { if (String(c).includes('LOCKED:')) { clearTimeout(t); resolve(); } });
    });
    await new Promise((r) => setTimeout(r, 45_000));
    let wedgeErr: any = null;
    try { await initDb(wedgeDir); } catch (e) { wedgeErr = e; }
    assert.ok(wedgeErr instanceof PGliteLockError, '5 wedged-but-alive holder keeps the lock after 45 s');
    assert.ok(/heartbeat (4\d|5\d) s old/.test(String(wedgeErr.message)), `5 refusal shows the stale heartbeat: ${wedgeErr?.message}`);
    wedged.kill('SIGKILL');
    await new Promise((r) => wedged.once('exit', r));
    await initDb(wedgeDir);
    await closeDb();
    console.log('  [PASS] 5 Wedged holder keeps lock; killed holder reclaimed');

    // 1.6 / 12 / 13 Corrupt directory quarantine strips inherited locks & writes QUARANTINED.json
    const corruptDir = path.join(tmpBase, 'corrupt-db');
    fs.mkdirSync(path.join(corruptDir, 'global'), { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'PG_VERSION'), 'BAD_CORRUPT_VERSION', 'utf-8');
    fs.writeFileSync(path.join(corruptDir, 'global', 'pg_control'), Buffer.alloc(64, 0xff));
    await initDb(corruptDir);
    const parentFiles = fs.readdirSync(tmpBase);
    const quarantined = parentFiles.find((f) => f.startsWith('corrupt-db.corrupt.'));
    assert.ok(quarantined, '1.6 Corrupt directory must be quarantined to *.corrupt.<ts>, never silently wiped');
    const quarantinedPath = path.join(tmpBase, quarantined);
    assert.strictEqual(fs.existsSync(path.join(quarantinedPath, '.jt-lock')), false, '13 quarantined copy must not inherit .jt-lock');
    const qMeta = JSON.parse(fs.readFileSync(path.join(quarantinedPath, 'QUARANTINED.json'), 'utf-8'));
    assert.ok(qMeta.originalPath && qMeta.timestamp && qMeta.reason && qMeta.firstPanicLine, '13 QUARANTINED.json carries provenance');
    await closeDb();
    console.log('  [PASS] 1.6/12/13 Corrupt quarantine stripped .jt-lock + wrote QUARANTINED.json ->', quarantined);

    // 8 / 10 / 11 Hardlink probe vs --force-wx, PID reuse, unreadable start escape (JT_LOCK_FORCE=1), remote host (JT_LOCK_REMOTE=1)
    const lockAdvDir = path.join(tmpBase, 'lock-adv');
    fs.mkdirSync(lockAdvDir, { recursive: true });
    const probedMech = resolveLockMechanism(lockAdvDir);
    assert.ok(probedMech === 'hardlink' || probedMech === 'wx', `10 probed mechanism must be hardlink or wx, got ${probedMech}`);
    process.env.JT_FORCE_WX = '1';
    assert.strictEqual(resolveLockMechanism(lockAdvDir), 'wx', '10 JT_FORCE_WX skips probe and uses wx');
    delete process.env.JT_FORCE_WX;

    // 8 PID reuse check: stored lock with own PID (alive!) but stale pidStartMs differs >2s -> reclaims automatically
    const reusedLockFile = path.join(lockAdvDir, '.jt-lock');
    fs.writeFileSync(reusedLockFile, JSON.stringify({
      pid: process.pid,
      pidStartMs: Date.now() - 3600_000,
      startedAt: new Date(Date.now() - 3600_000).toISOString(),
      hostname: os.hostname(),
      command: 'old-recycled-proc',
      nonce: 'reused-nonce',
    }));
    await initDb(lockAdvDir);
    await closeDb();

    // 8 Missing pidStartMs on live PID refuses and names JT_LOCK_FORCE=1; JT_LOCK_FORCE=1 reclaims with forcedAt + forcedPid
    fs.writeFileSync(reusedLockFile, JSON.stringify({
      pid: process.pid,
      pidStartMs: null,
      startedAt: new Date().toISOString(),
      hostname: os.hostname(),
      command: 'mystery-proc',
      nonce: 'unreadable-start',
    }));
    let forceNamed = false;
    try {
      await initDb(lockAdvDir);
    } catch (e: any) {
      forceNamed = /JT_LOCK_FORCE=1/.test(e?.message || '');
    }
    assert.strictEqual(forceNamed, true, '8 unreadable pidStartMs on live PID must name JT_LOCK_FORCE=1');
    let ageNamed = '';
    try { await initDb(lockAdvDir); } catch (e: any) { ageNamed = e?.message || ''; }
    assert.ok(/held by PID \d+ .*heartbeat \d+ s old, lock \d+ s old/.test(ageNamed), `5 refusal names PID, heartbeat age and lock age: ${ageNamed}`);

    // 5 Tie-break: live PID, unreadable start time, heartbeat silent >60 s -> reclaimable
    const past = new Date(Date.now() - 61_000);
    fs.utimesSync(reusedLockFile, past, past);
    await initDb(lockAdvDir);
    await closeDb();
    fs.writeFileSync(reusedLockFile, JSON.stringify({
      pid: process.pid, pidStartMs: null, startedAt: new Date().toISOString(),
      hostname: os.hostname(), command: 'mystery-proc', nonce: 'unreadable-start',
    }));
    process.env.JT_LOCK_FORCE = '1';
    await initDb(lockAdvDir);
    const forcedPayload = JSON.parse(fs.readFileSync(reusedLockFile, 'utf-8'));
    assert.ok(forcedPayload.forcedAt && forcedPayload.forcedPid === process.pid, '8 forced reclaim records forcedAt and forcedPid');
    delete process.env.JT_LOCK_FORCE;
    await closeDb();

    // 11 Remote hostname check: skips local liveness, refuses naming "held by <hostname>", JT_LOCK_REMOTE=1 reclaims
    fs.writeFileSync(reusedLockFile, JSON.stringify({
      pid: 99999999,
      startedAt: new Date().toISOString(),
      hostname: 'remote-node-42',
      command: 'node remote',
      nonce: 'remote-nonce',
    }));
    let remoteErr = '';
    try {
      await initDb(lockAdvDir);
    } catch (e: any) {
      remoteErr = e?.message || '';
    }
    assert.ok(remoteErr.includes('held by remote-node-42'), '11 remote lock error must say "held by <hostname>"');
    process.env.JT_LOCK_REMOTE = '1';
    await initDb(lockAdvDir);
    delete process.env.JT_LOCK_REMOTE;
    await closeDb();
    console.log('  [PASS] 8/9/10/11 PID reuse, unreadable-start JT_LOCK_FORCE=1, wx probe & remote-host lock checks');

    // 1.7 E2E race: spawn ~200 racing processes across waves, SIGKILL half, assert max 1 simultaneous owner & zero corruption
    const raceDir = path.join(tmpBase, 'race-200');
    await initDb(raceDir);
    await dbRun(`CREATE TABLE IF NOT EXISTS lock_probe (pid INT NOT NULL, ts TEXT NOT NULL)`);
    await closeDb();

    const TOTAL = 200;
    const WAVE_SIZE = 40;
    let activeOwners = 0;
    let maxOwners = 0;
    let lockedCount = 0;
    let contendedCount = 0;
    let errorCount = 0;

    for (let offset = 0; offset < TOTAL; offset += WAVE_SIZE) {
      const wavePromises: Promise<void>[] = [];
      for (let i = 0; i < WAVE_SIZE; i++) {
        const idx = offset + i;
        const shouldKill = idx % 2 === 1; // SIGKILL half of the 200 processes
        wavePromises.push(
          new Promise<void>((resolve) => {
            const child = spawn(
              process.execPath,
              [__filename, '--race-worker', '--dir', raceDir, '--hold-ms', '80', '--write-row'],
              { stdio: ['ignore', 'pipe', 'pipe'] },
            );
            let childLocked = false;
            child.stdout.on('data', (d) => {
              const txt = String(d);
              for (const line of txt.split(/\r?\n/)) {
                if (line.startsWith('LOCKED:')) {
                  childLocked = true;
                  lockedCount++;
                  activeOwners++;
                  if (activeOwners > maxOwners) maxOwners = activeOwners;
                  if (shouldKill) {
                    setTimeout(() => {
                      try { process.kill(child.pid!, 'SIGKILL'); } catch { /* already exited */ }
                    }, 15);
                  }
                } else if (line.startsWith('RELEASED:')) {
                  if (childLocked) {
                    activeOwners = Math.max(0, activeOwners - 1);
                    childLocked = false;
                  }
                } else if (line.startsWith('CONTENDED:')) {
                  contendedCount++;
                }
              }
            });
            child.stderr.on('data', (d) => {
              const txt = String(d);
              if (txt.includes('WORKER_ERR:')) errorCount++;
            });
            if (shouldKill) {
              // Also kill some contenders mid-election/boot
              setTimeout(() => {
                try { process.kill(child.pid!, 'SIGKILL'); } catch { /* ignore */ }
              }, 30 + (idx % 5) * 15);
            }
            child.on('exit', () => {
              if (childLocked) {
                activeOwners = Math.max(0, activeOwners - 1);
                childLocked = false;
              }
              resolve();
            });
          }),
        );
      }
      await Promise.all(wavePromises);
    }

    assert.strictEqual(maxOwners, 1, `Expected max 1 simultaneous lock owner, saw ${maxOwners}`);
    assert.strictEqual(errorCount, 0, `Expected 0 unexpected worker errors, saw ${errorCount}`);

    // Verify stale lock from any SIGKILLed holder reclaims cleanly and zero corruption occurred
    await initDb(raceDir);
    const corruptRaceDirs = fs.readdirSync(tmpBase).filter((f) => f.startsWith('race-200.corrupt.'));
    assert.strictEqual(corruptRaceDirs.length, 0, 'Zero corruption allowed after 200-process SIGKILL race');
    const rows = await dbAll<{ pid: number }>('SELECT pid FROM lock_probe');
    assert.ok(rows.length >= 1 && lockedCount >= 1, 'At least one racing process must acquire lock cleanly');
    const migRows = await dbAll<{ id: string }>('SELECT id FROM schema_migrations');
    assert.ok(migRows.some((r) => r.id.startsWith('0013_')), '13.2 schema_migrations recorded 0013_hardening_v2.sql');
    await closeDb();

    console.log(
      `  [PASS] 1.7 200-process SIGKILL race: locked=${lockedCount}, contended=${contendedCount}, maxOwners=${maxOwners}, committedRows=${rows.length}, zeroCorruption=true`,
    );
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

if (process.argv.includes('--race-worker')) {
  runRaceWorker();
} else {
  runParentTests().catch((err) => {
    console.error('[Selfcheck] FAILED:', err);
    process.exit(1);
  });
}
