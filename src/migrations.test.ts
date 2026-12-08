import assert from "node:assert/strict";
import test from "node:test";
import { requiredMigrations } from "./migrations.js";

test("discovers the complete ordered production migration set", async () => {
  assert.deepEqual(await requiredMigrations(), [
    "001_organizations_roles.sql",
    "002_vault_audit_events.sql",
    "003_wallet_transaction_submissions.sql",
    "004_organization_administration_audit.sql",
    "005_viewer_role.sql",
    "006_tenant_integrity_and_treasury.sql",
    "007_wallet_auth.sql",
    "008_security_workflows.sql",
  ]);
});
