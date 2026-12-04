# Plan: Portal password vault + always-on portal checks

> **Update 2026-12-04:** Oracle Cloud isn't available, so Phase 0 runs inside the existing Render service (see
> "Phase 0 runbook (Render)"). Wherever this plan says "Oracle VM", read "the worker host". That's Render for now,
> and a separate Render worker or a small VM once there are real users. The design (only the worker can decrypt,
> outbound-only worker) is unchanged.

Status: draft, nothing built yet. Date: 2026-12-04.

## Goal

A user saves a career-portal login once. After that, WE-REM checks that portal every ~6 hours **even when the
user's computer is off**, and feeds the result into the same pipeline the extension uses today
(status rules, review queue, timeline, notifications).

## What we already have (reuse, don't rebuild)

| Piece | Where | Used for |
|---|---|---|
| Extension background visits on a schedule | `extension/src/background/service-worker.ts` (`stale-sync` alarm, `visitAndRecord`, `classifyOutcome`) | The "computer on" path; already spots login pages |
| Login-page signal | `extension/src/content/detector.ts` (`LOGIN_PAGE` message) | Knowing when to offer "Save login" |
| Pure extraction code (takes a `Document`) | `extension/src/content/universal-engine.ts`, `content/adapters/*` | Runs unchanged inside the cloud browser |
| Portal sync pipeline | `backend/src/services/portal-sync.service.ts` (`syncExtensionApplications`) | Cloud results go here, same payload as the extension |
| "Which portals are due" query | `GET /api/extension/due` in `backend/src/routes/extension.ts` | Basis for the job scheduler |
| AES-256-GCM + key ring | `backend/src/utils/crypto.ts` | Pattern for envelope encryption |
| Telegram + in-app alerts | `backend/src/services/notification.service.ts` | "Portal needs you" alerts |
| `cookies` optional permission | `extension/manifest.json` | Capturing session cookies |

## Architecture

```
 Extension (user's browser)            Render (existing API + Neon DB)           Oracle Always Free VM (new)
 ───────────────────────────           ───────────────────────────────           ──────────────────────────
 "Save login?" ─ encrypt with ───────▶ stores ciphertext only (can't read it)
 worker PUBLIC key                     portal_accounts / portal_jobs tables
                                       scheduler creates jobs every ~6h    ◀──── worker polls: claim job (HTTPS, outbound only)
                                                                           ────▶ job + ciphertext
                                                                                  decrypt with PRIVATE key (only here)
                                                                                  Playwright: cookies → page → (login once) → extract
                                       syncExtensionApplications()        ◀──── results + new cookies (re-encrypted)
                                       alerts via Telegram / in-app
```

### Key decision: only the Oracle VM can decrypt

The extension encrypts the password and cookies with the **worker's public key**: RSA-OAEP wraps a random AES-256-GCM
key, and the data is encrypted with that AES key. Render and Neon store ciphertext they cannot open, so a leak of the
database or the API server does not leak passwords. The private key lives only on the VM (root-only file, mode 600).

The VM opens **no inbound ports** except SSH (key-only). It only makes outbound HTTPS calls to the API.

## Data model (migration `0018_portal_vault.sql`)

```sql
CREATE TABLE IF NOT EXISTS portal_accounts (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host            TEXT NOT NULL,              -- e.g. company.wd5.myworkdayjobs.com
  login_url       TEXT NOT NULL,
  status_url      TEXT,                       -- "My applications" page
  username        TEXT NOT NULL,
  secret_ct       TEXT,                       -- sealed password (worker key); NULL = cookies-only
  session_ct      TEXT,                       -- sealed cookies (worker key)
  key_id          TEXT NOT NULL,              -- which worker key sealed it (rotation)
  state           TEXT NOT NULL DEFAULT 'connected',
  -- connected | session_ok | needs_login | mfa_required | captcha_required | bad_password | paused | blocked
  last_check_at   TEXT, last_ok_at TEXT, last_login_attempt_at TEXT,
  next_check_at   TEXT,
  fail_count      INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (user_id, host, username)
);

CREATE TABLE IF NOT EXISTS portal_jobs (
  id                 TEXT PRIMARY KEY,
  portal_account_id  TEXT NOT NULL REFERENCES portal_accounts(id) ON DELETE CASCADE,
  user_id            TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'queued',  -- queued | running | done | failed | needs_user | cancelled
  outcome            TEXT,                            -- session_ok | logged_in | mfa | captcha | bad_password | layout_changed | portal_down
  claimed_at TEXT, finished_at TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  apps_seen INTEGER, apps_changed INTEGER, error TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_portal_job_open ON portal_jobs(portal_account_id) WHERE state IN ('queued','running');

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, user_id TEXT, actor TEXT NOT NULL,   -- user | worker | system
  action TEXT NOT NULL, resource_id TEXT, at TEXT NOT NULL, meta TEXT
);
```

No Redis/BullMQ: jobs are claimed with `SELECT … FOR UPDATE SKIP LOCKED`. The partial unique index stops two
open jobs for one account.

## API

User-facing (session or extension token):

| Method | Path | Does |
|---|---|---|
| GET | `/api/vault/worker-key` | Worker public key + `key_id` (for the extension to encrypt) |
| POST | `/api/vault/accounts` | Save login (ciphertext only) and optional cookies; queues a first check |
| PUT | `/api/vault/accounts/:id` | Update password / refresh cookies |
| PATCH | `/api/vault/accounts/:id` | Pause / resume |
| DELETE | `/api/vault/accounts/:id` | Delete login, cookies and jobs |
| GET | `/api/vault/accounts` | List (never returns secrets) + state + last/next check |
| POST | `/api/vault/accounts/:id/check-now` | Manual check (rate-limited) |

Worker-only (`/api/worker/*`, mounted **before** `requireUser`, own auth):

| Method | Path | Does |
|---|---|---|
| POST | `/api/worker/claim` | Claim up to N due jobs; returns account + ciphertext |
| POST | `/api/worker/jobs/:id/result` | Applications payload (same shape as `/api/extension/sync`), new sealed cookies, outcome |
| POST | `/api/worker/heartbeat` | Liveness, for an "is the worker up" check |

Worker auth: `Authorization: Bearer <WORKER_TOKEN>` (long random secret, constant-time compare) **and** an
HMAC signature of the body with a timestamp (reject if older than 5 min). Every claim and result writes an
`audit_log` row.

## Worker (new folder `worker/`)

- Node 20 + Playwright Chromium (linux arm64 works on Ampere), run under `systemd` with auto-restart.
- Loop every 60 s: `claim` → run each job → post `result`. One browser process, **one fresh context per
  account**, closed after the job. Max 2 jobs at once (enough for many users; fits easily in free RAM).
- Per job:
  1. Load sealed cookies into a new context; open `status_url`.
  2. Check that the user is really logged in, using a portal-specific sign such as the "My applications" heading. Never trust that a cookie exists.
  3. Not logged in → if `secret_ct` exists **and** no login attempt in the last 24 h → fill username/password once.
  4. Verification code / CAPTCHA / "unusual activity" / wrong password → stop, report outcome, no retry.
  5. Inject the extraction bundle (new esbuild entry `extension/src/worker-entry.ts` exposing
     `extractUniversalApplications` and the adapters on `window`) and run it on the page.
  6. Post results + freshly sealed cookies. Zero rows or a changed page layout → `layout_changed`, nothing applied
     (the existing hold-on-shape-change rule still guards the backend).
- Login steps per portal live in `worker/logins/<portal>.ts` (Workday first). Generic fallback: one
  `input[type=email|text]` + `input[type=password]` + submit.
- Logs: job id, host, outcome, timing. **Never** usernames, passwords, cookies or page text.

## Scheduler (backend)

- In the existing monitor loop: every 10 min, insert a `portal_jobs` row for accounts with `next_check_at <= now`
  and state in (`connected`, `session_ok`, `needs_login`).
- `next_check_at = now + 6h ± 45 min` jitter. At most 1 job per host per minute across all users.
- After the result: `session_ok`/`logged_in` → reset `fail_count`. Transient failure → back off 1h, 2h, 4h (max 24h).
  `mfa_required` / `captcha_required` / `bad_password` → stop scheduling, alert the user.
  3 `layout_changed` in a row → `blocked`, alert the operator.

## Extension changes

1. When `LOGIN_PAGE` is followed by a successful dashboard on a supported host, show **"Save this login to
   WE-REM?"**. That form is our own extension-controlled popup. We never read the portal's login fields
   silently.
2. Encrypt with the worker public key in the extension (WebCrypto RSA-OAEP + AES-GCM), POST to `/api/vault/accounts`,
   then wipe the values from memory.
3. On every normal visit where the user is logged in, re-send sealed cookies (`chrome.cookies.getAll` for that host;
   needs the existing optional `cookies` permission). This quietly repairs expired cloud sessions.
4. Popup: list saved logins with their state; "Update password" and "Delete" buttons.

## Frontend changes

- **Settings → Saved portal logins**: host, username, state badge, last OK check, next check, Check now,
  Pause, Update password, Delete.
- **NeedsAttention** gets "Portal X needs you to log in once" items.
- **Privacy page**: what the vault stores, that only the worker can decrypt, how to delete.

## Oracle Cloud setup (one time) — not used for now, kept for reference

1. Create an Always Free account. Pick a home region with free Ampere capacity. You can't change the region later.
2. Compute → VM: shape `VM.Standard.A1.Flex`, 1 OCPU / 6 GB is plenty. Image: Ubuntu 24.04 (arm64).
3. Network: security list allows **inbound 22 only** (from your IP if possible). No other inbound.
4. `sudo apt update && sudo apt install -y nodejs npm` (or NodeSource Node 20), then in `worker/`:
   `npm ci && npx playwright install --with-deps chromium`.
5. Create the worker key pair on the VM. Upload only the **public** key to the backend env (`WORKER_PUBLIC_KEY`,
   `WORKER_KEY_ID`). The private key stays at `/etc/werem/worker.key` (root, 600).
6. `/etc/werem/worker.env`: `API_URL`, `WORKER_TOKEN`, `WORKER_HMAC_SECRET`. `systemd` unit with `Restart=always`.
7. Turn on unattended security upgrades.
8. **Idle reclaim:** Oracle may reclaim Always Free VMs that stay near-idle for 7 days. To prevent that, upgrade the
   account to Pay-As-You-Go (Always Free resources stay free) and set a $1 budget alert. Confirm the current rules
   when signing up.

## Security checklist (before anyone but you stores a password)

- [ ] Only the VM holds the private key. Render/Neon never see plaintext.
- [ ] No API returns `secret_ct`/`session_ct` except `/api/worker/claim`.
- [ ] Every decrypt is in `audit_log`. The user can see "last used by worker at …".
- [ ] One password login per account per 24 h. Never retry `bad_password`.
- [ ] Stop on MFA/CAPTCHA/anti-bot pages. No proxies, no fingerprint tricks.
- [ ] Logs scrubbed: test that a known password never appears in worker or API logs.
- [ ] Tenancy self-check extended: user A cannot list, update, delete or check user B's portal accounts.
- [ ] "Delete my data" removes `portal_accounts`, `portal_jobs`, and the user's `audit_log` rows.
- [ ] Key rotation: new key pair → `key_id`; the extension re-seals on next visit; old key kept until no rows use it.
- [ ] Per-portal kill switch (env list of blocked hosts).

## Phases

| # | Phase | Done when |
|---|---|---|
| 0 | **Spike (1 week)**: checks inside the Render service, your own Workday accounts captured from your PC | We know how long sessions last from a cloud IP and whether password login triggers verification |
| 1 | Migration 0018, vault + worker API, sealing helpers, tenancy self-check | Can save, list, delete; ciphertext only in DB |
| 2 | Worker on the worker host: claim loop, cookie restore, logged-in check, extraction bundle, result post | A real Workday account updates with your laptop off |
| 3 | Password fallback + lockout guard + MFA/CAPTCHA stop + Telegram alerts | Expired session → one login or one alert, never more |
| 4 | Extension "Save login" + cookie refresh; Settings page; NeedsAttention; Privacy text | You can do it all from the UI |
| 5 | More portals one at a time (SmartRecruiters, iCIMS, then cookie-only Amazon/Microsoft), each after its own test | Each portal has a passing check before it's enabled |

Go/no-go after Phase 0: if cookies die within hours from the cloud IP **and** password login always asks for a code,
stop at the extension-only path (computer on) and skip Phases 2–3.

## Phase 0 runbook (Render)

The checks run inside the existing Render service, so the test runs where users' checks will run later.

**Code:**
- `backend/src/services/session-life.service.ts`: the checks, every 6 h
- `backend/src/routes/spike.ts`: `/api/spike/*`, operator token only
- `backend/eval/probe/session-life.ts`: the client you run on your PC

**Storage:** captured sessions live in Neon (`spike_sessions`, encrypted with `TOKEN_ENCRYPTION_KEY`), and every
check is a row in `spike_checks`. Results never contain page text or passwords.

**Questions to answer:**
1. How long does a session last when replayed from Render's datacenter IP, with and without refreshing the cookies
   after each check?
2. Does a password login from Render get a code or CAPTCHA?

### One-time setup
1. Make a token (32+ characters):
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
2. Render dashboard → your service → **Environment**:
   - set `ENABLE_SESSION_LIFE` = `true`
   - set `SESSION_LIFE_TOKEN` = the token
   - set `PLAYWRIGHT_BROWSERS_PATH` = `0`

   Deploy. The build log should end with Chromium Headless Shell downloading.
3. On your PC, in `backend/.env`, add `SPIKE_API=https://<your-app>.onrender.com` and the same `SESSION_LIFE_TOKEN`.

### Run
All commands run from `backend/` on your PC:

| Step | Command |
|---|---|
| Capture each Workday account. A browser opens; log in yourself and open "My applications". This uploads `acme` (refreshed after each good check) and `acme.raw` (never refreshed). | `npx ts-node --transpile-only eval/probe/session-life.ts capture acme https://acme.wd5.myworkdayjobs.com/en-US/External/userHome` |
| First check straight away. All should be `ok`; `login` already means the portal ties sessions to IP or device. | `... session-life.ts check-now` |
| Password test, once per account. It asks for the password, sends it once to your server, and never stores it. | `... session-life.ts login-test acme <url> you@example.com` |
| Any time, and after 7 days | `... session-life.ts report` |
| When finished. Then set `ENABLE_SESSION_LIFE` to off. | `... session-life.ts wipe` |

After that, Render checks every live session every 6 h by itself. The schedule is kept in the database, so deploys
and restarts don't reset it. A session that hits `login` or `challenge` is never visited again.

### Watch for
- **Memory:** Starter has 512 MB. Chromium runs one session at a time and closes after each. If Render restarts the
  service for running out of memory, Phase 0 needs a bigger plan or a separate worker. That is a result too.
- **Chromium won't start** (`error` rows that mention missing libraries): Render's native runtime lacks a system
  library. Switch the service to Docker, with an image based on `mcr.microsoft.com/playwright`.
- **Bot protection:** a dev-machine test against NVIDIA's Workday (2026-12-04) got a "Security Check" page (HTTP
  429) after a handful of automated visits within minutes. Stick to one visit per 6 h and never hammer
  `check-now`.
- **Hint:** the cookie Workday set on a logged-out visit expired after 30 min. If logged-in sessions do the same,
  refreshed sessions will also die between 6 h checks.

### Decision rule

| Result | Go forward with |
|---|---|
| Refreshed session survives the week | Plan as written (cookies first, password rarely) |
| Sessions die but `login-test` is `ok` | Password login on every check, once per day per account at most |
| Sessions die and `login-test` is `challenge` | Stop: extension-only path (computer on) |

When the test ends, drop the `spike_*` tables and delete `ENABLE_SESSION_LIFE` and `SESSION_LIFE_TOKEN`.

## Tests

- `backend/src/services/vault.selfcheck.ts`: seal/open round trip, wrong key fails, tampered ciphertext fails.
- Tenancy self-check additions (see checklist).
- Scheduler self-check: jitter, backoff, no job after `mfa_required`, one open job per account.
- Worker: fixture HTML pages (logged-in, login form, MFA page, empty list) → expected outcome, run in CI without
  network.

## Not in scope

LinkedIn, Greenhouse/Lever logins (no password / not needed; Gmail covers them), reading MFA codes from Gmail,
residential proxies, Next.js/NestJS/Prisma/BullMQ migration.
