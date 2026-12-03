# MYLI

Curated research source snapshot from AgentGround Labs.

Includes the networking application and tests. Excludes the separate Rokid recall bridge and internal operating notes. Some evaluation fixtures are not included.

Website: https://www.agentgroundlabs.com/

# MANNA source-build candidate

> Repository scope: the root build in this repository is the existing MANNA meeting service, not the MYLI Rokid Recall Bridge. The exact deployed MYLI bridge source is preserved separately in `apps/myli-recall-bridge/index.mjs`. Do not connect this repository root to the MYLI Railway service. The two applications require separate build and deployment configurations. Contact: agentgroundlabs@gmail.com.

Local preparation for the existing Railway service. Creation of a private repository, source connection, upload and deployment require the owner's approval. No credentials or live configuration values are included.

## Reproducible build

Use Bun 1.4.3, Node >=24 for local test tooling, and the checked-in npm lockfile. Run `npm ci --omit=dev --ignore-scripts`, then `npm run build`. Build fails unless the artifact matches `release.json`. Start with `bun --no-install dist/native-compiled.js`. This starts the existing server and background jobs directly; no compressed source environment variables, runtime dependency downloads or code loader are used.

The reviewed artifact is SHA256 `aeebdaacf075f226384262facfe754a11b87edd68334bc9ae50f088744e6ec4d` (677,715 bytes). `source-manifest.json` pins every source file. Future source changes require a new review and release hash, rather than disabling the hash check.

## Local bounded tests

Run `npm ci --prefix tests --ignore-scripts`, then `MANNA_EVAL_COMPILED="$PWD/dist/native-compiled.js" npm test`. The test dependency lock is separate from production dependencies. The six UI cases use HTML from the pinned source UI unless MANNA_HTML supplies emitted HTML; the handler and alias tests use the exact compiled artifact. Tests use synthetic participants, an original-schema PostgreSQL-WASM fixture and mocked providers. They forbid real outbound provider requests. Test output is ignored by git.

## Existing service migration

Keep existing DATABASE_URL, API keys, AI allowlist/test gate, push settings and public origin unchanged. Do not copy credentials into repository files or Docker build arguments. Startup adds nullable PIN verifier fields, a default-false event flag, a session throttle key and a durable attempt ledger. Existing events remain legacy-capability events; local original-schema replay and additive migration tests passed. This is not a native PostgreSQL concurrency or database-backup proof. Confirm a recoverable database backup and migration compatibility before rollout. Old event deadlines remain unchanged.

`railway.json` explicitly selects Docker and the direct start command, which will override those service settings once connected. Existing regions, replicas and restart policy are unspecified. The `/health` endpoint is a process/configuration probe: it can return 200 without DATABASE_URL and does not query the database. Separately verify database startup/migrations and an authorized event flow; health alone does not establish readiness. Root must reconcile any pending deployment marker with Railway before source migration.

Do not remove historical code variables during a pending deployment. After a healthy artifact release and rollback review, any separate cleanup needs a fresh inventory and authorization. Keep the compatible prior release available; no rollback to privacy-incompatible legacy code. Source history belongs in the owner's immutable backups/private repository rather than environment variable payloads.

## Scope and remaining release gates

The same private-coach/approved-topic workflow supports a single table or consensual groups. The roaming bridge starts one clipped nominal 15-minute round after everyone accepts and explicitly arrives. Repeat group rounds are not implemented. Real AI calls, real push/device delivery and native database races are not established by these tests.

Current host-management candidate verification rebuilt the exact artifact and passed 14 aggregate tests across six files, including eleven auth groups and the existing moderator/alias flows. Nineteen new host UI scenarios also passed on exact emitted HTML; six prior UI scenario groups remain passing. See docs/HOST_MANAGEMENT_PIN.md for PIN limitations and compatibility. Clean locked npm installs from the official registry succeeded for 17 production and 40 test packages. The rebuilt artifact remained byte-identical, and the same local tests passed against these clean installations. An earlier offline-only attempt missed the cache; the normal registry install resolved it. Docker is unavailable in this environment, so image pull/build and the availability of the pinned Bun image tag remain unverified. Before rollout, resolve image tags to reviewed immutable digests and run the container build, health and graceful shutdown checks.

License inventory is in `licenses/inventory.json`, with package-provided notices. The http_ece and saxes notices omitted from their installed distributions were retrieved from official exact-version upstream tags, with provenance and SHA256 recorded. No license grant for the owner's application is inferred.

Official configuration references: https://docs.railway.com/config-as-code/reference and https://bun.sh/guides/ecosystem/docker .
