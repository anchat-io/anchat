/**
 * Which command lines `pnpm trial:<env>` accepts
 * (scripts/trial-lib.cjs). The admin-only function behind it
 * (`subscription-trial-offer`) is held by its Go tests: the forget is one
 * delete of `trial_devices`, asked alone, and says how many marks went.
 */
const lib: { argumentProblems(argv: string[]): string[] } = require("../../scripts/trial-lib.cjs");

const TARGET = ["--network", "example-net", "--namespace", "example-ns"];

describe("the arguments of the trial script", () => {
  it("reads, sets the offer, or forgets the phones, on the target it is given", () => {
    expect(lib.argumentProblems(TARGET)).toEqual([]);
    expect(lib.argumentProblems([...TARGET, "--tier", "VIP", "--days", "14"])).toEqual([]);
    expect(lib.argumentProblems([...TARGET, "--per-device", "off", "--dry-run"])).toEqual([]);
    expect(lib.argumentProblems([...TARGET, "--off"])).toEqual([]);
    expect(lib.argumentProblems([...TARGET, "--forget-devices"])).toEqual([]);
    expect(lib.argumentProblems([...TARGET, "--forget-devices", "--dry-run"])).toEqual([]);
  });

  it("forgetting the phones is asked alone: it is not a change of the offer", () => {
    // MUTATION: no exclusivity — `--off --forget-devices` switches the trial off
    // AND hands every phone another one in a single line.
    for (const flag of [["--off"], ["--tier", "VIP"], ["--days", "3"], ["--per-device", "on"]]) {
      expect(lib.argumentProblems([...TARGET, "--forget-devices", ...flag])).toEqual([
        `--forget-devices is asked alone, not with ${flag[0]}`,
      ]);
    }
  });

  it("a typo or a flag without its value is refused, never ignored", () => {
    expect(lib.argumentProblems([...TARGET, "--forget-device"])).toEqual([
      "unknown argument --forget-device",
    ]);
    expect(lib.argumentProblems([...TARGET, "--days"])).toEqual(["--days needs a value"]);
    expect(lib.argumentProblems([...TARGET, "--days", "--off"])).toEqual(["--days needs a value"]);
  });
});
