/**
 * The intro door a private lookup found reaches the screen that sends the
 * request.
 *
 * The lookup kept the door in the search hook's state, which no screen read,
 * and the request screen took it from `foundDoors.ts`, which nothing wrote: every
 * request to a found account said "Search again". Held here: the store hands out
 * a live door by the account's id and forgets an expired one, the search hook is
 * what writes it (by reading the source), and the request screen is what takes it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  forgetFoundIntroDoor,
  foundIntroDoorOf,
  rememberFoundIntroDoor,
} from "@/infrastructure/delivery/foundDoors";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const USER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const DOOR = { door_id: "b0000000000000000000000000000001", token: "cap.v1.b", expires_min: 1_000 };

describe("the found intro door", () => {
  afterEach(() => forgetFoundIntroDoor(USER));

  it("is handed out by the account's id while it lives", () => {
    rememberFoundIntroDoor(USER, DOOR, "FREE");
    expect(foundIntroDoorOf(USER, 999 * 60_000)).toEqual(DOOR);
  });

  it("is not handed out once expired, nor after the request took it", () => {
    rememberFoundIntroDoor(USER, DOOR, "FREE");
    expect(foundIntroDoorOf(USER, 1_000 * 60_000)).toBeNull();
    rememberFoundIntroDoor(USER, DOOR, "FREE");
    forgetFoundIntroDoor(USER);
    expect(foundIntroDoorOf(USER, 0)).toBeNull();
  });

  it("is written by the search that found it, with the record's door id", () => {
    // MUTATION: keep the door in the hook's state again → every request says "Search again".
    const hook = read("src/presentation/hooks/useUsers.ts");
    expect(hook).toMatch(/rememberFoundIntroDoor\(\s*outcome\.userId,\s*\{/);
    expect(hook).toContain("door_id: outcome.introDoor.doorId,");
    const lookup = read("src/core/use-cases/directory/privateLookup.ts");
    expect(lookup).toContain("doorId: record.introDoorId,");
  });

  it("is taken by the request screen", () => {
    const screen = read("src/features/chats/screens/ComposeScreen.tsx");
    expect(screen).toContain("foundIntroDoorOf(targetUserId)");
    expect(screen).toContain("forgetFoundIntroDoor(targetUserId)");
  });
});
