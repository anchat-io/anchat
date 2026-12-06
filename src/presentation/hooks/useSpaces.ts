/**
 * Reactive reads of the local copy of a group's Space.
 *
 * The LIVE badge, the people in a Space, the raised hands and the time left are
 * read from here and nowhere else. The rows are the server's, written by the
 * `space.*` apply handlers and by this device's own space-* answers; these
 * hooks re-read them on `spaces_changed:<conversation>`.
 *
 * A Space past `ends_at` is over even before its `space.ended` arrives, so a
 * hook holding a timed Space re-reads at the moment it runs out.
 */

import { useEffect, useRef, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  isSpaceLive,
  type SpacePerson,
  type SpaceRepository,
  type SpaceRow,
} from "@/data/repositories/SpaceRepository";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "./useInfraReactivity";
import { useLocalQuery } from "./useLocalQuery";

interface LiveSpaceState {
  /** false until the first read lands — "not read yet" is not "no Space". */
  loaded: boolean;
  /** The group's live Space, or null when there is none. */
  space: SpaceRow | null;
  /** Who holds a seat, one entry per user, in the order they came in. */
  people: SpacePerson[];
  /** People with a hand up, longest-waiting first. */
  raisedHands: SpacePerson[];
  /**
   * Everyone a moderator's mute holds on — seated or not: it holds until a
   * moderator lifts it, and the SFU does not forward them meanwhile.
   */
  muted: ReadonlySet<string>;
  /**
   * Everyone whose camera a moderator turned off — seated or not: like the mute
   * it holds until a moderator lifts it, and the SFU forwards no video of them
   * meanwhile. A set of its own: heard-but-not-seen and
   * seen-but-not-heard are two facts.
   */
  videoMuted: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();
const NOT_LOADED: LiveSpaceState = {
  loaded: false,
  space: null,
  people: [],
  raisedHands: [],
  muted: NONE,
  videoMuted: NONE,
};

async function readLive(
  repo: SpaceRepository,
  conversationId: string,
  withPeople: boolean,
  fresh: boolean,
): Promise<LiveSpaceState> {
  const open = await repo.findOpenByConversation(conversationId, { fresh });
  const space = open && isSpaceLive(open, new Date().toISOString()) ? open : null;
  if (!space || !withPeople) {
    return { loaded: true, space, people: [], raisedHands: [], muted: NONE, videoMuted: NONE };
  }
  const [people, muted, videoMuted] = await Promise.all([
    repo.listPeople(space.space_id, { fresh }),
    repo.listMuted(space.space_id, { fresh }),
    repo.listVideoMuted(space.space_id, { fresh }),
  ]);
  const raisedHands = people
    .filter(p => p.hand_raised_at !== null)
    .sort((a, b) => (a.hand_raised_at! < b.hand_raised_at! ? -1 : 1));
  return {
    loaded: true,
    space,
    people,
    raisedHands,
    muted: new Set(muted),
    videoMuted: new Set(videoMuted),
  };
}

function useSpaceRead(conversationId: string | null | undefined, withPeople: boolean) {
  const [state, setState] = useState<LiveSpaceState>(NOT_LOADED);
  const expiry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Null once the account's stack is torn down under the open screen:
  // what was read stays, and nothing is read or watched until an infra is back.
  const infra = useInfra();

  useEffect(() => {
    if (!conversationId) {
      setState({
        loaded: true,
        space: null,
        people: [],
        raisedHands: [],
        muted: NONE,
        videoMuted: NONE,
      });
      return;
    }
    if (!infra) return;
    let cancelled = false;
    // Only the latest read is drawn: a slower read from before a change must not
    // land after the fresh one and put the old state back.
    let latest = 0;

    // Mount: the plain read connection. Woken by `spaces_changed` (or the
    // Space's own end time): a FRESH read, to see the write it was woken for.
    const refresh = async (fresh: boolean) => {
      const mine = ++latest;
      try {
        const next = await readLive(infra.spaceRepo, conversationId, withPeople, fresh);
        if (cancelled || mine !== latest) return;
        setState(next);
        if (expiry.current) clearTimeout(expiry.current);
        expiry.current = null;
        if (next.space?.ends_at) {
          const ms = new Date(next.space.ends_at).getTime() - Date.now();
          expiry.current = setTimeout(() => void refresh(true), Math.max(0, ms) + 50);
        }
      } catch (err) {
        // Left as it was: a failed read is not "no Space", and drawing it as
        // one would hide a live Space from the people it is for.
        logger.error("space.read_failed", { conversationId, error: String(err) });
      }
    };

    setState(NOT_LOADED);
    void refresh(false);
    const off = infra.emitter.on(`spaces_changed:${conversationId}`, () => void refresh(true));
    return () => {
      cancelled = true;
      off();
      if (expiry.current) clearTimeout(expiry.current);
      expiry.current = null;
    };
  }, [conversationId, withPeople, infra]);

  return state;
}

/** The group's live Space with its people and raised hands — the chat header, the group profile, the Space screen. */
export function useLiveSpace(conversationId: string | null | undefined): LiveSpaceState {
  return useSpaceRead(conversationId, true);
}

/** Only whether the group has a live Space — the chat list's LIVE badge. */
export function useSpaceLiveBadge(conversationId: string | null | undefined): SpaceRow | null {
  return useSpaceRead(conversationId, false).space;
}

/**
 * May this user moderate the Space (mute, remove, end for everyone)? Its host
 * or an OWNER/ADMIN of the group, as the server decides — this only chooses
 * which controls to draw; the server checks again on every action.
 */
export function useSpaceModerator(
  conversationId: string | null | undefined,
  userId: string | null | undefined,
  hostUserId: string | null | undefined,
): boolean {
  const role = useLocalQuery<string | null>(
    async () =>
      conversationId && userId
        ? getLocalFirstInfra().participantRepo.getAcceptedRole(conversationId, userId)
        : null,
    conversationId ? [`participants_changed:${conversationId}`] : [],
    null,
  );
  if (!userId || !role) return false;
  return userId === hostUserId || role === "OWNER" || role === "ADMIN";
}
