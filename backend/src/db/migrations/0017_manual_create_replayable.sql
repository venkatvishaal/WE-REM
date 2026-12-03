-- Manually created applications wrote their first timeline row without canonical_event, so any timeline replay
-- (review undo, unmerge, status-edit undo) reset them to 'discovered'. Backfill those rows as a submission.
-- The create route always wrote event_type 'applied', so the original starting status isn't recoverable; applied is
-- the closest safe value. Idempotent: only rows still missing canonical_event are touched.
UPDATE timeline_events
SET canonical_event = 'APPLICATION_SUBMITTED'
WHERE source = 'manual' AND canonical_event IS NULL AND event_type = 'applied' AND title = 'Application Submitted';
