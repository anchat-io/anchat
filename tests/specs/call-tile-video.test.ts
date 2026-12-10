/**
 * A call tile draws its picture from the camera's intent and the track's own
 * events, never from the track's `enabled` flag read once: the app flips that
 * flag with no event, and a tile that first read it disabled kept the avatar.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { tileShowsVideo } from "@/calling/media/tileVideo";

const live = { hasTrack: true, trackMuted: false, trackLive: true, cameraOn: true };

it("shows a live track with the camera on, whatever enabled was when the tile first read it", () => {
  expect(tileShowsVideo(live)).toBe(true);
});

it("shows the avatar with no track, the camera off, a muted or an ended track", () => {
  expect(tileShowsVideo({ ...live, hasTrack: false })).toBe(false);
  expect(tileShowsVideo({ ...live, cameraOn: false })).toBe(false);
  expect(tileShowsVideo({ ...live, trackMuted: true })).toBe(false);
  expect(tileShowsVideo({ ...live, trackLive: false })).toBe(false);
});

it("the grid tile never latches on the track's enabled flag", () => {
  const src = readFileSync(join(__dirname, "../../src/calling/components/VideoGrid.tsx"), "utf8");
  // MUTATION: `!track.enabled` back in the tile's muted state.
  expect(src).not.toMatch(/!track\.enabled/);
  expect(src).toContain("tileShowsVideo(");
});

it("the call screen keys its own small window on the store's track id", () => {
  const src = readFileSync(join(__dirname, "../../src/calling/components/CallScreen.tsx"), "utf8");
  // MUTATION: the track id read off the stream at render again.
  expect(src).not.toMatch(/getVideoTracks\?\.\(\)\?\.\[0\]/);
  expect(src).toMatch(/localVideoTrackId \?\? "none"/);
});
