/** Additive V10 migration; historical V9 events and tables are retained, not rewritten. */
export const eventSchema=`
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS topic_seeds jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS lifetime_policy text NOT NULL DEFAULT 'legacy-session' CHECK(lifetime_policy IN ('legacy-session','creation-24h','manual-renewal-24h')) CHECK(lifetime_policy<>'creation-24h' OR ends_at<=created_at+interval '24 hours');
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS meeting_mode text NOT NULL DEFAULT 'roaming' CHECK(meeting_mode IN ('roaming','table'));
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS flow_version integer NOT NULL DEFAULT 9;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'legacy';
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS expected_count integer;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS session_minutes integer NOT NULL DEFAULT 60;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS networking_started_at timestamptz;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS networking_checked_at timestamptz;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS landmarks jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS conversation_capacity integer NOT NULL DEFAULT 0;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS safety_confirmed_at timestamptz;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS test_mode boolean NOT NULL DEFAULT false;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS test_assumptions_at timestamptz;
-- Introductions are optional in both meeting modes; topic consent is separate.
ALTER TABLE manna_participants DROP CONSTRAINT IF EXISTS manna_participants_seek_check;
ALTER TABLE manna_participants ADD CONSTRAINT manna_participants_seek_check CHECK(char_length(seek)<=300);
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS intro text NOT NULL DEFAULT '';
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS languages jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS access_needs text NOT NULL DEFAULT 'none';
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS preference text NOT NULL DEFAULT 'pair';
CREATE INDEX IF NOT EXISTS manna_events_lifecycle ON manna_events(flow_version,status,ends_at);
`;
