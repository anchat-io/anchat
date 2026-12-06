/**
 * Only starting to act is news. The
 * connect-time work — the reconcile, the presence seed — is told the moment
 * this device is a member AND its session is bound; a re-read that finds it
 * still acting, or no longer, tells no one.
 */
import { makeDeviceMembership } from "@/infrastructure/sync/deviceMembership";

it("announces the false → true transition, and only that", () => {
  const m = makeDeviceMembership();
  m.setSessionBound(true);
  let told = 0;
  m.onAdmitted(() => void told++);

  expect(m.isMember()).toBe(false);
  m.set(false);
  expect(told).toBe(0);

  m.set(true);
  expect(m.isMember()).toBe(true);
  expect(told).toBe(1);

  m.set(true); // re-read, still a member
  expect(told).toBe(1);

  m.set(false); // removed
  m.set(true); // admitted again
  expect(told).toBe(2);
});

it("a member whose session is not bound does not act, and is told once it is", () => {
  const m = makeDeviceMembership();
  let told = 0;
  m.onAdmitted(() => void told++);

  // Listed on its roster a round trip before its binding lands.
  m.set(true);
  expect(m.isMember()).toBe(false);
  expect(told).toBe(0);

  m.setSessionBound(true);
  expect(m.isMember()).toBe(true);
  expect(told).toBe(1);

  // The server said the session is not bound: nothing acts until it is again,
  // and the connect-time work runs again when it is.
  m.setSessionBound(false);
  expect(m.isMember()).toBe(false);
  m.setSessionBound(true);
  expect(told).toBe(2);
});

it("a binding before the roster lists the device is news only once it does", () => {
  const m = makeDeviceMembership();
  let told = 0;
  m.onAdmitted(() => void told++);
  m.setSessionBound(true);
  expect(told).toBe(0);
  m.set(true);
  expect(told).toBe(1);
});

it("tells no one after unsubscribing", () => {
  const m = makeDeviceMembership();
  m.setSessionBound(true);
  let told = 0;
  const off = m.onAdmitted(() => void told++);
  off();
  m.set(true);
  expect(told).toBe(0);
});

describe("a push wake holds the announcement", () => {
  it("is announced at the release, not through the hold, and the facts are answered meanwhile", () => {
    const m = makeDeviceMembership();
    let told = 0;
    m.onAdmitted(() => void told++);
    const release = m.holdAdmissions();
    m.set(true);
    m.setSessionBound(true);
    expect(m.isMember()).toBe(true);
    // MUTATION: announced through the hold — the serving run takes the wake's socket and lane.
    expect(told).toBe(0);
    release();
    // MUTATION: the held transition dropped — the device never serves in this process.
    expect(told).toBe(1);
    release(); // idempotent
    expect(told).toBe(1);
  });

  it("a transition undone before the release is no news, and two holds release at the last", () => {
    const m = makeDeviceMembership();
    let told = 0;
    m.onAdmitted(() => void told++);
    const a = m.holdAdmissions();
    const b = m.holdAdmissions();
    m.set(true);
    m.setSessionBound(true);
    m.setSessionBound(false);
    a();
    b();
    expect(told).toBe(0);
    const c = m.holdAdmissions();
    m.setSessionBound(true);
    const d = m.holdAdmissions();
    c();
    expect(told).toBe(0);
    d();
    expect(told).toBe(1);
  });
});

describe("what a connect or a binding starts waits for the release too", () => {
  it("acting() is false while held, and afterHold work runs at the last release", () => {
    const m = makeDeviceMembership();
    m.set(true);
    m.setSessionBound(true);
    expect(m.acting()).toBe(true);
    const ran: string[] = [];
    m.afterHold(() => ran.push("now"));
    expect(ran).toEqual(["now"]);
    const release = m.holdAdmissions();
    // MUTATION: acting() read as isMember() — the connect's pull, reconciles and looks run beside
    //   the wake's pull.
    expect(m.isMember()).toBe(true);
    expect(m.acting()).toBe(false);
    m.afterHold(() => ran.push("held"));
    // MUTATION: run through the hold.
    expect(ran).toEqual(["now"]);
    release();
    expect(ran).toEqual(["now", "held"]);
    expect(m.acting()).toBe(true);
  });
});
