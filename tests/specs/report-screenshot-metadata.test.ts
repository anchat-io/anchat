/**
 * A report's screenshot carries no metadata: every APPn segment
 * (EXIF, GPS, XMP, ICC, JFIF, a maker's own) and every comment is taken out of
 * the bytes that are sealed, and the image data is left as it is.
 */
import { NotAJpegError, metadataMarkersOf, stripJpegMetadata } from "@/shared/jpegStrip";

const seg = (marker: number, body: number[]) => [
  0xff,
  marker,
  (body.length + 2) >> 8,
  (body.length + 2) & 0xff,
  ...body,
];
const ascii = (s: string) => [...s].map(c => c.charCodeAt(0));

// A JPEG as a phone's encoder might write it: JFIF, EXIF with a GPS block, XMP,
// a comment, the tables, a frame, then the scan and its end.
const scan = [
  0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd9,
];
const withMetadata = Uint8Array.from([
  0xff,
  0xd8,
  ...seg(0xe0, ascii("JFIF\0")),
  ...seg(0xe1, ascii("Exif\0\0GPSLatitude 37.97 GPSLongitude 23.72 Model iPhone")),
  ...seg(0xe1, ascii("http://ns.adobe.com/xap/1.0/ <x:xmpmeta>device</x:xmpmeta>")),
  ...seg(0xe2, ascii("ICC_PROFILE")),
  ...seg(0xfe, ascii("taken by carol")),
  ...seg(0xdb, [0, 1, 2, 3]),
  ...seg(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
  ...seg(0xc4, [0, 1, 2]),
  ...scan,
]);

describe("a screenshot's metadata is removed before it is sealed", () => {
  it("takes out every APPn and comment, keeps the tables, the frame and the scan", () => {
    const out = stripJpegMetadata(withMetadata);
    expect(metadataMarkersOf(withMetadata)).toEqual([0xe0, 0xe1, 0xe1, 0xe2, 0xfe]);
    // MUTATION: only EXIF taken out — the XMP and the comment still name the device and the person.
    expect(metadataMarkersOf(out)).toEqual([]);
    const text = Buffer.from(out).toString("latin1");
    for (const leak of ["GPS", "iPhone", "xmpmeta", "carol", "Exif", "JFIF", "ICC"]) {
      expect(text).not.toContain(leak);
    }
    expect(Array.from(out.subarray(0, 2))).toEqual([0xff, 0xd8]);
    expect(Array.from(out.subarray(out.length - scan.length))).toEqual(scan);
    expect(text).toContain(
      Buffer.from(seg(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0])).toString("latin1"),
    );
  });

  it("is idempotent", () => {
    const once = stripJpegMetadata(withMetadata);
    expect(Buffer.from(stripJpegMetadata(once)).equals(Buffer.from(once))).toBe(true);
  });

  it("refuses what is not a JPEG, by name, never passes it through", () => {
    expect(() => stripJpegMetadata(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toThrow(
      NotAJpegError,
    );
    expect(() => stripJpegMetadata(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]))).toThrow(
      NotAJpegError,
    );
  });
});
