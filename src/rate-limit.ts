import { createHash } from "node:crypto";
import type { Pool } from "pg";

export interface RateLimitResult {
  allowed: boolean;
  retryAfter: number;
}
export interface RateLimitStore {
  consume(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult>;
}
interface Window {
  start: number;
  count: number;
}
export class MemoryRateLimitStore implements RateLimitStore {
  private readonly windows = new Map<string, Window>();
  async consume(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult> {
    const now = Date.now();
    if (this.windows.size > 20_000)
      for (const [name, value] of this.windows)
        if (now - value.start >= windowMs) this.windows.delete(name);
    const previous = this.windows.get(key);
    const window =
      previous && now - previous.start < windowMs
        ? previous
        : { start: now, count: 0 };
    window.count++;
    this.windows.set(key, window);
    return {
      allowed: window.count <= limit,
      retryAfter: Math.max(
        1,
        Math.ceil((windowMs - (now - window.start)) / 1000),
      ),
    };
  }
}
export class PostgresRateLimitStore implements RateLimitStore {
  constructor(private readonly pool: Pool) {}
  async consume(
    key: string,
    limit: number,
    windowMs: number,
  ): Promise<RateLimitResult> {
    const hashed = createHash("sha256").update(key).digest("hex");
    const result = await this.pool.query<{
      count: number;
      retry_after: number;
    }>(
      `INSERT INTO api_rate_windows (bucket_hash, window_started_at, count)
       VALUES ($1, NOW(), 1)
       ON CONFLICT (bucket_hash) DO UPDATE
       SET count = CASE WHEN api_rate_windows.window_started_at <= NOW() - ($2::integer * INTERVAL '1 millisecond')
                        THEN 1 ELSE api_rate_windows.count + 1 END,
           window_started_at = CASE WHEN api_rate_windows.window_started_at <= NOW() - ($2::integer * INTERVAL '1 millisecond')
                                    THEN NOW() ELSE api_rate_windows.window_started_at END
       RETURNING count, GREATEST(1, CEIL(EXTRACT(EPOCH FROM
         (window_started_at + ($2::integer * INTERVAL '1 millisecond') - NOW())))::integer) AS retry_after`,
      [hashed, windowMs],
    );
    const row = result.rows[0]!;
    return { allowed: row.count <= limit, retryAfter: row.retry_after };
  }
}
export type RateClass =
  | "auth-session"
  | "auth-challenge"
  | "connection-redeem"
  | "connection-admin"
  | "financial"
  | "read"
  | "write";
export function classifyRequest(method: string, url: string): RateClass {
  const path = url.split("?")[0] ?? url;
  if (path === "/v1/auth/sessions") return "auth-session";
  if (path === "/v1/auth/challenge") return "auth-challenge";
  if (path === "/v1/organization/connection-codes/redeem")
    return "connection-redeem";
  if (path.startsWith("/v1/organization/connection-codes"))
    return "connection-admin";
  if (
    path.startsWith("/v1/vault/transactions") ||
    path.startsWith("/v1/payment-approvals")
  )
    return "financial";
  return method === "GET" ? "read" : "write";
}
export function rateBudget(type: RateClass, globalMax = 120): number {
  const caps: Record<RateClass, number> = {
    "auth-session": 8,
    "auth-challenge": 12,
    "connection-redeem": 5,
    "connection-admin": 10,
    financial: 40,
    read: 120,
    write: 60,
  };
  return Math.min(globalMax, caps[type]);
}
