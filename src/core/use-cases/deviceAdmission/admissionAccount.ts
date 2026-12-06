/**
 * ONE ACCOUNT PER ADMISSION ACTION.
 *
 * An admission action takes the account and its seed from the signed-in account (authStore)
 * and writes through the per-account infra. The two are built at different moments: an
 * account switch rebuilds the infra after the store has moved, so for a while the store may
 * name one account and the infra hold another's database. An action that opened `R` for one
 * account and wrote through the other's infra left a `group-keys` record every reader of the
 * account refuses (`GROUP_REJOIN_KEY_MISMATCH`).
 *
 * So every action that writes with a seed asks for the infra BY the account it acts for, and
 * is refused by name when the infra is another's (or none's): nothing is derived, signed or
 * written.
 */

/** The infra an admission action would write through is not the account it acts for. */
export class AdmissionAccountMismatchError extends Error {
  readonly code = "ADMISSION_ACCOUNT_MISMATCH";
  constructor(
    readonly actingFor: string,
    readonly infraFor: string | null,
  ) {
    super(
      `ADMISSION_ACCOUNT_MISMATCH: the admission acts for one account and the open infra is ${
        infraFor === null ? "no account's" : "another account's"
      }`,
    );
    this.name = "AdmissionAccountMismatchError";
  }
}

/** `infra`, when it is `userId`'s; refused by name otherwise. */
export function admissionInfraFor<I extends { selfUserId: () => string | null }>(
  infra: I,
  userId: string,
): I {
  const owner = infra.selfUserId();
  // MUTATION: the comparison dropped — an R opened for one account is recorded in another's.
  if (owner !== userId) throw new AdmissionAccountMismatchError(userId, owner);
  return infra;
}
