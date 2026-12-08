import "dotenv/config";

import { Pool } from "pg";

import { ApprovalAuthorizationService } from "./approval-authorization.js";
import { AccessControl } from "./access-control.js";
import { ConnectionCodeService, InMemoryConnectionCodeStore, PostgresConnectionCodeStore } from "./connection-codes.js";
import { FinancialIdempotencyService, MemoryFinancialIdempotencyStore, PostgresFinancialIdempotencyStore } from "./financial-idempotency.js";
import { JobQueue, PostgresJobStore } from "./job-queue.js";
import { MemoryRateLimitStore, PostgresRateLimitStore } from "./rate-limit.js";
import {
  InMemoryWalletAuthStore,
  PostgresWalletAuthStore,
  WalletAuthService,
} from "./wallet-auth.js";
import { buildApp } from "./app.js";
import { ConfigurationError, readConfig } from "./config.js";
import {
  OrganizationRepository,
  PostgresOrganizationRepository,
} from "./organizations.js";
import { OrganizationAdministrationService } from "./organization-administration.js";
import { verifyMigrations } from "./migrations.js";
import { createWebhookAlertSink, OperationalMonitor } from "./operations.js";
import { VaultTransactionService } from "./vault-transaction-service.js";
import {
  InMemoryVaultAuditStore,
  PostgresVaultAuditStore,
  VaultAuditIndexer,
} from "./vault-audit.js";
import {
  InMemoryWalletTransactionSubmissionStore,
  PostgresWalletTransactionSubmissionStore,
  WalletTransactionSubmissionService,
} from "./wallet-transaction-submission.js";

async function start(): Promise<void> {
  try {
    const config = readConfig();
    const databasePool = config.DATABASE_URL
      ? new Pool({ connectionString: config.DATABASE_URL })
      : undefined;
    if (databasePool && config.NODE_ENV === "production")
      await verifyMigrations(databasePool);
    const auditStore = databasePool
      ? new PostgresVaultAuditStore(databasePool)
      : new InMemoryVaultAuditStore();
    const submissionStore = databasePool
      ? new PostgresWalletTransactionSubmissionStore(databasePool)
      : new InMemoryWalletTransactionSubmissionStore();
    const organizations = databasePool
      ? new PostgresOrganizationRepository(databasePool)
      : new OrganizationRepository();
    const walletAuth = new WalletAuthService(
      config,
      organizations,
      databasePool
        ? new PostgresWalletAuthStore(databasePool)
        : new InMemoryWalletAuthStore(),
    );
    const jobs = databasePool ? new JobQueue(new PostgresJobStore(databasePool)) : undefined;
    const operationalMonitor = new OperationalMonitor({
      alertSink: config.STELLOC_ALERT_WEBHOOK_URL
        ? jobs
          ? async (alert) => { await jobs.enqueue("system", { type: "alert-notification", payload: alert }); }
          : createWebhookAlertSink(config.STELLOC_ALERT_WEBHOOK_URL)
        : undefined,
    });
    const app = buildApp(config, {
      operationalMonitor,
      jobs,
      rateLimitStore: databasePool
        ? new PostgresRateLimitStore(databasePool) : new MemoryRateLimitStore(),
      financialIdempotency: new FinancialIdempotencyService(
        databasePool ? new PostgresFinancialIdempotencyStore(databasePool) : new MemoryFinancialIdempotencyStore(),
      ),
      connectionCodes: new ConnectionCodeService(
        databasePool ? new PostgresConnectionCodeStore(databasePool) : new InMemoryConnectionCodeStore(),
        organizations,
      ),
      isOrganizationAdmin: async (organizationId, memberId) => {
        const member = await organizations.getMember(memberId, organizationId);
        return member?.organizationId === organizationId &&
          await organizations.hasRole(memberId, "organization_admin", organizationId);
      },
      readiness: databasePool
        ? async () => {
            await databasePool.query("SELECT 1");
          }
        : undefined,
      accessControl: new AccessControl(config, walletAuth),
      walletAuth,
      organizationStore: organizations,
      vaultTenantAccess: async (organizationId, contractId) => {
        if (!databasePool) return false;
        const result = await databasePool.query(
          "SELECT 1 FROM organization_vaults WHERE organization_id = $1 AND vault_contract_id = $2",
          [organizationId, contractId],
        );
        return (result.rowCount ?? 0) > 0;
      },
      approvalAuthorization: new ApprovalAuthorizationService(organizations),
      organizationAdministration: new OrganizationAdministrationService(
        organizations,
      ),
      vaultTransactions: new VaultTransactionService(config),
      walletTransactionSubmission: new WalletTransactionSubmissionService(
        config,
        submissionStore,
      ),
      vaultAuditIndexer: new VaultAuditIndexer(config, auditStore),
      vaultAuditStore: auditStore,
    });
    if (databasePool) app.addHook("onClose", () => databasePool.end());
    await app.listen({ host: config.HOST, port: config.PORT });
  } catch (error) {
    if (error instanceof ConfigurationError) {
      console.error(
        JSON.stringify({
          error: {
            code: "INVALID_CONFIGURATION",
            message: error.message,
            issues: error.issues,
          },
        }),
      );
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  }
}

void start();
