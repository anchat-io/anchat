/**
 * This device's own seal in a test (the Keychain-held key every own copy is sealed under in the
 * app, `ownSealOf`): a marked base64 of the bytes, opened back. A string it did not make does
 * not open (a kept row that does not open is dropped by name).
 */
export const plainOwnSeal = {
  seal: async (bytes: Uint8Array): Promise<string> =>
    `own-sealed:${Buffer.from(bytes).toString("base64")}`,
  open: async (sealed: string): Promise<Uint8Array> => {
    if (!sealed.startsWith("own-sealed:")) throw new Error("not sealed under this device's seal");
    return new Uint8Array(Buffer.from(sealed.slice("own-sealed:".length), "base64"));
  },
};
