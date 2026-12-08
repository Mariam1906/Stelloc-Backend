import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { AccessControl } from "./access-control.js";
import { buildApp } from "./app.js";
import type { AppConfig } from "./config.js";
import {
  ConnectionCodeService,
  InMemoryConnectionCodeStore,
  ConnectionCodeError,
} from "./connection-codes.js";
import {
  FinancialIdempotencyService,
  IdempotencyError,
  MemoryFinancialIdempotencyStore,
} from "./financial-idempotency.js";
import { JobQueue, MemoryJobStore } from "./job-queue.js";
import { OperationalMonitor } from "./operations.js";
import { OrganizationRepository } from "./organizations.js";
import { classifyRequest, rateBudget } from "./rate-limit.js";

const org = "a9c10731-593f-400f-b28d-1e83bc1c1049";
const admin = "e03d3bdf-dd13-4917-9baf-b7d5129bc278";
const member = "942f26a0-1e28-4a38-806b-141fb227a676";
const config: AppConfig = {
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  PORT: 3000,
  LOG_LEVEL: "fatal",
  STELLOC_NETWORK_MODE: "testnet",
  STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
  STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  STELLOC_VAULT_CONTRACT_ID:
    "CDCBXLMB3SEFBLAOVKCFTLXV53A2MAUDD2WQ2SHLLN5WMAY4ARRPBPRF",
  STELLOC_EVENT_START_LEDGER: 1,
};
function fixture() {
  const repo = new OrganizationRepository();
  repo.addOrganization({ id: org, name: "Engineering" });
  repo.addMember({
    id: admin,
    organizationId: org,
    stellarAddress: "GADMIN",
    displayName: "Admin",
  });
  repo.addMember({
    id: member,
    organizationId: org,
    stellarAddress: "GMEMBER",
    displayName: "Member",
  });
  repo.grantRole(admin, "organization_admin");
  repo.grantRole(admin, "approver");
  const codes = new InMemoryConnectionCodeStore();
  const tokens = {
    ...config,
    STELLOC_ACCESS_TOKENS: JSON.stringify([
      { token: "admin-secret", organizationId: org, memberId: admin },
      { token: "member-secret", organizationId: org, memberId: member },
    ]),
  };
  return {
    repo,
    codes,
    tokens,
    service: new ConnectionCodeService(codes, repo),
  };
}
const adminHeaders = {
  authorization: "Bearer admin-secret",
  "x-stelloc-organization-id": org,
};

test("secure connection codes are hashed, scoped, single-use, expiring, auditable and revocable", async () => {
  const f = fixture();
  const app = buildApp(f.tokens, {
    accessControl: new AccessControl(f.tokens),
    organizationStore: f.repo,
    connectionCodes: f.service,
  });
  try {
    const created = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes",
      headers: adminHeaders,
      payload: { targetMemberId: member },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.headers["cache-control"], "no-store");
    const issued: { id: string; code: string; expiresAt: string } =
      created.json();
    assert.equal(issued.code.length, 43);
    assert.ok(issued.expiresAt);
    assert.ok(
      !JSON.stringify([...f.codes.records.values()]).includes(issued.code),
    );
    assert.equal(f.codes.events[0]?.type, "issued");
    const redeemed = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/redeem",
      payload: { code: issued.code, targetMemberId: member },
    });
    assert.equal(redeemed.statusCode, 200);
    assert.equal(redeemed.json().organizationId, org);
    const replay = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/redeem",
      payload: { code: issued.code, targetMemberId: member },
    });
    assert.equal(replay.statusCode, 403);
    assert.equal(replay.json().error.code, "CONNECTION_CODE_INVALID");
    const revokeRedeemed = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/" + issued.id + "/revoke",
      headers: adminHeaders,
      payload: {},
    });
    assert.equal(revokeRedeemed.statusCode, 200);
    assert.deepEqual(
      f.codes.events.map((x) => x.type),
      ["issued", "redeemed", "revoked"],
    );
    const other = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes",
      headers: adminHeaders,
      payload: { targetMemberId: member, ttlMinutes: 5 },
    });
    assert.equal(other.statusCode, 201);
    const revoked = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/" + other.json().id + "/revoke",
      headers: adminHeaders,
      payload: {},
    });
    assert.equal(revoked.statusCode, 200);
    const afterRevoke = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/redeem",
      payload: { code: other.json().code, targetMemberId: member },
    });
    assert.equal(afterRevoke.statusCode, 403);
  } finally {
    await app.close();
  }
});
test("non-admin cannot issue codes and badly formed data is rejected before services", async () => {
  const f = fixture();
  const app = buildApp(f.tokens, {
    accessControl: new AccessControl(f.tokens),
    organizationStore: f.repo,
    connectionCodes: f.service,
  });
  try {
    const denied = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes",
      headers: {
        authorization: "Bearer member-secret",
        "x-stelloc-organization-id": org,
      },
      payload: { targetMemberId: member },
    });
    assert.equal(denied.statusCode, 403);
    const malformed = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes",
      headers: adminHeaders,
      payload: { targetMemberId: member, privateKey: "sensitive" },
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(f.codes.records.size, 0);
  } finally {
    await app.close();
  }
});
test("connection-code endpoint rejects oversized bodies before service logic", async () => {
  const app = buildApp(config);
  try {
    const result = await app.inject({
      method: "POST",
      url: "/v1/organization/connection-codes/redeem",
      payload: { code: "x".repeat(4096), targetMemberId: member },
    });
    assert.equal(result.statusCode, 413);
    assert.equal(result.json().error.code, "BODY_TOO_LARGE");
  } finally {
    await app.close();
  }
});
test("rate classes have tighter budgets for credential redemption, plus safe retry guidance and metrics", async () => {
  assert.equal(
    classifyRequest("POST", "/v1/organization/connection-codes/redeem"),
    "connection-redeem",
  );
  assert.ok(rateBudget("connection-redeem") < rateBudget("read"));
  const monitor = new OperationalMonitor();
  const app = buildApp(config, { operationalMonitor: monitor });
  try {
    const values = [];
    for (let index = 0; index < 6; index++)
      values.push(
        await app.inject({
          method: "POST",
          url: "/v1/organization/connection-codes/redeem",
          payload: { code: "x".repeat(43), targetMemberId: member },
        }),
      );
    assert.equal(values[5]?.statusCode, 429);
    assert.ok(Number(values[5]?.headers["retry-after"]) >= 1);
    assert.match(monitor.renderPrometheus(), /stelloc_abuse_events_total/);
  } finally {
    await app.close();
  }
});
test("financial idempotency rejects conflicting reuse, caches exact responses, and scopes tenants and actions", async () => {
  const store = new MemoryFinancialIdempotencyStore();
  const service = new FinancialIdempotencyService(store);
  const key = randomUUID();
  let performed = 0;
  const operation = async () => {
    performed++;
    return { prepared: true };
  };
  const first = await service.run(org, "deposit", key, { value: 1 }, operation);
  const repeated = await service.run(
    org,
    "deposit",
    key,
    { value: 1 },
    operation,
  );
  assert.deepEqual(first, repeated);
  assert.equal(performed, 1);
  await assert.rejects(
    service.run(org, "deposit", key, { value: 2 }, operation),
    (error: unknown) =>
      error instanceof IdempotencyError &&
      error.code === "IDEMPOTENCY_CONFLICT",
  );
  await service.run(org, "approve-payment", key, { value: 1 }, operation);
  await service.run(randomUUID(), "deposit", key, { value: 1 }, operation);
  assert.equal(performed, 3);
  const blockedKey = randomUUID();
  const original = service.run(
    org,
    "deposit",
    blockedKey,
    { value: 1 },
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { done: true };
    },
  );
  await assert.rejects(
    service.run(org, "deposit", blockedKey, { value: 1 }, operation),
    (error: unknown) =>
      error instanceof IdempotencyError &&
      error.code === "IDEMPOTENCY_IN_PROGRESS",
  );
  await original;
});
test("API does not repeat financial mutation when the same Idempotency-Key is retried", async () => {
  const f = fixture();
  let calls = 0;
  const app = buildApp(f.tokens, {
    accessControl: new AccessControl(f.tokens),
    organizationStore: f.repo,
    vaultTenantAccess: async () => true,
    financialIdempotency: new FinancialIdempotencyService(
      new MemoryFinancialIdempotencyStore(),
    ),
    vaultTransactions: {
      prepare: async () => {
        calls++;
        return {
          action: "approve-payment",
          contractId: config.STELLOC_VAULT_CONTRACT_ID,
          transactionXdr: "prepared-xdr",
        };
      },
    } as never,
  });
  try {
    const key = randomUUID();
    const payload = {
      action: "approve-payment",
      sourceAccount: "GADMIN",
      paymentId: "1",
    };
    const options = {
      method: "POST" as const,
      url: "/v1/vault/transactions",
      headers: { ...adminHeaders, "idempotency-key": key },
    };
    const first = await app.inject({ ...options, payload });
    const replay = await app.inject({ ...options, payload });
    assert.equal(first.statusCode, 200);
    assert.equal(replay.statusCode, 200);
    assert.equal(calls, 1);
    const conflict = await app.inject({
      ...options,
      payload: { ...payload, paymentId: "2" },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, "IDEMPOTENCY_CONFLICT");
    const missing = await app.inject({
      method: "POST",
      url: "/v1/vault/transactions",
      headers: adminHeaders,
      payload,
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(calls, 1);
    const badQuery = await app.inject({
      ...options,
      url: "/v1/vault/transactions?private=true",
      payload,
    });
    assert.equal(badQuery.statusCode, 400);
  } finally {
    await app.close();
  }
});
test("worker processes queued jobs; bounded failures become dead letters and can be retried", async () => {
  const store = new MemoryJobStore();
  const queue = new JobQueue(store);
  const job = await queue.enqueue(org, { type: "audit-index", payload: {} });
  const tenantIsolation = await queue.get(job.id, randomUUID());
  assert.equal(tenantIsolation, undefined);
  let count = 0;
  const handlers = {
    auditIndexer: {
      sync: async () => {
        count++;
        return { indexed: 1, cursor: "next" };
      },
    } as never,
    submissions: {} as never,
  };
  assert.equal(await queue.runOnce(handlers), true);
  assert.equal((await queue.get(job.id, org))?.status, "succeeded");
  assert.equal(count, 1);
  const failing = await queue.enqueue(org, {
    type: "audit-index",
    payload: {},
  });
  const broken = {
    auditIndexer: {
      sync: async () => {
        throw new Error("secret-key-here");
      },
    } as never,
    submissions: {} as never,
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const record = store.jobs.get(failing.id)!;
    record.availableAt = 0;
    assert.equal(await queue.runOnce(broken), true);
  }
  assert.equal((await queue.get(failing.id, org))?.status, "dead");
  assert.equal(
    (await queue.get(failing.id, org))?.errorCode,
    "JOB_EXECUTION_FAILED",
  );
  assert.equal(await queue.retryDead(failing.id, randomUUID()), false);
  assert.equal(await queue.retryDead(failing.id, org), true);
  assert.equal(await queue.runOnce(handlers), true);
  assert.equal((await queue.get(failing.id, org))?.status, "succeeded");
});
test("a malformed service response is blocked by the runtime response schema", async () => {
  const f = fixture();
  const app = buildApp(f.tokens, {
    accessControl: new AccessControl(f.tokens),
    organizationStore: f.repo,
    vaultTenantAccess: async () => true,
    vaultTransactions: { prepare: async () => ({ unexpected: true }) } as never,
  });
  try {
    const result = await app.inject({
      method: "POST",
      url: "/v1/vault/transactions",
      headers: adminHeaders,
      payload: {
        action: "approve-payment",
        sourceAccount: "GADMIN",
        paymentId: "1",
      },
    });
    assert.equal(result.statusCode, 500);
    assert.equal(result.json().error.code, "RESPONSE_CONTRACT_VIOLATION");
  } finally {
    await app.close();
  }
});
