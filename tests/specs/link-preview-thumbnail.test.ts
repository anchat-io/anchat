/**
 * The link preview's picture, made small on the sender's phone.
 *
 * The page's og:image is re-encoded as a JPEG of at most 320 px whose base64
 * fits the room the wire bound leaves; the steps go smaller until it does, or
 * there is no picture. The header is read BEFORE anything decodes: a picture
 * that declares more pixels than the bound is never handed to the decoder (a
 * small PNG can declare a hundred million). The manipulator's own output file is
 * deleted.
 */
const mockSaves: { edge: number | null; quality: number }[] = [];
const mockDeleted: string[] = [];
let mockSize: (edge: number | null, quality: number) => number = () => 100;
let mockDecoded = 0;
let mockSource = { width: 1200, height: 630 };
let mockRendered = 0;
let mockReleased = 0;
let mockSaveThrows = false;

jest.mock("expo-image-manipulator", () => {
  const context = (edge: number | null) => ({
    resize: (r: { width?: number; height?: number }) => context(r.width ?? r.height ?? null),
    renderAsync: async () => ({
      ...(mockRendered++, mockSource),
      release: () => {
        mockReleased++;
      },
      saveAsync: async (o: { compress: number; base64: boolean }) => {
        mockSaves.push({ edge, quality: o.compress });
        if (mockSaveThrows) throw new Error("the encoder failed");
        const n = mockSize(edge, o.compress);
        return {
          uri: `file:///cache/ImageManipulator/${mockSaves.length}.jpg`,
          width: edge ?? mockSource.width,
          height: edge
            ? Math.round((edge * mockSource.height) / mockSource.width)
            : mockSource.height,
          base64: `/9j/${"A".repeat(n - 4)}`,
        };
      },
    }),
  });
  return {
    SaveFormat: { JPEG: "jpeg" },
    ImageManipulator: {
      manipulate: (source: unknown) => {
        if (typeof source === "string") mockDecoded++;
        return context(null);
      },
    },
  };
});
jest.mock("expo-file-system/legacy", () => ({
  deleteAsync: async (uri: string) => {
    mockDeleted.push(uri);
  },
}));

import {
  LINK_PREVIEW_IMAGE_MAX_PIXELS,
  LINK_PREVIEW_THUMB_STEPS,
  makeLinkPreviewThumb,
  readImageHeader,
} from "@/features/chats/services/linkPreviewThumbnail";
import { LINK_PREVIEW_THUMB_MAX_DIMENSION } from "@/shared/linkPreviewShape";

function png(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

beforeEach(() => {
  mockSaves.length = 0;
  mockDeleted.length = 0;
  mockDecoded = 0;
  mockSize = () => 100;
  mockSource = { width: 1200, height: 630 };
  mockRendered = 0;
  mockReleased = 0;
  mockSaveThrows = false;
});

afterEach(() => {
  // Every bitmap the manipulator rendered is released, on every exit.
  expect(mockReleased).toBe(mockRendered);
});

describe("readImageHeader", () => {
  it("reads PNG, GIF, JPEG and WebP sizes from their headers; anything else is unknown", () => {
    expect(readImageHeader(png(1200, 630))).toEqual({
      mediaType: "image/png",
      width: 1200,
      height: 630,
    });
    const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(readImageHeader(gif)).toEqual({ mediaType: "image/gif", width: 320, height: 240 });
    // SOI, an APP0 of 16 bytes, then SOF0 with height 0x01E0 (480) and width 0x0280 (640).
    const jpeg = Uint8Array.from([
      0xff,
      0xd8,
      0xff,
      0xe0,
      0x00,
      0x10,
      ...new Array(14).fill(0),
      0xff,
      0xc0,
      0x00,
      0x11,
      0x08,
      0x01,
      0xe0,
      0x02,
      0x80,
      0x03,
    ]);
    expect(readImageHeader(jpeg)).toEqual({ mediaType: "image/jpeg", width: 640, height: 480 });
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
    webp.set([0x1f, 0x03, 0x00, 0x8f, 0x01, 0x00], 24); // 800 x 400, stored minus one
    expect(readImageHeader(webp)).toEqual({ mediaType: "image/webp", width: 800, height: 400 });
    expect(readImageHeader(new TextEncoder().encode("<svg xmlns=…></svg>"))).toBeNull();
  });
});

describe("makeLinkPreviewThumb", () => {
  it("a picture that declares too many pixels is never decoded", async () => {
    const side = Math.ceil(Math.sqrt(LINK_PREVIEW_IMAGE_MAX_PIXELS)) + 1;
    // MUTATION: the pixel bound removed — the decoder is handed a decompression bomb.
    expect(await makeLinkPreviewThumb(png(side, side), 8000)).toEqual({
      kind: "none",
      reason: "too_many_pixels",
    });
    expect(mockDecoded).toBe(0);
  });

  it("a format it cannot read the header of is never decoded", async () => {
    expect(await makeLinkPreviewThumb(new TextEncoder().encode("<svg/>"), 8000)).toEqual({
      kind: "none",
      reason: "unknown_format",
    });
    expect(mockDecoded).toBe(0);
  });

  it("the first step fits: 320 px on the long edge, the manipulator's file deleted", async () => {
    const out = await makeLinkPreviewThumb(png(1200, 630), 8000);
    expect(out).toEqual({
      kind: "thumb",
      thumb: { base64: expect.stringMatching(/^\/9j\//), width: 320, height: 168 },
    });
    expect(mockSaves).toEqual([{ edge: LINK_PREVIEW_THUMB_MAX_DIMENSION, quality: 0.7 }]);
    expect(mockDeleted).toEqual(["file:///cache/ImageManipulator/1.jpg"]);
  });

  it("goes smaller until the base64 fits the room; never past it", async () => {
    // Bytes fall with the edge and the quality.
    mockSize = (edge, q) => Math.round(((edge ?? 1200) ** 2 * q) / 20);
    const room = 2000;
    const out = await makeLinkPreviewThumb(png(1200, 630), room);
    if (out.kind !== "thumb") throw new Error(`no thumb: ${out.reason}`);
    // MUTATION: the room check removed — the first (too large) result is taken.
    expect(out.thumb.base64.length).toBeLessThanOrEqual(room);
    expect(mockSaves.length).toBeGreaterThan(1);
    expect(mockDeleted).toHaveLength(mockSaves.length);
  });

  it("when even the smallest step does not fit there is no picture, named", async () => {
    mockSize = () => 50_000;
    expect(await makeLinkPreviewThumb(png(1200, 630), 2000)).toEqual({
      kind: "none",
      reason: "over_room",
    });
    expect(mockSaves).toHaveLength(LINK_PREVIEW_THUMB_STEPS.length);
  });

  it("never enlarges a small picture", async () => {
    mockSource = { width: 200, height: 100 };
    const out = await makeLinkPreviewThumb(png(200, 100), 8000);
    // MUTATION: the resize taken whatever the size — a 200 px logo blown up to 320.
    expect(mockSaves).toEqual([{ edge: null, quality: 0.7 }]);
    expect(out).toMatchObject({ kind: "thumb", thumb: { width: 200, height: 100 } });
  });

  it("a throw releases every bitmap and leaves no file behind", async () => {
    mockSaveThrows = true;
    // MUTATION: release() moved out of the finally — the afterEach counts fail.
    await expect(makeLinkPreviewThumb(png(1200, 630), 8000)).rejects.toThrow("the encoder failed");
    expect(mockRendered).toBe(2);
  });
});
