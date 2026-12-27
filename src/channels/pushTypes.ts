/**
 * What a build's push channel offers the rest of the app. Push follows the
 * channel the app was built for:
 *
 *   - `appstore`: APNs (and PushKit for calls, which the registration hook holds);
 *   - `play`:     FCM, and no connection of the app's own;
 *   - `direct`:   ntfy only, the APK that holds no Google code at all.
 *
 * Exactly one implementation is in a bundle: the app reaches it only through
 * `@/channels/push`, which Metro resolves per channel
 * (`scripts/metro-channels.cjs`), and the others are unresolvable. Nothing at run
 * time chooses between them or probes for one ("is FCM here? else ntfy"), so
 * nothing here is a flag: each field is what THIS build does.
 */
import type { PaymentChannelId } from "./types";

/** The gateway's name for the transport a push topic is registered with (`provider`). */
export type PushProvider = "apns" | "fcm" | "ntfy";

/** What this device registers: the transport, and its address on it. */
export interface PushRegistration {
  provider: PushProvider;
  /** APNs device token, FCM registration token, or the device's own ntfy topic. */
  token: string;
}

export interface PushChannel {
  readonly id: PaymentChannelId;
  readonly provider: PushProvider;
  /**
   * A string no other channel's code contains. `scripts/channel-check.mjs` finds
   * it in this channel's bundle and refuses it in every other channel's.
   */
  readonly sentinel: string;
  /**
   * Whether this build keeps a connection of its own open to receive pushes
   * (the APK's ntfy stream). Only such a build needs the system's battery
   * exemption, so only it has that permission at all
   * (`src/infrastructure/permissions/backends.ts`).
   */
  readonly holdsOwnConnection: boolean;
  /**
   * What this device registers for `userId`, or null when the transport has
   * nothing to register yet (no notification permission, a simulator). A
   * transport that is broken throws: that is not "nothing yet".
   */
  resolveRegistration(userId: string): Promise<PushRegistration | null>;
  /**
   * Bring the device's own receiving in line with the account: called once the
   * gateway holds this device's row, and whenever the notifications setting
   * changes. Only a build that holds its own connection has anything to do.
   */
  syncReceiver(userId: string): Promise<void>;
  /**
   * This device stops receiving: a logout, or the device leaving push. The
   * gateway's row is the registration's to delete; this is the device's half.
   */
  stopReceiver(): Promise<void>;
  /**
   * What the app keeps of this device's registrations goes for every account but `keep`; with
   * null, for all. The launch sweep passes the accounts on this phone, so an erase cut short is
   * finished.
   */
  forgetRegistrations(keep: ReadonlySet<string> | null): Promise<void>;
  /**
   * The transport replaced this device's address while the app runs: the
   * listener registers again. Returns the disposer.
   */
  onRegistrationReplaced(listener: () => void): () => void;
}
