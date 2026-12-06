/**
 * A profile field is never logged.
 *
 * The server holds no name, bio or avatar key in the clear any more; a log line
 * with one is a copy of the same fact and defeats the encryption. The redaction
 * list names the content keys and widens by prefix and suffix, but leaves the
 * profile's BOOKKEEPING readable: a log that cannot say `profile-key-stale`
 * cannot be diagnosed.
 */
import { isSensitiveFieldName, scrubFields } from "@/infrastructure/logger/Logger";

describe("profile content is redacted, in every spelling a caller invents", () => {
  it.each([
    "username",
    "Username",
    "display_name",
    "displayName",
    "bio",
    "avatar_encryption_key",
    "avatarEncryptionKey",
    "avatar_url",
    "avatarKey",
    "avatar_ref",
    "profile_picture_url",
    "profileKey",
    "profile_root",
    "full_blob",
    "card_blob",
    "requester_username",
    "sender_display_name",
    "peer_bio",
    "pairCode",
    "invite_code",
    "handle_verified_for",
  ])("%s", key => {
    // MUTATION: dropping the prefix/suffix rules lets requester_username through.
    expect(isSensitiveFieldName(key)).toBe(true);
    expect(scrubFields({ [key]: "secret value" })[key]).toBe("[REDACTED]");
  });

  it("nested, and inside arrays of objects", () => {
    const out = scrubFields({
      members: [{ user_id: "u1", display_name: "Maria" }],
      who: { username: "m" },
    });
    expect(JSON.stringify(out)).not.toContain("Maria");
    expect(JSON.stringify(out)).not.toContain('"m"');
    expect(JSON.stringify(out)).toContain("u1");
  });
});

describe("the profile's bookkeeping stays readable", () => {
  it.each([
    "profile_state",
    "profile_version",
    "profile_epoch",
    "profile_tier",
    "user_id",
    "userId",
  ])("%s", key => {
    expect(isSensitiveFieldName(key)).toBe(false);
    expect(scrubFields({ [key]: "profile-key-stale" })[key]).toBe("profile-key-stale");
  });
});
