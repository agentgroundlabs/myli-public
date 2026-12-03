// Initialization and additive beta migrations are serialized with a database advisory lock.
export const schema = `
CREATE TABLE IF NOT EXISTS manna_events (
 id text PRIMARY KEY, code text UNIQUE NOT NULL, name text NOT NULL,
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
 timezone text NOT NULL, venue text NOT NULL, landmark text NOT NULL, meeting_spots jsonb NOT NULL DEFAULT '[]'::jsonb, photo_url text, purpose text NOT NULL,
 capacity integer, published boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK(ends_at > starts_at AND ends_at <= starts_at + interval '48 hours')
);
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS self_service boolean NOT NULL DEFAULT false;
ALTER TABLE manna_events DROP CONSTRAINT IF EXISTS manna_events_capacity_check;
ALTER TABLE manna_events ALTER COLUMN capacity DROP NOT NULL;
UPDATE manna_events SET capacity=NULL WHERE capacity IS NOT NULL;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false;
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS meeting_spots jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE manna_events SET meeting_spots=jsonb_build_array(landmark) WHERE meeting_spots='[]'::jsonb;
CREATE TABLE IF NOT EXISTS manna_sessions (
 token_hash text PRIMARY KEY, role text NOT NULL CHECK(role IN ('admin','organizer')),
 event_id text REFERENCES manna_events ON DELETE CASCADE, csrf text NOT NULL, expires_at timestamptz NOT NULL,
 CHECK((role='admin' AND event_id IS NULL) OR (role='organizer' AND event_id IS NOT NULL))
);
ALTER TABLE manna_sessions DROP CONSTRAINT IF EXISTS manna_sessions_role_check;
ALTER TABLE manna_sessions DROP CONSTRAINT IF EXISTS manna_sessions_check;
ALTER TABLE manna_sessions ADD CONSTRAINT manna_sessions_role_check CHECK(role IN ('admin','organizer','creator'));
ALTER TABLE manna_sessions ADD CONSTRAINT manna_sessions_check CHECK((role IN ('admin','creator') AND event_id IS NULL) OR (role='organizer' AND event_id IS NOT NULL));
CREATE TABLE IF NOT EXISTS manna_creator_invites(token_hash text PRIMARY KEY,expires_at timestamptz NOT NULL,used_at timestamptz);
CREATE TABLE IF NOT EXISTS manna_invites (
 token_hash text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events ON DELETE CASCADE,
 expires_at timestamptz NOT NULL,used_at timestamptz
);
CREATE TABLE IF NOT EXISTS manna_participants (
 id text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events ON DELETE CASCADE,
 token_hash text UNIQUE NOT NULL,csrf text NOT NULL,
 alias text NOT NULL CHECK(char_length(alias) BETWEEN 1 AND 40),
 seek text NOT NULL CHECK(char_length(seek) BETWEEN 1 AND 300),offer text NOT NULL CHECK(char_length(offer)<=300),
 availability_start timestamptz NOT NULL,availability_end timestamptz NOT NULL,
 source text NOT NULL CHECK(source IN ('browser','manual','agent')),
 ai_consent boolean NOT NULL DEFAULT false,consent_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT manna_participants_event_scope UNIQUE(event_id,id),CHECK(availability_end >= availability_start + interval '15 minutes')
);
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS ai_consent boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS manna_participants_event_scope ON manna_participants(event_id,id);
CREATE INDEX IF NOT EXISTS manna_participants_event ON manna_participants(event_id);
CREATE TABLE IF NOT EXISTS manna_agent_tokens (
 token_hash text PRIMARY KEY,event_id text NOT NULL,participant_id text NOT NULL,
 expires_at timestamptz NOT NULL,last_used_at timestamptz,
 CONSTRAINT manna_agent_tokens_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS manna_proposals (
 id text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events ON DELETE CASCADE,
 owner_id text NOT NULL,target_id text NOT NULL,request_key text,
 owner_accepted boolean NOT NULL DEFAULT true,target_accepted boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','booked','cancelled','expired','completed')),
 expires_at timestamptz NOT NULL,meeting_at timestamptz,meeting_spot text,
 owner_arrived boolean NOT NULL DEFAULT false,target_arrived boolean NOT NULL DEFAULT false,
 owner_completed boolean NOT NULL DEFAULT false,target_completed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),CHECK(owner_id<>target_id),CONSTRAINT manna_proposals_event_scope UNIQUE(event_id,id),
 CONSTRAINT manna_proposals_event_owner FOREIGN KEY(event_id,owner_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 CONSTRAINT manna_proposals_event_target FOREIGN KEY(event_id,target_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 CHECK(status NOT IN ('booked','completed') OR (owner_accepted AND target_accepted AND meeting_at IS NOT NULL))
);
ALTER TABLE manna_proposals ADD COLUMN IF NOT EXISTS request_key text;
ALTER TABLE manna_proposals ADD COLUMN IF NOT EXISTS meeting_spot text;
CREATE UNIQUE INDEX IF NOT EXISTS manna_proposals_event_scope ON manna_proposals(event_id,id);
CREATE UNIQUE INDEX IF NOT EXISTS manna_one_owned_proposal ON manna_proposals(owner_id) WHERE status IN ('pending','booked');
CREATE UNIQUE INDEX IF NOT EXISTS manna_proposal_request_key ON manna_proposals(owner_id,request_key) WHERE request_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS manna_one_active_pair ON manna_proposals(event_id,LEAST(owner_id,target_id),GREATEST(owner_id,target_id)) WHERE status IN ('pending','booked');
CREATE INDEX IF NOT EXISTS manna_proposals_owner_history ON manna_proposals(event_id,owner_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS manna_proposals_target_history ON manna_proposals(event_id,target_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS manna_proposals_pair_owner ON manna_proposals(event_id,owner_id,target_id,status);
CREATE INDEX IF NOT EXISTS manna_proposals_pair_target ON manna_proposals(event_id,target_id,owner_id,status);
CREATE INDEX IF NOT EXISTS manna_proposals_expiry ON manna_proposals(event_id,expires_at,id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS manna_proposals_meeting_expiry ON manna_proposals(event_id,meeting_at,id) WHERE status='booked';
CREATE INDEX IF NOT EXISTS manna_proposals_event_state ON manna_proposals(event_id,status);
CREATE TABLE IF NOT EXISTS manna_bookings (
 participant_id text PRIMARY KEY,proposal_id text NOT NULL,event_id text NOT NULL,
 CONSTRAINT manna_bookings_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 CONSTRAINT manna_bookings_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS manna_outbox (
 id bigserial PRIMARY KEY,event_id text NOT NULL,participant_id text NOT NULL,
 proposal_id text,expected_status text CHECK(expected_status IN ('pending','booked','cancelled','expired','completed')),
 body text NOT NULL,due_at timestamptz NOT NULL DEFAULT now(),attempts integer NOT NULL DEFAULT 0,
 done_at timestamptz,lease_until timestamptz,
 CONSTRAINT manna_outbox_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 CONSTRAINT manna_outbox_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE,
 CHECK(expected_status IS NULL OR proposal_id IS NOT NULL)
);
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS proposal_id text;
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS expected_status text;
CREATE TABLE IF NOT EXISTS manna_notifications (
 id bigserial PRIMARY KEY,event_id text NOT NULL,participant_id text NOT NULL,
 proposal_id text,outbox_id bigint CONSTRAINT manna_notifications_outbox UNIQUE CONSTRAINT manna_notifications_outbox_ref REFERENCES manna_outbox(id) ON DELETE SET NULL,
 body text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT manna_notifications_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 CONSTRAINT manna_notifications_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE
);
ALTER TABLE manna_notifications ADD COLUMN IF NOT EXISTS proposal_id text;
ALTER TABLE manna_notifications ADD COLUMN IF NOT EXISTS outbox_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS manna_notifications_outbox ON manna_notifications(outbox_id);
CREATE INDEX IF NOT EXISTS manna_notifications_participant ON manna_notifications(participant_id,id);
CREATE INDEX IF NOT EXISTS manna_outbox_due ON manna_outbox(event_id,due_at) WHERE done_at IS NULL;
CREATE INDEX IF NOT EXISTS manna_outbox_participant_due ON manna_outbox(event_id,participant_id,due_at,id) WHERE done_at IS NULL;
CREATE TABLE IF NOT EXISTS manna_ai_budget (
 event_id text PRIMARY KEY REFERENCES manna_events ON DELETE CASCADE,
 requests integer NOT NULL DEFAULT 0 CHECK(requests>=0),tokens integer NOT NULL DEFAULT 0 CHECK(tokens>=0)
);
ALTER TABLE manna_ai_budget ADD COLUMN IF NOT EXISTS rank_requests integer NOT NULL DEFAULT 0;
ALTER TABLE manna_ai_budget ADD COLUMN IF NOT EXISTS chat_requests integer NOT NULL DEFAULT 0;
UPDATE manna_ai_budget SET rank_requests=requests WHERE rank_requests=0 AND chat_requests=0 AND requests>0;
CREATE TABLE IF NOT EXISTS manna_chat_usage(event_id text NOT NULL,participant_id text NOT NULL,requests integer NOT NULL DEFAULT 0 CHECK(requests>=0),PRIMARY KEY(event_id,participant_id),FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS manna_chat_turns(event_id text NOT NULL,participant_id text NOT NULL,request_id text NOT NULL,message_hash text NOT NULL,user_message text NOT NULL CHECK(char_length(user_message)<=600),result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(event_id,participant_id,request_id),FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS manna_chat_turns_history ON manna_chat_turns(event_id,participant_id,created_at DESC);
CREATE TABLE IF NOT EXISTS manna_ai_cache (key text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events ON DELETE CASCADE,result jsonb NOT NULL,expires_at timestamptz NOT NULL);
-- Upgrade the original draft schema with event-scoped integrity as well as columns.
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_agent_tokens_event_participant') THEN
  ALTER TABLE manna_agent_tokens ADD CONSTRAINT manna_agent_tokens_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_proposals_event_owner') THEN
  ALTER TABLE manna_proposals ADD CONSTRAINT manna_proposals_event_owner FOREIGN KEY(event_id,owner_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_proposals_event_target') THEN
  ALTER TABLE manna_proposals ADD CONSTRAINT manna_proposals_event_target FOREIGN KEY(event_id,target_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_bookings_event_participant') THEN
  ALTER TABLE manna_bookings ADD CONSTRAINT manna_bookings_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_bookings_event_proposal') THEN
  ALTER TABLE manna_bookings ADD CONSTRAINT manna_bookings_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_outbox_event_participant') THEN
  ALTER TABLE manna_outbox ADD CONSTRAINT manna_outbox_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_outbox_event_proposal') THEN
  ALTER TABLE manna_outbox ADD CONSTRAINT manna_outbox_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_notifications_event_participant') THEN
  ALTER TABLE manna_notifications ADD CONSTRAINT manna_notifications_event_participant FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_notifications_event_proposal') THEN
  ALTER TABLE manna_notifications ADD CONSTRAINT manna_notifications_event_proposal FOREIGN KEY(event_id,proposal_id) REFERENCES manna_proposals(event_id,id) ON DELETE CASCADE;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='manna_notifications_outbox_ref') THEN
  ALTER TABLE manna_notifications ADD CONSTRAINT manna_notifications_outbox_ref FOREIGN KEY(outbox_id) REFERENCES manna_outbox(id) ON DELETE SET NULL;
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS manna_ai_draft_sessions(key text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events(id) ON DELETE CASCADE,csrf text NOT NULL,requests integer NOT NULL DEFAULT 0,expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS manna_ai_daily_budget(day text PRIMARY KEY,reserved_microdollars bigint NOT NULL DEFAULT 0 CHECK(reserved_microdollars>=0),requests integer NOT NULL DEFAULT 0 CHECK(requests>=0));
CREATE TABLE IF NOT EXISTS manna_ai_monthly_budget(month text PRIMARY KEY,reserved_microdollars bigint NOT NULL DEFAULT 0 CHECK(reserved_microdollars>=0),requests integer NOT NULL DEFAULT 0 CHECK(requests>=0));
CREATE TABLE IF NOT EXISTS manna_ai_inflight(key text PRIMARY KEY,event_id text NOT NULL,slot smallint UNIQUE NOT NULL CHECK(slot BETWEEN 1 AND 2),lease_token text NOT NULL,lease_until timestamptz NOT NULL);
ALTER TABLE manna_ai_inflight DROP CONSTRAINT IF EXISTS manna_ai_inflight_event_id_fkey;
ALTER TABLE manna_participants ADD COLUMN IF NOT EXISTS ai_chat_revision integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS manna_rates(key text PRIMARY KEY,bucket bigint NOT NULL,count integer NOT NULL);
`;
