/** V10 lifecycle tables. Apply after the base event/participant schema, under its migration lock. */
export const networkingSchema = `
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS introduction_id text;
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS expected_intro_status text;
CREATE TABLE IF NOT EXISTS manna_networking_readiness (
 participant_id text PRIMARY KEY,event_id text NOT NULL,ready_until timestamptz,
 preference text NOT NULL DEFAULT 'pair' CHECK(preference IN ('pair','group','either')),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
ALTER TABLE manna_networking_readiness ADD COLUMN IF NOT EXISTS selection_mode text NOT NULL DEFAULT 'automatic' CHECK(selection_mode IN ('automatic','browse'));
ALTER TABLE manna_networking_readiness ADD COLUMN IF NOT EXISTS topic_item_id text;
CREATE INDEX IF NOT EXISTS manna_ready_event ON manna_networking_readiness(event_id,ready_until,participant_id) WHERE ready_until IS NOT NULL;
CREATE TABLE IF NOT EXISTS manna_introductions (
 id text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events(id) ON DELETE CASCADE,
 owner_id text NOT NULL,request_key text,origin text NOT NULL DEFAULT 'manual' CHECK(origin IN ('manual','automatic')),kind text NOT NULL CHECK(kind IN ('pair','group')),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','completed','cancelled','expired')),
 expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),confirmed_at timestamptz,ended_at timestamptz,
 duration_minutes integer NOT NULL CHECK(duration_minutes IN (12,15)),buffer_minutes integer NOT NULL DEFAULT 2 CHECK(buffer_minutes=2),
 soft_ends_at timestamptz,landmark_id text,landmark_snapshot jsonb,shared_code text,
 capacity_held boolean NOT NULL DEFAULT false,landmark_held boolean NOT NULL DEFAULT false,
 reported_met boolean NOT NULL DEFAULT false,continuation_required boolean NOT NULL DEFAULT false,continuation_id text,
 UNIQUE(event_id,id),UNIQUE(event_id,owner_id,request_key),
 CHECK(status NOT IN ('confirmed','completed') OR (confirmed_at IS NOT NULL AND shared_code IS NOT NULL AND landmark_snapshot IS NOT NULL)),
 CHECK(NOT capacity_held OR status='confirmed'),CHECK(NOT landmark_held OR capacity_held)
);
ALTER TABLE manna_introductions ADD COLUMN IF NOT EXISTS moderator_topic_item_id text;
ALTER TABLE manna_introductions ADD COLUMN IF NOT EXISTS moderator_question text;
ALTER TABLE manna_introductions ADD COLUMN IF NOT EXISTS moderator_agenda_id text;
ALTER TABLE manna_introductions DROP CONSTRAINT IF EXISTS manna_intro_moderator_question_length;
ALTER TABLE manna_introductions ADD CONSTRAINT manna_intro_moderator_question_length CHECK(moderator_question IS NULL OR length(moderator_question)<=160);
ALTER TABLE manna_introductions ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'manual';
ALTER TABLE manna_introductions ADD COLUMN IF NOT EXISTS continuation_id text;
CREATE UNIQUE INDEX IF NOT EXISTS manna_intro_active_code ON manna_introductions(event_id,shared_code) WHERE status='confirmed';
CREATE INDEX IF NOT EXISTS manna_introductions_expiry ON manna_introductions(event_id,expires_at,id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS manna_introductions_capacity ON manna_introductions(event_id,landmark_id) WHERE capacity_held;
CREATE TABLE IF NOT EXISTS manna_introduction_members (
 event_id text NOT NULL,introduction_id text NOT NULL,participant_id text NOT NULL,
 accepted boolean NOT NULL DEFAULT false,arrived boolean NOT NULL DEFAULT false,departed_at timestamptz,
 continue_accepted boolean NOT NULL DEFAULT true,
 PRIMARY KEY(introduction_id,participant_id),UNIQUE(event_id,introduction_id,participant_id),
 FOREIGN KEY(event_id,introduction_id) REFERENCES manna_introductions(event_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS manna_introduction_member_history ON manna_introduction_members(participant_id,introduction_id);
-- One lock row per person, irrespective of sender/recipient or pair/group role.
CREATE TABLE IF NOT EXISTS manna_engagements (
 participant_id text PRIMARY KEY,event_id text NOT NULL,introduction_id text NOT NULL,
 FOREIGN KEY(event_id,introduction_id,participant_id) REFERENCES manna_introduction_members(event_id,introduction_id,participant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS manna_engagements_introduction ON manna_engagements(event_id,introduction_id);
CREATE TABLE IF NOT EXISTS manna_introduction_extensions (
 id text PRIMARY KEY,event_id text NOT NULL,introduction_id text NOT NULL,requester_id text NOT NULL,request_key text,
 minutes integer NOT NULL CHECK(minutes IN (5,10)),status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','granted','rejected')),
 created_at timestamptz NOT NULL DEFAULT now(),resolved_at timestamptz,
 UNIQUE(event_id,id),UNIQUE(introduction_id,requester_id,request_key),
 FOREIGN KEY(event_id,introduction_id) REFERENCES manna_introductions(event_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS manna_extension_pending ON manna_introduction_extensions(introduction_id) WHERE status='pending';
CREATE TABLE IF NOT EXISTS manna_extension_votes (
 event_id text NOT NULL,extension_id text NOT NULL,participant_id text NOT NULL,accepted boolean NOT NULL,
 PRIMARY KEY(extension_id,participant_id),
 FOREIGN KEY(event_id,extension_id) REFERENCES manna_introduction_extensions(event_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS manna_networking_feedback (
 event_id text NOT NULL,introduction_id text NOT NULL,author_id text NOT NULL,recipient_id text NOT NULL,
 did_meet boolean,useful boolean,followup boolean NOT NULL DEFAULT false,
 contact_method text,contact_value text,contact_consent boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(introduction_id,author_id,recipient_id),
 CHECK(author_id<>recipient_id),CHECK(NOT contact_consent OR (followup AND contact_method IS NOT NULL AND contact_value IS NOT NULL)),
 FOREIGN KEY(event_id,introduction_id,author_id) REFERENCES manna_introduction_members(event_id,introduction_id,participant_id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,introduction_id,recipient_id) REFERENCES manna_introduction_members(event_id,introduction_id,participant_id) ON DELETE CASCADE
);
-- Private, directional preferences are event scoped and may only refer to an accepted encounter.
-- Neither host exports nor another participant's view expose these rows.
CREATE TABLE IF NOT EXISTS manna_networking_preferences (
 event_id text NOT NULL,author_id text NOT NULL,recipient_id text NOT NULL,
 introduction_id text NOT NULL,preference text NOT NULL CHECK(preference IN ('again','avoid')),
 updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(event_id,author_id,recipient_id),
 CHECK(author_id<>recipient_id),
 FOREIGN KEY(event_id,introduction_id,author_id) REFERENCES manna_introduction_members(event_id,introduction_id,participant_id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,introduction_id,recipient_id) REFERENCES manna_introduction_members(event_id,introduction_id,participant_id) ON DELETE CASCADE
);
-- V18: explicit private matching boundaries, never projected in host or peer views.
CREATE TABLE IF NOT EXISTS manna_networking_boundaries (
 event_id text NOT NULL,participant_id text PRIMARY KEY,
 revision integer NOT NULL CHECK(revision>0),payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
ALTER TABLE manna_introduction_members ADD COLUMN IF NOT EXISTS boundary_revision integer;
ALTER TABLE manna_introduction_members ADD COLUMN IF NOT EXISTS boundary_snapshot jsonb;
CREATE TABLE IF NOT EXISTS manna_participant_blocks (
 event_id text NOT NULL,author_id text NOT NULL,recipient_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(event_id,author_id,recipient_id),
 CHECK(author_id<>recipient_id),
 FOREIGN KEY(event_id,author_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,recipient_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS manna_networking_preferences_recipient ON manna_networking_preferences(event_id,recipient_id,author_id) WHERE preference='avoid';
`;
