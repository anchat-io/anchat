/**
 * When the friend search asks the server.
 *
 * Every private lookup spends one of the day's lookup tokens,
 * so the lookup runs on SUBMIT only: the keyboard's search key or the Search
 * button. Typing asks nothing — it drops the stale result and the in-flight
 * lookup (the seq bump makes that answer unwanted) and waits. A lookup per
 * keystroke once spent a new account's whole hour on one name.
 *
 * One lookup per submit: a second submit while one is in flight asks nothing
 * more, and an empty or blank query asks nothing at all.
 */
import { searchableUserQuery } from "@/shared/userSearchQuery";

export interface SearchSubmitDeps {
  /** The one lookup. Resolves when it has answered (or failed — the hook shows that). */
  search: (query: string) => Promise<void>;
  /** Drop whatever result the list holds. */
  reset: () => void;
  /** The spinner. */
  setSearching: (searching: boolean) => void;
}

export interface SearchSubmit {
  /** The text changed: nothing is asked; the stale result and the in-flight lookup are dropped. */
  onType: () => void;
  /** Submit: at most one lookup. Returns whether one was sent. */
  onSubmit: (query: string) => boolean;
  /** The sheet closed: the same drop, for good. */
  onClose: () => void;
}

export function createSearchSubmit(deps: SearchSubmitDeps): SearchSubmit {
  let seq = 0;
  let inFlight = false;
  const drop = () => {
    seq++;
    inFlight = false;
    deps.setSearching(false);
    deps.reset();
  };
  return {
    onType: drop,
    onClose: drop,
    onSubmit(query) {
      if (inFlight || searchableUserQuery(query) === null) return false;
      const mine = ++seq;
      inFlight = true;
      deps.setSearching(true);
      void deps.search(query).finally(() => {
        // Only the latest lookup clears the spinner; a dropped one finds the seq moved.
        if (seq !== mine) return;
        inFlight = false;
        deps.setSearching(false);
      });
      return true;
    },
  };
}
