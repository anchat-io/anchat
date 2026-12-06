/**
 * One transfer per stored object, and its directory removed only once its last holder has left.
 *
 * A download that joins a transfer already in the air must be counted as its holder in the same
 * turn as the check that found the transfer open. Counted after an await instead, the holder that
 * was finishing could leave in between, see nobody, and delete the directory the newcomer was
 * about to read its file from.
 *
 * MUTATION: the holder counted by `withDownloadedFile` after `await joinFlight(...)` — for
 * one of the timings below, the newcomer's file is gone when it reads it.
 */
import { existsSync, readFileSync } from "node:fs";

const mockBody = Buffer.from("sealed-object-bytes");
jest.mock("expo-file-system/legacy", () => {
  const fs = require("../helpers/nodeFs").nodeFs();
  const { writeFileSync: write } = require("node:fs");
  return {
    ...fs,
    createDownloadResumable: (_url: string, target: string) => ({
      cancelAsync: async () => {},
      // A gateway that serves the whole object at once (a 200).
      downloadAsync: async () => {
        write(target.replace(/^file:\/\//, ""), mockBody);
        return { uri: target, status: 200, headers: {} };
      },
    }),
  };
});
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBaseURL: () => "https://ns.example" } } }),
}));

import { realPath } from "../helpers/nodeFs";
import { withDownloadedFile } from "@/data/attachments/relayedDownload";

const CAPS = { attachmentId: "att-1", tokens: ["cap0payload.mac0"] };
const tick = () => new Promise<void>(r => setTimeout(r, 0));

it("a download that joins as the last holder leaves keeps its file", async () => {
  for (let k = 0; k < 8; k++) {
    let releaseA!: () => void;
    const gateA = new Promise<void>(r => {
      releaseA = r;
    });
    let held = false;
    const a = withDownloadedFile("0123456789abcdef0123456789abcdef", CAPS, async () => {
      held = true;
      await gateA;
      return "a";
    });
    while (!held) await tick();
    // A finishes; `k` microtasks later, B asks for the same object.
    releaseA();
    for (let i = 0; i < k; i++) await Promise.resolve();
    const b = withDownloadedFile("0123456789abcdef0123456789abcdef", CAPS, async uri => {
      const path = realPath(uri);
      return existsSync(path) ? readFileSync(path).toString() : "GONE";
    });
    expect([k, await a, await b]).toEqual([k, "a", mockBody.toString()]);
  }
});
