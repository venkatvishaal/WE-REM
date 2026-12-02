-- 0014_booleans_and_hardening.sql — PRD hardening items 16, 19, 21, 25, 28, 29
-- Converts all integer flag columns to native BOOLEAN on Postgres & PGlite safely,
-- and adds ingest clock/DKIM metadata, body_lost flag, merged_from lineage, and pairing code hashes.

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('users', 'reconnect_reminded'),
      ('applications', 'needs_review'),
      ('applications', 'on_hold_flag'),
      ('timeline_events', 'is_user_corrected'),
      ('email_messages', 'parsed'),
      ('email_messages', 'body_split'),
      ('email_messages', 'body_damaged'),
      ('notifications', 'read')
    ) AS t(tbl, col)
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = rec.tbl
        AND column_name = rec.col
        AND data_type <> 'boolean'
    ) THEN
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP DEFAULT', rec.tbl, rec.col);
      EXECUTE format(
        'ALTER TABLE %I ALTER COLUMN %I TYPE BOOLEAN USING (COALESCE(%I, 0) <> 0)',
        rec.tbl, rec.col, rec.col
      );
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET DEFAULT FALSE', rec.tbl, rec.col);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET NOT NULL', rec.tbl, rec.col);
    END IF;
  END LOOP;
END $$;

-- 19 / 21 / 25 Ingest clock source, mail authentication tier, and permanent missing-body flag
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS internal_date_source TEXT NOT NULL DEFAULT 'gmail';
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS auth_tier TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS dkim_result TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS arc_result TEXT;
ALTER TABLE email_messages ADD COLUMN IF NOT EXISTS body_lost BOOLEAN NOT NULL DEFAULT FALSE;

-- 28 Merge lineage for two-signal portal/email merges and unmerge replay
ALTER TABLE applications ADD COLUMN IF NOT EXISTS merged_from TEXT;

-- 29 Hardened pairing codes (hash lookup, single-use consumed_at, IP/UA audit)
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS code_hash TEXT;
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS consumed_at TEXT;
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS ip_address TEXT;
ALTER TABLE pairing_codes ADD COLUMN IF NOT EXISTS user_agent TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pairing_code_hash ON pairing_codes(code_hash) WHERE code_hash IS NOT NULL;
