/**
 * The phone store's gate: between the app's shell (`AppShell`: the theme, the alert host) and the
 * account's providers (`AccountProviders`), which read the store as they mount.
 *
 * The account's tree mounts while the store's first open is still under way, as it would with no
 * gate: no launch waits for the open before its first render. What reads the store at launch and
 * either throws into React or holds a once-per-process flag starts only once the store opened
 * (`onPhoneStoreOpen`, `afterPhoneStoreOpen`: the session's restore, the launch's sweeps, the
 * wipe ledgers' retries, the wallet's storage). The verdict is the process's own
 * (`phoneStoreVerdict.ts`, fed by the open the bundle starts):
 *
 *   - `opening`, `open`: the tree, at the same element position for both, so the open re-renders
 *     the gate alone and remounts nothing. Once open, it stays for the life of the process;
 *   - `refused`: the tree is taken down, and `PhoneStoreRefusedScreen` drawn for its code, with
 *     the reset the person may ask for there (`phoneStoreReset.ts`);
 *   - `waits` for the phone's unlock: the tree is taken down, and the themed background drawn,
 *     nothing to offer and nothing to say, while the verdict opens again. After a refusal was
 *     shown, a reset that left the store waiting keeps that screen, its button there again;
 *   - `waits` for anything else (the carry-over, the file, the disk, a stall): the background
 *     while the verdict opens again, and `PhoneStoreFailedScreen` once that has not passed within
 *     `STORE_FAILED_SHOWN_AFTER_MS`, nothing to press.
 *
 * Around the tree, a boundary (`PhoneStoreBoundary`): the store's own failure thrown in render
 * while the verdict is not `open` draws nothing of the tree, and the gate draws by its verdict.
 * Any other error, and any store error once the store is open, is thrown on unchanged.
 *
 * When it draws a screen, the gate takes the splash down (`hideSplashScreen`): nothing else of
 * the launch that would is mounted then.
 *
 * Written with `createElement` so the suite renders it as it is
 * (`tests/specs/phone-store-gate-render.test.ts`; the suite has no JSX transform).
 */
import {
  Component,
  createElement,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { View } from "react-native";

import { logger } from "@/infrastructure/logger";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { errorCode, NEVER_PASSES } from "@/infrastructure/phoneStore/phoneStoreEngine";
import { PhoneStoreError } from "@/infrastructure/phoneStore/phoneStoreKey";
import {
  getPhoneStoreVerdict,
  recheckPhoneStore,
  startPhoneStoreVerdict,
  subscribePhoneStoreVerdict,
  type PhoneStoreVerdict,
} from "@/infrastructure/phoneStore/phoneStoreVerdict";
import { isKeychainLockError } from "@/shared/keychain/keychainLock";
import { hideSplashScreen } from "@/shared/splashHold";
import { useTheme } from "@/ui/theme";

import { accountSweepsOnce } from "./accountSweeps";
import { holdGateLanding } from "./navigateAfterTeardown";
import { PhoneStoreFailedScreen, PhoneStoreRefusedScreen } from "./PhoneStoreRefusedScreen";
import { resetPhoneStore } from "./phoneStoreReset";

/**
 * How long a store that waits for a reason other than the phone's lock is opened again before its
 * screen is drawn: the reset's bound (15 s). The retries' backoff opens it about five times in
 * that time; a stall or a busy disk that passes is never shown.
 */
export const STORE_FAILED_SHOWN_AFTER_MS = 15_000;

/**
 * The screen's reset: the store made new, the account sweeps in the same run, the landing on the
 * typed 12 words, the verdict again (`phoneStoreReset.ts`).
 */
const resetUnopenableStore = () =>
  resetPhoneStore({
    reset: () => phoneStorage.resetUnopenable(),
    accountSweeps: accountSweepsOnce,
    recordLanding: holdGateLanding,
    recheck: recheckPhoneStore,
  });

/** Whether `error` is the phone store's own failure to open, as the verdict knows it. */
export function isStoreOpenFailure(error: unknown, verdict: PhoneStoreVerdict): boolean {
  if (error instanceof PhoneStoreError || isKeychainLockError(error)) return true;
  const code = errorCode(error);
  if (NEVER_PASSES.has(code)) return true;
  return "code" in verdict && verdict.code === code;
}

interface BoundaryProps {
  children?: ReactNode;
  /** What is drawn in the tree's place while it is down (the background). */
  fallback: ReactElement;
  /** Whether the store is open: a store error then is the tree's own, thrown on. */
  open: boolean;
}

/**
 * The tree's boundary: the store's failure to open, thrown in render before the store opened,
 * takes the tree down in place of the root; the gate then draws by its verdict, and a store that
 * opens after all mounts the tree afresh. Everything else is thrown on unchanged.
 */
export class PhoneStoreBoundary extends Component<BoundaryProps, { caught: unknown | null }> {
  state: { caught: unknown | null } = { caught: null };

  static getDerivedStateFromError(error: unknown): { caught: unknown } {
    return { caught: error };
  }

  componentDidCatch(error: unknown): void {
    logger.warn("phoneStoreGate.tree_caught", { error: errorCode(error) });
  }

  componentDidUpdate(prev: BoundaryProps): void {
    // The store opened after the tree went down: mounted afresh.
    if (this.state.caught !== null && this.props.open && !prev.open) {
      this.setState({ caught: null });
    }
  }

  render(): ReactNode {
    const { caught } = this.state;
    if (caught === null) return this.props.children;
    // MUTATION: every error caught — a bug of the tree's own is drawn as the store's background.
    if (!this.props.open && isStoreOpenFailure(caught, getPhoneStoreVerdict())) {
      return this.props.fallback;
    }
    throw caught;
  }
}

/** The code of a store that waits for a reason other than the lock, once its wait has run out. */
function useStoreFailed(verdict: PhoneStoreVerdict): string | null {
  const failing = verdict.kind === "waits" && !verdict.forUnlock ? verdict.code : null;
  const [ranOut, setRanOut] = useState(false);
  const failingNow = failing !== null;
  useEffect(() => {
    if (!failingNow) {
      setRanOut(false);
      return;
    }
    // MUTATION: drawn at once — a stall that passes in a second shows a failure screen.
    const timer = setTimeout(() => setRanOut(true), STORE_FAILED_SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [failingNow]);
  return ranOut ? failing : null;
}

export function PhoneStoreGate({ children }: { children?: ReactNode }) {
  const verdict = useSyncExternalStore(
    subscribePhoneStoreVerdict,
    getPhoneStoreVerdict,
    getPhoneStoreVerdict,
  );
  // Started by the bundle's entry (`warm.ts`); here only so the gate never waits on a verdict
  // nobody started. Once per process: no second open.
  useEffect(() => startPhoneStoreVerdict(), []);
  // What the first render found: `opening` means the tree mounted beside the open.
  const [firstKind] = useState(() => verdict.kind);
  useEffect(() => {
    logger.info("phoneStoreGate.first_render", { verdict: firstKind });
  }, [firstKind]);
  // The refusal last shown: a reset whose store now waits keeps its screen, not the background.
  const [shownRefusal, setShownRefusal] = useState<string | null>(null);
  if (verdict.kind === "refused" && verdict.code !== shownRefusal) setShownRefusal(verdict.code);
  const failed = useStoreFailed(verdict);
  const { theme } = useTheme();

  const treeUp = verdict.kind === "opening" || verdict.kind === "open";
  const refusal = verdict.kind === "refused" ? verdict.code : null;
  const drawn: "tree" | "refused" | "failed" | "background" = treeUp
    ? "tree"
    : refusal !== null
      ? "refused"
      : failed !== null
        ? "failed"
        : shownRefusal !== null
          ? "refused"
          : "background";

  // The tree taken down, said once each time.
  const treeWasUp = useRef(false);
  useEffect(() => {
    if (drawn === "tree") {
      treeWasUp.current = true;
      return;
    }
    if (treeWasUp.current) {
      treeWasUp.current = false;
      logger.info("phoneStoreGate.tree_down", {
        verdict: verdict.kind,
        code: "code" in verdict ? verdict.code : null,
      });
    }
    // A screen to read: nothing else of the launch is mounted to take the splash down.
    if (drawn === "refused" || drawn === "failed") void hideSplashScreen("phone_store_screen");
  }, [drawn, verdict]);

  const background = createElement(View, {
    style: { flex: 1, backgroundColor: theme.colors.background },
  });
  // MUTATION: the tree only on `open` — every launch waits for the open before its first render.
  if (drawn === "tree") {
    return createElement(
      PhoneStoreBoundary,
      { fallback: background, open: verdict.kind === "open" },
      children,
    );
  }
  if (drawn === "refused") {
    const code = refusal ?? shownRefusal!;
    return createElement(PhoneStoreRefusedScreen, { code, reset: resetUnopenableStore });
  }
  if (drawn === "failed") return createElement(PhoneStoreFailedScreen, { code: failed! });
  return background;
}
