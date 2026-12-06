/**
 * The AsyncStorage key of the list naming every persisted group key in the
 * Keychain — the ONLY index of them (expo-secure-store cannot enumerate). Its
 * own module so the teardown sweeps can protect it without loading KeyStore.
 */
export const GROUP_KEY_LIST_KEY = "@anchat:group-key-list";
