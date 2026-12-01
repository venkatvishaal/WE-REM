// Shows what rebuilding through the evidence pipeline would change, on a COPY of the local database.
// Your real data is not touched. Run: npx ts-node --transpile-only src/scripts/rebuild-dry-run.ts
// (stop the backend first: PGlite allows one process at a time)
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initDb, dbAll, closeDb } from '../db/database';
import { rebuildFromEmails } from '../services/parser.service';

// Set after imports, but read only when the functions run
process.env.DATABASE_URL = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GEMINI_API_KEY = ''; // the dry run makes no model calls


const SRC = path.resolve(__dirname, '../../data/pglite');

(async () => {
  if (!fs.existsSync(SRC)) throw new Error(`No local database at ${SRC}`);
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'jt-dryrun-'));
  fs.cpSync(SRC, copy, { recursive: true });
  fs.rmSync(path.join(copy, 'postmaster.pid'), { force: true }); // stale lock from the last run, copy only
  console.log(`Working on a copy: ${copy}`);

  // Opening the copy applies the new schema and the legacy status mapping
  await initDb(copy);
  const users = await dbAll<{ id: string }>('SELECT id FROM users');
  for (const { id: userId } of users) {
    const snap = async () => new Map((await dbAll<any>(
      'SELECT id, company_name, job_title, status FROM applications WHERE user_id = ?', [userId],
    )).map((a) => [`${a.company_name.toLowerCase()}|${a.job_title.toLowerCase()}`, a]));
    const count = async () => Object.fromEntries((await dbAll<any>(
      'SELECT status, COUNT(*) AS n FROM applications WHERE user_id = ? GROUP BY status ORDER BY n DESC', [userId],
    )).map((r) => [r.status, r.n]));

    const before = await snap();
    const beforeCounts = await count();
    const res = await rebuildFromEmails(userId);
    const after = await snap();
    const afterCounts = await count();
    const reviews = await dbAll<any>(`SELECT kind, COUNT(*) AS n FROM review_items WHERE user_id = ? AND status = 'open' GROUP BY kind`, [userId]);

    console.log(`\nUser ${userId.slice(0, 8)}…  emails replayed: ${res.total} (${res.parsed} job-related)`);
    console.log('Status        before → after');
    for (const s of [...new Set([...Object.keys(beforeCounts), ...Object.keys(afterCounts)])]) {
      console.log(`  ${s.padEnd(14)}${String(beforeCounts[s] || 0).padStart(4)} → ${afterCounts[s] || 0}`);
    }
    console.log(`  ${'TOTAL'.padEnd(14)}${String(before.size).padStart(4)} → ${after.size}`);

    const gone = [...before.keys()].filter((k) => !after.has(k));
    const added = [...after.keys()].filter((k) => !before.has(k));
    const changed = [...before.keys()].filter((k) => after.has(k) && after.get(k).status !== before.get(k).status);
    const show = (title: string, keys: string[], fmt: (k: string) => string) => {
      console.log(`\n${title}: ${keys.length}`);
      keys.slice(0, 40).forEach((k) => console.log(`  - ${fmt(k)}`));
      if (keys.length > 40) console.log(`  … and ${keys.length - 40} more`);
    };
    show('Would disappear', gone, (k) => `${before.get(k).company_name} · ${before.get(k).job_title} (${before.get(k).status})`);
    show('Would be new', added, (k) => `${after.get(k).company_name} · ${after.get(k).job_title} (${after.get(k).status})`);
    show('Status would change', changed, (k) => `${before.get(k).company_name} · ${before.get(k).job_title}: ${before.get(k).status} → ${after.get(k).status}`);
    console.log(`\nWaiting in the Review page: ${reviews.map((r) => `${r.n} ${r.kind}`).join(', ') || 'none'}`);
  }
  await closeDb();
  fs.rmSync(copy, { recursive: true, force: true });
  console.log('\nDry run only: the copy was deleted; your data is unchanged.');
})().catch((e) => { console.error(e); process.exit(1); });
