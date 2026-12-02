-- Phase 1: verified mail-auth detail per message, and a 7-day encrypted raw audit window for low-tier terminal verdicts.
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS auth_result_json TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS raw_sha256 TEXT;

CREATE TABLE IF NOT EXISTS email_raw_audit (
  email_id TEXT PRIMARY KEY REFERENCES email_messages(id) ON DELETE CASCADE,
  raw_enc TEXT NOT NULL,
  key_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_raw_audit_expires ON email_raw_audit(expires_at);
