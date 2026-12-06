/**
 * One reading of a users row's avatar for everything that records it
 * (the device-account registry's two writers and the picker's local copy): the
 * dedicated column is the only place the key lives (the old
 * `preferences` JSON reading, which nothing fills, is gone), and an NFT / external url has no key.
 */
import { avatarInfoOf, resolveUserAvatarInfo } from "@/shared/avatarContext";
import { ownAvatarOf } from "@/shared/ownAvatar";

describe("ownAvatarOf", () => {
  it("takes the url and the dedicated key column", () => {
    expect(ownAvatarOf({ profile_picture_url: "bafy", avatar_encryption_key: "col" })).toEqual({
      avatarUrl: "bafy",
      avatarEncryptionKey: "col",
    });
  });

  it("never reads a key out of a preferences JSON, even one that names a custom avatar", () => {
    const row = {
      profile_picture_url: "bafy",
      preferences: JSON.stringify({ avatar_source: "custom", avatar_encryption_key: "pref" }),
    };
    // MUTATION: reading the preferences key back (the legacy fallback) returns "pref" here.
    expect(ownAvatarOf(row).avatarEncryptionKey).toBeUndefined();
    expect(resolveUserAvatarInfo(row).encryptionKey).toBeUndefined();
  });

  it("an NFT / external avatar has a url and no key; an empty row has neither", () => {
    expect(ownAvatarOf({ profile_picture_url: "https://x/y.png" })).toEqual({
      avatarUrl: "https://x/y.png",
      avatarEncryptionKey: undefined,
    });
    expect(ownAvatarOf({ profile_picture_url: null, avatar_encryption_key: null })).toEqual({
      avatarUrl: undefined,
      avatarEncryptionKey: undefined,
    });
  });
});

describe("resolveUserAvatarInfo / avatarInfoOf", () => {
  it("a key with a url is a custom avatar; a key with no url is not", () => {
    expect(
      resolveUserAvatarInfo({ profile_picture_url: "bafy", avatar_encryption_key: "k" }),
    ).toEqual({
      encryptionKey: "k",
      isCustom: true,
    });
    expect(avatarInfoOf(null, "k")).toEqual({ encryptionKey: "k", isCustom: false });
  });

  it("no key, no user, no row: nothing to decrypt with", () => {
    const none = { encryptionKey: undefined, isCustom: false };
    expect(resolveUserAvatarInfo(null)).toEqual(none);
    expect(resolveUserAvatarInfo({ profile_picture_url: "https://x/y.png" })).toEqual(none);
    expect(avatarInfoOf("bafy", "")).toEqual(none);
  });
});
