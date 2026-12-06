/**
 * Writes the phone's push tag table to the native store the push composers read: every tag a
 * deposit's wake may carry now, to the account it is for. Replace-all: a tag left out (an
 * account gone from the phone, a pair past its 48 h) stops mapping at once.
 */
import { writePushTags } from "anchat-notify";
import { PUSH_TAG_PATTERN } from "@/data/crypto/v2/pushTag";

/** The table's format version (FORMAT.md, "The push tag table"). */
export const PUSH_TAG_TABLE_VERSION = 1;

export const pushTagWriter = {
  async set(table: Record<string, string>): Promise<void> {
    for (const [tag, accountId] of Object.entries(table)) {
      if (!PUSH_TAG_PATTERN.test(tag) || accountId === "") {
        throw new Error("push tag table: an entry is not a tag and an account");
      }
    }
    await writePushTags(JSON.stringify({ v: PUSH_TAG_TABLE_VERSION, tags: table }));
  },
};
