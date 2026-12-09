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

  test("the bar takes the composer's place, before the composer is built", () => {
    const slot = inputArea.indexOf("composerSlot(");
    expect(slot).toBeGreaterThan(-1);
    expect(inputArea.indexOf("<ReadOnlyRoomBar />")).toBeGreaterThan(slot);
    // MUTATION: the bar rendered beside the composer — the field and buttons stay.
    expect(inputArea.indexOf("<ReadOnlyRoomBar />")).toBeLessThan(inputArea.indexOf("<ChatInput"));
  });

  test("whatever else closes the composer keeps it", () => {
    const call = inputArea.slice(
      inputArea.indexOf("composerSlot("),
      inputArea.indexOf("<ReadOnlyRoomBar />"),
    );
    for (const reason of [
      "mayPostHere",
      "thisDeviceStopped !== null",
      "groupLeaving !== null",
      "suspendedHere",
      "isBlockedByOther",
      "isBlockedByMe",
    ]) {
      expect(call).toContain(reason);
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
