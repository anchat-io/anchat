/**
 * Waiting attachment loads re-arm on ONE fact, "the transport is back" (Android, Wi-Fi off then on). The bubbles listened to the storage
 * SDK's ConnectionLayer, which never leaves "connected", so no reconnect ever
 * bumped `readyEpoch`; the collage listened to the RPC socket and worked. Both
 * now take the fact from `onConnectionRestored(infra.rpc)`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NetworkError } from "@orama-network/orama";

import { onConnectionRestored } from "@/shared/connectionRestored";
import { TileLoads } from "@/ui/AttachmentGrid/tileLoads";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function socket(initial: string) {
  let state = initial;
  const handlers = new Set<(s: string) => void>();
  return {
    getConnectionState: () => state,
    onStateChange: (h: (s: string) => void) => {
      handlers.add(h);
      return () => void handlers.delete(h);
    },
    set(next: string) {
      state = next;
      for (const h of [...handlers]) h(next);
    },
  };
}

describe("one source for 'the transport is back'", () => {
  it("bubble epoch and collage retry both move once per reconnect, from the same socket", async () => {
    const rpc = socket("connected");
    let up = false;
    const calls: string[] = [];
    const tiles = new TileLoads(
      async id => {
        calls.push(id);
        if (!up) throw new NetworkError("Unable to resolve host", "NETWORK_ERROR");
        return `file:///${id}`;
      },
      { waitingOffline: () => undefined, failed: () => undefined },
    );
    let epoch = 0; // what useStorageReadyGate's readyEpoch counts
    onConnectionRestored(rpc, () => epoch++);
    onConnectionRestored(rpc, () => tiles.connectionRestored());

    rpc.set("reconnecting");
    tiles.request("a", "s");
    tiles.request("b", "s");
    await settle();
    expect(tiles.stateOf("a")).toEqual({ kind: "waiting" });
    expect(epoch).toBe(0);

    up = true;
    rpc.set("connected");
    await settle();
    expect(epoch).toBe(1);
    // exactly one new load per waiting attachment
    expect(calls).toEqual(["a", "b", "a", "b"]);

    rpc.set("connected"); // no transition: nothing
    await settle();
    expect(epoch).toBe(1);
    expect(calls).toHaveLength(4);
  });

  it("the ready gate takes the reconnect from the RPC socket, not from ConnectionLayer state", () => {
    const gate = read("src/shared/hooks/useStorageReadyGate.ts");
    expect(gate).toContain("onConnectionRestored(infra.rpc");
    // MUTATION: listening to ConnectionLayer's state_changed again brings the bug back.
    expect(gate).not.toContain('"state_changed"');
  });

  it("the collage uses the same helper", () => {
    expect(read("src/ui/AttachmentGrid/AttachmentGrid.tsx")).toContain(
      'from "@/shared/connectionRestored"',
    );
  });
});
