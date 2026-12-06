/**
 * A preview copy is named after the sender's file name — and the copy deletes
 * its target first. A name that is not exactly one file deleted something else:
 * `..` is the directory the copy is made in, `#x` the whole of it. Now
 * the copy is a decrypted hand-off under `plain/handoff/` (plainMedia).
 */
jest.mock("expo-file-system/legacy", () => ({}));

import { copyWithOriginalName, previewFileName } from "@/shared/mediaFilename";

it("keeps an ordinary name as the previewer shows it", () => {
  expect(previewFileName("Τιμολόγιο Οκτωβρίου.pdf")).toBe("Τιμολόγιο Οκτωβρίου.pdf");
});

it("never names a directory or another file", () => {
  expect(previewFileName("..")).toBe("document");
  expect(previewFileName(".")).toBe("document");
  expect(previewFileName("   ")).toBe("document");
  expect(previewFileName("#x")).toBe("_x");
  expect(previewFileName("a?b.pdf")).toBe("a_b.pdf");
  expect(previewFileName("%2e%2e")).toBe("_2e_2e");
  expect(previewFileName("../../profiles/bob")).toBe(".._.._profiles_bob");
  expect(previewFileName("a\\b")).toBe("a_b");
});

it("hands a data URI back as it is — there is nothing on disk to decrypt", async () => {
  const copy = await copyWithOriginalName("data:image/png;base64,AAAA", "a.png");
  expect(copy.uri).toBe("data:image/png;base64,AAAA");
  await copy.discard();
});
