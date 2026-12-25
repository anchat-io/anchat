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
  or `group_invitation`), counted in `<accountId>.badge.json` beside `told_through`
  (`{"baseAt":N,"told":M}`, written only by the extension, under an exclusive `flock`). A `baseAt`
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

One file per account: `<accountId>.bin` in a `notify-directory/` directory. `accountId` is the
internal **userId** (the account the wake's tag `t` maps to), matching `[A-Za-z0-9_-]{1,64}`.

```
byte 0        format version = 0x01
bytes 1..12   AES-GCM nonce (12 bytes)
bytes 13..    ciphertext || 16-byte tag
```

- AES-256-GCM. **Additional authenticated data = the UTF-8 bytes of `accountId`**: a file moved
  under another account's name does not open.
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
- File: `<App Group container>/notify-directory/<accountId>.bin`, protection
  `completeUntilFirstUserAuthentication`, excluded from backup.
- The container is **shared with the Share Extension** (expo-share-intent, same group): the
  share's files are the regular, non-hidden FILES at the container's root, and the app deletes them
  once taken (`sweepShareInbox`). Nothing else may be written at the root, and the directory above
  stays a subdirectory.
- Key: one 256-bit AES key **per account** in the keychain, class `kSecClassGenericPassword`,
  `kSecAttrService` = `io.anchat.notify.directory.v1`, `kSecAttrAccount` = `accountId`,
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
compiled into both). Per account (the account the wake's tag maps to, `[A-Za-z0-9_-]{1,64}`):

**Secrets**, one keychain item in the shared group: `kSecClassGenericPassword`,
`kSecAttrService` = `io.anchat.notify.peek.v1`, `kSecAttrAccount` = `accountId`,
`kSecAttrAccessGroup` = the keychain group above, not synchronizable,
`kSecAttrAccessible` = `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (by design:
a push-woken, locked extension reads them after the first unlock since boot). The value is
UTF-8 JSON:

```json
{ "v": 1,
  "peekSeed": "<base64, 32 bytes: the Ed25519 seed of the peek key>",
  "ring": [ { "keyId": "<base64, 4 bytes>", "x25519Secret": "<base64, 32>", "mlkemSeed": "<base64, 64: the FIPS 203 seed>" } ] }
```

`ring` is the delivery key ring: the current key first, then the previous one while it is inside
its retention (a sender with an older roster seals to it). The ML-KEM secret is the 64-byte seed,
the form the device stores it in; it is mapped onto the core's `DeliveryRingKey` in
`peekShare.ts` (app) and `CoreDepositPeek.swift` (extension) only.

**Non-secrets**, `<App Group container>/notify-peek/<accountId>.json`, protection
`completeUntilFirstUserAuthentication`, excluded from backup:

```json
{ "v": 1, "mailboxId": "<32 lowercase hex>", "peekUrl": "https://<gateway>/v1/invoke/<namespace>/mailbox-peek" }
```

**`told_through`**, `<App Group container>/notify-peek/<accountId>.told.json`:
`{"mailboxId":"…","seq":N}`. ONE fact, written by the app after every change of its mailbox cursor
(`mailbox_state_changed`, emitted after the transaction commits) and by the extension after it told:
under an exclusive `flock`, it only moves forward, and a record of another mailbox is replaced (a
position of one mailbox says nothing of another's). The extension peeks after it.

**The told feed position**, `<App Group container>/notify-peek/<accountId>.feed`: the newest
position of the account's own feed (`user/<accountId>/feed`) the extension told a `message.new` of,
as decimal ASCII digits, nothing else (a number, not a name). Written only by the extension after a
catch-up that read and posted everything (`advanceFeedToldThrough`: forward only, under an
exclusive `flock`); read by it to know where to catch up from (`feedToldThrough`; no file: none
recorded, the wake's own item alone; a file that holds no position throws). APNs keeps one
notification for a device it cannot reach, so the catch-up tells what the kept one stands for.

Written in the afterCommit of whatever changes them (the mailbox registered, the cursor moved, a
renewal that rotates the delivery key adopted), never on a timer. Erased with the account's
directory (`erase` / `eraseAll` of the module); the peek key's own copy goes with the wrap key.
A `v` the reader does not know, a key of the wrong length or a peek URL that is not https is an
error: the extension then keeps the placeholder and says why.

## Android

`NotificationDirectoryStore.kt` (`modules/anchat-notify`), file in `Context.noBackupFilesDir`,
key in the `AndroidKeyStore` under alias `anchat_notify_directory_v1_<accountId>` (AES-256,
GCM, no user authentication so it opens while the phone is locked). The composer calls
`WakeDirectory.load(ctx, account)`, the account the wake's tag maps to.

### The told feed position

Beside the account's directory, `noBackupFilesDir/notify-directory/<accountId>.feed`: the newest
position of the account's own feed (`user/<accountId>/feed`) this phone told a notification of,
as decimal ASCII digits, nothing else (a number, not a name: not sealed). Written by the position
task (`wakePositionTask.ts`, `advanceFeedToldThrough`: forward only, temp file and rename) after it
caught a `message.new` wake's feed up; read by it to know where to catch up from
(`feedToldThrough`; no file: none recorded, the wake's own item alone; a file that holds no
position throws). Erased with the directory (`erase`, `eraseAll`), and listed by `listAccounts`
for the launch sweep. The iPhone's extension keeps its own (`<accountId>.feed`, "The peek share").

### Sealed records (`sealRecord` / `openRecord`)

Small records of this phone that must not be plaintext at rest use the directory's seal: the
same format `0x01 | iv(12) | ciphertext | tag(16)`, AES-256-GCM under a non-exportable Android
Keystore key with no user authentication. Each record has its own name: its key's alias is
`anchat_notify_directory_v1_<name>` (this store's prefix), and the name's UTF-8 bytes are bound
in as additional authenticated data. The store seals and opens bytes; the file is the caller's.
`openRecord` says whether a record that does not open never will (`permanent`: unknown format,
key gone, bad tag) or the Keystore failed this once.

Today there is one: `call-declines`, the notification's pending call declines
(`CallDeclineLedger`, anchat-ntfy), at most 16 entries, none older than 24 h. It lives at
`noBackupFilesDir/call-declines.bin`, outside `notify-directory/`, so the launch sweep of
directories (`listAccounts`) does not take it for an account. A record that never opens is
deleted at once; one the Keystore failed on is kept for the next read, until its file is older
than 24 h or an account is erased, when it goes whole with its key. Its entries are erased with
their account at sign-out, Forget, Vanish, device removal, and at launch for an account no
longer on the phone (`sweepFilesOfUnknownAccounts`). An account's erase also takes the entries
that name no account (a ring declined before the first unlock); the launch sweep leaves those.
When an erase leaves none, the file and then the key go; a ledger emptied by a sent or expired
decline loses its file only. `eraseAll` destroys its key with every directory's (by prefix);
the file left behind opens no more and is deleted at the next read.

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
