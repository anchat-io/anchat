/**
 * A video's thumbnail is reserved and claimed as an object of its own under the size of
 * the SEALED FILE the storage keeps. The thumbnail is a
 * stored file sent in parts, sealed with nothing around it: the file waiting in
 * `outgoing/` IS the object, so its size on disk is what the wiring reserves and what the
 * stored file is created for — an ANCHFILE v2 size, which `attachment-reserve` accepts.
 *
 * The REAL native core seals a real thumbnail on disk; its size must be the core's
 * `sealedFileSize` of the plaintext and pass the server's inversion (`oh.PaddedOfSealed`,
 * mirrored here from `padme.ts`).
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBaseURL: () => "https://ns.example" } } }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt" }),
}));

import { encryptFile, generateFileKey, sealedFileSize } from "@/data/crypto/core/files";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { padme } from "@/data/crypto/v2/padme";

/** The server's `PaddedOfSealed` (oramahost/rpc.go): is `sealed` the size of a v2 object? */
function isV2SealedSize(sealed: number): boolean {
  const body = sealed - 65;
  if (body <= 0) return false;
  const chunks = Math.ceil(body / (65536 + 16));
  const padded = body - chunks * 16;
  return padded >= 8 && chunks === Math.ceil(padded / 65536) && padme(padded) === padded;
}

const ATTACHMENT = "3f2b8c1e-7a44-4d0b-9c61-5e2f0a9d1b77";
let dir: string;

beforeAll(() => {
  runRngHealthCheck();
  dir = mkdtempSync(join(tmpdir(), "thumb-size-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a thumbnail's reservation names its sealed object", () => {
  // A 200-pixel JPEG frame is a few KiB; 1 KiB and 70 KiB bracket the floor and a second chunk.
  it.each([7_311, 900, 70_001])("a %d-byte thumbnail sealed alone", async plainBytes => {
    const plain = join(dir, `thumb-${plainBytes}.jpg`);
    const body = join(dir, `thumb-${plainBytes}.bin`);
    writeFileSync(plain, Buffer.alloc(plainBytes, 0xab));
    const info = await encryptFile(plain, body, generateFileKey());
    const onDisk = statSync(body).size;
    // MUTATION: a frame written around it (the avatar's upload body) — the size on disk is no
    // v2 size, refused `sealed_size_not_padded` for good.
    expect(onDisk).toBe(sealedFileSize(plainBytes));
    expect(onDisk).toBe(info.sealedBytes);
    expect(isV2SealedSize(onDisk)).toBe(true);
  });
});
