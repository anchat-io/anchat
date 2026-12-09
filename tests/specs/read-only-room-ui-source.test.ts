/**
 * The read-only room's two screens, held at the source (React Native cannot
 * render under Node; the rules underneath are executed in room-posting.test.ts).
 *
 *   - a member who may not post in a read-only room gets the read-only bar in
 *     the composer's slot: no field, no attachment or send button, no Reply,
 *     read as one element; an owner or admin gets the composer, and a blocked or
 *     suspended account keeps the disabled composer that names why;
 *   - the new-room sheet offers the same "Read only" switch the edit sheet
 *     does, to the same people, and the create carries it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const screen = read("src/features/chats/screens/ChatScreen.tsx");
const bar = read("src/features/chats/components/ReadOnlyRoomBar.tsx");
const rooms = read("src/ui/RoomManagement/RoomManagement.tsx");
const icons = read("src/ui/IconSymbol/IconSymbol.tsx");

describe("the composer's slot in a read-only room", () => {
  const inputArea = screen.slice(
    screen.indexOf("const renderInputArea"),
    screen.indexOf("const renderSearchInput"),
  );
  const decision = inputArea.slice(
    inputArea.indexOf("const readOnlyBar ="),
    inputArea.indexOf("return (", inputArea.indexOf("const readOnlyBar =")),
  );
  const composer = read("src/ui/ChatInput/ChatInput.tsx");
  const composerStyles = read("src/ui/ChatInput/ChatInput.styles.ts");

  // The draft (text, pending attachments, a recorded memo) is the composer's
  // own state, one instance for every room of a group. These hold that it is
  // never unmounted for the bar: switching to a read-only room and back keeps
  // the same instance, so the same draft. Not covered here (no renderer in this
  // suite): the state surviving on a device, and the keyboard going down when
  // the bar comes — both by hand on a phone.
  test("the composer stays mounted, at the same place, hidden behind the bar", () => {
    // MUTATION: an early return of the bar — the composer unmounts and the
    // draft is lost on the way back.
    expect(inputArea).not.toMatch(/return\s*<ReadOnlyRoomBar/);
    const tree = inputArea.slice(inputArea.lastIndexOf("return (\n      <>"));
    const input = tree.indexOf("<ChatInput");
    const bar = tree.indexOf("{readOnlyBar ? <ReadOnlyRoomBar /> : null}");
    // ChatInput first, unconditionally; the bar after it, so the composer's
    // place among its siblings never changes.
    expect(input).toBeGreaterThan(-1);
    expect(bar).toBeGreaterThan(input);
    expect(tree.slice(0, input)).not.toContain("readOnlyBar");
    expect(tree.slice(input, bar)).toContain("hidden={readOnlyBar}");
  });

  test("hidden, the composer is laid out as nothing and out of reach, its draft untouched", () => {
    expect(composer).toContain("style={[styles.wrapperContainer, hidden && styles.hidden]}");
    expect(composer).toContain("accessibilityElementsHidden={hidden}");
    expect(composer).toContain(
      'importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}',
    );
    expect(composer).toContain('pointerEvents={hidden ? "none" : "auto"}');
    expect(composerStyles).toMatch(/hidden: \{\s*display: "none",\s*\}/);
    // Hiding lets go of focus and closes the full-screen editor, and nothing else:
    // MUTATION: the draft cleared when the composer is hidden.
    const effect = composer.slice(
      composer.indexOf("if (!hidden) return;"),
      composer.indexOf("}, [hidden]);"),
    );
    expect(effect).toContain("textInputRef.current?.blur();");
    expect(effect).toContain("setExpanded(false);");
    for (const reset of [
      "setText(",
      "setPendingAttachments(",
      "setRecordedMemo(",
      "setPendingImage(",
    ]) {
      expect(effect).not.toContain(reset);
    }
  });

  test("whatever else closes the composer keeps it, and so does a role not known yet", () => {
    expect(decision).toContain("composerSlot(");
    for (const reason of [
      "mayPostHere",
      "roleKnown: currentUserRole !== undefined",
      "thisDeviceStopped !== null",
      "groupLeaving !== null",
      "suspendedHere",
      "isBlockedByOther",
      "isBlockedByMe",
    ]) {
      expect(decision).toContain(reason);
    }
  });

  test("the bar has nothing to type into, attach or send, and is one element", () => {
    // MUTATION: a field, a button or a reply preview inside the bar.
    for (const absent of ["TextInput", "Pressable", "TouchableOpacity", "onPress", "reply"]) {
      expect(bar).not.toContain(absent);
    }
    expect(bar).toContain('READ_ONLY_ROOM_TITLE = "Read only"');
    expect(bar).toContain('READ_ONLY_ROOM_DETAIL = "Only the owner and admins can post."');
    expect(bar).toContain("accessible\n");
    expect(bar).toContain(
      "accessibilityLabel={`${READ_ONLY_ROOM_TITLE}. ${READ_ONLY_ROOM_DETAIL}`}",
    );
    expect(bar).toContain('name="megaphone.fill"');
    expect(bar).toContain("color={theme.colors.primary}");
    expect(icons).toContain('"megaphone.fill": "campaign"');
  });
});

describe("the new-room sheet", () => {
  test("offers the switch wherever the edit sheet does, to the same people", () => {
    // MUTATION: the row still gated on an existing room — a room cannot be
    // born read only.
    expect(rooms).toContain("{canSetReadOnly ? (");
    expect(rooms).not.toContain("editingRoom && canSetReadOnly");
  });

  test("the create carries it", () => {
    const create = rooms.slice(rooms.indexOf("await onCreateRoom("));
    expect(create.slice(0, create.indexOf(");"))).toContain(
      "postingAdminsOnlyOnCreate(canSetReadOnly, readOnly)",
    );
  });
});
