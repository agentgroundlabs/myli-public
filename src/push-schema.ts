import {roundReminderSchema} from './round-reminders.ts';
/** Additive, inert Web Push persistence. Apply only when the feature is explicitly enabled. */
export const pushSchema = roundReminderSchema+`
CREATE UNIQUE INDEX IF NOT EXISTS manna_notifications_push_scope ON manna_notifications(event_id,participant_id,id);
CREATE TABLE IF NOT EXISTS manna_push_endpoints (
 endpoint_hash text PRIMARY KEY CHECK(endpoint_hash ~ '^[a-f0-9]{64}$'),
 device_hash text NOT NULL CHECK(device_hash ~ '^[a-f0-9]{64}$'),
 endpoint text NOT NULL CHECK(char_length(endpoint) BETWEEN 1 AND 2048),
 p256dh text NOT NULL,auth text NOT NULL,created_at timestamptz NOT NULL,
 UNIQUE(endpoint_hash,device_hash)
);
CREATE TABLE IF NOT EXISTS manna_push_subscriptions (
 id text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events(id) ON DELETE CASCADE,
 participant_id text NOT NULL,endpoint_hash text NOT NULL,device_hash text NOT NULL,
 created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,
 revoked_at timestamptz,revocation_reason text CHECK(revocation_reason IN ('user','replaced','expired')),
 UNIQUE(event_id,participant_id,id),UNIQUE(endpoint_hash,event_id),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE,
 FOREIGN KEY(endpoint_hash,device_hash) REFERENCES manna_push_endpoints(endpoint_hash,device_hash) ON DELETE CASCADE,
 CHECK(expires_at>created_at AND expires_at<=updated_at+interval '30 days'),
 CHECK((revoked_at IS NULL)=(revocation_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS manna_push_one_device_event ON manna_push_subscriptions(event_id,participant_id,device_hash) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS manna_push_expiration ON manna_push_subscriptions(expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS manna_outbox_push_scope ON manna_outbox(event_id,participant_id,id);
CREATE TABLE IF NOT EXISTS manna_push_outbox (
 id text PRIMARY KEY,event_id text NOT NULL,participant_id text NOT NULL,
 notification_id bigint NOT NULL,subscription_id text NOT NULL,source_outbox_id bigint,
 event_path text NOT NULL CHECK(event_path ~ '^/e/[A-Za-z0-9_-]+$'),
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','claimed','sending','sent','suppressed','failed','unknown')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 next_attempt_at timestamptz NOT NULL,lease_id text,lease_until timestamptz,
 created_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,completed_at timestamptz,
 last_code text CHECK(last_code IS NULL OR last_code ~ '^[a-z0-9_]{1,64}$'),
 UNIQUE(notification_id,subscription_id),
 FOREIGN KEY(event_id,participant_id,source_outbox_id) REFERENCES manna_outbox(event_id,participant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,participant_id,notification_id) REFERENCES manna_notifications(event_id,participant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,participant_id,subscription_id) REFERENCES manna_push_subscriptions(event_id,participant_id,id) ON DELETE CASCADE,
 CHECK(expires_at>created_at AND expires_at<=created_at+interval '5 minutes'),
 CHECK((status IN ('claimed','sending'))=(lease_id IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS manna_push_outbox_due ON manna_push_outbox(next_attempt_at,id) WHERE status='queued';
CREATE INDEX IF NOT EXISTS manna_push_outbox_lease ON manna_push_outbox(lease_until) WHERE status IN ('claimed','sending');
CREATE OR REPLACE FUNCTION manna_push_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='manna_push_endpoints' THEN
  IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'push_endpoint_immutable'; END IF;
 ELSIF TG_TABLE_NAME='manna_push_subscriptions' THEN
  IF (NEW.id,NEW.event_id,NEW.participant_id,NEW.endpoint_hash,NEW.device_hash,NEW.created_at) IS DISTINCT FROM
     (OLD.id,OLD.event_id,OLD.participant_id,OLD.endpoint_hash,OLD.device_hash,OLD.created_at)
   THEN RAISE EXCEPTION 'push_subscription_immutable'; END IF;
 ELSIF TG_TABLE_NAME='manna_push_outbox' THEN
  IF (NEW.id,NEW.event_id,NEW.participant_id,NEW.notification_id,NEW.subscription_id,NEW.source_outbox_id,NEW.event_path,NEW.created_at,NEW.expires_at) IS DISTINCT FROM
     (OLD.id,OLD.event_id,OLD.participant_id,OLD.notification_id,OLD.subscription_id,OLD.source_outbox_id,OLD.event_path,OLD.created_at,OLD.expires_at)
   THEN RAISE EXCEPTION 'push_output_immutable'; END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS manna_push_endpoint_immutable ON manna_push_endpoints;
CREATE TRIGGER manna_push_endpoint_immutable BEFORE UPDATE ON manna_push_endpoints FOR EACH ROW EXECUTE FUNCTION manna_push_immutable();
DROP TRIGGER IF EXISTS manna_push_subscription_immutable ON manna_push_subscriptions;
CREATE TRIGGER manna_push_subscription_immutable BEFORE UPDATE ON manna_push_subscriptions FOR EACH ROW EXECUTE FUNCTION manna_push_immutable();
DROP TRIGGER IF EXISTS manna_push_output_immutable ON manna_push_outbox;
CREATE TRIGGER manna_push_output_immutable BEFORE UPDATE ON manna_push_outbox FOR EACH ROW EXECUTE FUNCTION manna_push_immutable();
CREATE OR REPLACE FUNCTION manna_push_remove_orphan_endpoint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM manna_push_endpoints e WHERE e.endpoint_hash=OLD.endpoint_hash AND NOT EXISTS
  (SELECT 1 FROM manna_push_subscriptions s WHERE s.endpoint_hash=e.endpoint_hash);
 RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS manna_push_orphan_endpoint ON manna_push_subscriptions;
CREATE TRIGGER manna_push_orphan_endpoint AFTER DELETE ON manna_push_subscriptions FOR EACH ROW EXECUTE FUNCTION manna_push_remove_orphan_endpoint();
`;
