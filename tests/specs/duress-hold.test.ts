/**
 * The duress hold ends with the session it was raised in:
 * the erase clears the session, and nothing may stay covered after it — native
 * modals, alerts and the step-up read the same flag — nor may the next sign-in
 * in this process open onto a blank.
 */
function setup() {
  let vis!: typeof import("@/features/auth/appLock/appLockVisibility");
  let store!: typeof import("@/state/stores/authStore");
  jest.isolateModules(() => {
    vis = require("@/features/auth/appLock/appLockVisibility");
    store = require("@/state/stores/authStore");
  });
  store.authStore.setState({
    status: "authenticated",
    userId: "u1",
    rootId: "r1",
    walletAddress: null,
    chainType: null,
  });
  return { vis, store };
}

afterEach(() => jest.resetModules());

it("holds until the session ends, then releases for good", async () => {
  const { vis, store } = setup();
  const seen: boolean[] = [];
  vis.holdDuressCover();
  // Held while the vanished session stands.
  seen.push(vis.isDuressHeld());

  // The erase clears the session.
  await store.authStore.clearSession();
  seen.push(vis.isDuressHeld());

  // A new sign-in in the same process opens onto no blank.
  store.authStore.setState({
    status: "authenticated",
    userId: "u2",
    rootId: "r2",
    walletAddress: null,
    chainType: null,
  });
  seen.push(vis.isDuressHeld());

  expect(seen).toEqual([true, false, false]);
});

it("raises no hold once the session is already gone — it would outlast it", async () => {
  const { vis, store } = setup();
  await store.authStore.clearSession();
  vis.holdDuressCover();
  expect(vis.isDuressHeld()).toBe(false);

  store.authStore.setState({
    status: "authenticated",
    userId: "u2",
    rootId: "r2",
    walletAddress: null,
    chainType: null,
  });
  expect(vis.isDuressHeld()).toBe(false);
});
