/**
 * useUsers — local-first wrapper.
 *
 * Reads come from the local DB (when infra is initialized) — chat list,
 * profile fetches. Auth-flow calls (createUser, isUsernameAvailable) go through
 * `authRpc` directly because they fire BEFORE the local-first infra is
 * bootstrapped. The lookup of a stranger by an exact username or a pair code is
 * a PRIVATE lookup (`privateLookup`): no session, the name
 * blinded, paid with a lookup token, never through the account's socket.
 */

import type { User } from "@/db/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useInfraTick } from "./useInfraReactivity";
import { generateUUID } from "@/shared/uuid";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authRpcInvoke } from "@/auth/authRpc";
import { rememberFoundIntroDoor } from "@/infrastructure/delivery/foundDoors";
import { isUsernameAvailableOnServer } from "./useUsernameAvailability";
import { privateLookup, type LookupTier } from "@/core/use-cases/directory/privateLookup";
import {
  anonymousDirectoryInvoke,
  directoryWiring,
} from "@/infrastructure/directory/directoryWiring";
import { ENV } from "@/config/env";
import { searchableUserQuery } from "@/shared/userSearchQuery";
import { logger } from "@/infrastructure/logger";
import {
  userCreateRequest,
  userFromCreateAnswer,
  type CreateUserData,
  type UserCreateAnswer,
  type UserCreateRequest,
  type WalletInfo,
} from "@/shared/userCreateRequest";

export type { ReceiveAddress } from "@/shared/userCreateRequest";

interface UseUsersOptions {
  excludeUserIds?: string[];
  limit?: number;
  /**
   * Whether to load the locally known users on mount (and on infra readiness).
   * Default true. Local only: there is no server browse, so a consumer
   * that shows search results (UserSearchModal) passes `false` and drives
   * `searchUsers` itself.
   */
  autoLoad?: boolean;
}

export interface UseUsersReturn {
  users: User[];
  loading: boolean;
  error: Error | null;
  /** The query of the last lookup that was sent and answered; null while typing, searching or after a failure. */
  answeredQuery: string | null;
  /**
   * The tier each account of the last lookup was STATED to have, by that lookup's
   * answer. Null = the server could not read it: not known, never FREE.
   * A fact of this search answer alone: it is not written to the users row and not
   * to SubscriptionService's caches, which hold the tiers of RELATED accounts
   * (`user.tiers`). Emptied by a new search and by a reset.
   */
  lookupTiers: ReadonlyMap<string, LookupTier>;
  loadLocalUsers: (limit?: number) => Promise<void>;
  searchUsers: (query: string) => Promise<void>;
  resetUsers: () => void;
  refresh: () => Promise<void>;
  isUsernameAvailable: (username: string) => Promise<boolean>;
  createUser: (userData: CreateUserData, walletInfo: WalletInfo) => Promise<User>;
  findById: (userId: string) => Promise<User | null>;
}

function tryGetInfra() {
  try {
    return getLocalFirstInfra();
  } catch {
    return null;
  }
}

export function useUsers(options: UseUsersOptions = {}): UseUsersReturn {
  const { excludeUserIds = [], limit: defaultLimit = 50, autoLoad = true } = options;
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [answeredQuery, setAnsweredQuery] = useState<string | null>(null);
  const [lookupTiers, setLookupTiers] = useState<ReadonlyMap<string, LookupTier>>(new Map());

  // CONTENT-stable key: useMemo's dep is the JSON contents, not the array
  // reference. Without this, every parent render makes a new
  // excludeUserIds array → new excludeKey → new loadLocalUsers
  // callback → effects watching it re-fire → render loop.
  const excludeKey = useMemo(
    () => excludeUserIds.slice().sort().join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [excludeUserIds.join(",")],
  );
  // Re-entry guard — if a load is already running, drop the new call.
  // Prevents 40+ parallel `loadLocalUsers` invocations when callers
  // (UserSearchModal, ChatsScreen, etc.) re-fire during sign-in or
  // rapid re-renders.
  const loadInFlightRef = useRef(false);
  // Monotonic request generation. Each search/load captures the value at
  // start; a later request (or resetUsers, on a search clear) bumps it, so a
  // slow in-flight result (a lookup can take seconds on devnet) is dropped
  // instead of clobbering the list — e.g. a stealth-code match must NOT
  // reappear seconds after the user cleared the input.
  const requestSeqRef = useRef(0);

  /**
   * Reactive refresh — local DB only.
   *
   * Triggered by the `users_changed` emitter so every screen mounting
   * UsersContext reflects local edits (own avatar, bio, name) without
   * a server round-trip. The architecture rule is explicit: no network
   * in the render/reactive path, and there is no server browse at all: the only server call here is `searchUsers`, on a typed query.
   */
  const refreshFromLocal = useCallback(
    async (limit: number = defaultLimit) => {
      const infra = tryGetInfra();
      if (!infra) return;
      // A hook that shows search results (autoLoad false) has a list to
      // re-project only once a search has produced one: before that, a
      // `users_changed` must not fill it with whoever this device knows.
      if (!autoLoad && serverAllowedRef.current === null) return;
      try {
        const rows = await infra.db.getAll<User>(
          `SELECT u.* FROM users u
           LEFT JOIN user_settings us ON us.user_id = u.user_id
           WHERE u.is_active = 1 AND COALESCE(u.username, '') != 'system'
             AND (us.invite_only_enabled IS NULL OR us.invite_only_enabled = 0)
           ORDER BY u.created_at DESC
           LIMIT ?`,
          [limit],
        );
        const exclude = excludeKey ? new Set(excludeKey.split(",")) : null;
        // Server-authoritative gate: once a search has run, only show local rows
        // the SERVER deemed discoverable. Without this, a `users_changed`-driven
        // re-projection (e.g. fired by upsertRemoteUsersLocally itself) would
        // re-add a user the server just excluded for invite_only or a block —
        // the device can't filter other users' invite_only locally. Null = no
        // search yet → the warm cache shows what this device knows.
        const allowed = serverAllowedRef.current;
        // A STUB (no username: an account known by id only)
        // is listed only when a lookup just found it — it is exactly what the
        // lookup returns — and never as part of "whoever this device knows".
        const visible = rows.filter(
          u =>
            (!exclude || !exclude.has(u.user_id!)) &&
            (!allowed || allowed.has(u.user_id!)) &&
            (u.username != null || (allowed !== null && allowed.has(u.user_id!))),
        );
        setUsers(visible);
      } catch (err) {
        console.warn("[useUsers] refreshFromLocal failed:", err);
      }
    },
    [defaultLimit, excludeKey, autoLoad],
  );

  const refreshFromLocalRef = useRef(refreshFromLocal);
  refreshFromLocalRef.current = refreshFromLocal;
  // user_ids the last SEARCH returned (= the discoverable, non-invite_only,
  // not-blocking-the-caller set). Gates local re-projection so a user the server
  // excluded can't leak back in through a `users_changed`. Null until a search
  // has completed.
  const serverAllowedRef = useRef<Set<string> | null>(null);

  // The locally known users, painted from the local DB and nothing else. There is
  // no server browse: `user.search` refuses an empty query, and a list
  // of "everyone" is not something the device may ask for. The warm cache this
  // fills (UsersContext) holds users this device already has — contacts and
  // anyone a search put there.
  const loadLocalUsers = useCallback(
    async (limit: number = defaultLimit) => {
      if (loadInFlightRef.current) return;
      loadInFlightRef.current = true;
      // New generation — invalidates any in-flight search so its slow result
      // can't repaint over the list we're about to load.
      requestSeqRef.current += 1;
      setLoading(true);
      setError(null);
      try {
        const infra = tryGetInfra();
        if (!infra) {
          // Pre-bootstrap: no local DB available. Just return empty — the
          // chat list isn't visible yet anyway.
          setUsers([]);
          return;
        }
        const t0 = Date.now();
        const rows = await infra.db.getAll<User>(
          `SELECT u.* FROM users u
           LEFT JOIN user_settings us ON us.user_id = u.user_id
           WHERE u.is_active = 1 AND u.username != 'system'
             AND (us.invite_only_enabled IS NULL OR us.invite_only_enabled = 0)
           ORDER BY u.created_at DESC
           LIMIT ?`,
          [limit],
        );
        const exclude = excludeKey ? new Set(excludeKey.split(",")) : null;
        const allowed = serverAllowedRef.current;
        const visible = rows.filter(
          u => (!exclude || !exclude.has(u.user_id!)) && (!allowed || allowed.has(u.user_id!)),
        );
        setUsers(visible);
        logger.info("users.local_load", { count: rows.length, ms: Date.now() - t0 });
      } catch (err) {
        logger.warn("users.local_load_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
        setError(err as Error);
        setUsers([]);
      } finally {
        // setLoading(false) in finally covers ALL paths incl. the pre-bootstrap
        // `!infra` early-return — otherwise a spinner sticks forever.
        setLoading(false);
        loadInFlightRef.current = false;
      }
    },
    [defaultLimit, excludeKey],
  );

  const loadLocalUsersRef = useRef(loadLocalUsers);
  loadLocalUsersRef.current = loadLocalUsers;

  // ONE lookup per call, immediately. The modal calls it on SUBMIT
  // only — typing sends nothing — so there is no debounce here: a timer would
  // only delay the one lookup the user asked for, and every lookup spends one of
  // the day's lookup tokens.
  const searchUsers = useCallback(
    async (query: string) => {
      // Claim this generation NOW (at call time, before the ~4.5s RPC). If the
      // user clears the input (resetUsers) or fires a newer search meanwhile,
      // requestSeqRef moves on and this result is dropped instead of repainting a
      // stale match.
      const mySeq = (requestSeqRef.current += 1);
      setAnsweredQuery(null);
      setLookupTiers(new Map());
      try {
        // An empty or blank query asks the server nothing: the box
        // shows nothing until something is typed. The list is cleared, not
        // repainted with whoever this device knows.
        const trimmed = searchableUserQuery(query);
        if (trimmed === null) {
          if (requestSeqRef.current === mySeq) setUsers([]);
          return;
        }
        setLoading(true);
        setError(null);
        const infra = tryGetInfra();
        if (!infra) {
          setUsers([]);
          return;
        }

        // A stranger is found by an exact username or a pair code and by nothing else, through a PRIVATE lookup: the
        // name is blinded, the call carries no session, and the answer is a
        // sealed intro record only the name's knower opens. The local DB holds
        // only people this device already knows. What was found becomes a STUB
        // local row (privateLookup) so the request that follows has someone to
        // address, with the typed name as its verified handle when a name
        // matched; the card — name, avatar — comes when the request is
        // accepted.
        //
        // Nothing here swallows a failure: no lookup token left, a proof that
        // fails, a record that is not signed, or a call that did not complete is
        // an error the modal shows by name, never an empty list that reads as
        // "no one has that username".
        const outcome = await privateLookup(trimmed, {
          ...directoryWiring(),
          namespace: ENV.NAMESPACE_ID,
          invoke: anonymousDirectoryInvoke,
          db: infra.db,
          selfUserId: infra.selfUserId,
        });
        const merged: User[] = [];
        if (outcome.found) {
          const row = await infra.userRepo.findByIdFresh(outcome.userId);
          if (!row) throw new Error("a looked-up account has no local row after its stub");
          merged.push({ ...(row as unknown as User), found_by: outcome.matched });
        }
        // Gate re-projection on this query's resolved set too, so a
        // users_changed mid-query can't re-add a now-invite_only local match.
        serverAllowedRef.current = new Set(
          merged.map(u => u.user_id).filter((id): id is string => !!id),
        );
        const exclude = excludeKey ? new Set(excludeKey.split(",")) : null;
        // Stale guard: a newer request (or a clear) superseded this one.
        if (requestSeqRef.current !== mySeq) return;
        setUsers(exclude ? merged.filter(u => !exclude.has(u.user_id!)) : merged);
        setLookupTiers(outcome.found ? new Map([[outcome.userId, outcome.tier]]) : new Map());
        // The found account's intro door (its signed record) goes
        // where the request screen takes it (`foundDoors.ts`): held in
        // memory until the request is queued, never in a route parameter. It
        // was kept in this hook's state, which no screen could reach, and every
        // request said "Search again".
        if (outcome.found) {
          rememberFoundIntroDoor(
            outcome.userId,
            {
              door_id: outcome.introDoor.doorId,
              token: outcome.introDoor.token,
              expires_min: outcome.introDoor.expiresMin,
            },
            // The tier the same intro door stated: the request judges the contact rule on it, whichever screen sends it.
            outcome.tier,
          );
        }
        setAnsweredQuery(trimmed);
      } catch (err) {
        // Said by name in the log as on screen (a refused search left no
        // line, and which refusal it was could only be read off the phone). The name and
        // code only: never the typed text.
        logger.info("users.search_failed", {
          name: err instanceof Error ? err.name : typeof err,
          code: (err as { code?: unknown } | null)?.code ?? null,
        });
        // A superseded search's failure is not the newest query's.
        if (requestSeqRef.current === mySeq) {
          setError(err as Error);
          setAnsweredQuery(null);
          setUsers([]);
        }
      } finally {
        // Always release the shared loading flag (don't gate on the
        // generation — a superseded search must not leave `loading` stuck
        // true, which kept the spinner up after the user cleared with X).
        setLoading(false);
      }
    },
    [excludeKey],
  );

  const refresh = useCallback(async () => {
    await loadLocalUsers(defaultLimit);
  }, [loadLocalUsers, defaultLimit]);

  const infraTick = useInfraTick();

  useEffect(() => {
    if (!autoLoad) return;
    void loadLocalUsersRef.current?.();
  }, [infraTick, autoLoad]);

  useEffect(() => {
    const infra = tryGetInfra();
    if (!infra) return;
    // Local-only refresh on `users_changed`. Going through loadLocalUsers
    // here would (a) round-trip to the gateway on every local edit and
    // (b) feed the server's pre-bootstrap empty strings back through
    // `upsertRemoteUsersLocally`, stomping the values the user just typed.
    const off = infra.emitter.on("users_changed", () => void refreshFromLocalRef.current?.());
    return () => off();
  }, [infraTick]);

  // -------------------------------------------------------------------------
  // Auth-flow methods (call the gateway DIRECTLY via authRpc — no infra needed)
  // -------------------------------------------------------------------------

  const isUsernameAvailable = useCallback(
    (username: string): Promise<boolean> => isUsernameAvailableOnServer(username),
    [],
  );

  const createUser = useCallback(
    async (userData: CreateUserData, walletInfo: WalletInfo): Promise<User> => {
      try {
        setError(null);
        const request = userCreateRequest(userData, walletInfo, generateUUID);

        const answer = await authRpcInvoke<UserCreateRequest, UserCreateAnswer>(
          "user.create",
          request,
        );
        // A resumed signup ends in the account this wallet already is.
        return userFromCreateAnswer(request, answer);
      } catch (err) {
        setError(err as Error);
        throw err;
      }
    },
    [],
  );

  // A user this device does not know is null. It used to ask the server
  // (`user.search` with the id as the query, an enumeration by id): the server
  // now finds a stranger by an exact username or a pair code only,
  // so that call could never answer, and each one would have spent a lookup of
  // the caller's budget for nothing. A person is added to the local DB by a
  // search that found them, or by the profile they share.
  const findById = useCallback(async (userId: string): Promise<User | null> => {
    const infra = tryGetInfra();
    if (!infra) return null;
    const local = await infra.userRepo.findById(userId);
    // A row that holds no profile yet asks for it (ProfileSync: only for an
    // account this device is related to — the server answers an unrelated id
    // the way it answers a nonexistent one). The caller redraws on the
    // `users_changed` that lands it; nothing here waits on the network.
    if (!local || local.profile_version === null) {
      infra.profileSync.request([userId], "profile-screen");
    }
    return local ? (local as unknown as User) : null;
  }, []);

  // Clear the displayed list immediately (e.g. when the search input is
  // cleared) so a prior search result — notably a single stealth-code match —
  // doesn't linger. With nothing typed there is nothing to show.
  const resetUsers = useCallback(() => {
    // Bump the generation so an in-flight search/load result is dropped
    // rather than repainting the list we are clearing.
    requestSeqRef.current += 1;
    // And let no `users_changed` put the cleared list back: nothing is allowed
    // until the next search says otherwise.
    serverAllowedRef.current = new Set();
    // A cleared box has no failed search to report.
    setError(null);
    setAnsweredQuery(null);
    setLookupTiers(new Map());
    setUsers([]);
  }, []);

  return useMemo(
    () => ({
      users,
      loading,
      error,
      answeredQuery,
      lookupTiers,
      loadLocalUsers,
      searchUsers,
      resetUsers,
      refresh,
      isUsernameAvailable,
      createUser,
      findById,
    }),
    [
      users,
      loading,
      error,
      answeredQuery,
      lookupTiers,
      loadLocalUsers,
      searchUsers,
      resetUsers,
      refresh,
      isUsernameAvailable,
      createUser,
      findById,
    ],
  );
}
