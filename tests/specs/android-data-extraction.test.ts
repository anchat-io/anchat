/**
 * Nothing of the app leaves an Android phone in a backup or in a device-to-device transfer to a
 * new phone. `allowBackup=false` stops the cloud backup but not, on Android 12+, the transfer:
 * the manifest also names data-extraction rules that exclude every domain from both.
 *
 * Runs the REAL config plugin's Android mods (`plugins/withExcludeDbFromBackup.js`) on a manifest
 * and a scratch project directory.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plugin = require("../../plugins/withExcludeDbFromBackup.js");

type Mod = (config: Record<string, unknown>) => Promise<{ modResults: unknown }>;

describe("the Android data-extraction rules", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "extraction-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = async () => {
    const config = plugin({ name: "x", slug: "x" });
    const mods = config.mods.android as Record<string, Mod>;
    const manifest = {
      manifest: { $: {}, application: [{ $: { "android:name": ".MainApplication" } }] },
    };
    const modRequest = { platform: "android", projectRoot: dir, platformProjectRoot: dir };
    const done = await mods.manifest({
      ...config,
      modResults: manifest,
      modRequest: { ...modRequest, modName: "manifest" },
    });
    await mods.dangerous({
      ...config,
      modResults: {},
      modRequest: { ...modRequest, modName: "dangerous" },
    });
    return (done.modResults as typeof manifest).manifest.application[0].$ as Record<string, string>;
  };

  it("the application names them, over any library's own, beside allowBackup=false", async () => {
    const app = await run();
    expect(app["android:allowBackup"]).toBe("false");
    // MUTATION: no rules named — a new phone set up from this one copies the app's data.
    expect(app["android:dataExtractionRules"]).toBe("@xml/data_extraction_rules");
    expect(app["tools:replace"].split(",")).toEqual(
      expect.arrayContaining(["android:allowBackup", "android:dataExtractionRules"]),
    );
  });

  it("they exclude every domain from the cloud backup and from a device transfer", async () => {
    await run();
    const file = join(dir, "app/src/main/res/xml/data_extraction_rules.xml");
    expect(existsSync(file)).toBe(true);
    const xml = readFileSync(file, "utf8");
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = xml.slice(xml.indexOf(`<${section}>`), xml.indexOf(`</${section}>`));
      for (const domain of [
        "root",
        "file",
        "database",
        "sharedpref",
        "external",
        "device_root",
        "device_file",
        "device_database",
        "device_sharedpref",
      ]) {
        expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      }
    }
  });
});
