# Security, idempotency and background job runbook

This document covers issues #36–#40, adding operational controls to the
existing Stellar Testnet backend. It does not authorize Mainnet usage.

## Deployment order

1. Back up PostgreSQL and run `npm run migrate` to apply migration
   `008_security_workflows.sql`.
2. Deploy the backend API configured with `DATABASE_URL` and the existing
   authentication, CORS, metrics and alert secrets.
3. Start a separate long-running worker with `npm run worker` from the same
   application release. Run more than one worker only for idempotent jobs.
4. Verify `/ready` and authenticated `/metrics`; enqueue an audit indexing
   job, poll its status and confirm it completes.
5. Roll back API and worker together. Do not roll back or drop the additive
   migration until outstanding queue records and idempotency reservations are
   reconciled.

## Organisation connection codes

An existing organisation administrator sends
`POST /v1/organization/connection-codes` with JSON
`{"targetMemberId":"<member UUID>","ttlMinutes":15}`. A one-use 256-bit
random code is returned **only once** along with its identifier and expiry.
Only a SHA-256 digest, tenant, intended member, expiry and event metadata are
stored; do not log the response body or forward it to analytics.

The intended member sends `POST /v1/organization/connection-codes/redeem`
with `{"code":"<secret>","targetMemberId":"<member UUID>"}`. A successful
redemption returns the member and organisation identifiers, **not an API
access token**. Access still requires a valid signed-wallet session or other managed bearer token.
An administrator can revoke an unused code with
`POST /v1/organization/connection-codes/:id/revoke`. Issuance, redemption,
and revocation events are durable and tenant scoped. Codes expire after 5–60
minutes, cannot be reused, and redemption failures expose a generic message.
The redemption endpoint is deliberately accessible without an existing bearer
token but is heavily IP-rate-limited.

## Abuse prevention and API contracts

Global request bodies are limited to 100 KB; malformed JSON, unexpected
fields, unknown query strings and improperly shaped API responses are rejected.
The API never returns internal validation traces. Existing authentication
and tenant checks remain mandatory for protected endpoints.

The following fixed-window requests-per-minute budgets are enforced for each
IP and, for authenticated callers, each organisation/member actor:

| Category                                  | Maximum |
| ----------------------------------------- | ------: |
| Connection-code redemption                |       5 |
| Connection-code management                |      10 |
| Financial preparation/approval/submission |      40 |
| General writes                            |      60 |
| Reads                                     |     120 |

`STELLOC_RATE_LIMIT_MAX` can lower any budget. Production uses atomic
PostgreSQL counters to share limits between API instances; development without
a database uses process-local counters. Responses use HTTP 429,
`Retry-After`, and a stable `RATE_LIMITED` code. The protected metrics
endpoint exposes `stelloc_abuse_events_total` without IP, token or code
labels. IP throttling uses Fastify's trusted socket address; deploy behind a
trusted reverse proxy that supplies a reliable client IP rather than trusting
arbitrary forwarded headers.

## Financial idempotency

Send a UUID `Idempotency-Key` and tenant-scoped bearer headers for each
financial `POST /v1/vault/transactions`,
`POST /v1/payment-approvals/authorize`, and
`POST /v1/vault/transactions/submit`. The backend persists a reservation
indexed by (organisation, action, key) **before** calling Stellar RPC.
The request hash binds the payload. Exact retries of a completed request
replay its original response. Conflicting key reuse returns HTTP 409 with
`IDEMPOTENCY_CONFLICT`. In-progress or uncertain results return HTTP 409
with `IDEMPOTENCY_IN_PROGRESS`; the original effect must be reconciled
before a new attempt is issued. Reservations are deliberately not removed
on unknown RPC outcomes to prevent double spending.

Wallet-signed XDR remains required for submission. The internal submission
key is derived from the caller's tenant and key to avoid collisions across
organisations. This does not replace Stellar transaction confirmation,
contract enforcement or operator reconciliation.

## Durable work and dead-letter recovery

A database-backed API accepts `POST /v1/audit/index` with an empty body
and returns HTTP 202 plus `{"id":"<UUID>","status":"pending"}`.
`POST /v1/jobs/reconcile` with a validated transaction hash enqueues a
confirmation lookup. Alerts use durable `alert-notification` jobs when an
alert webhook is configured.

Read a job with `GET /v1/jobs/:id` under the same tenant; the response
includes status, attempts, result and a non-sensitive error code. The worker
claims jobs via `FOR UPDATE SKIP LOCKED`, uses bounded exponential retry,
and marks repeatedly failed jobs as `dead` after five attempts.
If a worker crashes while holding a lease, that job becomes claimable again
when the lease expires. Administrator-only
`POST /v1/jobs/:id/retry` can retry a dead letter after investigating the
root cause. Both route and store enforce tenant isolation.

Jobs are **at-least-once**; retries or crashed workers may repeat an operation.
Audit writes use event-id deduplication and saved cursors; reconciliation is
a read/refresh operation. Notification receivers should deduplicate if they
require exactly-once alerts. A long-running job exceeding its five-minute
lease may overlap another worker; keep each job below the lease window and
monitor for repeated executions. No worker process means jobs will remain
pending, so deploy and monitor the worker separately.

## Verification

`npm run check` runs format, TypeScript and unit tests.
`npm run build` compiles the API and standalone worker.
`npm run test:integration` requires `DATABASE_URL` pointing at a disposable
PostgreSQL database. GitHub CI provisions PostgreSQL 16 for integration
testing. These checks do not replace a real-wallet Testnet rehearsal, a
production database backup/restore drill, or formal security review.
