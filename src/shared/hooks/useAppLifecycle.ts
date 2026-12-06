// App lifecycle hooks (biometric, deep links, notifications)
import { useEffect, useRef } from "react";
import { AppState, Keyboard, Platform } from "react-native";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import * as Linking from "expo-linking";
import * as Notifications from "expo-notifications";
import { authStore } from "@/state/stores/authStore";
import { addNtfyMessageTapListener, consumePendingNtfyMessageTap } from "anchat-ntfy";
import { KeyboardController } from "react-native-keyboard-controller";
import { resolvePushTapRoute, type PushTapData } from "@/shared/pushTapRoute";
import {
  mergedWake,
  resolveWakePosition,
  stackWakeReader,
  wakePositionOf,
} from "@/infrastructure/notify/wakePosition";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { noteSpaceTap } from "@/shared/spaceTapRequest";
import { tapAccountOf, tapVerdict } from "@/shared/pushTapAccount";
import { logger } from "@/infrastructure/logger";
import {
  DEPOSIT_TAP_BUDGET_MS,
  depositTapHintRoute,
  placeOfDepositTap,
} from "@/infrastructure/delivery/depositTap";
import {
  CHATS_LIST_ROUTE,
  guardConversationTap,
  stackForTap,
  tapConversationState,
  tapSessionOf,
  tapOpensConversation,
} from "@/infrastructure/notify/pushTapConversation";

/**
 * Open a push-tap destination WITHOUT adding another copy of it to the stack.
 *
 * Every tap used to run `replace("/(tabs)")` and then `push(url)`. The replace
 * swaps the TOP route, not the whole stack — so answering a push from inside a
 * conversation went [(tabs), chat] → [(tabs), (tabs)] → push → [(tabs),
 * (tabs), chat]. Every further tap added one more (tabs) entry and one more
 * chat screen: the back gesture walked through a pile of identical tab
 * screens, and for the duration of the transition TWO chat screens were live
 * for one conversation, each with its own subscription, decrypt pass and
 * read-cursor writes.
 *
 * `dismissTo` pops back to an existing instance of the destination when there
 * is one — replacing its params, so a new `messageId` still fires the jump —
 * and otherwise swaps the top route for it. Either way the tabs underneath
 * survive and nothing accumulates. This is the rule the group-link route
 * already follows: navigating to a destination that is already open means
 * going back to it, never adding another copy.
 *
 * The one state `dismissTo` cannot serve is standing on the tabs themselves.
 * There is no route above them to swap, so it would consume the tabs entry and
 * leave the stack with no home to go back to. `canDismiss()` asks exactly that
 * question — it is false only when nothing is stacked above the tabs — and
 * that case pushes, which is what it did before and what keeps the back
 * gesture landing on the chats list.
 */
type PushRouter = ReturnType<typeof useGuardedRouter>;

function navigateToPushRoute(router: PushRouter, url: string): void {
  if (router.canDismiss()) {
    router.dismissTo(url as never);
    return;
  }
  router.push(url as never);
}

/**
 * The account's stack, waited for within `budgetMs`: a cold start is still building it. Null
 * when it was not built in time.
 */
async function infraWithin(budgetMs: number) {
  const { tryGetLocalFirstInfra, subscribeInfraChange } = await import(
    "@/infrastructure/infraSingleton"
  );
  return (
    tryGetLocalFirstInfra() ??
    (await new Promise<ReturnType<typeof tryGetLocalFirstInfra>>(resolve => {
      const timer = setTimeout(() => {
        off();
        resolve(null);
      }, budgetMs);
      const off = subscribeInfraChange(() => {
        const built = tryGetLocalFirstInfra();
        if (!built) return;
        clearTimeout(timer);
        off();
        resolve(built);
      });
    }))
  );
}

/**
 * The signed-in account's stack, waited for until it is built or the session settles signed out:
 * a tap handled while the session is still being restored waits for it.
 */
async function stackOfSignedIn() {
  const { tryGetLocalFirstInfra, subscribeInfraChange } = await import(
    "@/infrastructure/infraSingleton"
  );
  return stackForTap({
    current: tryGetLocalFirstInfra,
    onChange: subscribeInfraChange,
    session: () => tapSessionOf(authStore.getState().status, authStore.getIsLoggingOut()),
    onAuthChange: listener => {
      const offState = authStore.subscribe(() => listener());
      const offLogout = authStore.subscribeLoggingOut(() => listener());
      return () => {
        offState();
        offLogout();
      };
    },
  });
}

/** The account a wake's tag maps to on this phone: the background wake's own mapping. */
async function accountForWakeTag(tag: string): Promise<string | null> {
  const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
  return pushTopicKeeper().accountForTag(tag);
}

/**
 * Whose a tap is, against the account signed in when it is tapped (`pushTapAccount.ts`):
 * no wake names an account, so it is resolved from the wake's tag on this phone (an Android tap
 * carries the account its tag mapped to at the post). Waits for the session to settle first. Answers the signed-in account's id when the tap is its; otherwise null, the tap
 * refused by name and nothing opened — the rule the deposit tap had for another account's push:
 * on a phone with several accounts, B's notification tapped while A is signed in would open A's
 * copy of the chat.
 */
async function tapAccountSignedIn(data: PushTapData, path: string): Promise<string | null> {
  const self = (await stackOfSignedIn()) ? authStore.getState().userId : null;
  if (!self) {
    logger.info("push_tap.refused", { reason: "signed_out", path });
    return null;
  }
  // MUTATION: the verdict not read — another account's notification opens this account's chat.
  const verdict = tapVerdict(await tapAccountOf(data, { accountForTag: accountForWakeTag }), self);
  if (verdict !== "open") {
    logger.info("push_tap.refused", { reason: verdict, path });
    return null;
  }
  return self;
}

/** The types whose tap goes to their item (the others' place is fixed: requests, devices). */
const TAP_AT_ITEM = new Set(["message.new", "message.pinned", "space_started"]);

/**
 * No wake names its item, only its position `p` on the account's own feed. The
 * iPhone's extension reads it and the notification carries the ids; one it could not read (the
 * network, a refused peek) carries the position alone, and its tap reads the item now, on the
 * signed-in account's stack (`wakePosition.ts`). A tap whose item cannot be read keeps what it
 * has, said by name: the route then falls to the app.
 * MUTATION: not read — a tap on such a notification opens nothing.
 */
async function withTapItem<D extends PushTapData>(data: D): Promise<D> {
  if (data.conversationId || !TAP_AT_ITEM.has(data.type ?? "")) return data;
  const position = wakePositionOf(data as Record<string, unknown>);
  if (!position) return data;
  const self = await tapAccountSignedIn(data, "position");
  const infra = self ? await stackOfSignedIn() : null;
  if (!self || !infra) return data;
  try {
    const item = await resolveWakePosition(
      self,
      position,
      stackWakeReader({
        rpc: infra.rpc,
        db: infra.db,
        deviceId: () => readDeviceInstallId(infra.devicePrekeySecretRepo),
      }),
    );
    logger.info("push_tap.position", { kind: item.kind });
    return mergedWake(data as Record<string, unknown>, item) as D;
  } catch (err) {
    logger.warn("push_tap.position_unread", {
      error: err instanceof Error ? err.message : String(err),
    });
    return data;
  }
}

/**
 * Open the route a tap resolved to. One that names a conversation opens only while this device
 * holds it (an erased group's notification opened the erased chat, empty).
 * Otherwise (`ifNotHeld`) the tap lands on the chats list, said by name
 * (`pushTapConversation.ts`), or — a deposit's hint — the caller is told, and finds the place by
 * a pull. Every tap path ends here. Answers whether the tap is settled.
 */
async function openTapRoute(
  router: PushRouter,
  url: string,
  data: Pick<PushTapData, "conversationId" | "roomConversationId">,
  ifNotHeld: "chats_list" | "tell_caller" = "chats_list",
): Promise<boolean> {
  // Every route waits for the session to settle: one opened while it is still
  // being restored is overridden by the auth gate, and a conversation cannot be checked yet.
  const infra = await stackOfSignedIn();
  if (!infra) {
    // The session settled signed out: refused by name, never dropped without a word.
    logger.info("push_tap.refused", { reason: "signed_out" });
    return true;
  }
  if (!tapOpensConversation(url)) {
    navigateToPushRoute(router, url);
    return true;
  }
  const target = await guardConversationTap(url, data, {
    stateOf: id => tapConversationState(infra.db, id),
  });
  if (target === CHATS_LIST_ROUTE && ifNotHeld === "tell_caller") return false;
  navigateToPushRoute(router, target);
  return true;
}

/**
 * A tap on a `deposit` push (iOS): a push the extension composed for one chat carries its
 * `conversationId` (a hint from the device's own directory), and the tap opens it; otherwise the
 * push names no conversation, and the app pulls its mailbox and goes where what arrived is
 * (`depositTap.ts`).
 * Waits for the account's stack, which a cold start is still building; a tap
 * for an account that is not the one signed in goes nowhere (`tapAccountSignedIn`).
 */
async function openDepositTap(router: PushRouter, data: PushTapData): Promise<void> {
  const self = await tapAccountSignedIn(data, "deposit");
  if (!self) return;
  // The extension composed this notification for one chat, or for requests and invitations only
  // (the hints come from the device's own directory and decision, never from a peer): open it.
  // The app pulls on every foreground anyway.
  const hinted = depositTapHintRoute(data.conversationId, data.roomConversationId, data.told);
  if (hinted) {
    logger.info("push_tap.deposit_hinted");
    // A hinted chat this device does not hold yet (its first message still in the mailbox) is
    // found by the pull below, as an unhinted tap's is; an erased one lands where
    // the pull finds the newest arrival, or on the chats list.
    if (await openTapRoute(router, hinted, data, "tell_caller")) return;
    logger.info("push_tap.deposit_hint_not_held");
  }
  const infra = await infraWithin(DEPOSIT_TAP_BUDGET_MS);
  if (!infra) {
    logger.warn("push_tap.deposit_no_stack");
    return;
  }
  const place = await placeOfDepositTap({
    db: infra.db,
    selfUserId: self,
    awayMark: () => infra.mailboxNotifications.awayMark(),
    whenServing: budgetMs => infra.mailboxNotifications.whenServing(budgetMs),
    pull: () => infra.mailboxNotifications.pull(),
  });
  logger.info("push_tap.deposit", { place: place.kind });
  // Nothing arrived since the person left the app: the chats list, not a guess.
  if (place.kind === "none") {
    navigateToPushRoute(router, "/");
    return;
  }
  if (place.kind === "requests") {
    const url = resolvePushTapRoute({ type: "message_request" });
    if (url) navigateToPushRoute(router, url);
    return;
  }
  const url = resolvePushTapRoute({
    conversationId: place.conversationId,
    roomConversationId: place.roomConversationId ?? undefined,
    messageId: place.messageId ?? undefined,
  });
  if (url) {
    await openTapRoute(router, url, {
      conversationId: place.conversationId,
      roomConversationId: place.roomConversationId ?? undefined,
    });
  }
}

// Module-level (survives component remounts across logout→login): the cold-start
// "launched from a notification" check must run only ONCE per app process, not on
// every login/logout. See the usage in usePushNotifications for why.
let coldStartNotificationConsumed = false;

export function useDeepLinks(userId?: string) {
  const router = useGuardedRouter();

  useEffect(() => {
    let cancelled = false;

    const handle = async (url: string) => {
      try {
        const { handleDeepLink } = await import("@/services/DeepLinkService");
        if (cancelled) return;
        await handleDeepLink(url, userId || "", {
          push: (path: string) => router.push(path as any),
          replace: (path: string) => router.replace(path as any),
        });
      } catch (error) {
        console.error("[DeepLink] Error handling URL:", error);
      }
    };

    // Handle the initial URL the app was opened with (cold start)
    Linking.getInitialURL().then(url => {
      if (url) handle(url);
    });

    // Handle subsequent URLs while app is running
    const subscription = Linking.addEventListener("url", ({ url }) => {
      handle(url);
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [router, userId]);
}

export function usePushNotifications() {
  const router = useGuardedRouter();
  const hasHandledInitialNotification = useRef(false);
  const isNavigating = useRef(false);
  const handledNotificationIds = useRef(new Set<string>());

  useEffect(() => {
    // Handle notification tapped while app is in background or closed
    const checkAndHandleInitial = async () => {
      if (hasHandledInitialNotification.current) return;

      // Run the cold-start notification check AT MOST ONCE per app process launch
      // (the module flag survives logout→login remounts). Without this, the effect
      // re-runs on every auth/biometric change — logout, login, account switch —
      // and re-processes the last (often stale) notification, auto-navigating to
      // an old conversation on login instead of the chats screen. A
      // genuine cold-start-from-push still works: it is exactly this first-launch
      // run.
      if (coldStartNotificationConsumed) return;
      coldStartNotificationConsumed = true;

      // Only a live session can open a conversation. Signed out or logging out: refused by
      // name. Still being restored (`loading`): the tap is read now and routed once the session
      // settles (`openTapRoute` waits) — bailing here lost it for good, the flag above being
      // spent.
      if (tapSessionOf(authStore.getState().status, authStore.getIsLoggingOut()) === "signed_out") {
        logger.info("push_tap.refused", { reason: "signed_out", path: "cold_start" });
        return;
      }

      try {
        const response = await Notifications.getLastNotificationResponseAsync();
        if (!response) return;

        const notificationId = response.notification.request.identifier;
        if (handledNotificationIds.current.has(notificationId)) return;

        let data = response.notification.request.content.data as {
          type?: string;
          /** The device's tag: whose the notification is (`tapAccountSignedIn`). */
          t?: string;
          conversationId?: string;
          messageId?: string;
          roomConversationId?: string; // For room messages - auto-select the room
          // Incoming call notification fields
          callId?: string;
          callerUserId?: string;
          conversationType?: string;
          hasVideo?: boolean;
        };

        // Need either a type for requests, conversationId for chats, or callId for calls
        if (!data?.conversationId && !data?.type && !data?.callId) return;

        console.log("[App] Cold Start: Notification detected:", data);

        // No wait for the app lock here. This used to wait on the
        // device-global `@biometric_enabled` flag, which nothing live writes and
        // so always read "off"; and a wait could never have completed anyway —
        // `coldStartNotificationConsumed` is already set, so the re-run after an
        // unlock returns at the top. The lock gate is an opaque cover over the
        // whole app: the route opens beneath it and is what the user lands on.

        // Mark as handled
        hasHandledInitialNotification.current = true;
        handledNotificationIds.current.add(notificationId);

        if (!isNavigating.current) {
          isNavigating.current = true;

          // A deposit names no conversation: the app finds where it goes.
          if (data.type === "deposit") {
            // The flag is given back whatever the tap does: a rejection that left it
            // set would make every later tap be ignored.
            try {
              await openDepositTap(router, data as PushTapData);
            } finally {
              isNavigating.current = false;
            }
            return;
          }

          // Determine URL via the shared push-tap router (identical contract to
          // the foreground handler below + the Android ntfy consumers), the item
          // read first when the notification carries only its position.
          data = await withTapItem(data);
          const url = resolvePushTapRoute(data);
          if (!url) {
            // Unknown notification type - skip
            console.log("[App] Cold Start: Unknown notification type, skipping");
            isNavigating.current = false;
            return;
          }

          console.log("[App] Cold Start: Navigating to:", url);

          try {
            const self = await tapAccountSignedIn(data, "cold_start");
            if (!self) return;
            // A Space tap asks the sync for the account feed first;
            // the infra is usually not built yet, so this is recorded, not called.
            noteSpaceTap(data, self);
            await openTapRoute(router, url, data);
          } finally {
            isNavigating.current = false;
          }
        }
      } catch (error) {
        console.error("[App] Cold Start Error:", error);
        isNavigating.current = false;
      }
    };

    checkAndHandleInitial();

    // Handle notification tapped while app is open
    const subscription = Notifications.addNotificationResponseReceivedListener(async response => {
      const notificationId = response.notification.request.identifier;
      // The type alone (never an id): a device test reads whether a tap reached
      // this handler and what it carried.
      logger.info("push_tap.received", {
        type:
          (response.notification.request.content.data as { type?: unknown } | null)?.type ?? null,
        navigating: isNavigating.current,
      });

      if (handledNotificationIds.current.has(notificationId)) {
        return;
      }
      handledNotificationIds.current.add(notificationId);

      let data = response.notification.request.content.data as {
        type?: string;
        /** The device's tag: whose the notification is (`tapAccountSignedIn`). */
        t?: string;
        conversationId?: string;
        messageId?: string;
        roomConversationId?: string; // For room messages - auto-select the room
        // Incoming call notification fields
        callId?: string;
        callerUserId?: string;
        conversationType?: string;
        hasVideo?: boolean;
      };

      // Everything that is a ROUTE goes through the same two helpers as the
      // cold-start path above and the Android/ntfy path below: one resolver for
      // where a tap leads, one navigator for how to get there.
      //
      // These four branches used to inline their own destination — which is how
      // the Android path once opened /chat for an invitation while iOS opened
      // the requests inbox. resolvePushTapRoute already encodes the ordering
      // that mattered (subscription → Settings, call.missed → the call log
      // BEFORE the conversationId fall-through, requests → the inbox, otherwise
      // the chat carrying messageId + roomConversationId).
      if (isNavigating.current) return;
      // A deposit names no conversation: the app finds where it goes.
      if (data?.type === "deposit") {
        isNavigating.current = true;
        try {
          await openDepositTap(router, data as PushTapData);
        } finally {
          isNavigating.current = false;
        }
        return;
      }
      // The item read first when the notification carries only its position.
      data = await withTapItem(data);
      const url = resolvePushTapRoute(data);
      if (!url) return;

      console.log("[App] Foreground: Notification tapped:", data, "→", url);
      isNavigating.current = true;
      try {
        const self = await tapAccountSignedIn(data, "response");
        if (!self) return;
        noteSpaceTap(data, self);
        await openTapRoute(router, url, data);
      } finally {
        isNavigating.current = false;
      }
    });

    return () => {
      subscription.remove();
    };
  }, [router]);

  // Android ntfy message-notification deep-link. iOS message taps route through
  // the expo-notifications listener above; Android posts message notifications
  // natively (the ntfy foreground service), so expo never sees the tap — it
  // arrives via the anchat-ntfy module instead: a live `onMessageTap` event
  // (app was warm) or a pending route stashed at boot (cold start). Both
  // navigate to the chat with the same tabs-then-chat push as the expo path, so
  // the back gesture lands on the chats list. No-op on iOS / pre-rebuild (the
  // native module is absent → listener is a no-op disposer, consume returns null).
  useEffect(() => {
    // Route an Android ntfy tap on the SAME contract as the iOS/APNs handlers:
    // resolvePushTapRoute sends group_invitation / message_request to the
    // requests inbox and everything else to the chat (a room message opens the
    // parent group with the room selected, since the push carries the parent
    // group as conversationId + the room as roomConversationId — see
    // serverless/message-push-handler). Tabs-first so the back gesture lands on
    // the chats list.
    const navigateToPushTarget = (data: PushTapData) => {
      const url = resolvePushTapRoute(data);
      if (!url) return;
      void (async () => {
        // The account the notification was posted for, against the one signed in now.
        const self = await tapAccountSignedIn(data, "android");
        if (!self) return;
        noteSpaceTap(data, self);
        await openTapRoute(router, url, data);
      })().catch(err =>
        logger.error("push_tap.open_failed", err instanceof Error ? err : new Error(String(err))),
      );
    };

    // Read + clear the natively-persisted pending message tap and navigate.
    // The native trampoline persists the tapped conversationId whenever its
    // best-effort live dispatch did not land — which is the NORM for a tap on a
    // BACKGROUNDED app: Android pauses the JS runtime and the module's
    // OnStopObserving clears the native event-bus listener, so `dispatchToJs`
    // returns false and the live `onMessageTap` never fires. consume = read +
    // clear (one-shot), so re-running it is idempotent.
    const consumePending = () => {
      void consumePendingNtfyMessageTap()
        .then(pending => {
          if (pending) navigateToPushTarget(pending);
        })
        .catch(() => undefined);
    };

    // Cold start (mount) AND every return to foreground. The prior code consumed
    // ONLY on mount, so a WARM app that was backgrounded when the user tapped the
    // notification never read the stashed route → the Android deep-link silently
    // did nothing (iOS routes via the expo-notifications response listener, which
    // is why it worked there). Consuming on AppState→active fixes it.
    consumePending();
    const appStateSub = AppState.addEventListener("change", s => {
      if (s === "active") consumePending();
    });

    // App was truly alive/foreground when tapped — the live event navigates
    // instantly. Mutually exclusive with the persisted path (native persists
    // ONLY when this live dispatch did not land), so no double-navigate.
    const off = addNtfyMessageTapListener(e => {
      try {
        const data = JSON.parse(e.payload) as PushTapData;
        navigateToPushTarget(data);
      } catch {
        // payload is always JSON from native; a malformed one is non-actionable.
      }
    });
    return () => {
      off();
      appStateSub.remove();
    };
  }, [router]);
}

/**
 * Close the keyboard when the app actually leaves the foreground.
 *
 * Both platforms restore the keyboard on return if the field still has focus,
 * and that default is usually right — backgrounding is normally brief and
 * involuntary, and losing the keyboard mid-sentence would cost more than it
 * saves. It is wrong for the case that prompted this: send a message, forget
 * the keyboard is still up, leave, come back much later to a keyboard covering
 * half a screen you were not typing on.
 *
 * The draft is untouched. `Keyboard.dismiss()` blurs the field; it does not
 * clear it, so returning shows the input with whatever was typed still in it —
 * the keyboard is gone, the words are not.
 *
 * ONLY on "background", never on "inactive". iOS raises `inactive` for the app
 * switcher, the notification shade, a permission sheet and an incoming call —
 * moments that usually end with the user right back where they were, a second
 * later. Dismissing on those would make the keyboard flicker away every time a
 * banner appeared. `background` is the state that means they actually left.
 *
 * App-wide on purpose: it is a property of leaving the app, not of any one
 * screen, so it lives once here rather than being repeated in every screen with
 * a text field — which is how one of them ends up forgotten.
 */
export function useDismissKeyboardOnBackground(): void {
  useEffect(() => {
    const sub = AppState.addEventListener("change", next => {
      if (next !== "background") return;

      // DISMISS THROUGH WHOEVER OWNS THE LAYOUT ON THIS PLATFORM.
      //
      // The composer sits in a different KeyboardAvoidingView per platform, and
      // both ChatScreen and ComposeScreen already branch this way: RN's on iOS,
      // react-native-keyboard-controller's on Android. Each tracks the keyboard
      // itself, so dismissing through the OTHER one hides the keyboard behind
      // the owner's back — the app suspends before its state settles, and on
      // return it still believes a keyboard is up and holds the padding open.
      // Keyboard gone, its space still reserved, the input stranded above it.
      //
      // That failed on Android first with RN's Keyboard.dismiss(), then on iOS
      // with the library's. Both were the same mistake pointed the other way,
      // which is why this follows the existing split rather than picking one.
      if (Platform.OS === "ios") {
        Keyboard.dismiss();
      } else {
        // Resolves when the dismissal completes; there is nothing to do after,
        // and an app on its way to the background must not block on it.
        void KeyboardController.dismiss();
      }
    });
    return () => sub.remove();
  }, []);
}
