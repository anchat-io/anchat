/**
 * An attachment bubble offline: the download names the wait
 * once (`attachment.download_waiting_offline`, info); the bubble's own WARN said
 * the same fact again as a failure. Only a transfer the connection could not carry
 * (`isTransportDown`) is silent there; a timeout, a gateway status or a refusal
 * still warns. The bubble does not retry in a loop: the failure is latched and
 * re-armed only by a reconnect.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NetworkError } from "@orama-network/orama";
import { isTransportDown } from "@/shared/transportDown";
import { classifyMediaLoadFailure, rearms } from "@/shared/mediaLoadFailure";

const bubble = readFileSync(
  join(resolve(__dirname, "..", ".."), "src/ui/AttachmentBubble/AttachmentBubble.tsx"),
  "utf8",
);

describe("the bubble's load failure log", () => {
  it("a transport-down transfer is a no_connection wait, re-armed only by a reconnect", () => {
    const down = new NetworkError("Unable to resolve host", "NETWORK_ERROR" as never);
    expect(isTransportDown(down)).toBe(true);
    const failure = classifyMediaLoadFailure(down);
    expect(failure.kind).toBe("no_connection");
    expect(rearms(failure.kind, "reconnected")).toBe(true);
    expect(rearms(failure.kind, "jwt_refreshed")).toBe(false);
  });

  it("a timeout is not transport-down and still warns", () => {
    expect(isTransportDown(new Error("timed out"))).toBe(false);
  });

  it("warns only when the transfer was not transport-down; the load runs only while no failure is latched", () => {
    expect(bubble).toMatch(
      /if \(!isTransportDown\(err\) && failure\.kind !== "released"\) \{\s+console\.warn\("\[AttachmentBubble\] Load failed:"/,
    );
    expect(bubble).toMatch(
      /if \(!isTransportDown\(err\) && failure\.kind !== "released"\) \{\s+console\.error\("\[AttachmentBubble\] Video download failed:"/,
    );
    // MUTATION: a released file warned about and drawn as a failure, not as every
    // released file is.
    expect(bubble).toMatch(/if \(error\?\.kind === "released"\) \{\s+return <UnavailableMedia/);
    expect(bubble).toContain("if (!imageUri && !decryptBlocked && !error) {");
  });
});
