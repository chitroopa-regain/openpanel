-- Created on production ClickHouse (Replicated database openpanel, both replicas) on 2026-11-30.
-- events_retained rows count only for months whose events partition is gone, so a month
-- being copied then dropped by the retention job is never counted twice.
-- Read by retention reports with acquisition cost on (getRetentionRawEventsTable).
CREATE VIEW IF NOT EXISTS openpanel.events_all
AS
SELECT * FROM openpanel.events
UNION ALL
SELECT * FROM openpanel.events_retained
WHERE toYYYYMM(created_at) NOT IN (
  SELECT toUInt32(partition) FROM system.parts
  WHERE database = 'openpanel' AND table = 'events' AND active
)
COMMENT 'events plus events_retained for months whose events partition was dropped (acquisition-cost reports only)';
