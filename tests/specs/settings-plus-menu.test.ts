/**
 * The tab bar's + menu on Settings stays as it was. Its four
 * items are events; each must have a listener on a component Settings mounts, or
 * the item does nothing, silently. ProfileHero holds the avatar and bio ones
 * (it moved onto the cover hero, P-3; its listeners move with it), SettingsScreen
 * the username and name editors.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

const LAYOUT = "src/app/(tabs)/_layout.tsx";
const SCREEN = "src/features/settings/screens/SettingsScreen.tsx";
const HERO = "src/features/settings/components/ProfileHero/ProfileHero.tsx";

const ITEMS: Array<[label: string, event: string, listener: string]> = [
  ["Edit Username", "settings:showUsernameEditor", SCREEN],
  ["Edit Name", "settings:showNameEditor", SCREEN],
  ["Edit Avatar", "settings:editAvatar", HERO],
  ["Edit Bio", "settings:editBio", HERO],
];

describe("the + menu's items on Settings", () => {
  const layout = read(LAYOUT);
  const settingsMenu = layout.slice(
    layout.indexOf("settings: ["),
    layout.indexOf("],", layout.indexOf("settings: [")),
  );

  it.each(ITEMS)("%s emits %s", (label, event) => {
    expect(settingsMenu).toContain(`label: "${label}"`);
    expect(settingsMenu).toContain(`DeviceEventEmitter.emit("${event}")`);
  });

  it.each(ITEMS)("%s: %s has its listener where Settings mounts it", (_label, event, file) => {
    // MUTATION: the card moved without its listeners - the item goes dead.
    expect(read(file)).toContain(`DeviceEventEmitter.addListener("${event}"`);
  });

  it("Settings mounts ProfileHero", () => {
    const screen = read(SCREEN);
    expect(screen).toContain('import { ProfileHero } from "../components/ProfileHero/ProfileHero"');
    expect(screen).toMatch(/<ProfileHero\b/);
  });

  it("Edit Bio opens the editor Settings draws", () => {
    expect(read(HERO)).toContain('DeviceEventEmitter.emit("settings:showBioEditor")');
    expect(read(SCREEN)).toContain('DeviceEventEmitter.addListener("settings:showBioEditor"');
  });

  it("the avatar menu keeps the NFT choice and the pending avatar", () => {
    const hero = read(HERO);
    expect(hero).toContain("<WalletNftAvatarPicker");
    expect(hero).toContain("pendingFileUri: pendingAvatarFile");
    expect(hero).toContain("<ProfileCoverHero");
  });

  it("the hero has no buttons: every edit is on the + menu", () => {
    const hero = read(HERO);
    // MUTATION: the Edit photo / Edit bio buttons drawn again under the identity.
    expect(hero).not.toMatch(/ProfileCoverActions|"Edit photo"|"Edit bio"/);
    // The own avatar is the large, centred one, and gathers into the title on scroll.
    expect(hero).toMatch(/avatarSize=\{OWN_HERO_AVATAR_SIZE\}\s*align="center"/);
    expect(hero).toContain("avatarCollapse={titleCollapse}");
    // The three profile states keep their names.
    for (const id of [
      "profile-owner-key-lost",
      "profile-escrow-update-app",
      "profile-own-blob-unreadable",
    ]) {
      expect(hero).toContain(`testID="${id}"`);
    }
    expect(hero).toContain('testID="own-profile-card"');
  });

  it("Settings draws no card: the cover hero, and the own avatar goes into the title", () => {
    const screen = read(SCREEN);
    expect(read(HERO)).not.toMatch(/<ProfileIdentityCard\b/);
    expect(screen).not.toMatch(/<ProfileIdentityCard\b|<ProfileCompactTitle\b|compactTitle=/);
    expect(screen).toMatch(/titleAvatar=\{\s*user \? \(\s*<OwnTitleAvatar\b/);
    expect(screen).toMatch(/scrollY=\{scroll\.scrollY\}/);
    // The name never goes into the bar: the title avatar takes no name.
    const title = read("src/features/settings/components/ProfileHero/OwnTitleAvatar.tsx");
    expect(title).not.toMatch(/<Text\b/);
  });
});
