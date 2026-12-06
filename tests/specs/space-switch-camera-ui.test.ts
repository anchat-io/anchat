/**
 * The Space's flip button and mirror, held at the source: this repo has no
 * renderer for the call screens. Each assertion is one rule of the design.
 */
import { readFileSync } from "fs";
import { join } from "path";

// CALL_COMPONENTS_ROOT points the scan at a mutated copy (tests/.mut-tmp).
const root = process.env.CALL_COMPONENTS_ROOT ?? join(__dirname, "../../src/calling/components");
const read = (f: string) => readFileSync(join(root, f), "utf8");

const admin = read("AdminCallScreen.tsx");
const call = read("CallScreen.tsx");
const grid = read("VideoGrid.tsx");

it("shows the Space's flip button only for a speaker whose video is on", () => {
  const gate =
    /isVideoCall\s*&&\s*isVideoEnabled\s*&&\s*\(isHostLocal \|\| amOnStage\)\s*&&\s*renderControlButton\(\s*"arrow\.triangle\.2\.circlepath\.camera\.fill",\s*call\.switchCamera/;
  expect(admin).toMatch(gate);
});

it("labels the flip button on both screens", () => {
  expect(admin).toMatch(/SWITCH_CAMERA_LABEL,\s*\)\}/);
  expect(call).toMatch(/call\.switchCamera,[^)]*SWITCH_CAMERA_LABEL/s);
  expect(admin).toContain("accessibilityLabel={accessibilityLabel}");
  expect(call).toContain("accessibilityLabel={accessibilityLabel}");
});

it("mirrors a participant by its own flag, and only the local front camera sets it", () => {
  expect(grid).toContain("mirror={participant.mirror ?? false}");
  expect(grid).not.toMatch(/mirror=\{participant\.isLocal\}/);
  expect(admin.match(/isLocal: true,\s*mirror: isFrontCamera,/g)).toHaveLength(2);
});
