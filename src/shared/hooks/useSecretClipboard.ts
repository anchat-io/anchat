/**
 * The screen's secret clipboard: see `secretClipboard.ts`. The
 * copied text is wiped on unmount if the clipboard still holds it.
 *
 * The phrase is written as a SENSITIVE clip (Android's
 * IS_SENSITIVE, iOS local-only with an expiry), never as a plain copy; only the
 * clear writes through expo-clipboard.
 */

import * as Clipboard from "expo-clipboard";
import { setSensitiveString } from "anchat-private-keyboard";
import { useEffect, useMemo } from "react";
import { logger } from "@/infrastructure/logger";
import {
  createSecretClipboard,
  SECRET_CLIPBOARD_CLEAR_MS,
  type ClipboardLike,
  type SecretClipboard,
} from "@/shared/secretClipboard";

const sensitiveClipboard: ClipboardLike = {
  getStringAsync: () => Clipboard.getStringAsync(),
  setStringAsync: text =>
    text === ""
      ? Clipboard.setStringAsync("")
      : setSensitiveString(text, SECRET_CLIPBOARD_CLEAR_MS),
};

/** The screen's clipboard: wiped on unmount if the copied text is still there. */
export function useSecretClipboard(): SecretClipboard {
  const secret = useMemo(() => createSecretClipboard(sensitiveClipboard), []);
  useEffect(
    () => () => {
      secret
        .clearNow()
        .catch(err => logger.warn("secretClipboard.clear_failed", { error: String(err) }));
    },
    [secret],
  );
  return secret;
}
