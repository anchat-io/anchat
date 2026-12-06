/**
 * An admitted device holding the gateway's restricted token asks the
 * session for ONE refresh when a subscribe is held for it. The retake itself is
 * the socket's (ws-rpc-subscribe-device-standing), not this class's.
 */
import { RestrictedSubscribeRetake } from "@/infrastructure/sync/restrictedSubscribeRetake";

function build(member = true) {
  const state = { member, refreshes: 0, failRefresh: false };
  const retake = new RestrictedSubscribeRetake({
    isMember: () => state.member,
    requestRefresh: async () => {
      state.refreshes++;
      if (state.failRefresh) throw new Error("refresh refused");
    },
  });
  return { retake, state };
}

describe("RestrictedSubscribeRetake", () => {
  it("asks one refresh for a held DEVICE_PENDING_APPROVAL", () => {
    const { retake, state } = build();
    retake.held("DEVICE_PENDING_APPROVAL");
    expect(state.refreshes).toBe(1);
  });

  it("does not ask a device the account does not serve", () => {
    const { retake, state } = build(false);
    retake.held("DEVICE_PENDING_APPROVAL");
    expect(state.refreshes).toBe(0);
  });

  it("ignores every other code", () => {
    const { retake, state } = build();
    retake.held("DEVICE_PENDING");
    retake.held("DEVICE_UNBOUND");
    expect(state.refreshes).toBe(0);
  });

  it("asks once per standing: a retake refused again waits for the next admission", () => {
    const { retake, state } = build();
    retake.held("DEVICE_PENDING_APPROVAL");
    retake.held("DEVICE_PENDING_APPROVAL");
    // MUTATION: no spent flag loops refresh -> retake -> refusal.
    expect(state.refreshes).toBe(1);
    retake.rearm();
    retake.held("DEVICE_PENDING_APPROVAL");
    expect(state.refreshes).toBe(2);
  });

  it("a refresh that fails is said and does not throw", async () => {
    const { retake, state } = build();
    state.failRefresh = true;
    retake.held("DEVICE_PENDING_APPROVAL");
    await Promise.resolve();
    await Promise.resolve();
    expect(state.refreshes).toBe(1);
  });
});
