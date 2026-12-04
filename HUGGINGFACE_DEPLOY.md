# Deploy on Hugging Face Spaces (free, no card)

One Docker Space runs everything: API, web app, Gmail sync, and the Phase 0 portal checks with headless Chromium.
The database stays on Neon. The root `Dockerfile` and the front matter at the top of `README.md` tell Spaces how to
build and serve it.

**Limits to know:**
- **Sleeps after ~48 h with no visits.** An uptime pinger (step 6) keeps it awake. A sleeping Space runs no
  Gmail sync and no portal checks.
- **The disk is wiped on restart.** That's fine, because all data lives in Neon.
- **Outbound traffic only on ports 80/443/8080.** Neon's normal port 5432 is blocked, so set
  `DATABASE_OVER_WEBSOCKET=true` (Neon's WebSocket driver over 443).
- **Fine for Phase 0 and early testing.** For real users, move to a paid host (Railway, Fly.io, a VPS). The same
  Dockerfile works there.

## 1. Neon database (skip if you have one)
1. Sign up at **neon.tech** (free, no card) → **New project** → pick a region near you.
2. **Dashboard → Connect** → copy the connection string (`postgresql://…neon.tech/neondb?sslmode=require`).
   Use the **non-pooled** string.

## 2. Create the Space
1. Sign up at **huggingface.co** (free, no card).
2. **+ New → Space**:
   - **Space name:** `we-rem`
   - **License:** your choice
   - **SDK:** **Docker** → **Blank**
   - **Hardware:** **CPU basic · Free**
   - **Visibility:** **Public**. A private Space needs a Hugging Face login to open, which breaks Google sign-in
     and the capture script. The code is already public on GitHub. Secrets stay private either way.
3. Click **Create Space**. Your app URL will be `https://<hf-username>-we-rem.hf.space`.

## 3. Secrets (Space → **Settings → Variables and secrets → New secret**)

| Name | Value |
|---|---|
| `DATABASE_URL` | Neon connection string |
| `DATABASE_OVER_WEBSOCKET` | `true` |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` | From `backend/.env` |
| `GMAIL_REDIRECT_URI` | `https://<hf-username>-we-rem.hf.space/api/auth/gmail/callback` |
| `FRONTEND_URL` | `https://<hf-username>-we-rem.hf.space` |
| `TOKEN_ENCRYPTION_KEY` | Same as `backend/.env` |
| `SESSION_SECRET` | 32+ random characters (command below) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET` | Optional; from `backend/.env` |
| `ENABLE_SESSION_LIFE` | `true` (Phase 0) |
| `SESSION_LIFE_TOKEN` | 32+ random characters (command below) |
| `GEMINI_API_KEY` | Optional; from `backend/.env` |
| `ENABLE_BACKGROUND_SYNC` | Optional; `true` = Gmail syncs every 15 min even when nobody opens the app. Off = syncs on use (today's default). The Phase 0 checks run either way. |

Random value (run on your PC, once per secret):
```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 4. Push the code to the Space
1. Hugging Face → **Settings → Access Tokens → Create new token**, type **Write**. Copy it.
2. On your PC, from the repo root:
   ```
   git remote add space https://huggingface.co/spaces/<hf-username>/we-rem
   git push space main
   ```
   When asked, enter your Hugging Face username, and the token as the password. If the Space already has a starter
   commit and the push is rejected, use `git push --force space main` once. That replaces the starter files.
3. Open the Space → **Logs** tab. The first build takes ~5–10 min (it downloads the Playwright base image). It's
   done when the log shows `[Server] Job Tracker API on http://localhost:7860`. With the spike enabled you'll also see
   `[SessionLife] Phase 0 session checks enabled`.
4. Later deploys: `git push space main` again.

**If the log shows a database connection error,** check `DATABASE_URL` (non-pooled string) and that
`DATABASE_OVER_WEBSOCKET` is `true`.

## 5. Point Google (and Telegram) at the new URL
- **Google Cloud → Clients → your OAuth client → Authorized redirect URIs:** add
  `https://<hf-username>-we-rem.hf.space/api/auth/gmail/callback`.
- **Google Cloud → Branding:** privacy policy `https://<hf-username>-we-rem.hf.space/privacy`.
- **Telegram (optional):** open
  `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<hf-username>-we-rem.hf.space/api/telegram/webhook&secret_token=<TELEGRAM_WEBHOOK_SECRET>`.

## 6. Keep it awake
**uptimerobot.com** (free) → **New monitor** → HTTP(s) → URL `https://<hf-username>-we-rem.hf.space/api/health`
→ every **5 minutes**. You'll also get an email if it goes down.

## 7. Phase 0
In `backend/.env` on your PC:
```
SPIKE_API=https://<hf-username>-we-rem.hf.space
SESSION_LIFE_TOKEN=<same as the Space secret>
```
Then follow "Phase 0 runbook" in `PORTAL_VAULT_PLAN.md`, starting with `capture`.
