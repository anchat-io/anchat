// User domain validators

// Canonical username rule — SINGLE source of truth for signup + rename.
// Start with a letter, then letters / digits / underscore; 1–32 chars total.
// Case-preserving (mixed case allowed); uniqueness is enforced
// case-insensitively server-side via LOWER(username).
const USERNAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

export function validateUsername(username: string): boolean {
  return USERNAME_REGEX.test(username);
}
