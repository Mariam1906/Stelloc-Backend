import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";

import {
  PostgresConnectionCodeStore,
  ConnectionCodeService,
} from "./connection-codes.js";
import {
  FinancialIdempotencyService,
  PostgresFinancialIdempotencyStore,
} from "./financial-idempotency.js";
import { JobQueue, PostgresJobStore } from "./job-queue.js";
import { applyMigrations } from "./migrations.js";
import { PostgresOrganizationRepository } from "./organizations.js";
import { PostgresRateLimitStore } from "./rate-limit.js";

test("PostgreSQL persists code redemption, actor throttles, reservations, and job lifecycle", async (t) => {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return t.skip("DATABASE_URL required");
  const pool = new Pool({ connectionString });
  t.after(async () => pool.end());
  await applyMigrations(pool);
  const organizationId = randomUUID();
  const memberId = randomUUID();
  const actorId = randomUUID();
  await pool.query(
    "INSERT INTO organizations (id, name) VALUES ($1, 'Integration Test')",
    [organizationId],
  );
  for (const id of [memberId, actorId])
    await pool.query(
      "INSERT INTO members (id, organization_id, stellar_address, display_name) VALUES ($1, $2, $3, 'Test')",
      [id, organizationId, "G" + id.replaceAll("-", "").toUpperCase()],
    );
  await pool.query(
    "INSERT INTO member_roles (organization_id, member_id, role) VALUES ($1, $2, 'organization_admin')",
    [organizationId, actorId],
  );
  const codes = new ConnectionCodeService(
    new PostgresConnectionCodeStore(pool),
    new PostgresOrganizationRepository(pool),
  );
  const principal = { organizationId, memberId: actorId };
  const issued = await codes.issue(principal, memberId, 5);
  assert.equal(
    (
      await pool.query(
        "SELECT code_hash FROM organization_connection_codes WHERE id = $1",
        [issued.id],
      )
    ).rows[0].code_hash.length,
    64,
  );
  assert.ok(
    !(
      await pool.query(
        "SELECT code_hash FROM organization_connection_codes WHERE id = $1",
        [issued.id],
      )
    ).rows[0].code_hash.includes(issued.code),
  );
  assert.equal(
    (await codes.redeem(issued.code, memberId)).organizationId,
    organizationId,
  );
  await assert.rejects(codes.redeem(issued.code, memberId));
  assert.equal(
    (
      await pool.query(
        "SELECT COUNT(*)::integer AS count FROM connection_code_events WHERE code_id = $1",
        [issued.id],
      )
    ).rows[0].count,
    2,
  );
  const rate = new PostgresRateLimitStore(pool);
  const bucket = randomUUID();
  const outcomes = await Promise.all(
    [1, 2, 3, 4].map(() => rate.consume(bucket, 2, 60_000)),
  );
  assert.equal(outcomes.filter((value) => value.allowed).length, 2);
  const idempotency = new FinancialIdempotencyService(
    new PostgresFinancialIdempotencyStore(pool),
  );
  const key = randomUUID();
  let executions = 0;
  const operation = async () => {
    executions++;
    return { id: 5 };
  };
  assert.deepEqual(
    await idempotency.run(
      organizationId,
      "deposit",
      key,
      { amount: 5 },
      operation,
    ),
    { id: 5 },
  );
  assert.deepEqual(
    await idempotency.run(
      organizationId,
      "deposit",
      key,
      { amount: 5 },
      operation,
    ),
    { id: 5 },
  );
  assert.equal(executions, 1);
  await assert.rejects(
    idempotency.run(organizationId, "deposit", key, { amount: 7 }, operation),
  );
  const jobs = new JobQueue(new PostgresJobStore(pool));
  const pending = await jobs.enqueue(organizationId, {
    type: "audit-index",
    payload: {},
  });
  assert.equal((await jobs.get(pending.id, organizationId))?.status, "pending");
  await jobs.runOnce({
    auditIndexer: {
      sync: async () => ({ indexed: 1, cursor: "postgre" }),
    } as never,
    submissions: {} as never,
  });
  assert.equal(
    (await jobs.get(pending.id, organizationId))?.status,
    "succeeded",
  );
  assert.equal(await jobs.get(pending.id, randomUUID()), undefined);
});
