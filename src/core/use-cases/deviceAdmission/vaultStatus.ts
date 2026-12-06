/**
 * What the server says about this account's recovery vault — never
 * the vault itself. Read by genesis (is it confirmed yet?) and by recovery (the
 * KDF parameters to derive with). Its `recoveryPub` is the server's word, and
 * nothing is committed to on that word alone.
 */

import type { RpcClient } from "@/infrastructure/sync/types";
import type { RecoveryKdfParams } from "@/data/crypto/v2/recoveryVault";
import { fromBase64 } from "@/data/crypto/utils/encoding";

interface RecoveryVaultStatus {
  exists: boolean;
  confirmed: boolean;
  recoveryPub: Uint8Array | null;
  kdfParams: RecoveryKdfParams | null;
}

interface VaultStatusWire {
  exists: boolean;
  confirmed: boolean;
  recovery_pub: string | null;
  kdf_params: RecoveryKdfParams | null;
}

export async function readRecoveryVaultStatus(deps: {
  rpc: Pick<RpcClient, "invoke">;
}): Promise<RecoveryVaultStatus> {
  const res = await deps.rpc.invoke<Record<string, never>, VaultStatusWire>(
    "recovery.vault-status",
    {},
  );
  return {
    exists: res.exists,
    confirmed: res.confirmed,
    recoveryPub: res.recovery_pub ? fromBase64(res.recovery_pub) : null,
    kdfParams: res.kdf_params,
  };
}
