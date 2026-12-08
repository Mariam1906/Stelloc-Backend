# Stelloc Backend

**The application API, transaction orchestration and audit indexing layer for purpose-bound treasuries on Stellar.**

Stelloc Backend connects organisational workflows to the Soroban vault without becoming a custodian of treasury keys or the authority over token balances. It provides the application services needed to manage members, scope approval authority, prepare transactions, track submissions and retrieve indexed contract events.

## What the backend solves

A smart contract can enforce spending policy, but an organisational application also needs member records, transaction preparation, retry handling and searchable audit histories. Combining those responsibilities inside a contract would unnecessarily put application metadata on-chain. Stelloc separates those concerns: PostgreSQL stores application records, Stellar RPC supplies transaction and event data, and Soroban independently decides whether a payment is valid.

## Service capabilities

| Service                     | Responsibility                                                                    |
| --------------------------- | --------------------------------------------------------------------------------- |
| Organisation administration | Member records, roles and allocation-specific approval authority.                 |
| Approval guard              | Reject self-approval and unauthorised application-level requests.                 |
| Transaction preparation     | Validate supported actions and simulate unsigned Soroban XDR.                     |
| Submission relay            | Accept signed envelopes, track hashes and handle idempotent retries.              |
| Audit index                 | Persist cursor-paginated contract events and expose allocation/payment histories. |
| Operations                  | Health, metrics, migration management and documented backup procedures.           |

## Why this matters to Stellar

This repository demonstrates how conventional TypeScript services can integrate Stellar RPC while retaining wallet-controlled signing and contract-enforced financial rules. Its transaction and event-indexing patterns are relevant to other Stellar applications that need reliable off-chain workflows without surrendering on-chain authority.

## Transaction and audit workflow

1. The client sends a supported action and public inputs to the preparation endpoint.
2. The backend validates and simulates unsigned Soroban XDR against the configured vault.
3. A user-controlled wallet signs outside the backend.
4. The submission endpoint relays signed XDR and records the transaction hash and confirmation state using an idempotency key.
5. The status endpoint refreshes confirmation from Stellar RPC.
6. The audit indexer persists cursor-paginated events for allocation and payment history.

## Data ownership

| Record                                                     | Authoritative source          |
| ---------------------------------------------------------- | ----------------------------- |
| Allocation balance and spending policy                     | Soroban vault                 |
| Organisation membership and application approval authority | PostgreSQL                    |
| Transaction confirmation                                   | Stellar RPC                   |
| Searchable audit history                                   | Indexed contract events       |
| Submission retry records                                   | Backend submission repository |

Versioned migrations cover organisation roles, audit events and wallet submissions. In-memory development storage is not durable. Production startup verifies migrations are applied.

## Security and release boundaries

Managed bearer tokens identify an organisation and member; the access-control service rejects mismatched organisation headers. The approval guard checks roles and allocation-scoped authority, while the contract independently requires the designated approver's authorization. The current frontend wallet helper does not attach production bearer headers; production authentication integration must be verified before release.

The source tree includes tests for configuration, routes, approval authorization, migrations, operations, indexing, transaction preparation and submission. A real-wallet Testnet rehearsal, cursor recovery and receipt reconciliation are additional release requirements. The production gate also requires independent contract review, managed secrets, backup/restore evidence, monitoring, incident response and legal/treasury sign-off. See [production readiness](docs/production-readiness.md).

## Architecture and repositories

| Repository                                                             | Responsibility                                                                    |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Stelloc-Frontend](https://github.com/Stellocation/Stelloc-Frontend)   | Dashboard, user interaction and wallet signing                                    |
| [Stelloc-Backend](https://github.com/Stellocation/Stelloc-Backend)     | Organisation metadata, unsigned transaction preparation, relay and event indexing |
| [Stelloc-Contracts](https://github.com/Stellocation/Stelloc-Contracts) | On-chain allocation policy, balances, approval and settlement                     |

The dashboard requests unsigned transaction XDR from the API; the wallet signs it and the API can relay the signed envelope to Stellar RPC. The Soroban vault enforces policy and emits events, which the backend indexes for audit views. Off-chain records do not override on-chain balances or permissions.

## Project status and evidence

Development and evaluation are Testnet-first. The contracts repository records an initial deployment and a subsequent isolated rehearsal on December 6, 2026. The latter verified a zero-balance allocation and matching event without moving tokens. See the [public deployment record](https://github.com/Stellocation/Stelloc-Contracts/blob/main/docs/deployments/testnet.md). Mainnet remains blocked pending independent security review and operational sign-offs; the rehearsal is not evidence of production readiness.

## API reference at a glance

| Method | Route                                          | Purpose                       |
| ------ | ---------------------------------------------- | ----------------------------- |
| GET    | /health                                        | Service health                |
| GET    | /policy                                        | Public release-policy scope   |
| GET    | /release                                       | Public Mainnet decision       |
| GET    | /metrics                                       | Operational metrics           |
| POST   | /v1/organization/members                       | Member administration         |
| POST   | /v1/organization/roles                         | Role administration           |
| POST   | /v1/organization/approval-authorities          | Allocation approval authority |
| POST   | /v1/payment-approvals/authorize                | Approval guard                |
| POST   | /v1/vault/transactions                         | Prepare unsigned XDR          |
| POST   | /v1/vault/transactions/submit                  | Relay signed XDR              |
| GET    | /v1/vault/transactions/:transactionHash/status | Refresh submission status     |
| POST   | /v1/audit/index                                | Index event page              |
| GET    | /v1/audit/allocations/:allocationId            | Allocation history            |
| GET    | /v1/audit/payments/:paymentId                  | Payment history               |

See [src/app.ts](src/app.ts) for route schemas and [src/](src/) for service implementations.

## Repository structure and configuration

- `src/`: Fastify API, configuration, access control, transaction services, indexing and tests.
- `db/migrations/`: versioned PostgreSQL schema.
- `scripts/`: operational utilities.
- `docs/`: deployment, security and release procedures.

Clone with `git clone https://github.com/Stellocation/Stelloc-Backend.git` and enter the directory. On Unix use `cp .env.example .env`; on Windows use the copy command below. Configure RPC URL, network passphrase, vault contract ID and optional database URL using [.env.example](.env.example). For a production build use `npm run build` and `npm start` only after satisfying the readiness gate and applying migrations.

## Responsibilities

- Organisation, member, role, and recipient-directory management.
- Payment request metadata and off-chain evidence references.
- Reading/indexing allocation and payment events from Stellar RPC.
- Preparing unsigned Soroban transactions for wallet signing.
- Relaying signed wallet XDR to Testnet RPC with an idempotency record.
- Audit views, exports, notifications, and reconciliation status.

## Contract integration boundary

The backend prepares unsigned transactions for a connected wallet to sign. It
never accepts or holds treasury private keys and never signs. It may relay a
wallet-signed XDR to Testnet RPC, using a caller-provided idempotency key; this
does not let it alter the signed transaction or override contract policy.

The first supported contract actions are:

`create_allocation`, `deposit`, `request_payment`, `approve_payment`, and
`execute_payment`.

See [Stelloc Contracts](https://github.com/Stellocation/Stelloc-Contracts) for
the canonical rules and data structures.

## Local development

Requires Node.js 22 or newer. The current development environment uses Node 24.

```sh
copy .env.example .env
npm install
npm run dev
```

On PowerShell installations where `npm.ps1` is blocked by execution policy,
run the same commands as `npm.cmd install` and `npm.cmd run dev`.

The server validates `.env` at startup. `STELLAR_RPC_URL` and
`STELLAR_NETWORK_PASSPHRASE` are required; startup fails with a structured
error if they are missing or invalid. Visit `http://127.0.0.1:3000/health` to
confirm it is running.

Production also requires `STELLOC_ACCESS_TOKENS`: a managed-secret JSON array
of `{ "token", "organizationId", "memberId" }` entries. Every `/v1` request
must send `Authorization: Bearer <token>` and a matching
`X-Stelloc-Organization-Id`; health remains public. Never place these tokens
in frontend code or the repository.

Mainnet mode requires an explicit Stellar Mainnet passphrase and a non-Testnet
RPC endpoint. It fails closed if either is Testnet-configured. Local `.env`
defaults intentionally remain Testnet-only for safe development. See
[`docs/production-secrets.md`](docs/production-secrets.md) for the managed
secret contract, log-redaction policy and rotation procedure.

Network selection is explicit through `STELLOC_NETWORK_MODE`. A production
Testnet deployment remains Testnet; `NODE_ENV=production` never silently enables
real funds. Mainnet additionally requires an approved
`STELLOC_RELEASE_POLICY_JSON` containing jurisdiction, organisation, custody,
asset, retention, disclosure and accountable sign-off evidence. Startup fails
closed when it is missing or incomplete. `GET /policy` exposes the safe public
scope without signatory details, and allocation preparation rejects tokens not
listed by the policy.

The final `STELLOC_MAINNET_RELEASE_JSON` is a second, independent gate. It binds
the deployed backend revision, vault contract, WASM and legal-policy hashes,
frontend origins, nine evidence categories, current cost authorization,
rollback evidence, escalation references and security/platform/treasury owner
approvals. `GET /release` exposes a redacted status summary. See the
[Mainnet release record](docs/mainnet-go-no-go-template.md).

`STELLOC_VAULT_CONTRACT_ID` is also required and defaults in `.env.example` to
the deployed Testnet vault. `POST /v1/vault/transactions` validates one of the
five supported actions and returns simulated, unsigned transaction XDR for the
user's wallet to sign. Request bodies are strict: secret-key fields are
rejected rather than stored or ignored.

`POST /v1/vault/transactions/submit` accepts only `{ "signedTransactionXdr":
"..." }` plus a UUID `Idempotency-Key` header. It verifies that the envelope
has a wallet signature, relays it to the configured RPC, and returns its hash
with a `pending`, `success`, or `failed` confirmation state. Apply
[`db/migrations/003_wallet_transaction_submissions.sql`](db/migrations/003_wallet_transaction_submissions.sql)
in production so retries are durable.
Use `GET /v1/vault/transactions/:transactionHash/status` to refresh a stored
submission from Testnet RPC; it accepts a transaction hash only.

## Vault audit index

`POST /v1/audit/index` reads one cursor-paginated page of contract events from
Stellar RPC. Event IDs are idempotency keys and the next RPC cursor is saved
with the page, so a persistent store can safely resume after interruption.
`GET /v1/audit/allocations/:allocationId` and
`GET /v1/audit/payments/:paymentId` return the matching event histories.

Apply [`db/migrations/002_vault_audit_events.sql`](db/migrations/002_vault_audit_events.sql)
with the PostgreSQL migration runner before production and set `DATABASE_URL`.
The production configuration refuses to start without it. Development without
`DATABASE_URL` uses an in-memory store for fast local testing only.

The same database is used for organisations, member roles and allocation-scoped
approval authorities from migration `001_organizations_roles.sql`. With
`DATABASE_URL` configured, approval decisions are read from PostgreSQL and
therefore survive backend restarts; the in-memory organisation repository is
development-only.

## Database migrations

Run `npm run migrate` with `DATABASE_URL` set to apply the versioned SQL files
in `db/migrations`. The runner records each filename in `schema_migrations` and
is safe to re-run. Production startup verifies every repository migration is
already applied; deploy migrations before starting a new production instance.
Use expand/contract changes: deploy compatible schema additions first, deploy
application code next, and remove old columns only in a later release after a
backup/restore rehearsal.

## Quality commands

```sh
npm run format:check
npm run typecheck
npm test
npm run build
npm run check
```

GitHub Actions runs the combined checks and build for pull requests and pushes
to `main`.

## Mainnet status

Mainnet is blocked. See the mandatory
[production-readiness gate](docs/production-readiness.md) for the operational,
security, Testnet release, backup, monitoring and incident-response sign-offs
required before real funds can be supported.

For the mandatory real-wallet Testnet release journey, use the
[`testnet rehearsal procedure`](docs/testnet-release-rehearsal.md) and attach
the completed evidence template to the release ticket. The API never receives
wallet secret keys; wallets sign their own XDR.

Production must set `STELLOC_ALLOWED_ORIGINS` to exact comma-separated frontend
origins. Other browser origins are rejected; protected API calls are also
limited to 120 requests per client IP each minute by default.

Operational monitoring is available at `/metrics`. Protect it with a random
`STELLOC_METRICS_TOKEN` and configure `STELLOC_ALERT_WEBHOOK_URL` for redacted
database and Stellar RPC incident notifications. Encrypted PostgreSQL backup,
clean-restore commands, the automated monthly rehearsal and evidence template
are documented in the [operations runbook](docs/operations-runbook.md).

Network selection is explicit through `STELLOC_NETWORK_MODE`. A production
Testnet deployment remains Testnet; `NODE_ENV=production` never silently enables
real funds. Mainnet additionally requires an approved
`STELLOC_RELEASE_POLICY_JSON` containing jurisdiction, organisation, custody,
asset, retention, disclosure and accountable sign-off evidence. Startup fails
closed when it is missing or incomplete. `GET /policy` exposes the safe public
scope without signatory details, and allocation preparation rejects tokens not
listed by the policy.

## Organisation roles and approval authority

The database schema begins in
[`db/migrations/001_organizations_roles.sql`](db/migrations/001_organizations_roles.sql).
It models organisations, members, the five Stelloc roles, and active approval
authority scoped to one vault contract and allocation. Apply it with your
PostgreSQL migration runner before connecting the persistence adapter.

The API's `POST /v1/payment-approvals/authorize` guard requires a requester
role, a distinct approver role, and active allocation-specific authority. It
rejects self-approval before a wallet-signed Soroban transaction is prepared;
the deployed vault still independently enforces its own approver rule.

## Technology stack

TypeScript, Node.js, Fastify, PostgreSQL, Zod and Stellar JavaScript SDK.

## Contributing

Contributions are welcome. Choose an issue in this repository, discuss scope with maintainers, fork the repository and create a focused branch. Run the quality commands above before opening a pull request. Include a summary, test evidence and any integration or configuration impact. Never commit secrets, wallet keys or production credentials. Report suspected vulnerabilities privately to the maintainers rather than publishing exploit details.

## License

See [LICENSE](LICENSE) for the repository's Apache 2.0 license.

Maintained by [Stellocation](https://github.com/Stellocation).

## Secure API workflows (issues #36–#40)

The backend implements hashed, time-limited, one-use organisation connection codes,
per-actor and per-endpoint rate budgets, strict request/response contracts, durable
tenant-scoped financial idempotency, and a PostgreSQL-backed job queue. Apply
`db/migrations/008_security_workflows.sql` using `npm run migrate` **before**
deploying the updated server or worker. See
[security and job runbook](docs/security-workflows.md) for API examples, failure
recovery, deployment ordering and boundary conditions.

Run the API with `npm start` and a **separate worker** with `npm run worker`;
the worker requires `DATABASE_URL`. Queue state survives service restarts,
and `POST /v1/audit/index` enqueues an audit job in database-backed
deployments. The backend does not store raw connection codes or wallet keys.
Financial operations intentionally remain blocked after an uncertain outcome
until they are reconciled, rather than risking a double submission.

The connection-code redemption response is **not a bearer access token**. It
verifies possession of a one-use code for an existing member but does not
automatically create a login session. Production callers still need managed
organisation-scoped bearer credentials, and Mainnet remains disabled until
independent release approval.
