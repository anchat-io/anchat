/**
 * The Requests inbox, and the group's own list of requests, while a requester's card is on its way.
 *
 * A join request's row lands before the requester's card does. While the card is expected (no
 * name of the requester is known, the account has not vanished, no key for its profile has
 * arrived yet, and the request was first drawn less than `REQUESTER_CARD_WAIT_MS` ago) the row
 * shows the app's spinner and a muted "Loading…" where the name goes, as the link preview's
 * loading card does. When the card lands the name and avatar show at once (the lists re-read on
 * `users_changed`). A card that has not come by then is not waited for any longer: the row says
 * the placeholder, as it always did.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { STUB_PROFILE_STATE } from "@/data/repositories/userStub";
import {
  REQUESTER_CARD_WAIT_MS,
  requesterCardExpected,
  requesterCardRowOf,
  useRequesterCardsExpected,
  wakeWhenWaitEnds,
  type RequesterCardRow,
} from "@/presentation/hooks/useRequesterCardsExpected";
import type { IncomingJoinRequest } from "@/presentation/hooks/useMessageRequests";
import {
  DRAWN_REQUESTS_MAX,
  drawnAt,
  drawnRequestCount,
  forgetDrawnRequests,
} from "@/shared/drawnJoinRequests";

const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const read = (file: string) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

const waiting = (key: string, over: Partial<RequesterCardRow> = {}): RequesterCardRow => ({
  key,
  profileState: STUB_PROFILE_STATE,
  nameKnown: false,
  deleted: false,
  ...over,
});

afterEach(() => {
  jest.useRealTimers();
  forgetDrawnRequests();
});

describe("when a requester's card is expected", () => {
  const T0 = 1_000_000;

  it("while no key has come and the wait has not run out", () => {
    expect(requesterCardExpected(waiting("k"), T0, T0)).toBe(true);
    expect(requesterCardExpected(waiting("k"), T0, T0 + REQUESTER_CARD_WAIT_MS - 1)).toBe(true);
  });

  it("not once the wait has run out: the placeholder is the answer", () => {
    expect(REQUESTER_CARD_WAIT_MS).toBe(15_000);
    expect(requesterCardExpected(waiting("k"), T0, T0 + REQUESTER_CARD_WAIT_MS)).toBe(false);
  });

  it("not for a profile held, nor for a profile refused", () => {
    expect(requesterCardExpected(waiting("k", { profileState: undefined }), T0, T0)).toBe(false);
    expect(requesterCardExpected(waiting("k", { profileState: null }), T0, T0)).toBe(false);
    expect(
      requesterCardExpected(waiting("k", { profileState: "profile-signature-invalid" }), T0, T0),
    ).toBe(false);
  });

  it("for a requester the server held no profile of when asked: their first publish may follow", () => {
    // MUTATION: the stub's state alone — the row says "User" at once, then changes under the eyes.
    expect(
      requesterCardExpected(waiting("k", { profileState: "profile-not-published" }), T0, T0),
    ).toBe(true);
    expect(
      requesterCardExpected(
        waiting("k", { profileState: "profile-not-published" }),
        T0,
        T0 + REQUESTER_CARD_WAIT_MS,
      ),
    ).toBe(false);
  });

  it("never hides a name already known, and never waits for a vanished account", () => {
    // MUTATION: the name not consulted — a requester already known is drawn as "Loading…".
    expect(requesterCardExpected(waiting("k", { nameKnown: true }), T0, T0)).toBe(false);
    expect(requesterCardExpected(waiting("k", { deleted: true }), T0, T0)).toBe(false);
  });

  it("the lists' projection: a display name is known, a deleted username is not waited for", () => {
    const base: IncomingJoinRequest = {
      type: "JOIN",
      conversation_id: "g1",
      group_name: "Group",
      requester_user_id: "u1",
      requester_profile_state: STUB_PROFILE_STATE,
      requested_at: "t",
      join_mark: { kind: "row", seq: 5 },
    };
    expect(requesterCardRowOf(base)).toEqual({
      key: "join:g1:s5",
      profileState: STUB_PROFILE_STATE,
      nameKnown: false,
      deleted: false,
    });
    expect(requesterCardRowOf({ ...base, requester_display_name: "Rita" }).nameKnown).toBe(true);
    expect(requesterCardRowOf({ ...base, requester_username: "deleted_x" }).deleted).toBe(true);
  });
});

describe("the wake at the end of the wait", () => {
  it("a timer that fires a moment early still ends the wait", () => {
    jest.useFakeTimers();
    const nextEnd = 50_000;
    let clock = 40_000;
    const woken: number[] = [];
    wakeWhenWaitEnds(
      nextEnd,
      n => woken.push(n),
      () => clock,
    );
    // The timer fires; the clock reads a millisecond short of the end.
    clock = nextEnd - 1;
    jest.advanceTimersByTime(10_000);
    // MUTATION: `setNow(Date.now())` — handed 49 999, the wait never ends and the spinner stays.
    expect(woken).toEqual([nextEnd]);
    expect(requesterCardExpected(waiting("k"), nextEnd - REQUESTER_CARD_WAIT_MS, woken[0])).toBe(
      false,
    );
  });

  it("its cleanup cancels it: an unmounted list is not woken", () => {
    jest.useFakeTimers();
    const woken: number[] = [];
    const cancel = wakeWhenWaitEnds(Date.now() + 5_000, n => woken.push(n));
    cancel();
    jest.advanceTimersByTime(10_000);
    // MUTATION: the cleanup not returned — a list gone from the screen is set state on.
    expect(woken).toEqual([]);
  });

  it("a wait already over wakes at once", () => {
    jest.useFakeTimers();
    const woken: number[] = [];
    wakeWhenWaitEnds(Date.now() - 1, n => woken.push(n));
    jest.advanceTimersByTime(0);
    expect(woken).toHaveLength(1);
  });
});

describe("counted from the first time this process drew the request, for one account", () => {
  function drawn(accountId: string, rows: RequesterCardRow[]): string[] {
    let seen: string[] = [];
    function Probe() {
      seen = [...useRequesterCardsExpected(accountId, rows)];
      return null;
    }
    renderToString(React.createElement(Probe));
    return seen;
  }

  it("a request drawn again later is not given a fresh wait; a new ask is", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-03T10:00:00.000Z"));
    const first = waiting("join:g1:s5");
    expect(drawn("me", [first])).toEqual(["join:g1:s5"]);
    jest.setSystemTime(new Date("2026-12-03T10:00:10.000Z"));
    expect(drawn("me", [first])).toEqual(["join:g1:s5"]);
    jest.setSystemTime(new Date("2026-12-03T10:00:16.000Z"));
    // MUTATION: the wait counted from each render — the spinner never gives way.
    expect(drawn("me", [first])).toEqual([]);
    expect(drawn("me", [first, waiting("join:g1:s9")])).toEqual(["join:g1:s9"]);
  });

  it("a card that landed is drawn at once, whatever is left of the wait", () => {
    expect(drawn("me", [waiting("join:g2:s1")])).toEqual(["join:g2:s1"]);
    expect(drawn("me", [waiting("join:g2:s1", { profileState: undefined })])).toEqual([]);
  });

  it("another account signed in starts with nothing drawn", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
    drawn("me", [waiting("join:g3:s1")]);
    jest.setSystemTime(new Date("2026-12-03T12:01:00.000Z"));
    // The same key under another account is a request of its own.
    // MUTATION: kept across accounts — the other account's request is past its wait at once.
    expect(drawn("someone-else", [waiting("join:g3:s1")])).toEqual(["join:g3:s1"]);
  });
});

describe("bounded, and gone with the stack", () => {
  it(`remembers at most ${DRAWN_REQUESTS_MAX}, the oldest forgotten first`, () => {
    for (let i = 0; i < DRAWN_REQUESTS_MAX + 20; i += 1) drawnAt("me", `k${i}`, i);
    // MUTATION: no cap — every request ever drawn is kept.
    expect(drawnRequestCount()).toBe(DRAWN_REQUESTS_MAX);
    // The oldest is drawn anew; a recent one keeps its time.
    expect(drawnAt("me", "k0", 999_999)).toBe(999_999);
    expect(drawnAt("me", `k${DRAWN_REQUESTS_MAX + 19}`, 999_999)).toBe(DRAWN_REQUESTS_MAX + 19);
  });

  it("the stack's teardown forgets every request drawn", () => {
    drawnAt("me", "k", 1);
    forgetDrawnRequests();
    expect(drawnRequestCount()).toBe(0);
    const root = read("src/infrastructure/CompositionRoot.ts");
    // MUTATION: not in the stack's disposers — what one account drew outlives its sign-out.
    expect(root).toMatch(/requesterCardsDrawn: forgetDrawnRequests,/);
  });
});

describe("every place that shows a pending requester to an admin", () => {
  it("the Requests inbox hands each join request's card state to its row", () => {
    const screen = read("src/features/chats/screens/MessageRequestsScreen.tsx");
    expect(screen).toMatch(/useRequesterCardsExpected\(\s*userId,/);
    expect(screen).toMatch(/titleLoading=\{cardExpected\}/);
  });

  it("the row draws the app's spinner and the muted loading text in place of the name", () => {
    const card = read("src/features/chats/components/MessageRequestCard/MessageRequestCard.tsx");
    expect(card).toContain('import { Spinner } from "@/ui/motion"');
    expect(card).toMatch(/titleLoading \?[\s\S]{0,600}<Spinner size=\{16\} tone="muted" \/>/);
    expect(card).toMatch(/Loading…/);
  });

  it("the group's own list of requests does the same", () => {
    const section = read("src/features/profile/components/IncomingJoinRequestsSection.tsx");
    expect(section).toMatch(/useRequesterCardsExpected\(userId,/);
    expect(section).toMatch(/cardExpected \?[\s\S]{0,600}<Spinner size=\{16\} tone="muted" \/>/);
    expect(section).toMatch(/Loading…/);
  });
});
