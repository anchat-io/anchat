import { NetworkError } from "@orama-network/orama";

/**
 * Whether `err` is a transfer the transport could not complete: no answer came
 * (`storageTransfer.transportDown`, code `NETWORK_ERROR`). That is the connection
 * being down, a different fact from the storage refusing or the file not opening:
 * it is waited out (logged as info, retried when the connection comes back), never
 * counted as a failure of the object. An aborted or cancelled transfer is also a
 * `NetworkError` but carries another code and is not this.
 */
export function isTransportDown(err: unknown): boolean {
  return err instanceof NetworkError && err.code === "NETWORK_ERROR";
}
