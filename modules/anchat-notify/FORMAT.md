# Notification directory: file format and key lookup

What the push composers read to name a content-free wake: the Android ntfy service
(`modules/anchat-ntfy`, `WakeDirectory.kt`) and the iOS Notification Service Extension.
The app's JS writes it (`src/infrastructure/notify/NotificationDirectoryWriter.ts`); the
composers only read. No composer decrypts a message.

## The plaintext (JSON, UTF-8), `v` = 1

```json
{
  "v": 1,
  "conversations": {
    "<conversationId>": { "kind": "direct" | "group" | "room", "title": "…", "parentGroupId": "…", "mutedUntil": null | "<ISO instant>" }
  },
  "users": { "<userId>": "<display name>" },
  "pendingParticipants": { "<participantId>": "<userId>" },
  "contacts": { "<userId>": { "conversationId": "…", "muted": true | false, "mutedUntil": "<ISO instant>" } },
  "groups": { "<conversationId>": { "name": "…", "muted": true | false, "mutedUntil": "<ISO instant>" } },
  "badgeBase": { "count": 4, "at": 1763035200000 }
}
```

- `kind: "direct"`: `title` is the other person (what the chat list draws). `"group"`: its name,
  or `"Group"` when it has none. `"room"`: the room's name; `parentGroupId` is its group.
  A `message.new` wake for a room names the **parent group** in `conversationId` and the room in
  `roomConversationId`; the device titles it `"<group> · <room>"`.
- `mutedUntil` (optional): this account's mute of the conversation. **Absent = not
  muted**, `null` = muted for ever, an ISO instant = until then (an expired instant means not
  muted: the composer compares it to its clock at the wake, so an expiry never rewrites the
  file). A room is muted when the room or its parent group is. Adding the field needs no `v`
  bump: a reader that does not know it ignores it (and rings, as before). Android and the
  iOS extension compose nothing (iOS: an empty content) for a muted `message.new` / `message.pinned`; a mention does not bypass it.
- `users`: the name every screen draws for that person (`peerDisplayName`): privacy placeholders
  included ("User", "Waiting for their profile", "Profile unavailable", "Deleted Account"). It is
  never a raw username claim. A composer shows these strings as they are.
- `pendingParticipants`: for a `join_request` wake (`participantId`) → the user who asked.
- `contacts` (optional, no `v` bump): one entry per person the account has a DIRECT
  conversation with (the lowest conversation id when two). A `deposit` push names only the
  SENDER of what waits in the mailbox, so the iOS extension judges it by person: `conversationId`
  is the chat a tap opens, `muted` is this device's own mute record of that conversation (the
  server reads none). `muted_until` is respected twice: `muted` is false once the end has passed at
  the write, and `mutedUntil` is present only while the mute has an end, so the extension compares
  it to its own clock at the wake (an expiry never rewrites the file). Absent `contacts` = nobody is
  a contact; a present one that is malformed is an error, never an empty map. A person who is no
  contact (a group's member, a stranger) is not in the map.
- `groups` (optional, no `v` bump): one entry per GROUP conversation the account is in (not a
  DM, not a room), by its conversation id. A GROUP `deposit` names its group in the clear (the
  payload's `group_id`, read by the extension's Rust peek from the opened outer box: no group
  key, no ratchet; an UNTRUSTED hint like the tell and the sender), so the iOS extension judges
  it by group: `name` is what the chat list draws (`name || "Group"`), `muted` and `mutedUntil`
  have a contact's meaning exactly (one rule, `muteOf`). A group the file does not hold is "no
  entry": the deposit is worded as before. Absent `groups` = no group is known; a present one
  that is malformed (an entry without a `name` or `muted`, a `mutedUntil` that is no time) is an
  error, never an empty map. Never a message's text.
- `badgeBase` (optional, iOS only, no `v` bump): the app icon's badge as the app last set it,
  `count` (the unread total, the number `setBadgeCountAsync` got) at `at` (ms since the epoch). A
  `deposit` push carries no count and a server wake's count is not the device's (dropped), so the
  extension sets `content.badge = count + told`, where
  `told` is what it told since `at`: messages, mentions, requests and invitations (not a pin, an
  accepted request or a quiet deposit; for a server wake a told `message.new`, `message_request`
  or `group_invitation`), counted in `account.badge` beside `account.told`
  (`{"account","baseAt","told"}`, sealed, written only by the extension, under an exclusive `flock`). A `baseAt`
  that differs from the directory's `at` is a NEW base and the count starts over. The app rewrites
  the directory on EVERY badge set (`setBadge` in `useNotificationSetup`), even to the same count:
  the new `at` is what resets the extension's count. A quiet push never touches the badge; a file
  with no `badgeBase` leaves the badge as the push arrived; one that is malformed is an error.
  The badge is per account, as the directory is: the app sets it for the active account only.
- `ringKeys` (optional, no `v` bump): `[{"peer_user_id": "…", "key": "<base64, 32 bytes>",
  "generation": N}]`, sorted by peer then generation. The keys a ring push's seal `r` is opened with
  (`src/data/crypto/v2/ringKey.ts`): `K_ring(account→peer)` of every `active` contact, the previous
  generation while the relation's state is younger than 7 days, and the own key (`peer_user_id` = the
  account, generation 0). SECRET: a key lets its holder ring this account by name. Read by the
  iPhone's PushKit handler (`NotificationDirectory.ringKeys`, `RingSeal.swift`) and Android's wake
  dispatch (`WakeDirectory.ringKeys`, `RingSeal.kt`); the extension parses it with the rest and uses
  none of it. An opened ring must name as its caller the `peer_user_id` of the key that opened it. Absent = no ring opens by name; a
  present one that is malformed (no peer, a key that is not 32 bytes, a negative generation) is an
  error, never an empty list.
- `ringMailboxId` (optional): this device's mailbox for the account, 32 lowercase hex. A ring's
  seal binds it (its AAD) and the push names no mailbox, so the opener reads it here. Absent: no ring
  opens; malformed: an error.
- A composer that meets a `v` it does not know treats the directory as unreadable (generic
  notification, and says why in its log). An id that is not in the maps is "no entry": generic
  wording for that type, logged. Never an empty name.
- Keys are sorted, so equal content is equal bytes.

## The file

One directory on a phone: the signed-in account's. The file is `account.bin` in a
`notify-directory/` directory, whichever account it belongs to; no file or key is named for an
account. The sealed text is the account's internal **userId**, a line feed, then the JSON
above. A reader asks for an account and gets nothing when the directory on the phone is
another account's.

```
byte 0        format version = 0x02
bytes 1..12   AES-GCM nonce (12 bytes)
bytes 13..    ciphertext || 16-byte tag
```

- AES-256-GCM. **Additional authenticated data = the UTF-8 bytes of `anchat-notify-directory-v2`.**
- iOS: bytes 1.. are exactly CryptoKit's `AES.GCM.SealedBox.combined`
  (`SealedBox(combined: file.dropFirst())`).
- Android: written with a Keystore-generated IV; layout identical.
- A file that exists and does not open is an error to say (log the reason), not an empty
  directory; the composer then shows its generic notification.

## iOS: where the file and the key are

`modules/anchat-notify/ios/NotificationDirectoryStore.swift` has **no ExpoModulesCore import**:
add that file to the extension target and call it. `NotificationDirectoryStore.read(accountId:)`
returns the JSON or `nil` (none written) or throws `StoreError.unreadable(reason)`.

- Both ids come from the main bundle's Info.plist, so **the extension's Info.plist must carry the
  same two keys the app's does** (app.config.js writes them for the app):
  - `AnchatNotifyAppGroup` = `group.<bundle id>`: `group.<app id>.dev` / `group.<app id>`.
  - `AnchatNotifyKeychainGroup` = `$(AppIdentifierPrefix)<bundle id>.notify`.
- **Entitlements of the extension** (the app's are set by app.config.js):
  - `com.apple.security.application-groups` = [`group.<bundle id>`]
  - `keychain-access-groups` = [`$(AppIdentifierPrefix)<bundle id>.notify`]
  (the app lists its own `$(AppIdentifierPrefix)<bundle id>` group first, then this one.)
- File: `<App Group container>/notify-directory/account.bin`, protection
  `completeUntilFirstUserAuthentication`, excluded from backup.
- The container is **shared with the Share Extension** (expo-share-intent, same group): the
  share's files are the regular, non-hidden FILES at the container's root, and the app deletes them
  once taken (`sweepShareInbox`). Nothing else may be written at the root, and the directory above
  stays a subdirectory.
- Key: one 256-bit AES key for the directory in the keychain, class `kSecClassGenericPassword`,
  `kSecAttrService` = `io.anchat.notify.directory.v1`, `kSecAttrAccount` = `account`,
  `kSecAttrAccessGroup` = the keychain group above, `kSecAttrSynchronizable` = false,
  `kSecAttrAccessible` = `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. A locked,
  push-woken extension reads it after the first unlock since boot; before that the read fails
  and the extension shows the placeholder.
- The key is deleted with the file (a cryptographic erase).

## The peek share (iOS only)

What the iPhone extension needs to say what a `deposit` push carries: it reads the device's
mailbox with a key of its own (`mailbox.peek`, no session) and opens the OUTER layer of each
deposit in the Rust core. The app writes it (`PeekShareWriter.ts` → `writePeekShare`,
`advanceToldThrough`), the extension reads it (`PeekShareStore.swift`, no ExpoModulesCore import,
compiled into both). For the signed-in account:

**One keychain item** in the shared group, `kSecAttrService` = `io.anchat.notify.peek.v1`,
`kSecAttrAccount` = `account`, after first unlock, this device only. Its value is
`{"v":2,"account":"<userId>","public":{"v":1,"mailboxId":"…","peekUrl":"…"},"secrets":{…}}`:
the mailbox id and the peek URL are kept with the secrets, never in a file.
(`kSecAttrAccessGroup` = the keychain group above, not synchronizable,
`kSecAttrAccessible` = `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` by design: a
push-woken, locked extension reads it after the first unlock since boot.) `secrets` is:

```json
{ "v": 1,
  "peekSeed": "<base64, 32 bytes: the Ed25519 seed of the peek key>",
  "ring": [ { "keyId": "<base64, 4 bytes>", "x25519Secret": "<base64, 32>", "mlkemSeed": "<base64, 64: the FIPS 203 seed>" } ] }
```

`ring` is the delivery key ring: the current key first, then the previous one while it is inside
its retention (a sender with an older roster seals to it). The ML-KEM secret is the 64-byte seed,
the form the device stores it in; it is mapped onto the core's `DeliveryRingKey` in
`peekShare.ts` (app) and `CoreDepositPeek.swift` (extension) only.

**Three small records** beside it in `notify-peek/`, each sealed with the directory's key
(`0x02 | nonce(12) | ciphertext | tag(16)`, additional data `anchat-notify-peek-v2:<kind>`),
each naming its account inside the seal and updated under an exclusive `flock`:
`account.told` (`{"account","mailboxId","seq"}`: `told_through`, written by the app and by the
extension, forward only, a record of another mailbox replaced), `account.badge`
(`{"account","baseAt","told"}`, written by the extension) and `account.feed`
(`{"account","seq"}`, written by the extension, forward only). A record that does not open
under the key, or is another account's, reads as none and is replaced by the next write.

Written in the afterCommit of whatever changes them (the mailbox registered, the cursor moved, a
renewal that rotates the delivery key adopted), never on a timer. Erased with the account's
directory (`erase` / `eraseAll` of the module); the peek key's own copy goes with the wrap key.
A `v` the reader does not know, a key of the wrong length or a peek URL that is not https is an
error: the extension then keeps the placeholder and says why.

## Android

`NotificationDirectoryStore.kt` (`modules/anchat-notify`), file in `Context.noBackupFilesDir`,
key in the `AndroidKeyStore` under alias `anchat_notify_directory_v1_.account` (AES-256,
GCM, no user authentication so it opens while the phone is locked). The composer calls
`WakeDirectory.load(ctx, account)`, the account the wake's tag maps to.

### The told feed position

The newest position of the account's own feed this phone told a notification of is a sealed
record of the phone (`feed-told`, `noBackupFilesDir/feed-told.bin`, "Sealed records" below),
`{"v":1,"account":"<userId>","seq":N}`: forward only, a record of another account replaced,
erased with its account.

### Sealed records (`sealRecord` / `openRecord`)

Small records of this phone that must not be plaintext at rest use the directory's seal: the
same format `0x01 | iv(12) | ciphertext | tag(16)`, AES-256-GCM under a non-exportable Android
Keystore key with no user authentication. Each record has its own name: its key's alias is
`anchat_notify_directory_v1_<name>` (this store's prefix), and the name's UTF-8 bytes are bound
in as additional authenticated data. The store seals and opens bytes; the file is the caller's.
`openRecord` says whether a record that does not open never will (`permanent`: unknown format,
key gone, bad tag) or the Keystore failed this once.

Each record is one file in `noBackupFilesDir`, named for the record, never for an account, a
call or a time:

| Record | File | What it holds | Kept |
|---|---|---|---|
| `call-declines` | `call-declines.bin` | the notification's pending call declines (`CallDeclineLedger`), at most 16 | 24 h |
| `ring-memory` | `ring-memory.bin` | the caller of each ring this phone showed, and each ring's end that came before its ring (`RingMemory`) | 90 s after its last write |
| `call-action` | `call-action.bin` | an Accept or Open pressed on the incoming-call notification, with its ring, until the app takes it | 120 s |
| `message-tap` | `message-tap.bin` | a tapped message notification's conversation and account, until the app takes it | 300 s |
| `wake-state` | `wake-state.bin` | the account the wake dispatch works for, and the title a notification takes when the directory has no name | until the account leaves |
| `push-subscription` | `push-subscription.bin` | the direct build's push server and topic | until the subscription stops |
| `feed-told` | `feed-told.bin` | the account's told feed position | until the account leaves |
| `log-tag` | `log-tag.bin` | this phone's key for the short tags that stand for call ids in logs (32 random bytes) | while an account is signed in |

All of them live outside `notify-directory/`, so the launch sweep of directories
(`listAccounts`) does not take one for an account.

The records other than `call-declines` and `log-tag` are read once per process and then served from
memory; a write changes memory at once and the file follows (on a
background thread when the writer is the main thread or a ring). A record past its time is
deleted, not only ignored: when it is read, on a timer, and at every start of the process, wake
and app launch, by its file's age, without opening it. Before the phone's first unlock nothing
is read or written. A seal that fails writes nothing.

A record that never opens (unknown format, key gone, bad tag) is deleted at once. One the
Keystore failed on this once: `ring-memory`, `call-action` and `message-tap` are dropped;
`wake-state` and `push-subscription` are kept and read again at the next use (losing them would
stop pushes); `call-declines` is kept until its file is older than 24 h or an account is erased.

Erase. An account's sign-out, Forget, Vanish and device removal erase its entries
(`eraseCallDeclines`, `erasePhoneRecords`): the declines, the Accept and the tap that name it or
name no account, the whole ring memory, the active account when it is that account, and the
subscription with it. The launch sweep (`sweepFilesOfUnknownAccounts`) erases what belongs to an
account no longer on the phone and leaves what names no account. When an erase leaves a record
empty, its file and then its key go. `eraseAll` destroys every record's key with the
directories' (by prefix); a file left behind opens no more and is deleted at the next read.

On iPhone, the log-tag key is one keychain item `io.anchat.log-tag.v1` / `key`, shared group, this device only.

## The push tag table

No wake names an account (a deposit's, a ring's and every other
wake's): each carries `t`, the phone's tag for one account's mailbox
(`src/data/crypto/v2/pushTag.ts`). The phone keeps ONE table for all its accounts, written whole
by `PushTopicKeeper` (JS, `writePushTags`) and read by the composers to map `t` to an account:

```json
{ "v": 1, "tags": { "<16 lowercase hex>": "<accountId>" } }
```

Sealed as the directory is (`0x01 | nonce(12) | ciphertext | tag(16)`, AES-256-GCM, additional
data `anchat-push-tags-v1`). iOS: `PushTagStore.swift`, file `push-tags.table` in the
directory's App Group folder (not `.bin`: every `.bin` there is read as an account), key in the
shared keychain group under service `io.anchat.notify.pushtags.v1`, account `tags`. Android:
`PushTagStore.kt`, `noBackupFilesDir/push-tags/table.bin`, Keystore alias
`anchat_push_tags_v1`. A tag the table does not hold is `push.tag_unknown`: the iPhone keeps the
placeholder, Android acts on nothing. `eraseAll` erases it; a single account's erase leaves its
tags until the next write drops them (they then map to an account with no share: placeholder).

## Erase

Everywhere per-account files are erased (`eraseAccountFiles`: Forget, Vanish, duress, the owed
erase), on every sign-out (`logoutAndForget`), when a device is removed (the stopped-device
quiesce), and at launch for an account no longer on the device
(`sweepFilesOfUnknownAccounts`). Each deletes the file and the key. After an erase the
extension finds no file: generic notification.

## What earlier builds left

A build before this layout named these files and keys by the account's id
(`<userId>.bin`, `<userId>.feed`, `<userId>.json`, `<userId>.told.json`,
`<userId>.badge.json`; key alias and keychain account = the id) and kept the mailbox id, the
positions and the badge counter in the clear. A reader that finds nothing in the new place
reads the old one, unchanged. The app's next write of the directory and of the share, and the
first write of each small record, put the new form in place and delete the old.
