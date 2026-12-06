/**
 * A thumbnail and an avatar are made within their byte caps at encode.
 *
 * The server measures stored sizes and refuses a stored thumbnail past
 * `THUMBNAIL_MAX_BYTES`, sealed (attachment-upload-meta). So the cap is ONE fact
 * (wireSizes.json, written into the client and the functions by the codegen),
 * and the client brings a picture under it before it is sealed: the encoder's
 * own output when it fits, else encoded again — lower quality first, then
 * smaller — and `MediaOverCapError` by name when nothing fits.
 *
 * RULE FOR THIS FILE: every case traces to `encodeUnderCap.ts`, the media caps
 * in `scripts/wire-sizes-codegen.mjs`, or `AttachmentManager.generateThumbnail`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/** What each manipulator call wrote: its step, and the size the test gave it. */
const mockSteps: Array<{ source: string; width?: number; height?: number; quality: number }> = [];
/** The byte size of an encoding at a step (the test's model of the encoder). */
let mockBytesAt: (s: { width: number; height: number; quality: number }) => number = () => 1000;
let mockFrame = { width: 3840, height: 2160, bytes: 3_300_000 };

jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  manipulateAsync: async (
    source: string,
    actions: Array<{ resize?: { width?: number; height?: number } }>,
    opts: { compress: number },
  ) => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}ImageManipulator/`;
    await FS.makeDirectoryAsync(dir, { intermediates: true });
    const r = actions[0]?.resize ?? {};
    const width = r.width ?? 4000;
    const height = r.height ?? Math.round((width * 3) / 4);
    mockSteps.push({ source, width: r.width, height: r.height, quality: opts.compress });
    const uri = `${dir}m-${mockSteps.length}.jpg`;
    const bytes = mockBytesAt({ width, height, quality: opts.compress });
    await FS.writeAsStringAsync(uri, Buffer.alloc(bytes, 1).toString("base64"), {
      encoding: "base64",
    });
    return { uri, width, height };
  },
}));
jest.mock("expo-video-thumbnails", () => ({
  getThumbnailAsync: async () => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}VideoThumbnails/`;
    await FS.makeDirectoryAsync(dir, { intermediates: true });
    const uri = `${dir}frame.jpg`;
    await FS.writeAsStringAsync(uri, Buffer.alloc(mockFrame.bytes, 2).toString("base64"), {
      encoding: "base64",
    });
    return { uri, width: mockFrame.width, height: mockFrame.height };
  },
}));
jest.mock("react-native", () => ({ Platform: { OS: "ios" }, Image: { getSize: () => {} } }));
jest.mock("react-native-compressor", () => ({ Video: {} }));
jest.mock("@/infrastructure/sdk/client", () => ({ getClient: () => ({}) }));
jest.mock("@/shared/persistentCache", () => ({ __esModule: true, default: {} }));
jest.mock("@/data/attachments/storageAuth", () => ({}));

import * as FileSystem from "expo-file-system/legacy";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import {
  encodeUnderCap,
  MediaOverCapError,
  reencodeLadder,
  REENCODE_FLOOR_PX,
  type Encoded,
} from "@/data/attachments/encodeUnderCap";
import { AVATAR_MAX_BYTES, THUMBNAIL_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { AttachmentManager } from "@/data/attachments/AttachmentManager";
import { setMediaAccount } from "@/shared/mediaPaths";
import { humanizeError } from "@/shared/errorMessages";

const ROOT = join(__dirname, "..", "..");

describe("the caps are one fact", () => {
  it("the client's constants are wireSizes.json's, and the functions' are too", () => {
    const facts = JSON.parse(
      readFileSync(join(ROOT, "src/data/crypto/v2/wireSizes.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(THUMBNAIL_MAX_BYTES).toBe(facts.thumbnailMaxBytes);
    expect(AVATAR_MAX_BYTES).toBe(facts.avatarMaxBytes);
    const go = readFileSync(join(ROOT, "serverless/oramahost/wiresizes_gen.go"), "utf8");
    expect(go).toMatch(new RegExp(`ThumbnailMaxBytes\\s+= ${THUMBNAIL_MAX_BYTES}\\b`));
    expect(go).toMatch(new RegExp(`AvatarMaxBytes\\s+= ${AVATAR_MAX_BYTES}\\b`));
  });

  it("the chosen values hold what the encoders produce today (codegen header)", () => {
    // Largest of the measured photographs: a 1080p first frame 395 KB, an
    // avatar at the 1920 cap 462 KB. The caps keep them as they are.
    expect(THUMBNAIL_MAX_BYTES).toBeGreaterThan(395_000);
    expect(AVATAR_MAX_BYTES).toBeGreaterThan(2 * 462_000);
  });
});

/** An in-memory encoder: files are names, their sizes a model of the step. */
function memory(bytesAt: (s: { width: number; height: number; quality: number }) => number) {
  const sizes = new Map<string, number>();
  const discarded: string[] = [];
  const steps: Array<{ width: number; height: number; quality: number }> = [];
  return {
    sizes,
    discarded,
    steps,
    deps: {
      reencode: async (s: { width: number; height: number; quality: number }) => {
        steps.push(s);
        const uri = `step-${steps.length}`;
        sizes.set(uri, bytesAt(s));
        return { uri, width: s.width, height: s.height };
      },
      sizeOf: async (uri: string) => {
        const n = sizes.get(uri);
        if (n === undefined) throw new Error(`no size for ${uri}`);
        return n;
      },
      discard: async (uri: string) => {
        discarded.push(uri);
      },
    },
  };
}

/** A JPEG's size, roughly: pixels x a quality factor. */
const jpegModel =
  (bytesPerPixelAtQ1: number) => (s: { width: number; height: number; quality: number }) =>
    Math.round(s.width * s.height * bytesPerPixelAtQ1 * s.quality);

describe("encodeUnderCap", () => {
  const first: Encoded = { uri: "first", width: 3840, height: 2160 };

  it("keeps the encoder's own output when it is within the cap, and encodes nothing", async () => {
    const m = memory(() => 0);
    m.sizes.set("first", THUMBNAIL_MAX_BYTES);
    const kept = await encodeUnderCap("thumbnail", THUMBNAIL_MAX_BYTES, first, m.deps);
    expect(kept).toMatchObject({ uri: "first", bytes: THUMBNAIL_MAX_BYTES });
    expect(m.steps).toHaveLength(0);
    expect(m.discarded).toHaveLength(0);
  });

  it("over the cap: lower quality first, then smaller, and keeps the first step within it", async () => {
    // A 4K frame of synthetic detail (3.3 MB at q0.7 measured): ~0.57 B/px at q1.
    const m = memory(jpegModel(0.57));
    m.sizes.set("first", 3_300_000);
    const kept = await encodeUnderCap("thumbnail", THUMBNAIL_MAX_BYTES, first, m.deps);
    // MUTATION: no re-encode — the frame goes over the cap, and the server refuses it.
    expect(kept.bytes).toBeLessThanOrEqual(THUMBNAIL_MAX_BYTES);
    // The qualities at full size come first, in order.
    expect(m.steps.slice(0, 3).map(s => [s.quality, s.width])).toEqual([
      [0.6, 3840],
      [0.5, 3840],
      [0.4, 3840],
    ]);
    // Then smaller, the aspect kept.
    const scaled = m.steps.slice(3);
    expect(scaled.length).toBeGreaterThan(0);
    for (const s of scaled) expect(Math.abs(s.width / s.height - 3840 / 2160)).toBeLessThan(0.01);
    // Every step not kept is discarded; the first stays the caller's.
    expect(m.discarded).toEqual(m.steps.slice(0, -1).map((_, i) => `step-${i + 1}`));
    expect(m.discarded).not.toContain("first");
    expect(kept.uri).toBe(`step-${m.steps.length}`);
  });

  it("nothing within the cap down to the floor is MediaOverCapError by name, nothing left behind", async () => {
    const m = memory(() => THUMBNAIL_MAX_BYTES + 1);
    m.sizes.set("first", THUMBNAIL_MAX_BYTES * 4);
    const err = await encodeUnderCap("thumbnail", THUMBNAIL_MAX_BYTES, first, m.deps).catch(e => e);
    // MUTATION: the last step returned whatever it weighed — over the cap.
    expect(err).toBeInstanceOf(MediaOverCapError);
    expect(err).toMatchObject({
      name: "MediaOverCapError",
      kind: "thumbnail",
      capBytes: THUMBNAIL_MAX_BYTES,
      smallestBytes: THUMBNAIL_MAX_BYTES + 1,
    });
    expect(m.discarded).toHaveLength(m.steps.length);
    // The ladder stops at the kind's floor.
    const last = m.steps[m.steps.length - 1];
    expect(Math.max(last.width, last.height)).toBeGreaterThanOrEqual(REENCODE_FLOOR_PX.thumbnail);
  });

  it("a size that cannot be measured is no measurement: it throws, and the step is discarded", async () => {
    const m = memory(() => 0);
    m.sizes.set("first", THUMBNAIL_MAX_BYTES + 1);
    m.deps.sizeOf = async (uri: string) => {
      if (uri === "first") return THUMBNAIL_MAX_BYTES + 1;
      throw new Error("the encoded file could not be measured: missing");
    };
    // MUTATION: a missing size read as 0 — kept as "within the cap".
    await expect(encodeUnderCap("thumbnail", THUMBNAIL_MAX_BYTES, first, m.deps)).rejects.toThrow(
      "could not be measured",
    );
    expect(m.discarded).toEqual(["step-1"]);
  });

  it("the ladder's long side never goes below the floor", () => {
    for (const kind of ["thumbnail", "avatar"] as const) {
      const ladder = reencodeLadder(kind, 1920, 1080);
      for (const s of ladder) {
        expect(Math.max(s.width, s.height)).toBeGreaterThanOrEqual(REENCODE_FLOOR_PX[kind]);
      }
    }
  });

  it("an avatar no encoding brings within its cap tells the person by name", () => {
    expect(
      humanizeError(new MediaOverCapError("avatar", AVATAR_MAX_BYTES, AVATAR_MAX_BYTES + 1), {
        message: "fallback",
        code: "UPL-004",
      }).code,
    ).toBe("UPL-014");
  });
});

describe("AttachmentManager.generateThumbnail", () => {
  const manager = AttachmentManager.getInstance();
  const CACHE = FileSystem.cacheDirectory as string;
  const thumbsOf = () => {
    const dir = realPath(`${CACHE}ImageManipulator/`);
    return existsSync(dir) ? require("node:fs").readdirSync(dir) : [];
  };

  beforeEach(() => {
    rmSync(realPath(CACHE), { recursive: true, force: true });
    rmSync(realPath(FileSystem.documentDirectory as string), { recursive: true, force: true });
    mkdirSync(realPath(CACHE), { recursive: true });
    mockSteps.length = 0;
    setMediaAccount("alice");
  });
  afterAll(() => removeNodeFsRoot());

  it("a 4K first frame over the cap is encoded again from the frame, smaller, and the frame discarded", async () => {
    mockFrame = { width: 3840, height: 2160, bytes: 3_300_000 };
    mockBytesAt = jpegModel(0.57);
    const kept = await manager.generateThumbnail("file:///video.mp4", "video", "alice");
    // MUTATION: the frame adopted as it came — 3.3 MB, refused by the server.
    expect(readFileSync(realPath(kept)).length).toBeLessThanOrEqual(THUMBNAIL_MAX_BYTES);
    expect(mockSteps.every(s => s.source.endsWith("VideoThumbnails/frame.jpg"))).toBe(true);
    // Nothing plaintext left behind: the frame and every step not kept.
    expect(existsSync(realPath(`${CACHE}VideoThumbnails/frame.jpg`))).toBe(false);
    expect(thumbsOf()).toEqual([]);
  });

  it("an image thumbnail within the cap is the encoder's own, encoded once", async () => {
    writeFileSync(realPath(`${CACHE}p.jpg`), "picked");
    mockBytesAt = () => 9_000;
    await manager.generateThumbnail(`${CACHE}p.jpg`, "image", "alice");
    expect(mockSteps).toEqual([
      { source: `${CACHE}p.jpg`, width: 200, height: undefined, quality: 0.7 },
    ]);
  });

  it("a frame nothing brings under: MediaOverCapError, and nothing plaintext left behind", async () => {
    mockFrame = { width: 1920, height: 1080, bytes: THUMBNAIL_MAX_BYTES + 1 };
    mockBytesAt = () => THUMBNAIL_MAX_BYTES + 1;
    await expect(
      manager.generateThumbnail("file:///video.mp4", "video", "alice"),
    ).rejects.toBeInstanceOf(MediaOverCapError);
    expect(existsSync(realPath(`${CACHE}VideoThumbnails/frame.jpg`))).toBe(false);
    expect(thumbsOf()).toEqual([]);
  });
});
