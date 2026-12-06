/**
 * A screenshot picked for a report, made fit to send:
 * re-encoded on the phone as a JPEG, its longest side at most 1600 px, quality
 * about 0.7, and every metadata segment removed from the bytes
 * (`stripJpegMetadata`: EXIF, GPS, the device). The bytes are what is sealed and
 * what the preview draws, from memory (a data: URI), never from a file.
 *
 * WHAT TOUCHES THE DISK, and for how long: the picker's own copy of the picked
 * image (the system picker writes it into the app's cache, as for every pick),
 * deleted here once read when it is a copy this app may erase
 * (`isErasablePath`); and the re-encoder's output, which expo-image-manipulator
 * can only hand over as a file: read into memory and deleted in the same call,
 * whatever happens. Nothing of a report is kept unsealed, and nothing is drawn
 * from a file.
 */
import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { stripJpegMetadata } from "@/shared/jpegStrip";
import { isErasablePath } from "@/shared/mediaPaths";

export const SCREENSHOT_LONGEST_SIDE = 1600;
export const SCREENSHOT_QUALITY = 0.7;

export interface PickedScreenshot {
  uri: string;
  width: number;
  height: number;
}

export async function prepareScreenshot(
  asset: PickedScreenshot,
  accountId: string,
): Promise<Uint8Array> {
  let context = ImageManipulator.manipulate(asset.uri);
  const longest = Math.max(asset.width || 0, asset.height || 0);
  if (longest > SCREENSHOT_LONGEST_SIDE) {
    context =
      asset.width >= asset.height
        ? context.resize({ width: SCREENSHOT_LONGEST_SIDE })
        : context.resize({ height: SCREENSHOT_LONGEST_SIDE });
  }
  const rendered = await context.renderAsync();
  const saved = await rendered.saveAsync({ compress: SCREENSHOT_QUALITY, format: SaveFormat.JPEG });
  const file = new File(saved.uri);
  try {
    return stripJpegMetadata(await file.bytes());
  } finally {
    if (file.exists) file.delete();
    if (isErasablePath(asset.uri, accountId)) {
      const picked = new File(asset.uri);
      if (picked.exists) picked.delete();
    }
  }
}
