/**
 * The one camera flip (1:1 and Space) and the facing the UI mirrors from.
 * Fake tracks record what reaches `applyConstraints`; the facing is always
 * the one the track reports, never a guess.
 */
import {
  cameraFacingOf,
  cameraFacingOfStream,
  switchLocalCamera,
} from "@/calling/media/cameraFacing";

interface FakeSettings {
  facingMode?: string;
  deviceId?: string;
  width: number;
  height: number;
  frameRate: number;
}

function fakeTrack(
  over: Partial<{ readyState: string; enabled: boolean; settings: FakeSettings }> = {},
) {
  const track = {
    readyState: over.readyState ?? "live",
    enabled: over.enabled ?? true,
    settings: over.settings ?? {
      facingMode: "user",
      deviceId: "1",
      width: 1280,
      height: 720,
      frameRate: 24,
    },
    getSettings() {
      return { ...track.settings };
    },
    applyConstraints: jest.fn(async (c: Record<string, unknown>) => {
      track.settings = { ...track.settings, ...c, deviceId: "0" } as FakeSettings;
    }),
  };
  return track;
}

const streamOf = (...tracks: unknown[]) => ({ getVideoTracks: () => tracks });

describe("switchLocalCamera", () => {
  it("flips user to environment and back, keeping the capture format", async () => {
    const t = fakeTrack();
    expect(await switchLocalCamera(streamOf(t))).toBe("environment");
    expect(t.applyConstraints).toHaveBeenLastCalledWith({
      facingMode: "environment",
      width: 1280,
      height: 720,
      frameRate: 24,
    });
    expect(await switchLocalCamera(streamOf(t))).toBe("user");
  });

  it("returns the facing the track reports, not the one it asked for", async () => {
    const t = fakeTrack();
    // A device whose other camera is unavailable keeps its facing.
    t.applyConstraints.mockImplementation(async () => undefined);
    // MUTATION: return the requested facing — this reads "environment".
    expect(await switchLocalCamera(streamOf(t))).toBe("user");
  });

  it("refuses with no stream, no track, an ended track and a camera that is off", async () => {
    await expect(switchLocalCamera(null)).rejects.toThrow("no local video track");
    await expect(switchLocalCamera(streamOf())).rejects.toThrow("no local video track");
    await expect(switchLocalCamera(streamOf(fakeTrack({ readyState: "ended" })))).rejects.toThrow(
      "ended",
    );
    const off = fakeTrack({ enabled: false });
    await expect(switchLocalCamera(streamOf(off))).rejects.toThrow("camera is off");
    expect(off.applyConstraints).not.toHaveBeenCalled();
  });

  it("surfaces a native failure instead of reporting a switch", async () => {
    const t = fakeTrack();
    t.applyConstraints.mockRejectedValue(new Error("Error switching camera"));
    await expect(switchLocalCamera(streamOf(t))).rejects.toThrow("Error switching camera");
  });
});

describe("cameraFacingOf", () => {
  it("reads the facing from the track", () => {
    expect(cameraFacingOf(fakeTrack())).toBe("user");
    expect(
      cameraFacingOf(
        fakeTrack({ settings: { facingMode: "environment", width: 1, height: 1, frameRate: 1 } }),
      ),
    ).toBe("environment");
  });

  it("throws when the track reports none, and does not default", () => {
    const none = fakeTrack({ settings: { width: 1, height: 1, frameRate: 1 } });
    expect(() => cameraFacingOf(none)).toThrow("no usable facingMode");
    const odd = fakeTrack({ settings: { facingMode: "left", width: 1, height: 1, frameRate: 1 } });
    expect(() => cameraFacingOf(odd)).toThrow("no usable facingMode");
  });

  it("says null for a stream without video, and throws for a video track without a facing", () => {
    expect(cameraFacingOfStream(streamOf())).toBeNull();
    expect(() =>
      cameraFacingOfStream(
        streamOf(fakeTrack({ settings: { width: 1, height: 1, frameRate: 1 } })),
      ),
    ).toThrow("no usable facingMode");
  });
});

describe("callStore.setLocalStream", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const store = () => require("@/calling/state/callStore").useCallStore;
  const back = () =>
    fakeTrack({ settings: { facingMode: "environment", width: 1, height: 1, frameRate: 1 } });

  it("sets isFrontCamera from the camera it is handed, on every acquisition", () => {
    store().getState().setLocalStream(streamOf(back()));
    expect(store().getState().isFrontCamera).toBe(false);
    store().getState().setLocalStream(streamOf(fakeTrack()));
    // MUTATION: leave the flag alone in setLocalStream — this stays false.
    expect(store().getState().isFrontCamera).toBe(true);
  });

  it("leaves the flag for an audio-only stream and throws for an unreadable camera", () => {
    store().getState().setLocalStream(streamOf(back()));
    store().getState().setLocalStream(streamOf());
    expect(store().getState().isFrontCamera).toBe(false);
    expect(() =>
      store()
        .getState()
        .setLocalStream(streamOf(fakeTrack({ settings: { width: 1, height: 1, frameRate: 1 } }))),
    ).toThrow("no usable facingMode");
  });
});
