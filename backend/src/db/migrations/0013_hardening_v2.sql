-- 0013_hardening_v2.sql — PRD WE-REM Hardening v2.0 schema additions (idempotent on Postgres & PGlite)

-- 2.3 Side-state on_hold stored as sticky flag + timestamp (underlying forward status survives)
ALTER TABLE applications ADD COLUMN IF NOT EXISTS on_hold_flag INTEGER NOT NULL DEFAULT 0;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS on_hold_at TEXT;

-- Reconcile existing applications whose status was set to legacy 'on_hold' into sticky on_hold_flag
UPDATE applications
SET on_hold_flag = '1', -- untyped literal: valid whether the column is still INTEGER or already BOOLEAN
    on_hold_at = COALESCE(on_hold_at, status_at, updated_at),
    status = 'under_review'
WHERE status = 'on_hold';

-- 2.6 Split role_closed (explicit employer closure/cancellation) from inactive (went cold / stale)
UPDATE applications a
SET status = 'role_closed'
WHERE a.status = 'inactive'
  AND EXISTS (
    SELECT 1 FROM timeline_events t
    WHERE t.application_id = a.id AND t.canonical_event = 'ROLE_CLOSED'
  );

UPDATE timeline_events
SET new_status = 'role_closed'
WHERE new_status = 'inactive' AND canonical_event = 'ROLE_CLOSED';

UPDATE timeline_events
SET previous_status = 'role_closed'
WHERE previous_status = 'inactive' AND canonical_event = 'ROLE_CLOSED';

-- 2.7 / 4.4 / 4.10 internalDate ordering + head/tail email storage + TOAST quarantine flag
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS internal_date TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS body_tail TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS body_split INTEGER NOT NULL DEFAULT 0;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS body_damaged INTEGER NOT NULL DEFAULT 0;

UPDATE email_messages SET internal_date = received_at WHERE internal_date IS NULL;

-- 6.1 / 6.2 / 11.4 Alternative ingest gateways + token key rotation metadata
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_key_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS forwarding_token TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS imap_config_enc TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_forwarding_token ON users(forwarding_token) WHERE forwarding_token IS NOT NULL;

-- 8.2 / 8.3 Per-device extension tokens + short-lived one-time pairing codes
CREATE TABLE IF NOT EXISTS extension_tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  label        TEXT NOT NULL DEFAULT 'Chrome Extension',
  token_hash   TEXT NOT NULL UNIQUE,
  issued_at    TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ext_tokens_user ON extension_tokens(user_id, revoked_at);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code         TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id    TEXT,
  label        TEXT,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  created_at   TEXT NOT NULL DEFAULT iso_now()
);
