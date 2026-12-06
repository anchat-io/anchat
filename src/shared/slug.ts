/**
 * Slug utilities for public groups
 *
 * A slug is the URL-safe identifier used in share links:
 *   anchat://g/{slug}
 *   https://<link host>/{slug}
 *
 * Rules:
 * - 3 to 30 characters
 * - lowercase a-z, digits 0-9, single hyphens (no leading/trailing/consecutive hyphens)
 *
 * No reserved name is written in the app: a namespace's
 * reserved names are held by its operator on the server, and only
 * `slug.check-availability` can say whether one is (`slugCheckOutcome`).
 */

const SLUG_REGEX = /^[a-z0-9](-?[a-z0-9])*$/;
const MIN_LENGTH = 3;
const MAX_LENGTH = 30;

/**
 * Convert a free-text group name into a slug suggestion.
 * - lowercase
 * - strip diacritics
 * - replace non-alphanumeric runs with single hyphens
 * - trim leading/trailing hyphens
 * - clamp to MAX_LENGTH
 *
 * Returns "" if no usable characters remain.
 */
export function slugify(name: string): string {
  if (!name) return "";
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // strip combining marks
    .replace(/[^a-z0-9]+/g, "-") // collapse non-alphanumerics
    .replace(/^-+|-+$/g, "") // trim hyphens
    .slice(0, MAX_LENGTH);
}

/**
 * Validate a slug's FORMAT. Returns null if valid, or an error message
 * describing the problem. Whether it may be taken (a group holds it, the
 * operator holds it, a grant to this account) is the server's answer, asked
 * after this (`slug.check-availability`, `slugCheckOutcome`).
 */
export function validateSlug(slug: string): string | null {
  if (!slug) return "Slug is required";
  if (slug.length < MIN_LENGTH) return `Slug must be at least ${MIN_LENGTH} characters`;
  if (slug.length > MAX_LENGTH) return `Slug must be at most ${MAX_LENGTH} characters`;
  if (!SLUG_REGEX.test(slug)) {
    return "Slug can only contain lowercase letters, numbers, and single hyphens";
  }
  return null;
}

/** What `slug.check-availability` (and `username.check`) answers of a name. */
export type NameAvailability = "available" | "granted" | "taken" | "reserved";

const NAME_AVAILABILITIES: readonly NameAvailability[] = [
  "available",
  "granted",
  "taken",
  "reserved",
];

/**
 * The status a name check answered, read strictly: an answer without one of
 * the four is an error, never a guess.
 */
export function nameAvailabilityOf(answer: unknown, op: string): NameAvailability {
  const status = (answer as { status?: unknown } | null)?.status;
  if (typeof status !== "string" || !NAME_AVAILABILITIES.includes(status as NameAvailability)) {
    throw new Error(`${op} answered no availability status`);
  }
  return status as NameAvailability;
}

/**
 * What a slug field does with `slug.check-availability`'s answer: `available`
 * and `granted` (the operator granted THIS account the held slug) let the field submit; `taken` and `reserved` are refused, each by
 * its own words.
 */
export function slugCheckOutcome(
  answer: unknown,
): { ok: true; granted: boolean } | { ok: false; reason: "taken" | "reserved"; error: string } {
  const status = nameAvailabilityOf(answer, "slug.check-availability");
  if (status === "available" || status === "granted")
    return { ok: true, granted: status === "granted" };
  return {
    ok: false,
    reason: status,
    error: status === "taken" ? "This slug is already taken" : "This slug is reserved",
  };
}
