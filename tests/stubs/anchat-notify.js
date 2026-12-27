/**
 * In-memory anchat-notify. The real module seals a file per
 * account (Android Keystore / App Group + shared keychain) and cannot load under
 * Node. A spec needs what the module is asked for: which account's directory was
 * written with what, which were erased, and a way to make a call fail.
 */
const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require("node:crypto");

const directories = new Map(); // accountId -> json
const peekShares = new Map(); // accountId -> { publicJson, secretsJson }
const toldThrough = new Map(); // accountId -> { mailboxId, seq } (never moves back, as the native one)
const pushTags = { json: null }; // the last tag table written, replaced whole
const calls = [];
// What the native ring handler traced (`takeRingOutcomes` hands them over once).
const ringOutcomes = [];
let failNext = null; // null = behave; string = reject the next call with this message

// The phone's log tag key, with the native life: made when a directory is written, gone with the
// last directory's erase and with erase-all. `#nokey` while there is none.
const logTag = { key: null, asked: [] };

function logTagOf(id) {
  logTag.asked.push(id);
  if (logTag.key === null) return "#nokey";
  const bytes = Buffer.from(id, "utf8").map(b => (b >= 0x41 && b <= 0x5a ? b + 0x20 : b));
  return (
    "#" + createHmac("sha256", logTag.key).update(bytes).digest().subarray(0, 5).toString("hex")
  );
}

function enter(call) {
  calls.push(call);
  if (failNext !== null) {
    const message = failNext;
    failNext = null;
    return Promise.reject(new Error(message));
  }
  return null;
}

module.exports = {
  __esModule: true,
  writeNotificationDirectory: (accountId, json) =>
    enter({ call: "write", accountId }) ??
    Promise.resolve().then(() => {
      directories.set(accountId, json);
    }),
  // The erase of the account takes what the extension is shared with it, as the native one does.
  eraseNotificationDirectory: accountId =>
    enter({ call: "erase", accountId }) ??
    Promise.resolve().then(() => {
      directories.delete(accountId);
      peekShares.delete(accountId);
      toldThrough.delete(accountId);
    }),
  eraseAllNotificationDirectories: () =>
    enter({ call: "eraseAll" }) ??
    Promise.resolve().then(() => {
      directories.clear();
      peekShares.clear();
      toldThrough.clear();
    }),
  writePeekShare: (accountId, publicJson, secretsJson) =>
    enter({ call: "writePeekShare", accountId }) ??
    Promise.resolve().then(() => {
      peekShares.set(accountId, { publicJson, secretsJson });
    }),
  advanceToldThrough: (accountId, mailboxId, seq) =>
    enter({ call: "advanceToldThrough", accountId, mailboxId, seq }) ??
    Promise.resolve().then(() => {
      const current = toldThrough.get(accountId);
      const base = current && current.mailboxId === mailboxId ? current.seq : 0;
      toldThrough.set(accountId, { mailboxId, seq: Math.max(base, seq) });
    }),
  writePushTags: json =>
    enter({ call: "writePushTags" }) ??
    Promise.resolve().then(() => {
      pushTags.json = json;
    }),
  // The ring seal's AEAD: ChaCha20-Poly1305 (RFC 8439), as CryptoKit and javax.crypto do it
  // on a phone; here Node's own. Base64 in and out, the bridge's form. Not routed through `enter`:
  // it is a pure function on the phone too, and a spec that fails a write must not fail a seal.
  ringAeadSeal: (keyB64, nonceB64, aadB64, plainB64) =>
    Promise.resolve().then(() => {
      const c = createCipheriv(
        "chacha20-poly1305",
        Buffer.from(keyB64, "base64"),
        Buffer.from(nonceB64, "base64"),
        {
          authTagLength: 16,
        },
      );
      c.setAAD(Buffer.from(aadB64, "base64"), {
        plaintextLength: Buffer.from(plainB64, "base64").length,
      });
      const body = Buffer.concat([c.update(Buffer.from(plainB64, "base64")), c.final()]);
      return Buffer.concat([body, c.getAuthTag()]).toString("base64");
    }),
  ringAeadOpen: (keyB64, nonceB64, aadB64, sealedB64) =>
    Promise.resolve().then(() => {
      const sealed = Buffer.from(sealedB64, "base64");
      if (sealed.length < 16) return null;
      const d = createDecipheriv(
        "chacha20-poly1305",
        Buffer.from(keyB64, "base64"),
        Buffer.from(nonceB64, "base64"),
        {
          authTagLength: 16,
        },
      );
      d.setAAD(Buffer.from(aadB64, "base64"), { plaintextLength: sealed.length - 16 });
      d.setAuthTag(sealed.subarray(sealed.length - 16));
      try {
        return Buffer.concat([
          d.update(sealed.subarray(0, sealed.length - 16)),
          d.final(),
        ]).toString("base64");
      } catch {
        return null;
      }
    }),
  takeRingOutcomes: () => Promise.resolve(ringOutcomes.splice(0)),
  __ringOutcomes: ringOutcomes,
  __pushTags: pushTags,
  __peekShares: peekShares,
  __toldThrough: toldThrough,
  listNotificationDirectoryAccounts: () =>
    enter({ call: "list" }) ?? Promise.resolve([...directories.keys()]),
  // The tag this phone writes an id as in its logs: Node's HMAC under the key above. Not routed
  // through `enter`: a log line is synchronous on the phone too, and a spec that fails a write
  // must not fail a log line.
  logTagOf,
  // Every id asked, in order; and the key, set to a vector's in a spec (a Buffer, or null).
  __logTagAsked: logTag.asked,
  __setLogTagKey: key => {
    logTag.key = key;
  },
  __directories: directories,
  __calls: calls,
  __failNext: message => {
    failNext = message;
  },
  __reset: () => {
    directories.clear();
    peekShares.clear();
    toldThrough.clear();
    pushTags.json = null;
    logTag.key = null;
    logTag.asked.length = 0;
    ringOutcomes.length = 0;
    calls.length = 0;
    failNext = null;
  },
};
