/**
 * The one outside fact a public group's chain asks for: that an owner's account
 * vanished, shown by a proof judged against the account key the chain records
 * for that owner (`judgePublicGroupChange`, the succession).
 *
 * Only the shape lives here, so the chain's readers and writers can be handed
 * the check without loading the vanish flow that implements it
 * (`chainVanishProofHolds`, groups/vanishProof.ts). A reader handed none
 * accepts no succession.
 */
export type ChainVanishProofHolds = (
  proof: Uint8Array,
  userId: string,
  accountPublicKey: Uint8Array,
) => boolean;
