/**
 * The CallKit mute actions that are the app's own coming back, told apart from the person's
 * taps. iOS performs every mute the app asks for twice: the marked action, then an unmarked
 * twin with the same value.
 */
import { CallKitMuteEcho } from "@/calling/native/callKitMuteEcho";

const CALL = "AAAAAAAA-1111-4222-8333-444455556666";
const OTHER = "bbbbbbbb-1111-4222-8333-444455556666";

it("the app's own action and its twin are not the person's", () => {
  const echo = new CallKitMuteEcho();
  expect(echo.sourceOf(CALL, true, true)).toBe("app");
  // MUTATION: the twin passed on — a refused unmute is opened again by the twin of the unmute.
  expect(echo.sourceOf(CALL.toLowerCase(), true, false)).toBe("twin");
});

it("only one twin per own action: the next unmarked action is the person's", () => {
  const echo = new CallKitMuteEcho();
  echo.sourceOf(CALL, true, true);
  echo.sourceOf(CALL, true, false);
  expect(echo.sourceOf(CALL, false, false)).toBe("person");
  expect(echo.sourceOf(CALL, true, false)).toBe("person");
});

it("an unmarked action with the other value is the person's", () => {
  const echo = new CallKitMuteEcho();
  echo.sourceOf(CALL, true, true);
  // The call is muted already: an unmute can only be the person's tap.
  expect(echo.sourceOf(CALL, false, false)).toBe("person");
  // And what was remembered is gone with it.
  expect(echo.sourceOf(CALL, true, false)).toBe("person");
});

it("is kept per call, and forgotten with the call", () => {
  const echo = new CallKitMuteEcho();
  echo.sourceOf(CALL, true, true);
  expect(echo.sourceOf(OTHER, true, false)).toBe("person");
  expect(echo.sourceOf(CALL, true, false)).toBe("twin");
  echo.sourceOf(CALL, false, true);
  echo.forget(CALL);
  expect(echo.sourceOf(CALL, false, false)).toBe("person");
});
