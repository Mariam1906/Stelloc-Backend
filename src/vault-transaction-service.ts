import {
  Address,
  BASE_FEE,
  Contract,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

import type { AppConfig } from "./config.js";
import { parseReleasePolicy } from "./release-policy.js";

const vaultContractErrors: Record<number, { code: string; message: string }> = {
  3: {
    code: "ALLOCATION_ALREADY_EXISTS",
    message: "The allocation already exists",
  },
  4: { code: "ALLOCATION_NOT_FOUND", message: "The allocation does not exist" },
  5: { code: "PAYMENT_NOT_FOUND", message: "The payment does not exist" },
  6: {
    code: "INVALID_AMOUNT",
    message: "The amount must be greater than zero",
  },
  7: {
    code: "INSUFFICIENT_ALLOCATION_BALANCE",
    message: "The allocation balance is insufficient",
  },
  8: {
    code: "RECIPIENT_NOT_ALLOWED",
    message: "The recipient is not allowed for this allocation",
  },
  9: {
    code: "PAYMENT_LIMIT_EXCEEDED",
    message: "The payment exceeds the allocation limit",
  },
  10: { code: "ALLOCATION_EXPIRED", message: "The allocation has expired" },
  11: {
    code: "PAYMENT_ALREADY_APPROVED",
    message: "The payment is already approved",
  },
  12: {
    code: "PAYMENT_NOT_APPROVED",
    message: "The payment must be approved before execution",
  },
  13: {
    code: "PAYMENT_ALREADY_EXECUTED",
    message: "The payment is already executed",
  },
  14: {
    code: "APPROVER_MUST_DIFFER_FROM_OWNER",
    message: "The approver must differ from the owner",
  },
};

export type VaultTransactionRequest =
  | {
      action: "create-allocation";
      sourceAccount: string;
      allocationId: string;
      owner: string;
      refundAddress?: string;
      approver: string;
      token: string;
      perPaymentLimit: string;
      expiresAtLedger: number;
      allowedRecipients: string[];
    }
  | {
      action: "deposit";
      sourceAccount: string;
      allocationId: string;
      from: string;
      amount: string;
    }
  | {
      action: "request-payment";
      sourceAccount: string;
      allocationId: string;
      recipient: string;
      amount: string;
      referenceHex: string;
    }
  | { action: "approve-payment"; sourceAccount: string; paymentId: string }
  | { action: "execute-payment"; sourceAccount: string; paymentId: string };

export interface PreparedVaultTransaction {
  action: VaultTransactionRequest["action"];
  contractId: string;
  transactionXdr: string;
}

interface SorobanRpcClient {
  getAccount(address: string): ReturnType<rpc.Server["getAccount"]>;
  prepareTransaction(
    transaction: Parameters<rpc.Server["prepareTransaction"]>[0],
  ): ReturnType<rpc.Server["prepareTransaction"]>;
}

export class VaultTransactionError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 422,
  ) {
    super(message);
    this.name = "VaultTransactionError";
  }
}

function address(value: string): Address {
  try {
    return new Address(value);
  } catch {
    throw new VaultTransactionError(
      "INVALID_STELLAR_ADDRESS",
      "A Stellar address is invalid",
      400,
    );
  }
}

function u64(value: string) {
  return nativeToScVal(BigInt(value), { type: "u64" });
}

function i128(value: string) {
  return nativeToScVal(BigInt(value), { type: "i128" });
}

export class VaultTransactionService {
  private readonly contract: Contract;
  private readonly supportedTokenContractIds?: Set<string>;

  public constructor(
    private readonly config: AppConfig,
    private readonly soroban: SorobanRpcClient = new rpc.Server(
      config.STELLAR_RPC_URL,
    ),
  ) {
    this.contract = new Contract(config.STELLOC_VAULT_CONTRACT_ID);
    this.supportedTokenContractIds = config.STELLOC_RELEASE_POLICY_JSON
      ? new Set(
          parseReleasePolicy(config.STELLOC_RELEASE_POLICY_JSON)
            .supportedTokenContractIds,
        )
      : undefined;
  }

  public async prepare(
    request: VaultTransactionRequest,
  ): Promise<PreparedVaultTransaction> {
    if (!StrKey.isValidEd25519PublicKey(request.sourceAccount)) {
      throw new VaultTransactionError(
        "INVALID_SOURCE_ACCOUNT",
        "sourceAccount must be a Stellar public account",
        400,
      );
    }
    if (
      request.action === "create-allocation" &&
      this.supportedTokenContractIds &&
      !this.supportedTokenContractIds.has(request.token)
    )
      throw new VaultTransactionError(
        "TOKEN_NOT_SUPPORTED",
        "The token is not permitted by the approved release policy",
        403,
      );

    try {
      const sourceAccount = await this.soroban.getAccount(
        request.sourceAccount,
      );
      const transaction = new TransactionBuilder(sourceAccount, {
        fee: BASE_FEE,
        networkPassphrase: this.config.STELLAR_NETWORK_PASSPHRASE,
      })
        .addOperation(this.operationFor(request))
        .setTimeout(300)
        .build();
      const prepared = await this.soroban.prepareTransaction(transaction);

      return {
        action: request.action,
        contractId: this.config.STELLOC_VAULT_CONTRACT_ID,
        transactionXdr: prepared.toXDR(),
      };
    } catch (error) {
      if (error instanceof VaultTransactionError) throw error;
      throw mapSorobanError(error);
    }
  }

  private operationFor(request: VaultTransactionRequest) {
    switch (request.action) {
      case "create-allocation":
        return this.contract.call(
          "create_allocation",
          xdr.ScVal.scvMap(
            Object.entries({
              allowed_recipients: xdr.ScVal.scvVec(
                request.allowedRecipients.map((recipient) => address(recipient).toScVal()),
              ),
              approver: address(request.approver).toScVal(),
              expires_at_ledger: nativeToScVal(request.expiresAtLedger, { type: "u32" }),
              id: u64(request.allocationId),
              owner: address(request.owner).toScVal(),
              per_payment_limit: i128(request.perPaymentLimit),
              refund_address: address(request.refundAddress ?? request.owner).toScVal(),
              token: address(request.token).toScVal(),
            }).map(([key, val]) => new xdr.ScMapEntry({
              key: nativeToScVal(key, { type: "symbol" }),
              val,
            })),
          ),
        );
      case "deposit":
        return this.contract.call(
          "deposit",
          u64(request.allocationId),
          address(request.from).toScVal(),
          i128(request.amount),
        );
      case "request-payment":
        return this.contract.call(
          "request_payment",
          u64(request.allocationId),
          address(request.recipient).toScVal(),
          i128(request.amount),
          nativeToScVal(Buffer.from(request.referenceHex, "hex"), {
            type: "bytes",
          }),
        );
      case "approve-payment":
        return this.contract.call("approve_payment", u64(request.paymentId));
      case "execute-payment":
        return this.contract.call("execute_payment", u64(request.paymentId));
    }
  }
}

function mapSorobanError(error: unknown): VaultTransactionError {
  const message =
    error instanceof Error
      ? error.message
      : "Unable to prepare the Soroban transaction";
  const match = /Contract, #(\d+)/.exec(message);
  const contractError = match
    ? vaultContractErrors[Number(match[1])]
    : undefined;
  if (contractError)
    return new VaultTransactionError(contractError.code, contractError.message);
  return new VaultTransactionError(
    "SOROBAN_SIMULATION_FAILED",
    "Soroban could not prepare this transaction",
    422,
  );
}
