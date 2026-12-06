/**
 * The startup check that the native build and the JavaScript bundle are of one
 * channel (`buildChannelMatch.ts`). The build's channel is read from what
 * plugins/withChannel.js wrote into it (Info.plist `AnChatChannel`, manifest
 * meta-data `io.anchat.channel`) through `modules/anchat-build-channel`; the
 * bundle's is the payment channel Metro resolved.
 *
 * Read once per JS context: neither side can change without a reload. The root
 * layout throws the refusal during its render and its `ErrorBoundary` shows it.
 */
import { requireOptionalNativeModule } from "expo";
import { paymentChannel } from "@/channels/payments";
import { buildChannelProblem, type BuildChannelError } from "./buildChannelMatch";

export {
  BuildChannelMismatchError,
  BuildChannelUnknownError,
  isBuildChannelError,
} from "./buildChannelMatch";

interface NativeBuildChannel {
  channel(): string | null;
}

let checked: { problem: BuildChannelError | null } | null = null;

/** The refusal this build owes the bundle it runs, or null when they match. */
export function buildChannelRefusal(): BuildChannelError | null {
  if (!checked) {
    // Absent in a binary built before the module existed: it reports no channel.
    const native = requireOptionalNativeModule<NativeBuildChannel>("AnchatBuildChannel");
    checked = { problem: buildChannelProblem(native ? native.channel() : null, paymentChannel.id) };
  }
  return checked.problem;
}
