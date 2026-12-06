/**
 * Canonical profile-field length limits — the SINGLE source of truth.
 *
 * These must match across (a) the server-enforced validation in the
 * `updateProfile` use case, (b) every input's `maxLength`, and (c) the
 * displayed character counter. Drift here is a real bug: the signup BioForm
 * once allowed 500 chars while the use case rejected >100, so a long bio typed
 * at signup failed with BIO_TOO_LONG only on submit (no input-level guard).
 */

export const BIO_MAX_LENGTH = 100;
