import { createHash } from "node:crypto";
import type { Pool } from "pg";

interface Claim {
  kind: "new" | "pending" | "replay" | "conflict";
  result?: unknown;
}
export interface FinancialIdempotencyStore {
  claim(
    organizationId: string,
    action: string,
    key: string,
    requestHash: string,
  ): Promise<Claim>;
  finish(
    organizationId: string,
    action: string,
    key: string,
    result: unknown,
  ): Promise<void>;
}
export class IdempotencyError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 409,
  ) {
    super(message);
  }
}
export class MemoryFinancialIdempotencyStore implements FinancialIdempotencyStore {
  private readonly entries = new Map<
    string,
    { hash: string; completed: boolean; result?: unknown }
  >();
  async claim(
    tenant: string,
    action: string,
    key: string,
    hash: string,
  ): Promise<Claim> {
    const name = JSON.stringify([tenant, action, key]);
    const existing = this.entries.get(name);
    if (existing) {
      if (existing.hash !== hash) return { kind: "conflict" };
      return existing.completed
        ? { kind: "replay", result: existing.result }
        : { kind: "pending" };
    }
    this.entries.set(name, { hash, completed: false });
    return { kind: "new" };
  }
  async finish(tenant: string, action: string, key: string, result: unknown) {
    const entry = this.entries.get(JSON.stringify([tenant, action, key]));
    if (!entry) throw new Error("Missing idempotency reservation");
    entry.result = result;
    entry.completed = true;
  }
}
export class PostgresFinancialIdempotencyStore implements FinancialIdempotencyStore {
  constructor(private readonly pool: Pool) {}
  async claim(
    tenant: string,
    action: string,
    key: string,
    hash: string,
  ): Promise<Claim> {
    const inserted = await this.pool.query(
      `INSERT INTO financial_idempotency (organization_id, action, idempotency_key, request_hash, status)
       VALUES ($1, $2, $3, $4, 'pending') ON CONFLICT DO NOTHING RETURNING idempotency_key`,
      [tenant, action, key, hash],
    );
    if (inserted.rowCount) return { kind: "new" };
    const existing = await this.pool.query<{
      request_hash: string;
      status: string;
      result: unknown;
    }>(
      `SELECT request_hash, status, result FROM financial_idempotency
       WHERE organization_id = $1 AND action = $2 AND idempotency_key = $3`,
      [tenant, action, key],
    );
    const row = existing.rows[0];
    if (!row) throw new Error("Missing idempotency reservation after conflict");
    if (row.request_hash !== hash) return { kind: "conflict" };
    return row.status === "completed"
      ? { kind: "replay", result: row.result }
      : { kind: "pending" };
  }
  async finish(tenant: string, action: string, key: string, result: unknown) {
    const updated = await this.pool.query(
      `UPDATE financial_idempotency SET status = 'completed', result = $4::jsonb, completed_at = NOW()
       WHERE organization_id = $1 AND action = $2 AND idempotency_key = $3 AND status = 'pending'`,
      [tenant, action, key, JSON.stringify(result)],
    );
    if (updated.rowCount !== 1)
      throw new Error("Idempotency result could not be persisted");
  }
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => JSON.stringify(key) + ":" + canonical(val))
      .join(",")}}`;
  return JSON.stringify(value);
}
export function hashRequest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
export function tenantSubmissionKey(
  organizationId: string,
  key: string,
): string {
  const hex = createHash("sha256")
    .update(JSON.stringify([organizationId, key]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export class FinancialIdempotencyService {
  constructor(private readonly store: FinancialIdempotencyStore) {}
  async run<T>(
    organizationId: string,
    action: string,
    key: string,
    request: unknown,
    operation: () => Promise<T>,
  ): Promise<T> {
    const claim = await this.store.claim(
      organizationId,
      action,
      key,
      hashRequest(request),
    );
    if (claim.kind === "conflict")
      throw new IdempotencyError(
        "IDEMPOTENCY_CONFLICT",
        "This key has already been used for a different request",
      );
    if (claim.kind === "pending")
      throw new IdempotencyError(
        "IDEMPOTENCY_IN_PROGRESS",
        "The original request is still processing or requires reconciliation",
      );
    if (claim.kind === "replay") return claim.result as T;
    // Deliberately keep pending on unknown outcomes: never replay an uncertain financial effect.
    const result = await operation();
    await this.store.finish(organizationId, action, key, result);
    return result;
  }
}
