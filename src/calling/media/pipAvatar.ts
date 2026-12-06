/**
 * What the Android picture-in-picture window draws while it has no video: the
 * shown person's avatar PICTURE, as the call screen shows it, and their
 * initials only when there is no picture (the window
 * drew initials for a person with an avatar).
 *
 * The window is handed a decrypted LOCAL file, never a storage id or a key, and
 * never asked to download: the file is the one `UserAvatar` reads
 * (`userAvatarFileOf`), opened through the media gate for as long as the window
 * shows that person and released when it stops (a plaintext file exists only
 * while it is shown, plainMedia.ts). Until the file is on the device the window
 * draws the initials, and it is handed the picture when it arrives.
 */

import type { RTCIOSPIPOptions } from "react-native-webrtc";
import { logger } from "@/infrastructure/logger";
import type { PlainMedia } from "@/shared/plainMedia";

/** The person the window shows, as a call participant names them. */
export interface PipIdentity {
  userId: string;
  displayName: string;
  avatarUrl?: string | null;
  encryptionKey?: string | null;
  isUserAvatar?: boolean;
}

/** What the window is handed: the name (its initials) and the picture file, or null. */
export interface PipPlaceholder {
  name: string;
  picturePath: string | null;
}

export interface PipAvatarDeps {
  /** The sealed file of the person's avatar, or null (`userAvatarFileOf`). */
  findFile(who: PipIdentity): Promise<string | null>;
  /** The decrypted copy to hand the window, held until released (`openPlainMedia`). */
  open(sealed: string): Promise<PlainMedia>;
}

/**
 * Whose avatar the window draws: the party it shows (PipVideoSource), or,
 * before any stream (an audio call, a camera never on), the person this call
 * learned of last. `identities` is in the order they were learned.
 */
export function pipAvatarSubject(
  shown: string | null,
  identities: ReadonlyMap<string, PipIdentity>,
): PipIdentity | null {
  if (shown !== null) return identities.get(shown) ?? null;
  let last: PipIdentity | null = null;
  for (const who of identities.values()) last = who;
  return last;
}

/** Two identities draw the same thing: same person, name and picture. */
function sameLook(a: PipIdentity, b: PipIdentity): boolean {
  return (
    a.userId === b.userId &&
    a.displayName === b.displayName &&
    (a.avatarUrl ?? null) === (b.avatarUrl ?? null) &&
    (a.encryptionKey ?? null) === (b.encryptionKey ?? null) &&
    (a.isUserAvatar ?? false) === (b.isUserAvatar ?? false)
  );
}

export class PipAvatar {
  private shown: PipIdentity | null = null;
  /** Bumped on every change: a lookup that settles for an older one hands nothing. */
  private generation = 0;
  private held: PlainMedia | null = null;

  constructor(
    private readonly deps: PipAvatarDeps,
    private readonly sink: (placeholder: PipPlaceholder) => void,
  ) {}

  /**
   * The window shows `who` now (or nobody). The initials at once; the picture
   * when its file is open. The same look again changes nothing.
   */
  show(who: PipIdentity | null): void {
    if (who && this.shown && sameLook(who, this.shown)) return;
    if (!who && !this.shown) return;
    const generation = ++this.generation;
    this.shown = who;
    this.drop();
    if (!who) return;
    this.sink({ name: who.displayName, picturePath: null });
    void this.handPicture(who, generation).catch(err =>
      logger.warn("call.pip_picture_failed", { error: String(err) }),
    );
  }

  /** The call is over: nothing shown, the open file released. */
  reset(): void {
    this.generation++;
    this.shown = null;
    this.drop();
  }

  private async handPicture(who: PipIdentity, generation: number): Promise<void> {
    const sealed = await this.deps.findFile(who);
    if (sealed === null || generation !== this.generation) return;
    const media = await this.deps.open(sealed);
    if (generation !== this.generation) {
      await media.release();
      return;
    }
    this.held = media;
    this.sink({ name: who.displayName, picturePath: media.uri });
  }

  private drop(): void {
    const held = this.held;
    this.held = null;
    if (held) {
      void held
        .release()
        .catch(err => logger.warn("media.plain_delete_failed", { error: String(err) }));
    }
  }
}

/**
 * The iOS PiP options: the window's shape and behaviour, and its placeholder —
 * the person's name (the initials) and their picture, a decrypted local file —
 * drawn while it has no video track. Pure, so a spec can hold it.
 */
export function remotePipOptions(
  name: string,
  picturePath: string | null,
): RTCIOSPIPOptions & { placeholder: { name: string; imagePath?: string } } {
  return {
    enabled: true,
    startAutomatically: true,
    stopAutomatically: true,
    preferredSize: { width: 3, height: 4 },
    placeholder: picturePath ? { name, imagePath: picturePath } : { name },
  };
}
