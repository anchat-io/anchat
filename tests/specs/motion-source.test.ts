/**
 * The motion system's source rule: outside `src/ui/motion/`, no
 * `TouchableOpacity`, no `ActivityIndicator` and no raw animation duration.
 *
 * Each has one replacement: the press primitive (`@/ui/motion` `Pressable`), the
 * `<Spinner>` (after 300 ms, `useDelayedFlag` / `BusyLabel`), and the
 * duration tokens (`theme.motion.duration`, `@/ui/theme/motion`). A raw duration
 * is a `duration` in the options of an animation call (`withTiming`,
 * `withSpring`, `withDecay`, `Animated.timing` / `spring` / `decay`,
 * `LayoutAnimation.configureNext`) or the argument of a builder's `.duration(…)`
 * (`FadeIn.duration(200)`), the duration argument of `timingFor`, or a
 * `duration` inside a `new Keyframe(…)`'s frames, whose value is not read from
 * the tokens (`motion.…`). The options may be written in place, held in a
 * variable of the file, spread from one, or use the shorthand `{ duration }`: a
 * name the file declares is followed to what it holds. A named constant
 * (`FILL_MS = 400`) is as raw as a literal; a name the file does not declare (a
 * parameter, an import) is not a token either.
 *
 * FROZEN_ALLOWLIST is today's tree (generated from it), file by file and
 * kind by kind. It can only shrink:
 *   - a new file, or a new kind in a listed file, fails;
 *   - an entry the file no longer earns fails too (stale), so the list is held to
 *     what the code still does: delete it when a file moves to the primitives.
 * The list only shrinks, after each merge. Never add to it.
 *
 * `ui/UploadProgressRing/UploadProgressRing.tsx` is listed and stays as it is in
 * this step: its spin is the one exemption from "pulses stop" and
 * turns at half speed under reduced motion, which is applied later.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

const SRC = path.join(__dirname, "..", "..", "src");
const MOTION_DIR = "ui/motion/";

type Kind = "TouchableOpacity" | "ActivityIndicator" | "duration";

/** FROZEN: only shrinks. See the header. */
const FROZEN_ALLOWLIST: Readonly<Record<string, readonly Kind[]>> = {
  "app/(tabs)/_layout.tsx": ["duration"],
  "app/+not-found.tsx": ["TouchableOpacity"],
  "app/call/[id].tsx": ["TouchableOpacity"],
  "calling/components/AdminCallScreen.tsx": ["TouchableOpacity"],
  "calling/components/CallScreen.tsx": ["TouchableOpacity", "duration"],
  "calling/components/FloatingReactions.tsx": ["duration"],
  "calling/components/GlobalCallOverlay.tsx": ["TouchableOpacity", "duration"],
  "calling/components/VideoGrid.tsx": ["TouchableOpacity", "duration"],
  "features/auth/appLock/PinPad.tsx": ["TouchableOpacity", "duration"],
  "features/auth/components/AvatarForm.tsx": ["TouchableOpacity"],
  "features/auth/components/BioForm.tsx": ["TouchableOpacity"],
  "features/auth/components/MnemonicStep.tsx": ["TouchableOpacity"],
  "features/auth/components/NameForm.tsx": ["TouchableOpacity"],
  "features/auth/components/RestoreMnemonicStep.tsx": ["TouchableOpacity"],
  "features/auth/components/SignupNoticeStep.tsx": ["TouchableOpacity"],
  "features/auth/components/UsernameForm.tsx": ["TouchableOpacity"],
  "features/auth/components/VerifyRecoveryPhraseStep.tsx": ["TouchableOpacity"],
  "features/auth/components/WelcomeStep.tsx": ["TouchableOpacity"],
  "features/auth/components/WordInput.tsx": ["TouchableOpacity"],
  "features/auth/screens/LoginScreen.tsx": ["duration"],
  "features/auth/stepUp/StepUpHost.tsx": ["TouchableOpacity"],
  "features/calls/screens/CallsScreen.tsx": ["TouchableOpacity"],
  "features/chats/backgrounds/BackgroundPickerModal.tsx": ["TouchableOpacity"],
  "features/chats/backgrounds/ChatBackgroundRow.tsx": ["TouchableOpacity"],
  "features/chats/components/ChatListContainer/ChatListContainer.tsx": ["TouchableOpacity"],
  "features/chats/components/ChatScrollDownButton/ChatScrollDownButton.tsx": ["TouchableOpacity"],
  "features/chats/components/ChatSkeleton/ChatSkeleton.tsx": ["duration"],
  "features/chats/components/ChatToast/ChatToast.tsx": ["duration"],
  "features/chats/components/CreateGroupModal/CreateGroupModal.tsx": ["TouchableOpacity"],
  "features/chats/components/EncryptionNotice.tsx": ["TouchableOpacity"],
  "features/chats/components/GlassOrb/GlassOrb.tsx": ["duration"],
  "features/chats/components/PendingRequestSection/PendingRequestSection.tsx": ["TouchableOpacity"],
  "features/chats/components/PublicGroupsModal.tsx": ["TouchableOpacity"],
  "features/chats/screens/ChatScreen.tsx": ["TouchableOpacity", "duration"],
  "features/deviceLink/components/ImportChoiceStep.tsx": ["TouchableOpacity"],
  "features/deviceLink/components/LinkAcceptStep.tsx": ["TouchableOpacity"],
  "features/deviceLink/screens/LinkDeviceScreen.tsx": ["TouchableOpacity"],
  "features/friends/components/FriendAddedResult.tsx": ["TouchableOpacity"],
  "features/friends/components/UserSearchPanel.tsx": ["TouchableOpacity"],
  "features/friends/screens/AddFriendChoiceScreen.tsx": ["TouchableOpacity"],
  "features/friends/screens/FriendInviteConfirmScreen.tsx": ["TouchableOpacity"],
  "features/friends/screens/FriendQrScreen.tsx": ["TouchableOpacity"],
  "features/permissions/PermissionSetupGate.tsx": ["TouchableOpacity"],
  "features/permissions/SetupCard.tsx": ["TouchableOpacity"],
  "features/profile/components/BanFromGroupDialog.tsx": ["TouchableOpacity"],
  "features/profile/components/IncomingJoinRequestsSection.tsx": ["TouchableOpacity"],
  "features/profile/components/MemberItem.tsx": ["TouchableOpacity"],
  "features/profile/components/MemberManagementModal.tsx": ["TouchableOpacity"],
  "features/profile/components/PendingInvitationsSection.tsx": ["TouchableOpacity"],
  "features/profile/screens/GroupProfileScreen.tsx": ["TouchableOpacity"],
  "features/profile/screens/SafetyNumberScanner.tsx": ["TouchableOpacity"],
  "features/profile/screens/SafetyNumberScreen.tsx": ["TouchableOpacity"],
  "features/settings/components/AccountRecoveryAlert.tsx": ["TouchableOpacity"],
  "features/settings/components/JoinRequestAlert.tsx": ["TouchableOpacity"],
  "features/settings/components/NewDeviceAlert.tsx": ["TouchableOpacity"],
  "features/settings/components/PremiumSection/RedeemGiftCode.tsx": ["TouchableOpacity"],
  "features/settings/screens/BlockedGroupsScreen.tsx": ["TouchableOpacity"],
  "features/settings/screens/BlockedUsersScreen.tsx": ["TouchableOpacity"],
  "features/settings/screens/DrainPrekeysScreen.tsx": ["TouchableOpacity"],
  "features/settings/screens/MyDevicesScreen.tsx": ["TouchableOpacity"],
  "features/settings/screens/PermissionsScreen.tsx": ["TouchableOpacity"],
  "features/settings/screens/StorageScreen.tsx": ["TouchableOpacity", "duration"],
  "features/touchReveal/PrivacyShield.tsx": ["duration"],
  "providers/BiometricLockScreen.tsx": ["TouchableOpacity"],
  "ui/ActionMenuSection/ActionMenuSection.tsx": ["TouchableOpacity"],
  "ui/AnimatedStarsBackground/AnimatedStarsBackground.tsx": ["duration"],
  "ui/AttachmentBubble/AttachmentBubble.tsx": ["TouchableOpacity", "duration"],
  "ui/AvatarViewer/AvatarViewer.tsx": ["TouchableOpacity", "duration"],
  "ui/ChatHeader/ChatHeader.tsx": ["TouchableOpacity"],
  "ui/ChatInput/ImagePreview.tsx": ["TouchableOpacity", "duration"],
  "ui/ChatInput/MentionSuggestions.tsx": ["TouchableOpacity"],
  "ui/ChatInput/MultiAttachmentPreview.tsx": ["TouchableOpacity", "duration"],
  "ui/MediaViewer/MediaViewer.tsx": ["TouchableOpacity", "duration"],
  "ui/MentionNotification/MentionNotification.tsx": ["TouchableOpacity"],
  "ui/NftAvatarPicker/NftAvatarPicker.tsx": ["TouchableOpacity"],
  "ui/ReactionNotification/ReactionNotification.tsx": ["TouchableOpacity"],
  "ui/ReplyInputBar/ReplyInputBar.tsx": ["TouchableOpacity", "duration"],
  "ui/ReplyPreview/ReplyPreview.tsx": ["TouchableOpacity"],
  "ui/RoomManagement/RoomManagement.tsx": ["TouchableOpacity"],
  "ui/SelectionActionBar/SelectionActionBar.tsx": ["TouchableOpacity", "duration"],
  "ui/SettingsCard/SettingsCard.tsx": ["TouchableOpacity"],
  "ui/SimpleAuthHeader/SimpleAuthHeader.tsx": ["TouchableOpacity"],
  "ui/ThemedAlert/ThemedAlert.tsx": ["duration"],
  "ui/UniversalActionButton/ActionPopupMenu.tsx": ["duration"],
  "ui/UniversalActionButton/UniversalActionButton.tsx": ["duration"],
  "ui/UploadProgressRing/UploadProgressRing.tsx": ["duration"],
  "ui/VoiceMemoBubble/VoiceMemoBubble.tsx": ["TouchableOpacity"],
  "ui/VoiceMemoPreview/VoiceMemoPreview.tsx": ["TouchableOpacity", "duration"],
};
const FROZEN_COUNT = 88;

/** The calls whose options object may carry an animation's `duration`. */
const ANIMATION_CALLS = new Set([
  "withTiming",
  "withSpring",
  "withDecay",
  "timing",
  "spring",
  "decay",
  "configureNext",
]);

/** The motion helpers that take a duration as an argument, and which argument. */
const DURATION_ARGUMENT: Readonly<Record<string, number>> = { timingFor: 1 };

/** A constructor whose options may carry a `duration` anywhere inside them. */
const DURATION_CONSTRUCTORS = new Set(["Keyframe"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function calleeName(callee: ts.Expression): string | null {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

/** The kinds one file uses, comments and strings aside. */
function motionKinds(file: string, source: string): Kind[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Every variable of the file with an initializer, by name: what a name
  // statically holds (`const FILL_MS = 400`, `const config = { duration: 200 }`).
  const declared = new Map<string, ts.Expression[]>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = declared.get(node.name.text) ?? [];
      list.push(node.initializer);
      declared.set(node.name.text, list);
    }
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const unwrap = (node: ts.Expression): ts.Expression => {
    let n = node;
    while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) {
      n = n.expression;
    }
    return n;
  };

  /**
   * Read from the motion tokens (`motion.duration.fast`, `theme.motion.spinner.period`),
   * directly or through a variable of the file that holds one. A name the file
   * does not declare (a parameter, an import) is not a token.
   */
  const isToken = (node: ts.Expression, seen = new Set<string>()): boolean => {
    const n = unwrap(node);
    if (ts.isIdentifier(n)) {
      const held = declared.get(n.text);
      if (!held || seen.has(n.text)) return false;
      seen.add(n.text);
      return held.every(init => isToken(init, seen));
    }
    return /\bmotion\./.test(n.getText());
  };

  /** The object literals an options argument statically is (a literal, or a variable holding one). */
  const optionObjects = (
    node: ts.Expression,
    seen = new Set<string>(),
  ): ts.ObjectLiteralExpression[] => {
    const n = unwrap(node);
    if (ts.isObjectLiteralExpression(n)) {
      // `{ ...base, easing }`: the spread's durations count as this object's.
      const spread = n.properties.flatMap(p =>
        ts.isSpreadAssignment(p) ? optionObjects(p.expression, seen) : [],
      );
      return [n, ...spread];
    }
    if (ts.isIdentifier(n)) {
      const held = declared.get(n.text);
      if (!held || seen.has(n.text)) return [];
      seen.add(n.text);
      return held.flatMap(init => optionObjects(init, seen));
    }
    return [];
  };

  /** A raw `duration` among an object's own properties (`duration: 200`, `{ duration }`). */
  const rawDurationIn = (object: ts.ObjectLiteralExpression): boolean =>
    object.properties.some(prop => {
      if (ts.isPropertyAssignment(prop) && prop.name.getText() === "duration") {
        return !isToken(prop.initializer);
      }
      if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "duration") {
        return !isToken(prop.name);
      }
      return false;
    });

  /** A raw `duration` anywhere inside a node (a Keyframe's frames). */
  const rawDurationDeep = (node: ts.Node): boolean => {
    let found = false;
    const visit = (n: ts.Node) => {
      if (ts.isObjectLiteralExpression(n) && rawDurationIn(n)) found = true;
      if (!found) ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
  };

  const kinds = new Set<Kind>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) {
      if (node.text === "TouchableOpacity") kinds.add("TouchableOpacity");
      if (node.text === "ActivityIndicator") kinds.add("ActivityIndicator");
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (
        name === "duration" &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.arguments.length === 1 &&
        !isToken(node.arguments[0])
      ) {
        kinds.add("duration");
      }
      if (name && ANIMATION_CALLS.has(name)) {
        for (const arg of node.arguments) {
          if (optionObjects(arg).some(rawDurationIn)) kinds.add("duration");
        }
      }
      if (name && name in DURATION_ARGUMENT) {
        const arg = node.arguments[DURATION_ARGUMENT[name]];
        if (arg && !isToken(arg)) kinds.add("duration");
      }
    }
    if (ts.isNewExpression(node)) {
      const name = calleeName(node.expression);
      if (name && DURATION_CONSTRUCTORS.has(name) && (node.arguments ?? []).some(rawDurationDeep)) {
        kinds.add("duration");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...kinds].sort();
}

function treeFindings(): Map<string, Kind[]> {
  const found = new Map<string, Kind[]>();
  for (const full of sourceFiles(SRC)) {
    const rel = path.relative(SRC, full).split(path.sep).join("/");
    if (rel.startsWith(MOTION_DIR)) continue;
    const kinds = motionKinds(rel, fs.readFileSync(full, "utf8"));
    if (kinds.length > 0) found.set(rel, kinds);
  }
  return found;
}

describe("motion source rule", () => {
  const found = treeFindings();

  it("the allowlist is frozen at its count: it only shrinks", () => {
    expect(Object.keys(FROZEN_ALLOWLIST)).toHaveLength(FROZEN_COUNT);
  });

  it("nothing outside the allowlist uses TouchableOpacity, ActivityIndicator or a raw duration", () => {
    const fresh: string[] = [];
    for (const [file, kinds] of found) {
      const allowed = FROZEN_ALLOWLIST[file] ?? [];
      for (const kind of kinds) if (!allowed.includes(kind)) fresh.push(`${file}: ${kind}`);
    }
    expect(fresh).toEqual([]);
  });

  it("every allowlist entry is still earned (a stale entry is deleted, never kept)", () => {
    const stale: string[] = [];
    for (const [file, kinds] of Object.entries(FROZEN_ALLOWLIST)) {
      const now = found.get(file) ?? [];
      for (const kind of kinds) if (!now.includes(kind)) stale.push(`${file}: ${kind}`);
    }
    expect(stale).toEqual([]);
  });

  it("the motion directory itself uses neither TouchableOpacity nor ActivityIndicator", () => {
    const offenders = sourceFiles(path.join(SRC, MOTION_DIR)).flatMap(full =>
      motionKinds(full, fs.readFileSync(full, "utf8"))
        .filter(kind => kind !== "duration")
        .map(kind => `${path.basename(full)}: ${kind}`),
    );
    expect(offenders).toEqual([]);
  });

  it("LoadingSpinner draws the Spinner, its API unchanged", () => {
    expect(found.has("ui/LoadingSpinner/LoadingSpinner.tsx")).toBe(false);
    const source = fs.readFileSync(path.join(SRC, "ui/LoadingSpinner/LoadingSpinner.tsx"), "utf8");
    expect(source).toMatch(/<Spinner\b/);
    expect(source).toMatch(/message\?: string;\s*size\?: "small" \| "large";/);
  });

  describe("the detector", () => {
    const kindsOf = (source: string) => motionKinds("probe.tsx", source);

    it.each([
      ['import { TouchableOpacity } from "react-native";', ["TouchableOpacity"]],
      ["const a = <ActivityIndicator />;", ["ActivityIndicator"]],
      ["v.value = withTiming(1, { duration: 200 });", ["duration"]],
      ["v.value = withTiming(1, { duration: FILL_MS });", ["duration"]],
      ["Animated.timing(x, { toValue: 1, duration: 300, useNativeDriver: true });", ["duration"]],
      ["const e = FadeIn.duration(200);", ["duration"]],
      ["v.value = withTiming(1, { duration: motion.duration.fast });", []],
      ["v.value = withTiming(1, { duration: theme.motion.duration.slow });", []],
      ["const e = FadeIn.duration(motion.duration.normal);", []],
      ["const call = { duration: 30 };", []],
      ["const c = timingFor(reduced, 240);", ["duration"]],
      ["const c = timingFor(reduced, motion.duration.normal);", []],
      [
        "const k = new Keyframe({ 0: { opacity: 0 }, 100: { opacity: 1, duration: 200 } });",
        ["duration"],
      ],
      ["const duration = 200; v.value = withTiming(1, { duration });", ["duration"]],
      ["const duration = motion.duration.fast; v.value = withTiming(1, { duration });", []],
      ["const cfg = { duration: 200 }; v.value = withTiming(1, cfg);", ["duration"]],
      ["const cfg = { duration: 200 }; v.value = withTiming(1, { ...cfg, easing });", ["duration"]],
      ["const cfg = { duration: motion.duration.fast }; v.value = withTiming(1, cfg);", []],
      ["const MS = 400; v.value = withTiming(1, { duration: MS });", ["duration"]],
      ["const MS = motion.duration.slow; const e = FadeIn.duration(MS);", []],
      ["// TouchableOpacity in a comment", []],
      ['const s = "ActivityIndicator";', []],
    ])("%s", (source, expected) => {
      expect(kindsOf(source)).toEqual(expected);
    });
  });
});
