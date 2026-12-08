/**
 * An account with no name is asked to set up a profile before it asks anyone anything.
 *
 * A join request or a message request from an account the server holds no profile of reaches
 * the people it asks as nobody; an account whose local row has no username cannot publish one
 * either. Such a request is not sent: the person is asked, in the app's alert, to set up a
 * profile, with the username editor one tap away.
 */
const mockAlert = jest.fn();
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));
const mockPush = jest.fn();
jest.mock("expo-router", () => ({ router: { push: (...a: unknown[]) => mockPush(...a) } }));
const mockEmit = jest.fn();
jest.mock("react-native", () => ({
  DeviceEventEmitter: { emit: (...a: unknown[]) => mockEmit(...a) },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SET_UP_PROFILE_BODY,
  SET_UP_PROFILE_TITLE,
  setUpProfileFirst,
} from "@/presentation/prompts/setUpProfileFirst";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  mockAlert.mockClear();
  mockPush.mockClear();
  db = makeTestDb();
});
afterEach(() => db.close());

const own = (username: string | null, version: number | null = null) =>
  db.raw
    .prepare(
      `INSERT INTO users (user_id, username, profile_version, is_active, status, created_at, updated_at)
       VALUES ('me', ?, ?, 1, 'OFFLINE', 't', 't')`,
    )
    .run(username, version);

describe("asked first when the account has no name", () => {
  it("no name: the prompt, in the owner's words, and nothing goes on", async () => {
    own(null);
    // MUTATION: the name not asked — the request goes out and reads as nobody.
    expect(await setUpProfileFirst(db as never, "me", "join")).toBe(false);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const [title, body, buttons] = mockAlert.mock.calls[0] as [
      string,
      string,
      Array<{ text: string; style?: string; onPress?: () => void }>,
    ];
    expect(title).toBe("Set up your profile");
    expect(title).toBe(SET_UP_PROFILE_TITLE);
    expect(body).toBe("Add a name so the group's admins can see who is asking to join.");
    expect(buttons.map(b => b.text)).toEqual(["Cancel", "Edit Username"]);
    expect(buttons[0].style).toBe("cancel");
    jest.useFakeTimers();
    try {
      buttons[1].onPress?.();
      expect(mockPush).toHaveBeenCalledWith("/settings");
      jest.runAllTimers();
      expect(mockEmit).toHaveBeenCalledWith("settings:showUsernameEditor");
    } finally {
      jest.useRealTimers();
    }
  });

  it("a message request says who reads it", async () => {
    own("");
    expect(await setUpProfileFirst(db as never, "me", "message")).toBe(false);
    expect(mockAlert.mock.calls[0][1]).toBe(
      "Add a name so the person you are writing to can see who is asking.",
    );
    expect(SET_UP_PROFILE_BODY.message).toBe(mockAlert.mock.calls[0][1]);
  });

  it("a name, or a profile already held: no prompt, the request goes on", async () => {
    own("marta");
    expect(await setUpProfileFirst(db as never, "me", "join")).toBe(true);
    db.raw.prepare(`UPDATE users SET username = NULL, profile_version = 3`).run();
    expect(await setUpProfileFirst(db as never, "me", "message")).toBe(true);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("the join screen and the compose screen ask before anything is written", () => {
    const src = (rel: string) => readFileSync(join(__dirname, "..", "..", rel), "utf8");
    const joinHook = src("src/presentation/hooks/useJoinRequest.ts");
    // MUTATION: asked after the write — the request is already on its way.
    expect(joinHook.indexOf('setUpProfileFirst(infra.db, userId, "join")')).toBeGreaterThan(-1);
    expect(joinHook.indexOf('setUpProfileFirst(infra.db, userId, "join")')).toBeLessThan(
      joinHook.indexOf("await writeJoinRequest("),
    );
    const compose = src("src/features/chats/screens/ComposeScreen.tsx");
    expect(compose.indexOf('userId, "message")')).toBeGreaterThan(-1);
    expect(compose.indexOf('userId, "message")')).toBeLessThan(compose.indexOf("await requestDm("));
  });
});
