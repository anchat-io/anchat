/**
 * The friend QR: the link the showing device puts in the
 * code, the route a scan or an opened link lands on, and the request a scan
 * becomes.
 *
 *   <scheme>://friend?u=<user id>&v=<device id>&i=<door id>&x=<expires_min>&d=<token>&s=<secret>&f=<fingerprint>
 *
 * `f` is the showing account's fingerprint (`friendQrFingerprint`, base64url of
 * its 30 bytes): what the scanner verifies the contact by (`verifyFriendQr.ts`).
 *
 * `v`, `i` and `x` are beyond the pinned `u`, `d`, `s`: the scanner records the
 * door (id, expiry, the device whose door it is) in its contact record, and
 * reading them out of an Orama token would bind the client to the token's
 * internal layout. Each field is checked; a link that does not read is refused
 * by name, never half-used.
 *
 * The link is a query string on the host `friend`, so the router opens it as the
 * route `/friend` with these six parameters (`src/app/friend/index.tsx`) — a scan
 * inside the app goes to the same route, so there is ONE way a code becomes a
 * request: the confirm screen, and only when the person presses its button.
 */
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { requestDm, type RequestDmDeps } from "@/core/use-cases/dm/requestDm";
import { readFriendQrFingerprint } from "./verifyFriendQr";

export interface FriendQr {
  userId: string;
  deviceId: string;
  door: HandedDoor;
  secret: string;
  /** The showing account's fingerprint, base64url. */
  fingerprint: string;
}

/** The seven parameters, in the order the link writes them. */
export const FRIEND_QR_PARAMS = ["u", "v", "i", "x", "d", "s", "f"] as const;
export type FriendQrParam = (typeof FRIEND_QR_PARAMS)[number];

function friendQrQuery(qr: FriendQr): string {
  return new URLSearchParams({
    u: qr.userId,
    v: qr.deviceId,
    i: qr.door.door_id,
    x: String(qr.door.expires_min),
    d: qr.door.token,
    s: qr.secret,
    f: qr.fingerprint,
  }).toString();
}

/** What the code shows: a link a camera app opens in the build that drew it. */
export function friendQrUrl(qr: FriendQr, scheme: string): string {
  return `${scheme}://friend?${friendQrQuery(qr)}`;
}

/** The in-app route of the confirm screen for a scanned code. */
export function friendQrRoute(qr: FriendQr): string {
  return `/friend?${friendQrQuery(qr)}`;
}

export type FriendQrParse = { kind: "qr"; qr: FriendQr } | { kind: "malformed"; field: string };

/** The six parameters, however they arrived (a scanned link, a route's search params). */
export function parseFriendQrParams(get: (name: FriendQrParam) => string | null): FriendQrParse {
  const u = get("u");
  const v = get("v");
  const i = get("i");
  const x = get("x");
  const d = get("d");
  const s = get("s");
  const f = get("f");
  if (!u) return { kind: "malformed", field: "u" };
  if (!v) return { kind: "malformed", field: "v" };
  if (!i || !/^[0-9a-f]{32}$/.test(i)) return { kind: "malformed", field: "i" };
  if (!x || !/^[0-9]+$/.test(x)) return { kind: "malformed", field: "x" };
  if (!d) return { kind: "malformed", field: "d" };
  if (!s || !/^[0-9a-f]{32}$/.test(s)) return { kind: "malformed", field: "s" };
  // MUTATION: a code without its fingerprint accepted — the in-person
  // verification silently dropped.
  if (!f || !readFriendQrFingerprint(f)) return { kind: "malformed", field: "f" };
  return {
    kind: "qr",
    qr: {
      userId: u,
      deviceId: v,
      door: { door_id: i, token: d, expires_min: Number(x) },
      secret: s,
      fingerprint: f,
    },
  };
}

/** A scanned text: `field: "link"` when it is not a friend link at all. */
export function parseFriendQr(text: string): FriendQrParse {
  const at = text.indexOf("://friend?");
  if (at <= 0) return { kind: "malformed", field: "link" };
  const q = new URLSearchParams(text.slice(at + "://friend?".length));
  return parseFriendQrParams(name => q.get(name));
}

/**
 * The scanner's half: a DM request through the QR's door, carrying the code's
 * secret, and this account's fingerprint when the scan verified the
 * code's owner, so the showing device verifies the scanner too. The showing
 * device accepts it at once when the secret is one it drew; nothing else is
 * asked of the person on either side.
 *
 * It asks no tier, on purpose: a code shown in person is
 * the owner's consent, so it crosses the contact rule (see the accept in
 * `applyIncomingRequest`, requestDm.ts).
 */
export function requestByFriendQr(
  qr: FriendQr,
  deps: RequestDmDeps,
  /** This account's fingerprint, sent only when the scan's check matched. */
  ownFingerprint: string | null,
  /** `startOver`: the person confirmed ending a friendship this phone cannot show. */
  opts: { startOver?: boolean } = {},
) {
  return requestDm(
    {
      ...(opts.startOver === true ? { startOver: true } : {}),
      peerUserId: qr.userId,
      door: {
        via: "qr",
        door: qr.door,
        issuerDevice: qr.deviceId,
        friendSecret: qr.secret,
        ...(ownFingerprint === null ? {} : { friendFp: ownFingerprint }),
      },
    },
    deps,
  );
}
