-- Phase 0 spike (PORTAL_VAULT_PLAN.md): replayed portal sessions and their check results.
-- Throwaway: drop both tables when the spike ends. Cookies are AES-GCM encrypted with TOKEN_ENCRYPTION_KEY.
CREATE TABLE IF NOT EXISTS spike_sessions (
  name         TEXT PRIMARY KEY,
  url          TEXT NOT NULL,
  refresh      BOOLEAN NOT NULL,
  captured_at  TEXT NOT NULL,
  state_enc    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spike_checks (
  id                  TEXT PRIMARY KEY,
  at                  TEXT NOT NULL,
  name                TEXT NOT NULL,
  host                TEXT NOT NULL,
  outcome             TEXT NOT NULL,
  apps                INTEGER NOT NULL,
  path                TEXT NOT NULL,
  ms                  INTEGER NOT NULL,
  cookie_expires_min  TEXT,
  error               TEXT
);
CREATE INDEX IF NOT EXISTS idx_spike_checks_name ON spike_checks(name, at);
