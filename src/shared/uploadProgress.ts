/**
 * Where this device's upload of a message's files stands, for the status slot
 * of its bubble (a ring of one fixed size while
 * the files upload, the clock once they are stored, then the ticks). Pure.
 *
 * Three facts, three shapes (never one `undefined` for two of them):
 *
 * - `none`: nothing of this message is on its way up — it has no files, every
 *   file is stored, or the upload was refused (a FAILED file: the message's own
 *   mark says that). The slot draws whatever the message's status says.
 * - `unknown`: the files are on their way and nothing says how far yet — before
 *   any file started (sealing, waiting for the network, reserving), or the one
 *   file is UPLOADING with no report. The ring spins.
 * - `known`: how far, 0..1. The mean over the files: a stored one counts whole,
 *   one uploading by what its row says was sent (0 before the first report),
 *   one still waiting nothing. It stands between two files of a collage (one
 *   stored, the next reserving): a ring drawn only while a file was UPLOADING
 *   blinked out between every two.
 *
 * Not seen from here: the claims and caps a DM's job runs after its last file
 * is stored, before the send is queued. The rows say "stored" then, so the slot
 * shows the clock for that step.
 */
interface UploadingFile {
  upload_status?: string | null;
  upload_progress?: number | null;
}

export type UploadPhase =
  | { kind: "none" }
  | { kind: "unknown" }
  | { kind: "known"; progress: number };

const STORED = new Set(["UPLOADED", "COMPLETE"]);

export function uploadPhaseOf(files: readonly UploadingFile[]): UploadPhase {
  if (files.length === 0) return { kind: "none" };
  if (files.some(f => f.upload_status === "FAILED")) return { kind: "none" };
  const stored = files.filter(f => f.upload_status && STORED.has(f.upload_status)).length;
  if (stored === files.length) return { kind: "none" };
  const uploading = files.filter(f => f.upload_status === "UPLOADING");
  const reported = uploading.filter(f => f.upload_progress != null);
  if (stored === 0 && reported.length === 0) return { kind: "unknown" };
  const sent = reported.reduce((acc, f) => acc + (f.upload_progress as number), 0);
  return { kind: "known", progress: Math.min(1, Math.max(0, (stored + sent) / files.length)) };
}
