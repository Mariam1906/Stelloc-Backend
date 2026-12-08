import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AuthenticatedPrincipal } from "./access-control.js";
import type { OrganizationStore } from "./organizations.js";

export class ConnectionCodeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 403,
  ) {
    super(message);
  }
}
export interface ConnectionCode {
  id: string;
  organizationId: string;
  targetMemberId: string;
  createdBy: string;
  hash: string;
  expiresAt: Date;
  redeemedAt?: Date;
  revokedAt?: Date;
}
export interface ConnectionCodeStore {
  issue(record: ConnectionCode): Promise<void>;
  redeem(
    hash: string,
    targetMemberId: string,
  ): Promise<
    Pick<ConnectionCode, "organizationId" | "targetMemberId"> | undefined
  >;
  revoke(
    id: string,
    organizationId: string,
    actorMemberId: string,
  ): Promise<boolean>;
}
export class InMemoryConnectionCodeStore implements ConnectionCodeStore {
  readonly records = new Map<string, ConnectionCode>();
  readonly events: Array<{ id: string; type: string; actor?: string }> = [];
  async issue(record: ConnectionCode) {
    this.records.set(record.id, record);
    this.events.push({
      id: record.id,
      type: "issued",
      actor: record.createdBy,
    });
  }
  async redeem(hash: string, targetMemberId: string) {
    const record = [...this.records.values()].find(
      (value) => value.hash === hash,
    );
    if (
      !record ||
      record.targetMemberId !== targetMemberId ||
      record.expiresAt.getTime() <= Date.now() ||
      record.revokedAt ||
      record.redeemedAt
    )
      return undefined;
    record.redeemedAt = new Date();
    this.events.push({
      id: record.id,
      type: "redeemed",
      actor: targetMemberId,
    });
    return { organizationId: record.organizationId, targetMemberId };
  }
  async revoke(id: string, organizationId: string, actorMemberId: string) {
    const record = this.records.get(id);
    if (!record || record.organizationId !== organizationId || record.revokedAt)
      return false;
    record.revokedAt = new Date();
    this.events.push({ id, type: "revoked", actor: actorMemberId });
    return true;
  }
}
export class PostgresConnectionCodeStore implements ConnectionCodeStore {
  constructor(private readonly pool: Pool) {}
  async issue(record: ConnectionCode) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO organization_connection_codes
           (id, organization_id, target_member_id, created_by, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          record.id,
          record.organizationId,
          record.targetMemberId,
          record.createdBy,
          record.hash,
          record.expiresAt,
        ],
      );
      await client.query(
        `INSERT INTO connection_code_events (id, code_id, organization_id, event_type, actor_member_id)
         VALUES ($1, $2, $3, 'issued', $4)`,
        [randomUUID(), record.id, record.organizationId, record.createdBy],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async redeem(hash: string, targetMemberId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<{
        id: string;
        organization_id: string;
        target_member_id: string;
      }>(
        `UPDATE organization_connection_codes SET redeemed_at = NOW()
         WHERE code_hash = $1 AND target_member_id = $2
           AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > NOW()
         RETURNING id, organization_id, target_member_id`,
        [hash, targetMemberId],
      );
      const record = result.rows[0];
      if (record)
        await client.query(
          `INSERT INTO connection_code_events (id, code_id, organization_id, event_type, actor_member_id)
         VALUES ($1, $2, $3, 'redeemed', $4)`,
          [randomUUID(), record.id, record.organization_id, targetMemberId],
        );
      await client.query("COMMIT");
      return record
        ? {
            organizationId: record.organization_id,
            targetMemberId: record.target_member_id,
          }
        : undefined;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async revoke(id: string, organizationId: string, actorMemberId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `UPDATE organization_connection_codes SET revoked_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [id, organizationId],
      );
      if (result.rowCount)
        await client.query(
          `INSERT INTO connection_code_events (id, code_id, organization_id, event_type, actor_member_id)
         VALUES ($1, $2, $3, 'revoked', $4)`,
          [randomUUID(), id, organizationId, actorMemberId],
        );
      await client.query("COMMIT");
      return Boolean(result.rowCount);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}
export class ConnectionCodeService {
  constructor(
    private readonly store: ConnectionCodeStore,
    private readonly organizations: OrganizationStore,
  ) {}
  private async requireAdmin(principal: AuthenticatedPrincipal) {
    if (
      !(await this.organizations.hasRole(
        principal.memberId,
        "organization_admin",
        principal.organizationId,
      ))
    )
      throw new ConnectionCodeError(
        "ORGANIZATION_ADMIN_REQUIRED",
        "Only an organization administrator may manage connection codes",
      );
  }
  async issue(
    principal: AuthenticatedPrincipal,
    targetMemberId: string,
    ttlMinutes: number,
  ) {
    await this.requireAdmin(principal);
    if (!Number.isInteger(ttlMinutes) || ttlMinutes < 5 || ttlMinutes > 60)
      throw new ConnectionCodeError(
        "CONNECTION_CODE_TTL_INVALID",
        "Code lifetime must be between 5 and 60 minutes",
        400,
      );
    const member = await this.organizations.getMember(
      targetMemberId,
      principal.organizationId,
    );
    if (!member || member.organizationId !== principal.organizationId)
      throw new ConnectionCodeError(
        "MEMBER_NOT_FOUND",
        "The member does not exist in this organization",
        404,
      );
    const code = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
    await this.store.issue({
      id,
      organizationId: principal.organizationId,
      targetMemberId,
      createdBy: principal.memberId,
      hash: codeHash(code),
      expiresAt,
    });
    return { id, code, expiresAt: expiresAt.toISOString() };
  }
  async redeem(code: string, targetMemberId: string) {
    const record = await this.store.redeem(codeHash(code), targetMemberId);
    if (!record)
      throw new ConnectionCodeError(
        "CONNECTION_CODE_INVALID",
        "Connection code is invalid or expired",
      );
    return {
      organizationId: record.organizationId,
      memberId: record.targetMemberId,
      connected: true,
    };
  }
  async revoke(principal: AuthenticatedPrincipal, id: string) {
    await this.requireAdmin(principal);
    if (
      !(await this.store.revoke(
        id,
        principal.organizationId,
        principal.memberId,
      ))
    )
      throw new ConnectionCodeError(
        "CONNECTION_CODE_NOT_FOUND",
        "Connection code not found",
        404,
      );
  }
}
function codeHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
