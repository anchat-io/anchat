/**
 * When a group key reconcile may run, and what it does when it loses a race.
 *
 * A restored phone's first reconciles ran before the server had registered it
 * and were refused as "device does not belong to this account" — for good, so
 * its group rows sat behind a spinner. And a reconcile whose commit lost a race
 * for a pairwise session failed outright, left for a trigger that may never
 * come.
 */
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { ConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";

function adapter(opts: {
  registration: "registered" | "pending" | "refused" | "removed";
  model: () => Promise<string>;
}) {
  const asked: string[] = [];
  const pulled: string[] = [];
  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        ownDeviceRegistration: async () => opts.registration,
        noteKeysPulled: async (conversationId: string) => {
          pulled.push(conversationId);
        },
        cryptoModelFor: async (conversationId: string) => {
          asked.push(conversationId);
          return opts.model();
        },
      }) as never,
  );
  return { crypto, asked, pulled };
}

describe("GroupMessageCryptoAdapter.reconcile", () => {
  it("does not ask for keys before the server has registered this device", async () => {
    const h = adapter({ registration: "pending", model: async () => "sender-keys" });
    expect(await h.crypto.reconcile("g-1")).toBe(0);
    // Nothing past the gate ran: no model lookup, so no request either.
    expect(h.asked).toEqual([]);
    // MUTATION: noted anyway — a retry asks a sender for what a pull this
    // device never made might have opened.
    expect(h.pulled).toEqual([]);
  });

  it("does not ask either when the server refused the registration", async () => {
    const h = adapter({ registration: "refused", model: async () => "sender-keys" });
    expect(await h.crypto.reconcile("g-1")).toBe(0);
    expect(h.asked).toEqual([]);
  });

  it("does not ask for keys on behalf of a device its account removed", async () => {
    const h = adapter({ registration: "removed", model: async () => "sender-keys" });
    expect(await h.crypto.reconcile("g-1")).toBe(0);
    expect(h.asked).toEqual([]);
  });

  it("starts again from the top when its commit lost a race", async () => {
    let calls = 0;
    const h = adapter({
      registration: "registered",
      model: async () => {
        calls += 1;
        if (calls === 1) throw new ConcurrentStateWrite("session with bob/android-1");
        // A model this reconcile does not act on: the run ends cleanly.
        return "unknown";
      },
    });
    expect(await h.crypto.reconcile("g-1")).toBe(0);
    expect(h.asked).toEqual(["g-1", "g-1"]);
    // MUTATION: noted for a run that pulled nothing — an unknown model
    // refuses the reconcile, and a retry would ask an author for a key the
    // pull was never let to bring.
    expect(h.pulled).toEqual([]);
  });

  it("surfaces anything that is not a lost race", async () => {
    const h = adapter({
      registration: "registered",
      model: async () => {
        throw new Error("storage is gone");
      },
    });
    await expect(h.crypto.reconcile("g-1")).rejects.toThrow("storage is gone");
    expect(h.asked).toEqual(["g-1"]);
    // MUTATION: noted before the run — a pull that failed counts as made.
    expect(h.pulled).toEqual([]);
  });
});
