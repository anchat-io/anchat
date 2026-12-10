/**
 * Every alert leaves a line in the log, `alert.shown` with its title, so an error a person saw
 * on the screen is one search in the device log. Never the message: it can carry what the user
 * typed or a peer's words.
 *
 * MUTATIONS, each fails a case below:
 *   - no `alert.shown` line in `showAlert` (an alert seen on a screen leaves nothing to find);
 *   - the message logged with the title.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockPlatform = { OS: "ios" };
jest.mock("react-native", () => ({
  get Platform() {
    return mockPlatform;
  },
  Alert: { alert: () => undefined },
}));

import { logger } from "@/infrastructure/logger";
import { registerAlertHost, showAlert } from "@/shared/alert";

const info = logger.info as jest.Mock;

afterEach(() => info.mockClear());

for (const os of ["ios", "android"] as const) {
  it(`logs the title and never the message (${os})`, () => {
    mockPlatform.OS = os;
    const off = registerAlertHost(() => undefined);
    try {
      showAlert("Media not loaded yet", "the words a peer wrote");
    } finally {
      off();
    }
    expect(info).toHaveBeenCalledWith("alert.shown", { title: "Media not loaded yet" });
    expect(JSON.stringify(info.mock.calls)).not.toContain("the words a peer wrote");
  });
}
