/**
 * What the Wallet Cloak exception of a DM runs with: the
 * relation deps of package C3 (records, outbox, doors), the local exception
 * rows the settings screens read, and this account's own wallet facts.
 */
import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { localWalletTier } from "@/core/use-cases/wallets/contactWallets";

export function walletCloakDeps(infra: ReturnType<typeof getLocalFirstInfra>) {
  const relation = infra.relations.relation;
  return {
    db: infra.db,
    records: relation.records,
    outbox: relation.outbox,
    doors: relation.doors,
    selfUserId: relation.selfUserId,
    own: localWalletTier(relation.selfUserId),
    privacyExceptions: infra.privacyExceptionRepo,
  };
}
