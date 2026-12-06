/**
 * The device label is cleaned to the server's join-request rules: a
 * label the server refuses would be refused on every request, and the phone
 * could never ask to join.
 */
jest.mock("expo-device", () => ({ modelName: null }));
jest.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import { cleanDeviceLabel, DEVICE_LABEL_MAX } from "@/data/crypto/v2/deviceLabel";

describe("cleanDeviceLabel", () => {
  it("keeps an ordinary model name", () => {
    expect(cleanDeviceLabel("iPhone 15 Pro")).toBe("iPhone 15 Pro");
  });

  it("strips control, line-break and bidi characters", () => {
    // MUTATION: dropping any class from FORBIDDEN leaves it in the label.
    expect(cleanDeviceLabel("Pix\u0000el\n 8 ‮⁦‏؜")).toBe("Pixel 8");
  });

  it("caps the label at the server's 64 characters, counting code points", () => {
    const long = "é".repeat(100);
    expect(Array.from(cleanDeviceLabel(long))).toHaveLength(DEVICE_LABEL_MAX);
  });
});
