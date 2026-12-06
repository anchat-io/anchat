/**
 * Why an attachment cannot be sent, as typed facts.
 *
 * The tap does no network any more: it reads the picked file, seals it and
 * writes it down on this phone. What can fail there is local and final for that
 * tap, and each failure is a different thing to tell the user — a file that is
 * too large is fixed by choosing another, a file that is gone by picking it
 * again, a phone with no room by freeing space. They are classes rather than
 * messages so `errorMessages.ts` (the only place that words them) tells them
 * apart without reading an error's text, and so the raw text never reaches a
 * screen.
 *
 * No React Native import here: the outbox's executor and the tests use these
 * too.
 */

/**
 * A file over its tier's cap for one file, whatever its type: FREE
 * 50 MB, PREMIUM 100 MB, VIP 500 MB (`MAX_FILE_BYTES`).
 */
export class AttachmentTooLargeError extends Error {
  constructor(
    readonly tier: "FREE" | "PREMIUM" | "VIP",
    readonly maxBytes: number,
    readonly actualBytes: number,
  ) {
    super(`a ${tier} file is at most ${maxBytes} bytes, this one is ${actualBytes}`);
    this.name = "AttachmentTooLargeError";
  }
}

/** The picked file is not there, or has nothing in it. Two facts, told apart. */
export class AttachmentUnreadableError extends Error {
  constructor(readonly why: "missing" | "empty") {
    super(
      why === "missing" ? "the picked file does not exist any more" : "the picked file is empty",
    );
    this.name = "AttachmentUnreadableError";
  }
}

/**
 * This phone could not write what the send needs on it — the sealed file, or the
 * copy that draws the sender's own bubble. A full disk, a directory the system
 * took back. Said, never absorbed: a queued upload with no file behind it would
 * fail later and further from the cause.
 */
export class AttachmentNotSavedError extends Error {
  constructor(what: string, cause?: unknown) {
    super(cause instanceof Error ? `${what}: ${cause.message}` : what);
    this.name = "AttachmentNotSavedError";
  }
}

/**
 * The open account changed while a file was being prepared. Everything written so
 * far was written for the account that tapped — under ITS directories — and is
 * removed; the send is refused rather than finished under another account.
 */
export class AttachmentAccountChangedError extends Error {
  constructor() {
    super("the open account changed while the attachment was being prepared");
    this.name = "AttachmentAccountChangedError";
  }
}

/**
 * The sealed file of a queued attachment is no longer on this phone when the
 * outbox comes to upload it. FINAL: nothing can re-make it (the plaintext was
 * not kept for that, and the key never leaves the message), so the message is
 * failed with `SEND_REFUSED.attachmentFileLost` and the user sends it again.
 */
export class OutgoingFileLostError extends Error {
  constructor(readonly attachmentId: string) {
    super(`the sealed file of attachment ${attachmentId} is no longer on this device`);
    this.name = "OutgoingFileLostError";
  }
}
