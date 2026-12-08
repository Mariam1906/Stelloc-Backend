import "dotenv/config";

import { Pool } from "pg";
import { ConfigurationError, readConfig } from "./config.js";
import { verifyMigrations } from "./migrations.js";
import { JobQueue, PostgresJobStore } from "./job-queue.js";
import { PostgresVaultAuditStore, VaultAuditIndexer } from "./vault-audit.js";
import {
  PostgresWalletTransactionSubmissionStore,
  WalletTransactionSubmissionService,
} from "./wallet-transaction-submission.js";
import { createWebhookAlertSink } from "./operations.js";

// Run separately from the API: npm run worker. Workers are at-least-once;
// every job handler must remain idempotent.
async function main() {
  const config = readConfig();
  if (!config.DATABASE_URL)
    throw new Error("DATABASE_URL is required for durable background jobs");
  const pool = new Pool({ connectionString: config.DATABASE_URL });
  try {
    await verifyMigrations(pool);
    const queue = new JobQueue(new PostgresJobStore(pool));
    const handlers = {
      auditIndexer: new VaultAuditIndexer(
        config,
        new PostgresVaultAuditStore(pool),
      ),
      submissions: new WalletTransactionSubmissionService(
        config,
        new PostgresWalletTransactionSubmissionStore(pool),
      ),
      alertSink: config.STELLOC_ALERT_WEBHOOK_URL
        ? createWebhookAlertSink(config.STELLOC_ALERT_WEBHOOK_URL)
        : undefined,
    };
    let running = true;
    process.once("SIGTERM", () => {
      running = false;
    });
    process.once("SIGINT", () => {
      running = false;
    });
    while (running) {
      try {
        const processed = await queue.runOnce(handlers);
        if (!processed)
          await new Promise((resolve) => setTimeout(resolve, 1000));
      } catch {
        // Do not print database credentials or exception objects in worker logs.
        console.error("Background worker cycle failed; retrying");
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  } finally {
    await pool.end();
  }
}
void main().catch((error: unknown) => {
  if (error instanceof ConfigurationError)
    console.error("Invalid worker configuration");
  else console.error("Background worker startup failed");
  process.exitCode = 1;
});
