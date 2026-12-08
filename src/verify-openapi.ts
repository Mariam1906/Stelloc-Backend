import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import type { AppConfig } from "./config.js";

const path = "openapi/v1.json";
export async function verifyOpenApi(): Promise<void> {
  const spec = JSON.parse(await readFile(path, "utf8")) as {
    openapi: string;
    info: { version: string };
    paths: Record<
      string,
      Record<
        string,
        { operationId: string; security: Array<Record<string, unknown>> }
      >
    >;
    components: {
      schemas: Record<string, unknown>;
      parameters: Record<string, unknown>;
    };
  };
  assert.match(spec.openapi, /^3\.1\./);
  assert.match(spec.info.version, /^1\.[0-9]+\.[0-9]+$/);
  const config = {
    NODE_ENV: "test",
    LOG_LEVEL: "fatal",
    STELLOC_NETWORK_MODE: "testnet",
    STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
    STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    STELLOC_VAULT_CONTRACT_ID:
      "CDCBXLMB3SEFBLAOVKCFTLXV53A2MAUDD2WQ2SHLLN5WMAY4ARRPBPRF",
    STELLOC_EVENT_START_LEDGER: 1,
  } as AppConfig;
  const routes: string[] = [];
  const app = buildApp(config, { routeCollector: routes });
  try {
    await app.ready();
    const actual = new Set(routes);
    const seen = new Set<string>();
    const seenOperationIds = new Set<string>();
    for (const [pathName, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const runtimePath = pathName.replace(/\{([^}]+)\}/g, ":$1");
        const key = `${method.toUpperCase()} ${runtimePath}`;
        assert(actual.has(key), `OpenAPI endpoint not registered: ${key}`);
        assert(
          !seenOperationIds.has(op.operationId),
          `Duplicate operationId ${op.operationId}`,
        );
        seen.add(key);
        seenOperationIds.add(op.operationId);
        if (
          pathName.startsWith("/v1/") &&
          ![
            "/v1/auth/challenge",
            "/v1/auth/sessions",
            "/v1/organization/connection-codes/redeem",
          ].includes(pathName)
        ) {
          assert(
            op.security.some(
              (entry) => "BearerAuth" in entry && "OrganizationId" in entry,
            ),
            `Missing two-factor tenant header contract on ${key}`,
          );
        }
      }
    }
    assert.deepEqual(
      [...seen].sort(),
      [...actual].sort(),
      "All runtime routes must be documented",
    );
    const refs = JSON.stringify(spec).matchAll(
      /"\$ref": "#\/components\/(schemas|parameters)\/([^"]+)"/g,
    );
    for (const match of refs) {
      const section = match[1] as "schemas" | "parameters";
      const id = match[2]!;
      assert(
        id in spec.components[section],
        `Unknown OpenAPI reference ${section}/${id}`,
      );
    }
  } finally {
    await app.close();
  }
}

if (process.argv[1]?.endsWith("verify-openapi.ts")) {
  verifyOpenApi().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
