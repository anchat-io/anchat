/**
 * The one fact "the transport is back": the app's RPC
 * socket (`infra.rpc`) entering `connected`. Every waiting attachment load, in a
 * bubble (`useStorageReadyGate`) or in the collage (`AttachmentGrid`), re-arms on
 * this and on nothing else.
 *
 * It is NOT the storage SDK's `ConnectionLayer` state: that layer sets
 * "connected" once at init and never leaves it, so a Wi-Fi outage never produced
 * a transition there and a bubble that waited offline stayed waiting until the
 * chat was re-opened.
 */

export interface ConnectionSource {
  getConnectionState(): string;
  onStateChange(handler: (state: string) => void): () => void;
}

/**
 * Calls `restored` once per transition of the connection into `connected`,
 * starting from the state it is in now (subscribing while connected arms
 * nothing: a failure under a live connection is not the connection's).
 */
export function onConnectionRestored(source: ConnectionSource, restored: () => void): () => void {
  let previous = source.getConnectionState();
  return source.onStateChange(next => {
    const was = previous;
    previous = next;
    if (next === "connected" && was !== "connected") restored();
  });
}
