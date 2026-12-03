# Moderator input and lifecycle contract

## Participant-controlled input

Host `topicSeeds` are event-local suggestions (three to six normalized distinct suggestions, each at most 60 characters and at most 300 characters combined). They are not participant agreement and are never sent to the model just because the host entered them. Introductions are optional in both meeting modes.

The dedicated participant connection action reviews selected topics and any included introduction before POSTing `moderator/introduction-consent` with `consent`, `topics` (three to six normalized distinct choices, each at most 60 characters and at most 300 characters combined), and explicit `includeIntroduction`. Including an introduction also requires `expectedIntroduction` matching the exact reviewed saved text; a concurrent edit is rejected before a grant is written. Its disclosure names OpenAI as the processing recipient and the event/table audience for generated discussion questions. Private chat permission, existing profile sharing, and old topic proposals do not substitute for this grant. Withdrawal is available after departure/end; changed source text requires renewed approval. Table attendance remains a separate explicit action and is never inferred from connecting the moderator.

Every selected topic is preserved in the bounded model source. The optional introduction is excerpted into the remaining 300-character source space.

The generation snapshot binds event, participant, approved input, grant revision and current table membership. Host suggestions, private chat, contact details, preferences and unapproved profiles are not agenda inputs. A later source withdrawal invalidates pending generation and unused questions. Already agreed group/round snapshots are not silently rewritten.

## Automatic progression

An explicit host Start enables automatic moderation for that event. For an older running meeting, reads and polling leave it disabled; the next explicit Pause → Resume can enable it while preserving the current round’s remaining time. The existing server scheduler checks a bounded batch of ten events and at most one model candidate per tick. Model work occurs outside a database transaction; durable request accounting retains the existing two-call event cap, request-byte cap and project controls. No model calls occur when the existing availability/allowlist gate is closed.

Single-table rounds begin only with at least two active participants. Round creation and advancement use an event row lock and expected-round ID. Rounds last 15 minutes, clipped by event expiry. The scheduler cannot register, join, ready, accept or move anybody. With unavailable or insufficient approved model input, the server uses an honestly labeled template. A valid approved question queue can survive pause/resume; in-flight model results cannot survive a lifecycle revision change. Pause freezes timers, end/expiry are terminal, and retrying a lifecycle action does not repeat its side effects.

Multiple-table matching retains explicit readiness, mutual acceptance, capacity/accessibility/block constraints and self-reported arrival. Each agreed group has one initial round; automatic single-table advancement does not create or move groups.

## Private session isolation

Private chat cache, optional model history and displayed history bind event + participant + current engagement/table-participation + round. Old unscoped rows are excluded. Replaying an old request ID after a session change is rejected, and scope changes in flight prevent persistence.

## Validation limits

Local tests use original-schema PGlite and runtime adapters, mocked model responses, and DOM tests. They do not establish native PostgreSQL multi-replica behavior, real-model output quality, device push delivery or browser pixel quality. Deployment and any real provider calls require their separate authorization and gates.

### New single-table attendance policy
Newly created single-table events use server-assigned `open-single-table-v1` attendance. No physical seating capacity is inferred from the hidden legacy `conversation_capacity` storage default. The participant projection reports `maxParticipants: null` and a separate technical `resourceLimit: 1000`; this is not a claim that the venue accommodates 1000 people. Existing events retain `legacy-capacity` and their prior bounded participation rules. Roaming introductions retain their existing maximum six-person groups. Participant inputs and settings cannot change this policy. Membership remains explicit and event-locked; leave/rejoin creates a new attendance session. Model input, request, budget, and consent caps are independent of attendance count. Reminder enqueue uses bounded batches of eligible, not-yet-enqueued recipients so earlier members do not starve later members.
