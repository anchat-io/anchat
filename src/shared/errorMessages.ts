/**
 * User-facing error messages — single source of truth.
 *
 * TWO LAYERS, always:
 *   1. A short, plain, action-oriented MESSAGE for the user. Never HTTP codes,
 *      stack traces, SDKError, "rqlite"/"JWT"/"CID", RPC op names, or raw
 *      `error.message`.
 *   2. A stable, short CODE (e.g. "UPL-001") shown discreetly next to the
 *      message. The CODE identifies WHERE the failure happened so support can
 *      map a user report to the exact code path. The full technical error goes
 *      to `logger` only — never to the screen.
 *
 * The CODE is fixed per call-site (it is the site's identity). `humanizeError`
 * may refine the MESSAGE when the underlying error matches a well-known
 * cross-cutting shape (offline, wallet locked, wrong password, …) — but the
 * CODE always stays the site's code, so support still knows the location.
 *
 * Do NOT scatter ad-hoc `error.message` into Alerts/screens. Route through here.
 */

import { StorageSessionMissingError, isSessionMissing } from "@/auth/sessionMissing";
import type { DbKeyFailure } from "@/infrastructure/db/dbKey";
import {
  fileTooLargeLimitOf,
  REFUSED_NOT_A_PARTICIPANT,
  REFUSED_ROOM_READ_ONLY,
  SEND_REFUSED,
} from "@/shared/sendFailure";
import { MAX_FILE_BYTES } from "@/features/subscription/constants";
import type { Tier } from "@/features/subscription/types";
import { deviceLimitOf, deviceLimitText, isDeviceLimit } from "@/shared/deviceLimit";
import { EDIT_REFUSED } from "@/shared/editState";
import {
  AttachmentAccountChangedError,
  AttachmentNotSavedError,
  AttachmentTooLargeError,
  AttachmentUnreadableError,
} from "@/shared/attachmentErrors";

export interface FriendlyError {
  /** Short, plain, action-oriented copy for the user. */
  message: string;
  /** Stable support code, e.g. "UPL-001". Identifies the failing code path. */
  code: string;
  /** Whether a retry is worthwhile (advisory for UI). */
  retryable?: boolean;
}

/**
 * Support registry: CODE → what failed + where. This is the canonical list the
 * support team uses to locate a reported error. Keep it in sync when you add a
 * new coded site. `pnpm error-codes` (or reading this object) prints the table.
 */
export const ERROR_CODES: Record<string, { summary: string; where: string }> = {
  // App / bootstrap
  "APP-001": {
    summary: "App failed to start (DB/SDK init)",
    where: "BootstrapProvider global error screen",
  },
  "APP-002": {
    summary: "Local database / setup problem",
    where: "cross-cutting (no such table / database)",
  },
  // The account's database refused to open
  "DB-001": {
    summary: "Database key lost: the file is on the phone, its key is not (db.key_lost)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-002": {
    summary: "Database key does not open the file (db.key_wrong)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-003": {
    summary: "Database is a plain SQLite file, refused (db.plaintext_refused)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-004": {
    summary: "This build's SQLite is not SQLCipher (db.cipher_missing)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-005": {
    summary: "The database key this build derived is malformed (db.key_refused)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-006": {
    summary: "Database written under at-rest layout 1, refused (atrest.layout_unsupported)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-007": {
    summary:
      "History key lost: the history is on the phone, its key is not (atrest.history_key_lost)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-008": {
    summary: "History key does not open the inbox secret (atrest.history_key_wrong)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  "DB-009": {
    summary:
      "Database stopped part-way along the migrations retired on 30/11, refused (db.layout_behind_baseline)",
    where: "DatabaseRefusedScreen (AuthProvider)",
  },
  // The phone store (what the app keeps outside any account) refused to open
  "DB-010": {
    summary:
      "Phone store key lost: the file is on the phone, its key is not (phone_store.key_lost)",
    where: "PhoneStoreRefusedScreen (PhoneStoreGate)",
  },
  "DB-011": {
    summary: "Phone store key does not open the file (phone_store.key_wrong)",
    where: "PhoneStoreRefusedScreen (PhoneStoreGate)",
  },
  "DB-012": {
    summary: "Phone store key item is not 32 bytes (phone_store.key_malformed)",
    where: "PhoneStoreRefusedScreen (PhoneStoreGate)",
  },
  "DB-013": {
    summary: "Phone store is a plain SQLite file, refused (db.plaintext_refused)",
    where: "PhoneStoreRefusedScreen (PhoneStoreGate)",
  },
  "DB-014": {
    summary:
      "Phone store did not open and kept failing past the gate's wait: not the lock, not a refusal (carry-over, file, disk, journal, stall; the code is in the log)",
    where: "PhoneStoreFailedScreen (PhoneStoreGate)",
  },
  // Auth / onboarding
  "AUTH-002": {
    summary: "Signature / verification failed",
    where: "cross-cutting (SIWE signature)",
  },
  "AUTH-010": {
    summary: "Account creation failed",
    where: "UsernameForm create user (humanizeSignupError)",
  },
  "AUTH-011": { summary: "Saving recovery phrase failed", where: "MnemonicStep (onboarding)" },
  "AUTH-012": { summary: "Verifying recovery phrase failed", where: "VerifyRecoveryPhraseStep" },
  "AUTH-013": { summary: "Revealing recovery phrase failed", where: "useSeedReveal (settings)" },
  "AUTH-014": {
    summary: "Recovery phrase invalid (checksum/words)",
    where: "cross-cutting (import)",
  },
  "AUTH-015": { summary: "Private key invalid", where: "cross-cutting (import)" },
  "AUTH-016": { summary: "Username already taken", where: "cross-cutting (signup)" },
  "AUTH-017": {
    summary: "Sign-in expired mid-signup — must restart",
    where: "UsernameForm (onboarding)",
  },
  "AUTH-050": {
    summary:
      "A file could not be loaded: no session to present, nobody signed in (storage read not sent)",
    where:
      "AttachmentBubble, DocumentBubble (StorageSessionMissingError signed_out / AUTH_MISSING)",
  },
  "AUTH-051": {
    summary:
      "A file could not be loaded yet: signed in, but the session's JWT is not live (storage read not sent)",
    where: "AttachmentBubble, DocumentBubble (StorageSessionMissingError no_live_jwt)",
  },
  "AUTH-021": { summary: "Wallet is locked", where: "cross-cutting (wallet not unlocked)" },
  "AUTH-022": { summary: "Wrong password / decrypt failed", where: "cross-cutting (unlock)" },
  "AUTH-030": { summary: "Could not identify the current user", where: "useSettingsFlow" },
  // The session's device key (modules/anchat-device-key)
  "AUTH-040": {
    summary: "The phone has no hardware to hold the device key (Secure Enclave / StrongBox / TEE)",
    where: "sign-in (deviceSessionKey)",
  },
  "AUTH-041": {
    summary: "The device key could not be created, read or used",
    where: "sign-in (deviceSessionKey)",
  },
  "AUTH-042": {
    summary:
      "The gateway revoked this device and AnChat could not erase the account from it (the erase failed; Forget + add makes a new key)",
    where: "sign-in (DEVICE_REVOKED), only when the removal erase failed (refusedSignIn)",
  },
  "AUTH-044": {
    summary: "This build is older than the namespace admits (APP_UPDATE_REQUIRED)",
    where: "AppRefusalBanner (router minimum build, gateway attestation policy)",
  },
  "AUTH-045": {
    summary: "The gateway's attestation refused this device or build (ATTESTATION_INVALID)",
    where: "AppRefusalBanner",
  },
  "AUTH-052": {
    summary:
      "The namespace requires an attestation and this Android phone's Keystore failed to make one too many times in a row (DEVICE_CANNOT_ATTEST)",
    where: "AppRefusalBanner",
  },
  "AUTH-043": {
    summary:
      "The gateway refused this device, or the sign-in message did not name it (DEVICE_KEY_INVALID / _TAKEN / SIGNATURE_INVALID / PENDING / MESSAGE_MISMATCH)",
    where: "sign-in (deviceSessionKey, WalletAuthService.verifySignIn)",
  },
  "AUTH-048": {
    summary:
      "The gateway says this phone was removed, and the proof it gave is not the account's (a statement the account key did not sign, or one for another phone, account or namespace), so nothing was erased",
    where: "sign-in (DEVICE_REVOKED withheld by gatewayRevocation, refusedSignIn)",
  },
  "AUTH-049": {
    summary:
      "The gateway says this phone was removed, and nothing from the account's devices backs it (an operator's or a function's revoke, or an older one), so nothing was erased",
    where: "sign-in (DEVICE_REVOKED withheld by gatewayRevocation, refusedSignIn)",
  },
  "AUTH-046": {
    summary:
      "The gateway holds this phone's session restricted until the namespace admits it (DEVICE_PENDING_APPROVAL; AnChat's own router says DEVICE_PENDING)",
    where: "sign-in and the admission screens (authRpc, GatewayAdmissionPendingError)",
  },
  // Network / download
  "NET-001": {
    summary: "Network unreachable / timeout",
    where: "cross-cutting (offline or gateway down)",
  },
  "NET-002": { summary: "Rate limited (too many requests)", where: "cross-cutting (429)" },
  "LINK-001": { summary: "Tor Browser would not launch", where: "useLinkHandler hand-off" },
  // Finding a person by username (Add friends)
  "SRCH-001": {
    summary: "A username search could not be answered (failure, timeout, offline)",
    where: "humanizeUserSearchError (useUsers.searchUsers, UserSearchModal)",
  },
  "SRCH-007": {
    summary:
      "The username or code searched is this account's own (SEARCH_OWN_ACCOUNT): not a failure",
    where: "humanizeUserSearchError (privateLookup → SearchedOwnAccountError)",
  },
  // SRCH-002 (user.lookup's lookup_budget) is retired with user.lookup.
  "SRCH-003": {
    summary:
      "A private lookup not sent: today's lookup tokens are spent (TokensExhaustedError, LOOKUP_TOKENS_EXHAUSTED)",
    where: "humanizeUserSearchError (privateLookup → TokenWallet.take(lookup))",
  },
  "SRCH-008": {
    summary:
      'A search found someone but could not read their intro door: THIS DEVICE\'s own intro tokens for the UTC day are spent (TokensExhaustedError, INTRO_TOKENS_EXHAUSTED, spent "device": 20 Free, 60 paid, per device since 26/11)',
    where: "humanizeUserSearchError (privateLookup → introDoorReader → TokenWallet.take(intro))",
  },
  "SRCH-009": {
    summary:
      "A search found someone but could not read their intro door: the ACCOUNT's intro tokens for the UTC day are spent (TokensExhaustedError, INTRO_TOKENS_EXHAUSTED, spent \"account\": its cap of 5 × the per-device figure over every device's issuance that day, removed devices included), though this device's own day may not be",
    where: "humanizeUserSearchError (privateLookup → introDoorReader → TokenWallet.take(intro))",
  },
  "SRCH-010": {
    summary:
      "A search found someone but could not read their intro door: the day's intro tokens are spent and the bound is not known (TokensExhaustedError, INTRO_TOKENS_EXHAUSTED, spent null: the day's batch was issued and used up, or a server that does not name the bound refused it); said without claiming either bound",
    where: "humanizeUserSearchError (privateLookup → introDoorReader → TokenWallet.take(intro))",
  },
  // VERIFY_TOKENS_EXHAUSTED (the day's handle-check tokens spent) has no code here
  // on purpose: it is never shown. verifyHandle reads it as "username-unverified" and asks
  // nothing until the wallet's next issuance; a search never spends a verify token.
  "SRCH-004": {
    summary:
      "A private lookup's answer was proved under another key than the pinned directory key (DIRECTORY_PROOF_INVALID)",
    where: "humanizeUserSearchError (privateLookup → finishDirectoryEvaluation)",
  },
  "SRCH-005": {
    summary:
      "A private lookup opened a record that is not the account's: unsigned, signed by an unlisted device, or malformed (INTRO_RECORD_UNSIGNED / INTRO_RECORD_MALFORMED)",
    where: "humanizeUserSearchError (privateLookup → verifyIntroRecord / openIntroRecord)",
  },
  "SRCH-006": {
    summary:
      "This build cannot do a private lookup: no directory key pinned for the namespace, or a record under an unknown cipher suite",
    where: "humanizeUserSearchError (DIRECTORY_KEY_NOT_PINNED, UnsupportedSuiteError)",
  },
  // Upload / attachments
  "UPL-001": { summary: "Attachment send — missing parameters", where: "useSendWithAttachments" },
  "UPL-002": {
    summary: "Attachment send — no encryption key for conversation",
    where: "useSendWithAttachments",
  },
  "UPL-003": { summary: "Storage limit reached", where: "ChatScreen attachment send" },
  "UPL-004": { summary: "Profile avatar upload failed", where: "ProfileHero" },
  "UPL-005": {
    summary:
      "A file over its tier's cap for one file — FREE 50 MB, PREMIUM 100 MB, VIP 500 MB (AttachmentTooLargeError at the tap; TIER_GATE file_too_large from the server)",
    where:
      "humanizeUploadError — the tap (sealForUpload); messageFailureNote (file-too-large:<cap>); useOutboxFailureHandler (attachment.upload-meta)",
  },
  "UPL-006": {
    summary: "The picked file is gone or empty (AttachmentUnreadableError)",
    where: "humanizeUploadError — the tap (sealForUpload)",
  },
  "UPL-007": {
    summary:
      "This phone could not write the sealed file or the sender's own copy (AttachmentNotSavedError)",
    where: "humanizeUploadError — the tap (sealForUpload)",
  },
  // Shared into the app from another app's share sheet
  "SHR-002": {
    summary: "More files were shared than a message holds, or than the open composer has room for",
    where: "ShareIntentHost (the pick), useAttachmentPicker.addSharedAttachments (the composer)",
  },
  "SHR-003": {
    summary: "The share extension / intent could not hand over what was shared (native error)",
    where: "ShareIntentHost (useShareIntent error)",
  },
  "SHR-005": {
    summary: "What was shared can no longer be opened (the sender's read grant expired)",
    where: "ShareIntentHost (useShareIntent error `share_unreadable`)",
  },
  "SHR-004": {
    summary:
      "The chosen chat takes nothing from this account (blocked); what was shared was dropped",
    where: "useAttachmentPicker.addSharedAttachments, ChatInput (shared text)",
  },
  "UPL-010": {
    summary:
      "An uploaded file was not registered: its reservation was missing, expired or for another size, or the stored object was not held or not the size reserved (file_not_stored, stored_size_differs)",
    where: "useOutboxFailureHandler (attachment.upload-meta, attachment.claim)",
  },
  "UPL-011": {
    summary: "The chosen profile picture is too large for the storage (avatar.upload answered 413)",
    where: "useOutboxFailureHandler (avatar.upload)",
  },
  "UPL-012": {
    summary:
      "The chosen profile picture could not be uploaded for good: refused by the storage, or its sealed file is no longer on this phone (avatar.upload)",
    where: "useOutboxFailureHandler (avatar.upload)",
  },
  "UPL-009": {
    summary:
      "The open account changed while an attachment was being prepared (AttachmentAccountChangedError)",
    where: "humanizeUploadError — the tap (sealForUpload)",
  },
  "UPL-008": {
    summary:
      "Attachment not sent: its sealed file is no longer on this phone (attachment-file-lost)",
    where: "messageFailureNote (a FAILED message: client_failed_reason), outbox attachment.upload",
  },
  "UPL-013": {
    summary:
      "Attachment not sent: the server refused the claim of one of its files for good, so the message was never sent (attachment-not-claimed)",
    where:
      "messageFailureNote (a FAILED message: client_failed_reason), outbox attachment.upload (its claim step)",
  },
  "UPL-014": {
    summary:
      "A picture could not be brought within its byte cap at any quality or size the encoder tries (MediaOverCapError, AVATAR_MAX_BYTES / THUMBNAIL_MAX_BYTES)",
    where: "humanizeError — the avatar pick (sealAvatarForUpload, uploadPublicImage)",
  },
  // Group actions
  "GRP-001": { summary: "Approve join request failed", where: "GroupProfileScreen" },
  "GRP-002": { summary: "Reject join request failed", where: "GroupProfileScreen" },
  "GRP-003": { summary: "Group photo update failed", where: "GroupProfileScreen" },
  "GRP-004": {
    summary: "Send join request failed",
    where: "PublicGroupsModal, g/[slug], useOutboxFailureHandler (refused join-request.create)",
  },
  "GRP-006": {
    summary: "Block user/group failed",
    where: "MessageRequestsScreen (block a person or a group)",
  },
  "GRP-007": {
    summary: "Transfer group ownership failed",
    where: "GroupProfileScreen (leave -> transfer)",
  },
  "GRP-008": { summary: "Delete group failed", where: "GroupProfileScreen" },
  "GRP-009": { summary: "Leave group failed", where: "GroupProfileScreen" },
  "GRP-010": {
    summary: "Admission could not be recorded on the group's chain (CHAIN_UNSIGNABLE)",
    where: "useOutboxFailureHandler (participant.add, join-request.approve)",
  },
  "GRP-011": {
    summary: "Admission gave up after losing its chain position repeatedly",
    where: "useOutboxFailureHandler (participant.add, join-request.approve)",
  },
  "GRP-012": {
    summary: "The server refused an admission's chain link (CHAIN_LINK_REFUSED)",
    where: "useOutboxFailureHandler (participant.add, join-request.approve)",
  },
  "GRP-013": {
    summary: "The server refused the owner's leave as a member's (owner_must_transfer_or_delete)",
    where: "useOutboxFailureHandler (participant.remove), handleRefusedBlock (block.group)",
  },
  "GRP-014": {
    summary: "An ownership transfer failed after it was sent; the owner is restored",
    where: "useOutboxFailureHandler (conversation.transfer-owner)",
  },
  "GRP-015": {
    summary: "A group was blocked but its leave was stale; the member is still in it",
    where: "handleRefusedBlock (block.group ack, membership: still_in)",
  },
  "GRP-016": {
    summary: "A public group's preview could not be read (failed lookup, not a missing group)",
    where: "g/[slug] (discovery.find-by-slug)",
  },
  "GRP-017": {
    summary: "A room delete was refused: this account may no longer delete it; the room is back",
    where: "useOutboxFailureHandler (room.delete, AUTH_FORBIDDEN)",
  },
  "GRP-018": {
    summary: "An admin's removal of the group's owner was refused (owner_not_removable)",
    where: "useOutboxFailureHandler (participant.remove, AUTH_FORBIDDEN)",
  },
  "GRP-019": {
    summary:
      "A new group's first admission (the members chosen with it) was refused: an invitee can't be added (USER_BLOCKED); the group stays, the invitations are taken back",
    where:
      "useOutboxFailureHandler (participant.add behind conversation.create-group, USER_BLOCKED)",
  },
  "GRP-020": {
    summary:
      "An admission was refused: an invitee can't be added (USER_BLOCKED); the invited members are taken back",
    where: "useOutboxFailureHandler (participant.add, USER_BLOCKED)",
  },
  "GRP-021": {
    summary:
      "A promotion or demotion was refused: only the group's owner changes admin roles; the role is back as the server holds it",
    where: "useOutboxFailureHandler (participant.promote / participant.demote, AUTH_FORBIDDEN)",
  },
  "GRP-022": {
    summary:
      "An admission was refused or stopped up front: the group is full on its owner's plan; nobody was added",
    where:
      "useOutboxFailureHandler (participant.add, TIER_GATE) and GroupProfileScreen (TIER_GATE_MEMBER_CAP)",
  },
  "GRP-023": {
    summary:
      "A group edit was refused for a reason with no name of its own; the group is back as the server holds it",
    where: "useOutboxFailureHandler (conversation.update)",
  },
  "GRP-024": {
    summary: "A group link (slug) was refused: another group took it; the old link is back",
    where: "useOutboxFailureHandler (conversation.update, CONFLICT slug_taken)",
  },
  "GRP-025": {
    summary:
      "A group edit was refused: this account may not make it (not an admin any more, or the owner's alone); the group is back",
    where: "useOutboxFailureHandler (conversation.update, AUTH_FORBIDDEN)",
  },
  "GRP-026": {
    summary: "A join request refused for good: the group does not accept a request from this user",
    where: "useOutboxFailureHandler (refused join-request.create)",
  },
  "GRP-027": {
    summary: "Banning someone from a group, or lifting a ban, failed before it was queued",
    where: "GroupProfileScreen, MessageRequestsScreen (ban a join requester or a member, unban)",
  },
  "GRP-028": {
    summary:
      "A ban was refused: the account may not make it (not an admin any more, or an admin banning an admin); the group is back as the server holds it",
    where: "useOutboxFailureHandler (group.ban / group.unban, AUTH_FORBIDDEN)",
  },
  "GRP-029": {
    summary:
      "An admission was refused: someone it names is banned from the group (USER_BANNED_FROM_GROUP); nobody was added",
    where: "useOutboxFailureHandler (participant.add, USER_BANNED_FROM_GROUP)",
  },
  "GRP-030": {
    summary:
      "A removal was refused: the account may not make it (not an admin any more, or an admin removing an admin, which is the owner's); the member is back as the server holds it",
    where:
      "useOutboxFailureHandler (participant.remove, AUTH_FORBIDDEN not_an_admin / only_owner_removes_admin)",
  },
  "GRP-031": {
    summary:
      "Accepting a group invitation was refused: the group is full on its owner's plan (TIER_GATE group_full); the invitation stands",
    where: "useOutboxFailureHandler (message-request.accept, TIER_GATE)",
  },
  // Private groups (a private group is its log)
  "GRP-032": {
    summary:
      "The owner of a private group tried to leave or block it (GROUP_OWNER_CANNOT_LEAVE): it deletes the group or hands it to an admin first",
    where: "useGroupExitFlow (leave), MessageRequestsScreen (block a group)",
  },
  "GRP-033": {
    summary:
      "A private group's ownership transfer named an admin whose offer has not landed yet (GROUP_TRANSFER_WITHOUT_OFFER): the admin's phone sends it by itself once it reads the promotion; try again in a moment",
    where: "useGroupExitFlow (transfer)",
  },
  // GRP-034 (the words prompt) and GRP-035 (no recovery words) are retired: a private group
  // never asks for the recovery words. GRP-036 (the "Offer to take
  // ownership" button) is retired: an admin's phone offers by itself.
  "GRP-037": {
    summary: "Creating a group failed before it was written",
    where: "CreateGroupModal (create)",
  },
  "GRP-038": {
    summary: "Accepting a group invitation failed before it was queued",
    where: "MessageRequestsScreen (accept a group invitation)",
  },
  "GRP-039": {
    summary:
      "A private group's create was refused for good by the log (grp.log-append create, not parked): the group was taken back from this device",
    where: "useOutboxFailureHandler (grp.log-append, intent create)",
  },
  "GRP-040": {
    summary:
      "Leaving (or declining) a private group was refused for good (grp.log-append leave/decline): the group shows again; the refusal is named",
    where: "useOutboxFailureHandler (grp.log-append, intent leave or decline)",
  },
  // GRP-041 (a full group index pruned with the words) is retired with the words prompt.
  "GRP-042": {
    summary:
      "A change the person made to a private group (settings, rooms, a role, a member, an invitation, an offer, a delete, an accept) was refused for good by the group log (grp.log-append, not parked): nothing changed; the refusal is named",
    where: "useOutboxFailureHandler (grp.log-append, the person's own change)",
  },
  "GRP-043": {
    summary:
      "An admission, an approval or an accepted invitation stopped at the group's own ceiling, which no plan lifts: a public group holds 1024 members, a private group 256 with its invitations; nobody was added",
    where:
      "useOutboxFailureHandler (participant.add / join-request.approve / message-request.accept, CONFLICT group_max_members) and GroupProfileScreen (GROUP_MAX_MEMBERS_REACHED, GroupRuleError GROUP_FULL)",
  },
  "GRP-044": {
    summary:
      "An admission's chain link added someone who is already a current member, and kept doing so after being signed again (CONFLICT link_adds_current_member): nobody was added",
    where: "useOutboxFailureHandler (participant.add, join-request.approve)",
  },
  "GRP-045": {
    summary:
      "A public group's link could not be checked because this account is suspended (slug.check-availability refused ACCOUNT_SUSPENDED); nothing a retry changes until the lift",
    where:
      "CreateGroupModal (slug check, and again at Create) and GroupProfileScreen (handle check while typing and at Done)",
  },
  "GRP-046": {
    summary:
      "A public group's link could not be checked for any other reason (no network, a server error); worth trying again",
    where:
      "CreateGroupModal (slug check, and again at Create) and GroupProfileScreen (handle check while typing and at Done)",
  },
  "GRP-047": {
    summary:
      "A promotion or demotion could not be recorded on the group's chain (CHAIN_UNSIGNABLE or CHAIN_LINK_REFUSED): the role stays as the server holds it",
    where: "useOutboxFailureHandler (participant.promote, participant.demote)",
  },
  // Blocks
  "BLK-001": {
    summary: "Accepting a request refused: this user blocks the person",
    where: "useOutboxFailureHandler (message-request.accept, BLOCKED_BY_YOU)",
  },
  "BLK-002": {
    summary: "Accepting a request refused: the person blocks this user",
    where: "useOutboxFailureHandler (message-request.accept, BLOCKED_BY_THEM)",
  },
  // Chat folders
  "FOLDER-001": {
    summary: "Create or rename folder failed",
    where: "ChatsScreen (folder name sheet)",
  },
  "FOLDER-002": { summary: "Move chat to folder failed", where: "ChatsScreen (Move to folder)" },
  "FOLDER-003": { summary: "Add chats to folder failed", where: "ChatsScreen (Add to folder)" },
  "FOLDER-004": {
    summary: "Remove chat from folder failed",
    where: "ChatsScreen (Remove from folder)",
  },
  "FOLDER-005": { summary: "Save folder order failed", where: "ChatsScreen (Reorder folders)" },
  // Privacy
  "PRIV-001": { summary: "Save privacy exception failed", where: "PrivacyExceptionsScreen" },
  "PRIV-002": {
    summary: "Add Wallet Cloak exception after sharing an address failed",
    where: "Wallet Receive sheet (Share to friend)",
  },
  "PRIV-003": {
    summary: "A privacy exception grant refused: another device decided that exception since",
    where: "useOutboxFailureHandler (conversation.privacy-exception-set)",
  },
  "PRIV-004": {
    summary: "The keyboard dictation setting could not be stored (Android SharedPreferences)",
    where: "SettingsScreen (Keyboard dictation)",
  },
  // Encrypted profile
  "PROF-001": {
    summary: "This account's profile key exists on no device: the profile must be entered again",
    where: "ProfileHero (state profile-owner-key-lost)",
  },
  "PROF-002": {
    summary: "A username change the server refused: the name it holds is back",
    where: "useOutboxFailureHandler (username.set)",
  },
  "PROF-003": {
    summary: "No free pair code after five draws: Invite Only has no code until one is refreshed",
    where: "useOutboxFailureHandler (user-settings.rotate-stealth-code)",
  },
  "PROF-008": {
    summary:
      "A new pair code waits on the server's budget (10 an hour): it is shown on every device when the wait ends and the server accepts it; the current code works until then, and a new tap replaces what will come",
    where: "PremiumSection InviteOnlyRow (user-settings.rotate-stealth-code, pair_code_budget)",
  },
  "PROF-004": {
    summary: "A profile change the server refused for good: the profile it holds is back",
    where: "useOutboxFailureHandler (profile.publish)",
  },
  "PROF-005": {
    summary: "A profile photo the server would not take (another owner holds the file)",
    where: "useOutboxFailureHandler (profile.publish, avatar_not_owned)",
  },
  "PROF-006": {
    summary: "This device may no longer change the account's profile (its signer lapsed)",
    where: "useOutboxFailureHandler (profile.publish, signer_expired / signer_not_a_device)",
  },
  "PROF-007": {
    summary:
      "The profile escrow is sealed under a cipher suite this build cannot read: the app must be updated (the opening key is kept)",
    where: "ProfileHero (state escrow-unsupported-suite)",
  },
  "PROF-009": {
    summary:
      "The server's copy of this account's own profile cannot be read (malformed, another scope, or suites that disagree): nothing is minted until it is replaced",
    where: "ProfileHero (state own-blob-unreadable)",
  },
  "PROF-010": {
    summary:
      "A new pair code drawn on this device is on its way to the server: the current code is shown (and works) until the server accepts the new one",
    where: "PremiumSection InviteOnlyRow (pairCodeNote)",
  },
  "PROF-011": {
    summary:
      "Another device changed the pair code and its mail has not reached this one yet: no code is shown, and none is made up",
    where: "PremiumSection InviteOnlyRow (pairCodeNote: user_settings.invite_code_awaited)",
  },
  "PRIV-005": {
    summary: "The keyboard suggestions setting could not be stored",
    where: "SettingsScreen (Keyboard suggestions)",
  },
  "PRIV-006": {
    summary: "The link previews setting could not be stored (phone store)",
    where: "SettingsScreen (Link previews)",
  },
  "PRIV-007": {
    summary: "The Show in notifications setting could not be stored (native defaults)",
    where: "SettingsScreen (Show in notifications)",
  },
  // Calls
  "CALL-001": { summary: "Incoming/outgoing call couldn't connect", where: "GlobalCallOverlay" },
  "CALL-002": { summary: "Starting group call failed", where: "GroupProfileScreen" },
  "CALL-004": {
    summary: "Calls are not up yet: no call manager is seated (the account is not serving)",
    where: "GroupProfileScreen (Start a Space)",
  },
  "CALL-005": {
    summary: "The call system failed to start for the account (CallManager initialize failed)",
    where: "CallRoute (Space rejoin waiting for the manager)",
  },
  "CALL-006": {
    summary:
      "Nobody was rung: every device refused the ring over its hour budget (RATE_LIMITED door_ring_budget, RING_BUDGET_SPENT); retryable",
    where: "GlobalCallOverlay call:error → alertRingLimited (CallSignaling.ring)",
  },
  "CALL-007": {
    summary:
      "Screenshot Block was needed for the call and the platform's screen-capture block failed (CaptureProtection.prevent rejected)",
    where: "CallScreen / GlobalCallOverlay Android ring (ScreenCaptureBridge, CallScreenshotGuard)",
  },
  // Spaces
  "SPACE-001": { summary: "Starting a Space failed", where: "GroupCallHandler.runGroupSetup" },
  "SPACE-002": { summary: "Joining a Space failed", where: "GroupCallHandler.joinGroupCallById" },
  "SPACE-003": { summary: "Hosting needs Premium or VIP", where: "space.start TIER_GATE" },
  "SPACE-004": { summary: "Group already has a live Space", where: "space.start SPACE_LIVE" },
  "SPACE-005": { summary: "Space is full", where: "space.join SPACE_FULL" },
  "SPACE-006": { summary: "Removed from this Space", where: "space.join KICKED" },
  "SPACE-007": { summary: "Space has ended", where: "space.join SPACE_ENDED" },
  "SPACE-008": {
    summary: "Too many of this account's devices in the Space",
    where: "space.join TOO_MANY_DEVICES",
  },
  "SPACE-009": { summary: "Only the owner or an admin can start one", where: "space.start" },
  "SPACE-010": {
    summary: "Moderation action failed",
    where: "Space screen (hand/mute/remove/end/stage)",
  },
  "SPACE-011": { summary: "The stage is full", where: "space.stage STAGE_FULL" },
  // Wallet / web3
  "WALLET-001": { summary: "NFT/token send failed", where: "SendNFTSheet" },
  "WALLET-010": { summary: "Bitcoin activity load failed", where: "useBtcActivity" },
  "WALLET-011": { summary: "EVM transactions load failed", where: "useEvmActivity" },
  "WALLET-012": {
    summary: "Recent Activity could not be read (any chain), shown with Retry",
    where: "ChainDetailScreen / TokenDetailScreen",
  },
  "WALLET-002": { summary: "Token send failed", where: "SendSheet (confirm)" },
  "WALLET-021": {
    summary: "Sending a token or an NFT: not enough of the chain's coin for the fee",
    where: "SendSheet / SendNFTSheet",
  },
  "WALLET-022": { summary: "Not enough of the token for the amount", where: "SendSheet" },
  "WALLET-023": {
    summary: "Sending the chain's coin: amount plus network fee exceeds the balance",
    where: "SendSheet",
  },
  "WALLET-024": { summary: "The NFT is no longer held", where: "SendNFTSheet" },
  "WALLET-025": {
    summary: "Bitcoin: the coins needed include outputs not yet confirmed",
    where: "SendSheet",
  },
  "WALLET-026": { summary: "Bitcoin: amount at or below the dust threshold", where: "SendSheet" },
  "WALLET-027": {
    summary: "The token's decimals could not be read, nothing was sent",
    where: "SendSheet",
  },
  "WALLET-028": { summary: "The wallet SDK refused the amount's form", where: "SendSheet" },
  "WALLET-030": {
    summary:
      "A send's broadcast outcome is unknown (BroadcastOutcomeUnknownError, a lost answer, or SendTrackingError) — never say 'try again'",
    where: "SendSheet / SendNFTSheet",
  },
  "WALLET-037": {
    summary: "A send left and has not confirmed within the SDK's wait (SendStillPendingError)",
    where: "SendSheet / SendNFTSheet",
  },
  "WALLET-038": {
    summary: "A send can never land and spent nothing (SendDroppedError): safe to send again",
    where: "SendSheet / SendNFTSheet",
  },
  "WALLET-039": {
    summary: "Solana: the send would leave the sender under the rent-exempt minimum",
    where: "SendSheet (quote, confirm)",
  },
  "WALLET-040": {
    summary: "Solana: a new account would receive less than the rent-exempt minimum",
    where: "SendSheet (quote, confirm)",
  },
  "WALLET-041": {
    summary:
      "The chain moved since the cost was shown (SDKError QUOTE_CHANGED): nothing was signed, the new cost is shown",
    where: "SendSheet (confirm)",
  },
  "WALLET-042": {
    summary:
      "The quote handed to the send is of another send (SDKError QUOTE_MISMATCH): nothing was signed; a bug",
    where: "SendSheet (confirm)",
  },
  "WALLET-043": {
    summary: "The cost of a send could not be worked out (quoteSend failed for a non-funds reason)",
    where: "SendSheet (confirm)",
  },
  "WALLET-044": {
    summary: "The most that can be sent could not be worked out (maxSendable failed)",
    where: "SendSheet (amount, Max)",
  },
  "WALLET-045": {
    summary:
      "Max of a token: the account holds too little of the chain's coin for the fee (MaxSendable.feeCovered false)",
    where: "SendSheet (amount, Max)",
  },
  "WALLET-046": {
    summary:
      "A Token-2022 send (or its Max/quote) to a recipient without a token account, of a mint whose extensions the SDK cannot size that account for: the SDK refuses it rather than quote the rent low (SPLTokenError SPL_TOKEN_BUILD_FAILED); nothing was sent",
    where: "SendSheet (amount Max, confirm, send)",
  },
  "WALLET-047": {
    summary:
      "Sending the chain's coin: the node refused the broadcast, amount plus fee exceeds the balance (TransactionError SEND_TRANSACTION_ERROR, cause INSUFFICIENT_FUNDS / insufficient funds for intrinsic transaction cost); nothing was sent",
    where: "SendSheet (send)",
  },
  "WALLET-048": {
    summary:
      "An NFT the SDK cannot build a transfer for (SDKError TRANSACTION_FAILED over MetaplexError METAPLEX_COMPRESSED_TRANSFER_FAILED / METAPLEX_BUILD_FAILED); nothing was sent",
    where: "SendNFTSheet (send)",
  },
  "WALLET-049": {
    summary:
      "A compressed NFT whose transfer needs an NFT lookup (DAS) the network's RPC does not offer (SDKError TRANSACTION_FAILED over MetaplexError METAPLEX_DAS_UNAVAILABLE); nothing was sent",
    where: "SendNFTSheet (send)",
  },
  "WALLET-020": {
    summary: "Recipient was picked for another chain than the send's",
    where: "SendSheet (confirm)",
  },
  "WALLET-031": {
    summary: "A token's decimals are unknown: its balance is not shown and it is not sent",
    where: "SendSheet (amount)",
  },
  "WALLET-032": {
    summary: "A chain's balance could not be refreshed; the last known one is shown",
    where: "WalletScreen, ChainDetailScreen (ChainBalanceNotice)",
  },
  "WALLET-033": {
    summary: "A chain's balance could not be loaded and none is known",
    where: "WalletScreen, ChainDetailScreen (ChainBalanceNotice)",
  },
  "WALLET-034": {
    summary: "A chain's token list could not be refreshed (its native balance was read)",
    where: "WalletScreen, ChainDetailScreen (ChainBalanceNotice)",
  },
  "WALLET-035": {
    summary:
      "The account's wallet relay budget for this chain's provider is spent: the server answered RATE_LIMITED wallet_relay_budget with retry_after, and nothing is asked before then",
    where:
      "WalletScreen, ChainDetailScreen (ChainBalanceNotice); ChainDetailScreen, TokenDetailScreen (Recent Activity)",
  },
  // Media
  "MEDIA-010": {
    summary: "Voice message — encryption key not loaded",
    where: "useMemoAudioPlayer",
  },
  "MEDIA-011": { summary: "Voice message — playback/load failed", where: "useMemoAudioPlayer" },
  "MEDIA-012": { summary: "Voice memo captured no audio (microphone silent)", where: "ChatInput" },
  "MEDIA-013": {
    summary: "Voice memo could not be moved into the account's folder after recording",
    where: "ChatInput",
  },
  "MEDIA-014": {
    summary:
      "A just-recorded voice memo would not load in its preview (refused, player error, or not ready in time); it cannot be sent",
    where: "VoiceMemoPreview (ChatInput refuses the send)",
  },
  "MEDIA-021": { summary: "Saving media to the device gallery failed", where: "saveToPhotos" },
  "MEDIA-030": {
    summary: "A picture or video in the retired file format (LegacyEnvelope): never opened",
    where: "AttachmentBubble",
  },
  // Devices + messages
  "DEV-001": {
    summary: "This device was removed from the account; it can no longer send",
    where: "humanizeError (DeviceRemovedError); the screen itself is DeviceRemovedGate",
  },
  "DEV-005": {
    summary: "The account lists this device's id under another key; it can no longer send",
    where: "humanizeError (DeviceDisplacedError); the screen itself is DeviceRemovedGate",
  },
  "DEV-006": {
    summary:
      "The account was vanished (signed statement verified here); shown only as a generic failure",
    where: "humanizeError (AccountVanishedError); DeviceRemovedGate erases silently",
  },
  "DEV-008": {
    summary: "This device lapsed (unused past its credential's window); it can no longer send",
    where: "humanizeError (DeviceLapsedError); the screen itself is DeviceRemovedGate",
  },
  "DEV-009": {
    summary: "Handing the primary role to another device failed, or the device was gone",
    where: "MyDevicesScreen (makePrimary)",
  },
  "DEV-010": {
    summary: "A lapsed primary could not come back: a recovery of the account is pending",
    where: "rosterRefusalNotice (roster.publish refused revive_blocked_by_recovery)",
  },
  "DEV-011": {
    summary: "A change to the account's devices was refused: the phone's clock is ahead",
    where: "rosterRefusalNotice (issued_in_future)",
  },
  "DEV-014": {
    summary:
      "This device is inactive (listed, lapsed, not final): its writes wait (DEVICE_EXPIRED)",
    where: "humanizeError (server DEVICE_EXPIRED message); InactiveDeviceBanner says it once",
  },
  "AUTH-031": {
    summary: "The account's signup never finished (ACCOUNT_UNFINISHED): writes wait for finalize",
    where: "humanizeError (server account_unfinished); useAccountActivation re-runs finalize",
  },
  "AUTH-032": {
    summary: "Signup refused by the namespace's hourly signup cap (signup_cap); retryable",
    where: "humanizeSignupError (user.create RATE_LIMITED signup_cap)",
  },
  "DEV-012": {
    summary: "The phone's clock is more than a day away from the server's (ClockSkewError)",
    where: "humanizeError (ServerClock.nowMs / issuedAtIso)",
  },
  "DEV-013": {
    summary: "Server time not measured yet this launch (ServerTimeUnknownError); retryable",
    where: "humanizeError (ServerClock.issuedAtIso)",
  },
  "MSG-011": {
    summary: "Message not delivered: every device of the recipient has lapsed (inactive)",
    where: "messageFailureNote (a FAILED message), humanizeError (RecipientInactiveError)",
  },
  "MSG-013": {
    summary:
      "Message not delivered: the recipient's devices could not be verified or sealed to (roster, device bundle or group chain)",
    where: "messageFailureNote (a FAILED message: client_failed_reason)",
  },
  "MSG-014": {
    summary:
      "Message not delivered: the recipient's roster verified, but not one of their devices could be sealed to (every device's keys failed verification)",
    where: "messageFailureNote (a FAILED message: client_failed_reason no-device-sealable)",
  },
  "MSG-015": {
    summary:
      "Message parked: its send was tried every time it was allowed and never answered; it is sent again at the next app start (client_status PARKED)",
    where: "messageParkedNote (a PARKED message)",
  },
  "MSG-017": {
    summary:
      "Message not sent: the server answered that this account is not in the conversation (rejected:AUTH_FORBIDDEN); sending it again would be refused the same way",
    where: "messageFailureNote (a FAILED message: client_failed_reason)",
  },
  "MSG-018": {
    summary:
      "Edit not made: the server or the seal refused this edit for good; the message shows the text the server holds (edit_failed_reason)",
    where: "editFailureNote (an edit_state FAILED message)",
  },
  "MSG-019": {
    summary:
      "Edit not made: another device of this account edited the message later and the server kept that (stale-write)",
    where: "editFailureNote (an edit_state FAILED message: stale-write)",
  },
  "MSG-020": {
    summary: "Edit not made: the message was deleted before the edit landed (message_deleted)",
    where: "editFailureNote (an edit_state FAILED message: message-deleted)",
  },
  "MSG-021": {
    summary:
      "Edit not made: the message it edits was itself never sent (its create refused or gone: parent-failed / parent-gone)",
    where: "editFailureNote (an edit_state FAILED message)",
  },
  "MSG-022": {
    summary:
      "Edit parked: its send was tried every time it was allowed and never answered; it is sent again at the next app start (edit_state PARKED)",
    where: "editParkedNote (an edit_state PARKED message)",
  },
  "MSG-023": {
    summary:
      "Message not delivered: the recipient's device took no more messages for every attempt (MAILBOX_FULL: its mailbox, or what this account's door may keep in it, is full — an away device, or one holding many deposits it cannot judge yet). The text asserts neither, so it says no presence. Sending again later may get through (recipient-mailbox-full, batch 41 re-check N2, selack-recheck2 D2)",
    where:
      "messageFailureNote / editFailureNote (client_failed_reason / edit_failed_reason recipient-mailbox-full)",
  },
  "MSG-026": {
    summary:
      "Message not sent: the room is read only and this account is no owner or admin of its group (rejected:ROOM_READ_ONLY) — the room was switched while the message waited; still a member, and sending it again would be refused the same way",
    where: "messageFailureNote (a FAILED message: client_failed_reason)",
  },
  "MSG-027": {
    summary:
      "Edit not made: the room is read only and this account is no owner or admin of its group (rejected:ROOM_READ_ONLY); the message shows the text the server holds",
    where: "editFailureNote (an edit_state FAILED message: edit_failed_reason)",
  },
  "MSG-025": {
    summary:
      "Message not sent yet: the account is suspended and the send is one the suspension holds (a public group's message); nothing was tried or refused, and it is sent by itself when the suspension is lifted (send_hold SUSPENDED)",
    where: "messageSuspendedNote (a PENDING message whose message.create HELD_BY_SUSPENSION names)",
  },
  "MSG-024": {
    summary:
      "A received message this build cannot read: its body names a cipher suite or sealed extension this app version does not know (open state update-required). Nothing is wrong with it; an updated app opens it",
    where: "MessageBubble (shutRowText: decrypt_unsupported)",
  },
  "MSG-012": {
    summary: "Keys not served: the two accounts share no conversation (NoSharedConversationError)",
    where: "humanizeError (classify) — DM send, call, key fetch",
  },
  "MSG-010": {
    summary: "Message refused: the phone's clock is ahead of the server's",
    where: "useOutboxFailureHandler (message.create, sent_at in the future)",
  },
  "DEV-002": { summary: "Removing a device failed", where: "MyDevicesScreen (revoke)" },
  "DEV-003": { summary: "Clearing a removed device failed", where: "MyDevicesScreen (forget)" },
  "DEV-004": {
    summary: "Removing all other devices failed",
    where: "MyDevicesScreen (revokeAllOthers)",
  },
  "DEV-007": {
    summary: 'Answering "That was me" did not land (e.g. the device was contested meanwhile)',
    where: "MyDevicesScreen (acknowledge)",
  },
  // Device approval + recovery words
  "AUTH-018": {
    summary: "The 6 recovery words were typed into the recovery-phrase field",
    where: "RestoreMnemonicStep (judgeRestoreEntry, on Restore)",
  },
  "AUTH-019": {
    summary: "The recovery-phrase field held a word count no phrase has (not 12 or 24)",
    where: "RestoreMnemonicStep (judgeRestoreEntry, on Restore)",
  },
  "ADM-001": {
    summary: "Creating the recovery words failed (vault put / native KDF)",
    where: "DeviceAdmissionGate → RecoveryWordsSetup (prepare)",
  },
  "ADM-002": {
    summary: "Confirming the recovery words or publishing the first device failed",
    where: "DeviceAdmissionGate → RecoveryWordsSetup (confirm)",
  },
  "ADM-003": {
    summary: "Asking the account's devices to approve this one failed",
    where: "DeviceAdmissionGate → JoinAdmission (device.join-request / join-status)",
  },
  "ADM-004": {
    summary: "Another join request is already pending on the account",
    where: "DeviceAdmissionGate → JoinAdmission (CONFLICT join_pending)",
  },
  "ADM-005": {
    summary: "The account's join-request quota for the day is spent",
    where: "DeviceAdmissionGate → JoinAdmission (RATE_LIMITED join_quota)",
  },
  "ADM-006": {
    summary: "The recovery words did not open the vault",
    where: "DeviceAdmissionGate → RecoveryFlow (RecoveryWordsWrongError)",
  },
  "ADM-007": {
    summary: "Recovery unlock throttled (one attempt per 10 s)",
    where: "DeviceAdmissionGate → RecoveryFlow (RecoveryThrottledError)",
  },
  "ADM-008": {
    summary: "Recovery unlock, device list or recovery start failed",
    where: "DeviceAdmissionGate → RecoveryFlow",
  },
  "ADM-009": {
    summary: "Checking on a waiting recovery failed",
    where: "DeviceAdmissionGate → RecoveryWaiting (advanceRecovery poll)",
  },
  "ADM-010": {
    summary: "A typed recovery word is not on the word list, or not the word shown",
    where: "RecoveryWordInputs (inline)",
  },
  "ADM-011": {
    summary: "Signing out from the admission screen failed",
    where: "DeviceAdmissionGate (logoutAndForget)",
  },
  "ADM-012": {
    summary: "Opening the recovery vault to finish account setup failed",
    where: "DeviceAdmissionGate → RecoveryWordsProof (proveRecoveryVault)",
  },
  "ADM-013": {
    summary:
      "No device of the account can approve this phone: the head lists none (NOT_FOUND no_approver), or checking whether the account has recovery words failed",
    where: "DeviceAdmissionGate → JoinAdmission (NoApprover)",
  },
  "ADM-014": {
    summary: "Signing out to use another account (keeping this one on the phone) failed",
    where: "DeviceAdmissionGate (logoutAndForget, forgetSeed false)",
  },
  "ADM-015": {
    summary:
      "The account already holds the most devices it may (DEVICE_LIMIT / DeviceLimitError): a join request, an approval or a recovery cannot add another",
    where:
      "DeviceAdmissionGate (humanizeJoinError, humanizeAdmissionError), JoinRequestAlert (approveJoinRequest), rosterRefusalNotice (device.approve refused)",
  },
  "ADM-016": {
    summary:
      "The server refused a join request because this phone is already registered as a device of the account (CONFLICT already_registered): final, no retry",
    where: "DeviceAdmissionGate → JoinAdmission (humanizeJoinError)",
  },
  "ADM-017": {
    summary:
      "A recovery could not start because another recovery of the account is already open (recovery.start CONFLICT recovery_pending): final, no retry",
    where: "DeviceAdmissionGate → RecoveryFlow (humanizeRecoveryStartError)",
  },
  // The arrival screen's restore rows after a recovery or a join
  "RST-001": {
    summary:
      "The account's own profile on the server was refused on this phone (users.profile_state: a refusal, not a wait)",
    where: "ArrivalScreen (DeviceAdmissionGate, AccountRestoreRepository.facts)",
  },
  "RST-002": {
    summary: "The account's snapshot failed on this phone (account_restore.snapshot_error)",
    where: "ArrivalScreen (runInitialBackfill → noteRestoreSnapshot)",
  },
  "RST-003": {
    summary:
      "The group index read of a recovery failed (group_log_way_back_read.answer = failed, error named)",
    where: "ArrivalScreen (GroupLogWayBack.run)",
  },
  "RST-004": {
    summary:
      "A private group the index named could not be read (group_log_way_back_logs.state = failed, error named)",
    where: "ArrivalScreen (GroupLogWayBack.settleOne)",
  },
  "RST-005": {
    summary:
      "The account's own profile cannot be restored on this phone (profile-owner-key-lost, own-blob-unreadable, escrow-unsupported-suite)",
    where: "ArrivalScreen (accountRestoreView)",
  },
  "RST-006": {
    summary:
      "The restore's facts could not be read on this phone (AccountRestoreRepository.facts threw: restore.read_failed)",
    where: "ArrivalScreen (useAccountRestore)",
  },
  "RST-007": {
    summary:
      "Continuing past the restore could not be recorded (AccountRestoreRepository.end threw: restore.continue_failed)",
    where: "ArrivalScreen (useAccountRestore.continuePastFailure)",
  },
  "RST-008": {
    summary:
      "The restore ended but this phone's standing could not be read again, or still said restoring (leaveEndedRestore)",
    where: "ArrivalScreen (DeviceAdmissionGate useEndedRestoreLeave)",
  },
  "ADM-020": {
    summary: "Answering a new device's join request failed",
    where: "JoinRequestAlert (begin / pick / deny)",
  },
  "ADM-021": {
    summary: "A join request did not verify on this device and was not approved",
    where: "JoinRequestAlert (prepareJoinConfirmation refused)",
  },
  "ADM-022": {
    summary: "The account already lists the requesting device's id under another key; not approved",
    where: "JoinRequestAlert (approveJoinRequest: JoinDeviceListedUnderOtherKeyError)",
  },
  "ADM-023": {
    summary:
      "A deny of a new device's join request was refused: this phone is no longer an active device of the account (device.deny approver_not_active); the request is back",
    where: "useOutboxFailureHandler (device.deny refused)",
  },
  "ADM-024": {
    summary:
      "A deny was refused: this phone was inactive when it signed it (device.deny signer_expired); the request is back",
    where: "useOutboxFailureHandler (device.deny refused)",
  },
  "ADM-025": {
    summary:
      "A deny was refused: its signature did not verify on the server (device.deny signature_invalid); the request is back",
    where: "useOutboxFailureHandler (device.deny refused)",
  },
  "ADM-026": {
    summary:
      "A deny reached a server holding no pending request for that device (device.deny no_join_request / join_not_pending): answered first, or gone",
    where: "useOutboxFailureHandler (device.deny refused)",
  },
  "ADM-027": {
    summary: "A deny was refused for another reason; the request is back",
    where: "useOutboxFailureHandler (device.deny refused)",
  },
  "LOCK-001": {
    summary:
      "The biometric availability check threw: the lock stays up and the check can be retried",
    where: "BiometricLockScreen (AvailabilityFailedBody), AppLockScreen (choose Biometric)",
  },
  "LOCK-002": {
    summary:
      "The stored App Lock settings could not be read: the lock stays up, the read can be retried",
    where: "BiometricLockScreen (CheckFailedBody), AppLockScreen (load)",
  },
  "LOCK-004": {
    summary:
      "The stored App Lock record is damaged (readable but not ours): the only way out is removing the account from this device",
    where: "BiometricLockScreen (DamagedLockBody), AppLockScreen (load)",
  },
  "LOCK-005": {
    summary:
      "The phone's secure hardware cannot hold an App Lock PIN key (no Secure Enclave, the iOS Simulator, or a Keystore that would keep it in software): no PIN is set",
    where: "AppLockScreen (set PIN, change PIN, duress PIN)",
  },
  "LOCK-006": {
    summary:
      "The stored App Lock PIN record predates the hardware-bound PIN check and can never be checked: the way out is removing the account from this device and importing it again",
    where: "BiometricLockScreen (OutdatedPinBody), AppLockScreen (load)",
  },
  "LOCK-007": {
    summary:
      "Setting, changing or checking a PIN in App Lock settings failed (a store or the PIN hardware refused): nothing changed",
    where: "AppLockScreen (set PIN, change PIN, duress PIN)",
  },
  "LOCK-003": {
    summary:
      "The PIN check itself failed to run (a store would not read or holds a damaged PIN record); a PIN that did not match was already counted",
    where: "BiometricAuthContext.unlockWithPin (lock screen PIN entry)",
  },
  "ADM-032": {
    summary: "Finishing a signup without recovery words failed",
    where: "RecoveryWordsSetup (skip)",
  },
  "ADM-030": { summary: "Cancelling a recovery failed", where: "AccountRecoveryAlert (cancel)" },
  "ADM-031": {
    summary: "Dismissing the failed-unlock warning failed",
    where: "AccountRecoveryAlert (dismissFailedUnlocks)",
  },
  "ADM-033": {
    summary:
      "A recovery cancel was refused: the recovery had already completed and the other phone is a device of the account (recovery.cancel recovery_completed)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-034": {
    summary:
      "A recovery cancel was refused: a newer recovery replaced the one cancelled (recovery.cancel recovery_replaced)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-035": {
    summary:
      "A recovery cancel was refused: this phone is no longer an active device of the account (recovery.cancel canceller_not_active)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-036": {
    summary:
      "A recovery cancel was refused: this phone was inactive when it signed it (recovery.cancel signer_expired)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-037": {
    summary:
      "A recovery cancel was refused: this phone joined the account after the recovery started (recovery.cancel canceller_joined_after_recovery)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-038": {
    summary:
      "A recovery cancel was refused: its signature did not verify on the server (recovery.cancel signature_invalid)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-039": {
    summary:
      "A recovery cancel reached a server holding no recovery of the account (recovery.cancel no_recovery)",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-040": {
    summary: "A recovery cancel was refused for another reason",
    where: "useOutboxFailureHandler (recovery.cancel refused)",
  },
  "ADM-041": {
    summary:
      "This phone's recovery was stopped from another device: the gateway refused its session as revoked (recovery.cancel denies it), so it was not added",
    where: "DeviceAdmissionGate → RecoveryStopped (admission status stopped)",
  },
  "PREM-001": {
    summary:
      "No welcome trial: this phone has already been given one (subscription.trial-claim TRIAL_DEVICE_USED)",
    where: "useTrialClaim (told once per account on this phone)",
  },
  // Adding a friend in person with a friend QR
  "FRD-004": {
    summary: "The scanned friend QR is this account's own (requestDm CANNOT_REQUEST_SELF)",
    where: "useFriendInviteAccept (requestDm)",
  },
  "FRD-005": {
    summary:
      "The scanned friend QR is a contact's: the two are friends already (DM_ALREADY_CONTACT)",
    where: "useFriendInviteAccept (requestDm)",
  },
  "FRD-009": {
    summary:
      "A scanned friend QR could not become a request on this phone (the local write failed)",
    where: "useFriendInviteAccept (requestDm)",
  },
  "FRD-010": {
    summary:
      "A friend QR could not be made: its door was not minted (door.mint failed, timeout, offline); retryable",
    where: "humanizeFriendQrMintError (useFriendInviteCode)",
  },
  "FRD-011": {
    summary:
      "A scanned text or an opened link is a friend link whose fields are cut short or made up",
    where: "FriendQrScreen (scan), FriendInviteConfirmScreen (link)",
  },
  "FRD-013": {
    summary:
      "The request a friend QR made was declined: the code was not answered by the phone that showed it, and the person said no",
    where: "useFriendInviteAccept (the contact record closed)",
  },
  "FRD-016": {
    summary:
      "The request a friend QR made could not be delivered: every device of the person who showed the code refused it (the dm.request row refused for good)",
    where: "useFriendInviteAccept (the request row FAILED, terminal)",
  },
  "FRD-018": {
    summary:
      "A scanned friend QR no longer works: its door answered closed (used, withdrawn or expired), so no request was sent",
    where: "useFriendInviteAccept (checkFriendQr closed)",
  },
  "FRD-019": {
    summary:
      "A request, accept or unblock asked while the account had just opened: no door of this device was ready within the wait (DOORS_NOT_READY); nothing was sent; retryable",
    where:
      "useFriendInviteAccept, ComposeScreen, MessageRequestsScreen, ChatScreen (accept), BlockedUsersScreen, useBlockUser, useCallBlock",
  },
  "FRD-017": {
    summary:
      "A request was not queued: the found account's tier or this account's own is not known, so the contact rule cannot be judged (requestDm DM_REQUEST_TIER_UNKNOWN); retryable",
    where: "ComposeScreen (requestDm)",
  },
  "BLK-003": {
    summary:
      "Adding a friend by QR refused on this phone: this user blocks the person (BLOCKED_BY_YOU)",
    where: "useFriendInviteAccept (requestDm)",
  },
  // Gift codes: subscription.gift-redeem, each refusal its own.
  "PREM-002": {
    summary: "A gift code the server does not know (GIFT_CODE_UNKNOWN)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-003": {
    summary: "A gift code past its expiry (GIFT_CODE_EXPIRED)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-004": {
    summary: "A gift code the operator revoked (GIFT_CODE_REVOKED)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-005": {
    summary: "A gift code used up by other accounts (GIFT_CODE_EXHAUSTED)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-006": {
    summary: "A gift code this account redeemed already (GIFT_CODE_ALREADY_REDEEMED)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-007": {
    summary: "Gift code tries over the account's budget (RATE_LIMITED gift_budget); retryable",
    where: "humanizeGiftRedeemError (subscription.gift-redeem, retry_after seconds)",
  },
  "PREM-008": {
    summary: "A gift code for an account that holds a lifetime tier (GIFT_LIFETIME_TIER)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-009": {
    summary: "A Premium gift code for an account that holds VIP (GIFT_WOULD_DOWNGRADE)",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  "PREM-010": {
    summary: "What was typed is not the shape of a gift code (16 letters and digits)",
    where: "RedeemGiftCode (checked on the phone, nothing sent)",
  },
  "PREM-011": {
    summary: "A gift code could not be redeemed now (failure, timeout, offline); retryable",
    where: "humanizeGiftRedeemError (RedeemGiftCode)",
  },
  // Payments: each outcome of a purchase its own.
  // No op name here: this table is in every build's bundle, and
  // scripts/channel-check.mjs refuses one channel's op names in another's.
  "BUY-001": {
    summary: "A store purchase bound to another AnChat account (STORE_PURCHASE_OTHER_ACCOUNT)",
    where: "store Plans screen (a purchase claimed on the server, restore)",
  },
  "BUY-002": {
    summary: "A store purchase of another app or product (STORE_WRONG_APP, STORE_UNKNOWN_PRODUCT)",
    where: "store Plans screen (a purchase claimed on the server)",
  },
  "BUY-003": {
    summary:
      "The store does not know the purchase yet (STORE_PURCHASE_NOT_FOUND); claimed again at launch",
    where: "store Plans screen (a purchase claimed on the server)",
  },
  "BUY-004": {
    summary:
      "Apple, Google or the server could not be reached (STORE_UNAVAILABLE, NAMESPACE_MISCONFIGURED, offline); retryable",
    where: "store Plans screen (any of the three store calls)",
  },
  "BUY-005": {
    summary: "Too many purchase references minted (RATE_LIMITED); retryable",
    where: "store Plans screen (a purchase begun)",
  },
  "BUY-006": {
    summary: "The store's purchase sheet failed, or the purchase could not be settled",
    where: "store Plans screen (expo-iap purchase error, settle)",
  },
  "BUY-007": {
    summary: "The store returned no plans, or the plans could not be loaded",
    where: "store Plans screen (fetchProducts)",
  },
  // The APK's crypto payment: a fixed price, so never the wallet's "send less".
  "BUY-008": {
    summary:
      "Crypto payment: the price is more than the wallet holds of the currency (the wallet's InsufficientBalanceError for SOL with required <= the price, or TokenError INSUFFICIENT_BALANCE for a token); nothing was sent",
    where: "APK Plans screen (the cost, the payment)",
  },
  "BUY-010": {
    summary:
      "Crypto payment in SOL: the price is covered, the network fee is not (InsufficientBalanceError, required above the price); nothing was sent. A token's is WALLET-021",
    where: "APK Plans screen (the cost, the payment)",
  },
  "BUY-011": {
    summary:
      "Crypto payment in SOL: paying would leave the wallet under Solana's rent minimum (SolanaRentError sender); nothing was sent",
    where: "APK Plans screen (the cost, the payment)",
  },
  // Linking a new device by QR and a typed code
  "LNK-001": {
    summary:
      "Linking refused before any QR: this device is not a valid member (lapsed, waiting, removed)",
    where: "deviceLink (link-not-member)",
  },
  "LNK-002": {
    summary:
      "Linking refused before any QR: the verified head already lists the most devices an account may hold",
    where: "deviceLink (link-device-limit)",
  },
  "LNK-003": {
    summary: "Linking refused: the wallet holds no recovery phrase (NO_MNEMONIC)",
    where: "deviceLink (link-no-phrase)",
  },
  "LNK-004": {
    summary:
      "No link token could be had: the issuance or its proof failed, the network, or the relay refused the token",
    where: "deviceLink (link-token-unavailable)",
  },
  "LNK-005": {
    summary: "The scanned text is not a link QR this app reads",
    where: "deviceLink (link-qr-unreadable)",
  },
  "LNK-006": {
    summary: "A friend code scanned to link a device, or a link code scanned in Add friend",
    where: "deviceLink (link-qr-wrong-kind)",
  },
  "LNK-007": {
    summary: "A link QR of a version or cipher suite this build does not know",
    where: "deviceLink (link-qr-unsupported)",
  },
  "LNK-008": {
    summary: "The link QR's minute passed before it was scanned",
    where: "deviceLink (link-qr-expired)",
  },
  "LNK-009": {
    summary: "The relay could not be reached (transport, STORAGE_ERROR) within the step's time",
    where: "deviceLink (link-relay-unavailable)",
  },
  "LNK-010": {
    summary: "The relay no longer holds the rendezvous (rendezvous_unknown / rendezvous_expired)",
    where: "deviceLink (link-rendezvous-gone)",
  },
  "LNK-011": {
    summary: "A second writer filled this side's relay slot: the trace of an observed QR",
    where: "deviceLink (link-slot-taken)",
  },
  "LNK-012": {
    summary: "The new device's link message did not parse",
    where: "deviceLink (link-hello-malformed)",
  },
  "LNK-013": {
    summary: "The reveal does not open the HELLO's commit",
    where: "deviceLink (link-commit-mismatch)",
  },
  "LNK-014": {
    summary: "The owner typed a code that is not the transcript's (one try)",
    where: "deviceLink (link-code-mismatch)",
  },
  "LNK-015": {
    summary: "Step-up cancelled or failed before the grant",
    where: "deviceLink (link-step-up-refused)",
  },
  "LNK-016": {
    summary: "The existing device's challenge did not parse",
    where: "deviceLink (link-challenge-malformed)",
  },
  "LNK-017": {
    summary: "Five minutes without the next slot",
    where: "deviceLink (link-expired)",
  },
  "LNK-018": {
    summary: "The other side wrote an abort or a DONE with a reason",
    where: "deviceLink (link-peer-aborted)",
  },
  "LNK-019": {
    summary: "The grant's seal does not open under this device's ephemeral key",
    where: "deviceLink (link-grant-not-mine)",
  },
  "LNK-020": {
    summary: "The grant opens and does not parse",
    where: "deviceLink (link-grant-malformed)",
  },
  "LNK-021": {
    summary: "The grant binds another transcript",
    where: "deviceLink (link-grant-transcript-mismatch)",
  },
  "LNK-022": {
    summary: "The phrase in the grant is not a valid BIP-39 phrase",
    where: "deviceLink (link-phrase-invalid)",
  },
  "LNK-023": {
    summary: "I_acct of the phrase, or the account the wallet signs in to, is not the grant's",
    where: "deviceLink (link-account-mismatch)",
  },
  "LNK-024": {
    summary: "The phone already holds the account the grant names",
    where: "deviceLink (link-account-exists-here)",
  },
  "LNK-025": {
    summary: "The served chain has not reached the head the existing device named (retried)",
    where: "deviceLink (link-chain-behind)",
  },
  "LNK-026": {
    summary: "The served chain does not reach the existing device's head with its hash",
    where: "deviceLink (link-chain-mismatch)",
  },
  "LNK-027": {
    summary: "The gateway refused the linked import's sign-in: the import is erased",
    where: "deviceLink (link-sign-in-failed)",
  },
  "LNK-028": {
    summary:
      "The join request is not for the device id and keys the link code covered: left ordinary",
    where: "deviceLink (link-request-mismatch)",
  },
  "LNK-029": {
    summary: "Another device challenged the join request first (join_challenged)",
    where: "deviceLink (link-challenge-taken)",
  },
  "LNK-030": {
    summary: "The link session ended before the approval: the join continues as an ordinary one",
    where: "deviceLink (link-approval-interrupted)",
  },
  "LNK-031": {
    summary:
      "The account's chain could not be read for the whole window (an outage): the import is kept, the join continues as an ordinary one",
    where: "deviceLink (link-chain-unreachable)",
  },
  "LNK-032": {
    summary: "A step of this phone's own failed (not the relay, the peer or the chain)",
    where: "deviceLink (link-internal-error)",
  },
  "LNK-033": {
    summary: "The existing phone could not read its own verified chain head",
    where: "deviceLink (link-own-chain-unavailable)",
  },
  "LNK-034": {
    summary: "The existing phone could not read its recovery phrase after the step-up",
    where: "deviceLink (link-phrase-unreadable)",
  },
  "LNK-035": {
    summary: "The existing phone's approval of the new device failed",
    where: "deviceLink (link-approval-failed)",
  },
  "LNK-036": {
    summary:
      "The linked import's sign-in met an outage: the import is kept and tried again on the owner's word",
    where: "deviceLink (link-sign-in-unreachable)",
  },
  "LNK-037": {
    summary:
      "Linking refused before the grant: the account's join requests of the last day reached the limit (join_quota)",
    where: "deviceLink (link-join-quota)",
  },
  "LNK-038": {
    summary:
      "Linking refused before the grant: another device's join request is open (join_pending)",
    where: "deviceLink (link-join-pending)",
  },
  "LNK-039": {
    summary:
      "The existing phone could not ask the network whether a join could be stored: nothing was sent",
    where: "deviceLink (link-admission-unavailable)",
  },
  "LNK-040": {
    summary:
      "The existing phone left the link before the grant (its header back, the screen closed): its abort says link-cancelled. Shown on the new phone only",
    where: "deviceLink (link-cancelled)",
  },
  "LNK-041": {
    summary: "This phone's link codes for the day are used (5 a device a UTC day)",
    where: "deviceLink (link-tokens-spent)",
  },
  "LNK-042": {
    summary:
      "The account's link codes for the day are used (its cap over every device's issuance of the UTC day, removed devices included)",
    where: "deviceLink (link-tokens-spent-account)",
  },
};

/** The payment outcomes a person is told about, each with its support code. */
export const PAYMENT_ERRORS = {
  otherAccount: {
    message: "This subscription belongs to another AnChat account. It cannot be moved to this one.",
    code: "BUY-001",
  },
  notOurs: { message: "This purchase is not one of AnChat's plans.", code: "BUY-002" },
  notFound: {
    message:
      "The store could not find this purchase yet. It will be checked again next time you open AnChat.",
    code: "BUY-003",
    retryable: true,
  },
  unavailable: {
    message:
      "The store could not be reached. Your purchase is safe and will be checked again shortly.",
    code: "BUY-004",
    retryable: true,
  },
  rateLimited: {
    message: "Too many purchase attempts. Try again later.",
    code: "BUY-005",
    retryable: true,
  },
  failed: {
    message: "The purchase did not complete. Try again.",
    code: "BUY-006",
    retryable: true,
  },
  noPlans: {
    message: "No plans are available from the store right now. Try again later.",
    code: "BUY-007",
    retryable: true,
  },
} as const satisfies Record<string, FriendlyError>;

/**
 * The words a failed message can be given, written once: `classify`
 * recognises them in a thrown error and `messageFailureNote` in a stored reason.
 */
const NOT_REACHABLE_YET: FriendlyError = {
  message:
    "You can't reach this person yet. Once they accept your request, or you're in a group together, try again.",
  code: "MSG-012",
  retryable: false,
};
const RECIPIENT_INACTIVE: FriendlyError = {
  message: "Not delivered — their device is inactive. They need to open AnChat.",
  code: "MSG-011",
};
const CANNOT_VERIFY: FriendlyError = {
  message: "Not delivered — AnChat couldn't verify who this message would reach.",
  code: "MSG-013",
};

const NO_DEVICE_SEALABLE: FriendlyError = {
  message:
    "Not delivered — none of their devices could be reached securely. They may need to update or reinstall AnChat.",
  code: "MSG-014",
};
const RECIPIENT_MAILBOX_FULL: FriendlyError = {
  message: "Not delivered — their device can't take more messages right now. Try again later.",
  code: "MSG-023",
};

/**
 * A received message written with a cipher suite or a sealed extension this build
 * does not know (open state `update-required`): drawn in its
 * bubble. Not "unable to decrypt" — nothing is wrong with it — and not a spinner:
 * waiting changes nothing, updating does.
 */
export const messageUpdateRequired: FriendlyError = {
  message: "Update the app to read this message",
  code: "MSG-024",
};

/** A message parked by the outbox: not refused, so nothing for the user to fix. */
const SEND_PARKED: FriendlyError = {
  message: "Not sent yet — AnChat will try again the next time you open it.",
  code: "MSG-015",
};

/** A send the account's suspension holds: nothing refused it, the lift sends it. */
const SEND_HELD_SUSPENDED: FriendlyError = {
  message:
    "Not sent — your account is suspended. It is sent automatically when the suspension is lifted.",
  code: "MSG-025",
};

const NOT_IN_CONVERSATION: FriendlyError = {
  message: "Not sent — you are no longer part of this conversation.",
  code: "MSG-017",
};

const ROOM_READ_ONLY: FriendlyError = {
  message: "Not sent — this room is read only.",
  code: "MSG-026",
};

const FILE_LOST: FriendlyError = {
  message: "Not sent — the file is no longer on this phone. Pick it again to send it.",
  code: "UPL-008",
};
const FILE_NOT_CLAIMED: FriendlyError = {
  message: "Not sent — a file in it could not be stored. Delete it and send the file again.",
  code: "UPL-013",
};
const STORAGE_FULL: FriendlyError = {
  message: "Not sent — you've reached your storage limit. Free up space or upgrade.",
  code: "UPL-003",
};
/** The storage refused an attachment for the quota (`rejected:<code>`, SendRejectedReason). */
const STORAGE_REFUSED = "rejected:TIER_GATE";

/**
 * The sentence that follows the reason a conversation was taken back, when
 * messages the user wrote in it went with it: a message is never
 * deleted without a word. Empty when there were none.
 */
export function unsentMessagesNote(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? " The message you wrote in it was not sent."
    : ` The ${count} messages you wrote in it were not sent.`;
}

/**
 * What to tell the user about a message of theirs that is PARKED: the
 * outbox tried it every time it was allowed, got no answer, and sends it again
 * at the next start. Apart from `messageFailureNote` because it is a different
 * fact: that one is the server's, or the seal's, final word.
 */
export function messageParkedNote(): string {
  return formatUserError(SEND_PARKED);
}

/**
 * What to tell the user about a message of theirs the account's suspension
 * holds: not refused and not parked — it waits on this phone and is
 * sent when the suspension is lifted. Its own fact, apart from both.
 */
export function messageSuspendedNote(): string {
  return formatUserError(SEND_HELD_SUSPENDED);
}

/**
 * A public group's link (slug) could not be checked. The two facts are told apart: an
 * account under suspension is refused the check by name (`ACCOUNT_SUSPENDED`) and no
 * retry changes that, while any other failure (no network, a server error) is worth trying again.
 * Before this, both left the field silent, with a check that never passed.
 */
const SLUG_CHECK_SUSPENDED: FriendlyError = {
  message: "Your account is suspended, so a public group's link can't be set until it is lifted.",
  code: "GRP-045",
};

const SLUG_CHECK_FAILED: FriendlyError = {
  message: "Couldn't check whether this link is free. Check your connection and try again.",
  code: "GRP-046",
};

/** What a failed `slug.check-availability` says to the person, by what failed. */
export function slugCheckFailureNote(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return formatUserError(code === "ACCOUNT_SUSPENDED" ? SLUG_CHECK_SUSPENDED : SLUG_CHECK_FAILED);
}

/**
 * What to tell the user about a message of theirs the outbox gave up on, from
 * the reason stored with it (`messages.client_failed_reason`, SEND_REFUSED), or
 * undefined when the red mark says all there is to say: this device was
 * stopped (the screen over everything says it), a block (never told to the
 * blocked), or a server code with nothing the user can do.
 */
export function messageFailureNote(reason: string | null | undefined): string | undefined {
  switch (reason) {
    case SEND_REFUSED.recipientInactive:
      return formatUserError(RECIPIENT_INACTIVE);
    case SEND_REFUSED.noSharedConversation:
      return formatUserError(NOT_REACHABLE_YET);
    // The roster that arrived did not verify: not the same fact as a roster
    // that verified and left no device to seal to.
    case SEND_REFUSED.rosterUnverified:
    case SEND_REFUSED.groupStateUnverified:
      return formatUserError(CANNOT_VERIFY);
    case SEND_REFUSED.noDeviceSealable:
      return formatUserError(NO_DEVICE_SEALABLE);
    case SEND_REFUSED.recipientMailboxFull:
      return formatUserError(RECIPIENT_MAILBOX_FULL);
    case SEND_REFUSED.attachmentFileLost:
      return formatUserError(FILE_LOST);
    case SEND_REFUSED.attachmentNotClaimed:
      return formatUserError(FILE_NOT_CLAIMED);
    case STORAGE_REFUSED:
      return formatUserError(STORAGE_FULL);
    case REFUSED_NOT_A_PARTICIPANT:
      return formatUserError(NOT_IN_CONVERSATION);
    case REFUSED_ROOM_READ_ONLY:
      return formatUserError(ROOM_READ_ONLY);
    default: {
      const limit = fileTooLargeLimitOf(reason);
      return limit === null ? undefined : formatUserError(fileTooLargeForTier(limit));
    }
  }
}

/** An edit parked by the outbox: not refused, so nothing to undo. */
const EDIT_PARKED: FriendlyError = {
  message: "Edit not sent yet — AnChat will try again the next time you open it.",
  code: "MSG-022",
};
const EDIT_REFUSED_NOTE: FriendlyError = {
  message: "Not edited — the edit wasn't accepted, so the message shows its earlier text.",
  code: "MSG-018",
};
const EDIT_STALE: FriendlyError = {
  message: "Not edited — you changed this message on another device after this edit.",
  code: "MSG-019",
};
const EDIT_OF_DELETED: FriendlyError = {
  message: "Not edited — the message was deleted.",
  code: "MSG-020",
};
const EDIT_IN_READ_ONLY_ROOM: FriendlyError = {
  message: "Not edited — this room is read only.",
  code: "MSG-027",
};
const EDIT_OF_UNSENT: FriendlyError = {
  message: "Not edited — the message itself was not sent.",
  code: "MSG-021",
};

/**
 * What to tell the user about an edit of theirs that is PARKED: it
 * is sent again at the next start, and the text it shows is still on its way.
 */
export function editParkedNote(): string {
  return formatUserError(EDIT_PARKED);
}

/**
 * What to tell the user about an edit of theirs refused for good,
 * from the reason stored with it (`messages.edit_failed_reason`). Always said:
 * the text they typed is gone from the bubble, which shows the server's version
 * again, and a change nobody names reads as a message that changed by itself.
 * A reason about who the edit reaches (the recipient's devices, the group's
 * chain, this account's place in the conversation) is worded as it is for a
 * message, since it is the same fact; any other is the edit's own sentence (a
 * send's words for a plan gate speak of storage, which an edit never is).
 */
export function editFailureNote(reason: string | null | undefined): string {
  switch (reason) {
    case EDIT_REFUSED.staleWrite:
      return formatUserError(EDIT_STALE);
    case EDIT_REFUSED.messageDeleted:
      return formatUserError(EDIT_OF_DELETED);
    case REFUSED_ROOM_READ_ONLY:
      return formatUserError(EDIT_IN_READ_ONLY_ROOM);
    case SEND_REFUSED.parentFailed:
    case SEND_REFUSED.parentGone:
      return formatUserError(EDIT_OF_UNSENT);
    case SEND_REFUSED.recipientInactive:
    case SEND_REFUSED.noSharedConversation:
    case SEND_REFUSED.rosterUnverified:
    case SEND_REFUSED.groupStateUnverified:
    case SEND_REFUSED.noDeviceSealable:
    case SEND_REFUSED.recipientMailboxFull:
    case REFUSED_NOT_A_PARTICIPANT:
      return messageFailureNote(reason) ?? formatUserError(EDIT_REFUSED_NOTE);
    default:
      return formatUserError(EDIT_REFUSED_NOTE);
  }
}

/** No connection to AnChat now: the person offline, or the gateway out of reach. */
const unreachable: FriendlyError = {
  message: "Couldn't reach AnChat right now. Check your connection or try again in a moment.",
  code: "NET-001",
  retryable: true,
};

/**
 * Cross-cutting classifier: recognizes universal error shapes and returns a
 * friendly `{ message, code }`. These codes (NET-*, AUTH-002/014/015/016/021/022,
 * APP-002) are meaningful across all sites — a network failure shows NET-001
 * everywhere, which is a clean signal for support. Returns null when nothing
 * matches, so the caller's site-specific fallback is used.
 */
function classify(raw: string): FriendlyError | null {
  const m = raw.toLowerCase();
  if (!m) return null;

  if (
    m.includes("network") ||
    m.includes("fetch") ||
    m.includes("timeout") ||
    m.includes("timed out") || // SDK/HttpClient message is "request timed out after …"
    m.includes("abort") || // AbortError / "Aborted" on client-side request cancel
    m.includes("econn") ||
    m.includes("unreachable")
  ) {
    // Covers BOTH the user being offline AND our gateway being unreachable
    // (devnet flakiness). Don't solely blame the user's connection.
    return unreachable;
  }
  if (m.includes("no conversation shared with")) {
    // NoSharedConversationError: this account's keys are served
    // only to accounts sharing a conversation with it.
    return NOT_REACHABLE_YET;
  }
  if (m.includes("rate") && m.includes("limit")) {
    return {
      message: "You're doing that a bit too fast. Please wait a moment and try again.",
      code: "NET-002",
      retryable: true,
    };
  }
  if (m.includes("invalid mnemonic") || m.includes("invalid seed") || m.includes("checksum")) {
    return {
      message: "That recovery phrase doesn't look right. Please double-check the words.",
      code: "AUTH-014",
    };
  }
  if (m.includes("invalid private key") || m.includes("invalid key")) {
    return {
      message: "That private key isn't valid. Please check and try again.",
      code: "AUTH-015",
    };
  }
  if (
    m.includes("username") &&
    (m.includes("taken") || m.includes("exists") || m.includes("unique"))
  ) {
    return { message: "That username is already taken. Try a different one.", code: "AUTH-016" };
  }
  if (m.includes("wallet locked") || m.includes("not unlocked")) {
    return { message: "Wallet is locked. Please try again.", code: "AUTH-021", retryable: true };
  }
  if (m.includes("wrong password") || m.includes("invalid password") || m.includes("decrypt")) {
    return { message: "Wrong password. Please try again.", code: "AUTH-022", retryable: true };
  }
  if (m.includes("signature") || m.includes("verification failed")) {
    return { message: "Sign-in failed. Please try again.", code: "AUTH-002", retryable: true };
  }
  if (m.includes("this device was removed from your account")) {
    // `DeviceRemovedError`: permanent, and the user must know it is THIS
    // device — not the network, not the recipient — that can no longer send.
    return {
      message: "This device was removed from your account and can no longer send messages.",
      code: "DEV-001",
    };
  }
  if (m.includes("your account was deleted from another of your devices")) {
    // `AccountVanishedError`: verified from the signed vanish.
    // Nothing on screen says so — the device is erasing itself behind a blank
    // cover, and a duress vanish must not be told apart from any other fault.
    // The code still names it for the log.
    return { message: "Something went wrong. Please try again.", code: "DEV-006" };
  }
  if (m.includes("signed out after a long time without use")) {
    // `DeviceLapsedError`: permanent for this device; it returns as
    // a new device.
    return {
      message:
        "This device was signed out after a long time without use, so it can no longer send messages.",
      code: "DEV-008",
    };
  }
  if (m.includes("account_unfinished")) {
    // `ACCOUNT_UNFINISHED`: the signup's finalize never landed.
    // Finalize is run again on its own; the action can be tried once it has.
    return {
      message: "Your account is still being set up. Try again in a moment.",
      code: "AUTH-031",
      retryable: true,
    };
  }
  if (m.includes("this device is inactive")) {
    // `DEVICE_EXPIRED`: listed and lapsed, NOT final — a primary
    // revives, its writes wait. Never the words of the final lapse.
    return {
      message: "This device is inactive. What you send from here waits until it is back.",
      code: "DEV-014",
      retryable: true,
    };
  }
  if (m.includes("away from the server's")) {
    // `ClockSkewError`: a clock this far out signs and judges
    // nothing until it is right.
    return {
      message: "Your phone's clock is wrong. Set the date and time to automatic, then try again.",
      code: "DEV-012",
    };
  }
  if (m.includes("server time is unknown")) {
    // `ServerTimeUnknownError`: nothing measured yet this launch — the first
    // own-roster read measures it.
    return {
      message: "The AnChat nodes aren't reachable yet. Try again in a moment.",
      code: "DEV-013",
      retryable: true,
    };
  }
  if (m.includes("every device of the recipient is inactive")) {
    // `RecipientInactiveError`: nobody seals to a lapsed device,
    // and a message that reached none of the recipient's is not delivered.
    return RECIPIENT_INACTIVE;
  }
  if (m.includes("lists this device with a key that is not this device's")) {
    // `DeviceDisplacedError`: permanent, and it is THIS device.
    return {
      message:
        "Your account lists this device with a key that isn't this device's, so it can no longer send messages.",
      code: "DEV-005",
    };
  }
  if (m.includes("sent_at is in the future")) {
    // message-create refuses a send dated past its lead (oh.SentAtProblem): it
    // is where read cursors stand. Permanent for that message, and nothing the
    // network or a retry can fix — only the phone's clock.
    return {
      message: "Your phone's clock is ahead. Set it to the correct time, then send again.",
      code: "MSG-010",
    };
  }
  if (m.includes("no such table") || m.includes("database")) {
    return { message: "Setup problem. Please restart the app.", code: "APP-002" };
  }
  return null;
}

/**
 * Turn any thrown error into a user-safe `{ message, code }`. If the error
 * matches a cross-cutting shape (offline, locked, …), that category's
 * `{ message, code }` wins (e.g. NET-001) — the actionable cause. Otherwise the
 * site-specific `fallback` is returned.
 */
export function humanizeError(err: unknown, fallback: FriendlyError): FriendlyError {
  // By name, as the class is thrown in the data layer (encodeUnderCap): a
  // picture no encoding brings within its cap is the picture, not a failure.
  if (err instanceof Error && err.name === "MediaOverCapError") return mediaOverCap;
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return classify(raw) ?? fallback;
}

/**
 * What a failed attachment/document load shows. A storage read with no session
 * to present has its own coded text — its `message` is a log line, not
 * copy — and the two reasons are told apart, because they ask different things
 * of the person: nobody signed in (sign in), or signed in with the session's
 * JWT still on its way (wait; the only one a chat bubble can reach). A refusal
 * the gateway sent (`AUTH_MISSING` with no local reason) reads as signed out.
 * Everything else keeps showing what it showed: `fallback` when `err` is not an
 * Error.
 */
export function describeLoadFailure(err: unknown, fallback: string): string {
  if (err instanceof StorageSessionMissingError && err.reason === "no_live_jwt") {
    return formatUserError({
      message: "Still connecting. Try again in a moment.",
      code: "AUTH-051",
      retryable: true,
    });
  }
  if (isSessionMissing(err)) {
    return formatUserError({
      message: "Sign in to load this.",
      code: "AUTH-050",
      retryable: true,
    });
  }
  return err instanceof Error ? err.message : fallback;
}

/**
 * The text under a failed username search. A limit the person reached says its
 * message alone — "You've used today's searches. Try again in 7 hours." — as the
 * other refusals a person caused do; a failure carries its code, like every
 * other failure.
 */
export function userSearchFailureText(err: unknown): string {
  const fe = humanizeUserSearchError(err);
  return fe.code === "SRCH-003" ||
    fe.code === "SRCH-007" ||
    fe.code === "SRCH-008" ||
    fe.code === "SRCH-009" ||
    fe.code === "SRCH-010"
    ? fe.message
    : formatUserError(fe);
}

/**
 * The title of a blocked group: the name the block kept, else
 * a named state. The group's conversation may be erased while the block stands
 * (a group this user left), and a block made before the name was kept has none;
 * "no name on this device" is said as that, not as a made-up group name.
 */
export function blockedGroupTitle(name: string | null | undefined): string {
  return name ? name : "A group whose name this device does not hold";
}

/** Render for display: "Couldn't send. Try again. (UPL-001)". */
export function formatUserError(fe: FriendlyError): string {
  return `${fe.message} (${fe.code})`;
}

// ── Domain helpers (thin wrappers with a domain default) ─────────────────────

/**
 * The picture chosen for the profile was refused for good by the storage:
 * `reason` is `refusalOfUpload`'s (`rejected:<the SDK error's code>`, `HTTP_413` for a 413 whose body names
 * none). The avatar the profile held is still the one on show. A 413 is the picture's size, named; anything else the request's fault or a sealed file that
 * is gone, and the person chooses a picture again.
 */
export function avatarUploadRefusal(reason: string | null | undefined): FriendlyError {
  if (reason === "rejected:HTTP_413") {
    return {
      message: "That photo is too large to use as your profile picture. Choose a smaller one.",
      code: "UPL-011",
    };
  }
  return {
    message:
      "That photo could not be uploaded, so your profile picture is unchanged. Choose it again.",
    code: "UPL-012",
  };
}

/** A picture no quality or size brings within its byte cap (MediaOverCapError). */
export const mediaOverCap: FriendlyError = {
  message: "That picture can't be made small enough to use. Choose another one.",
  code: "UPL-014",
};

/** An uploaded file the server would not register under its reservation. */
export const attachmentNotRegistered: FriendlyError = {
  message: "A file you sent was not stored, so it cannot be opened. Send it again.",
  code: "UPL-010",
};

const TIER_NAMES: Record<keyof typeof MAX_FILE_BYTES, string> = {
  FREE: "Free",
  PREMIUM: "Premium",
  VIP: "VIP",
};

/**
 * Why the Add-friend search will not start a chat with the account it found: this account's tier cannot start one with that tier
 * (`canSendContactRequestTo`, judged on this phone before a request is queued). Named by
 * tiers, never by a code: it is a rule the person can act on (upgrade), not a failure.
 */
export function contactTierRefusalText(myTier: Tier, theirTier: Tier): string {
  return `${TIER_NAMES[myTier]} accounts can't start a chat with ${TIER_NAMES[theirTier]} accounts`;
}

/**
 * The contact rule could not be judged before a request: the lookup could not
 * say the found account's tier, or this account's own is not known yet. Nothing was queued; a
 * fresh search or a moment later asks again.
 */
export const contactTierUnknown: FriendlyError = {
  message: "Couldn't check this person's plan. Try again.",
  code: "FRD-017",
  retryable: true,
};

/**
 * The one message for a file over its tier's cap, at the tap or from
 * the server: it names the cap, and the tier when the cap is one of the tiers'.
 */
export function fileTooLargeForTier(limitBytes: number): FriendlyError {
  const limitMb = Math.round(limitBytes / (1024 * 1024));
  const tier = (Object.keys(MAX_FILE_BYTES) as Array<keyof typeof MAX_FILE_BYTES>).find(
    t => MAX_FILE_BYTES[t] === limitBytes,
  );
  return {
    message: tier
      ? `That file is too large. On ${TIER_NAMES[tier]}, a file can be up to ${limitMb} MB.`
      : `That file is too large. A file can be up to ${limitMb} MB.`,
    code: "UPL-005",
  };
}

/**
 * More files than fit. `refused` of them were not added and are gone from the
 * phone; `limit` is how many a message holds. One message for the whole share,
 * as the picker's over-cap message is one for the whole pick.
 */
export function shareTooManyFiles(refused: number, limit: number): FriendlyError {
  return {
    message:
      refused === 1
        ? `A message holds up to ${limit} files. One of the files you shared was not added.`
        : `A message holds up to ${limit} files. ${refused} of the files you shared were not added.`,
    code: "SHR-002",
  };
}

/** The share sheet's hand-over failed on the native side (the module's own error text is logged, not shown). */
export const shareNotReceived: FriendlyError = {
  message: "Couldn't receive what you shared. Share it again.",
  code: "SHR-003",
  retryable: true,
};

/** The shared item could not be opened any more (its read grant expired, e.g. a share restored after an update). */
export const shareNoLongerAvailable: FriendlyError = {
  message: "The item you shared is no longer available. Share it again from its app.",
  code: "SHR-005",
  retryable: false,
};

/** The chosen chat takes nothing from this account (blocked), so what was shared to it is dropped. */
export const shareChatCannotReceive: FriendlyError = {
  message: "You can't send in this chat, so what you shared was not added.",
  code: "SHR-004",
};

/**
 * What a failed attachment SEND shows. The tap does no network,
 * so what fails there is local and has a name (a class in `attachmentErrors`);
 * each is told apart by its class and never by its text.
 */
export const humanizeUploadError = (err: unknown, code = "UPL-001"): FriendlyError => {
  if (err instanceof AttachmentTooLargeError) {
    return fileTooLargeForTier(err.maxBytes);
  }
  if (err instanceof AttachmentUnreadableError) {
    return {
      message:
        err.why === "missing"
          ? "That file isn't on this phone any more. Pick it again."
          : "That file is empty, so there is nothing to send.",
      code: "UPL-006",
    };
  }
  if (err instanceof AttachmentAccountChangedError) {
    return {
      message: "You switched accounts while the file was being prepared. Send it again.",
      code: "UPL-009",
    };
  }
  if (err instanceof AttachmentNotSavedError) {
    return {
      message:
        "Couldn't get the file ready on this phone. Check that there is free space and try again.",
      code: "UPL-007",
      retryable: true,
    };
  }
  return humanizeError(err, {
    message: "Couldn't send attachment. Try again.",
    code,
    retryable: true,
  });
};

export const humanizeSendMessageError = (err: unknown, code = "MSG-001"): FriendlyError =>
  humanizeError(err, { message: "Couldn't send your message. Try again.", code, retryable: true });

/**
 * "in 7 minutes" / "in 2 hours" for a wait the server named in seconds. A
 * lookup budget refills by the hour and the day, so a wait is told in the unit a
 * person plans by, rounded UP: telling someone "1 minute" for 61 seconds sends
 * them back to a refusal.
 */
export function waitPhrase(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes < 120) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hours`;
}

/**
 * What a failed username search shows (a private lookup). Each
 * cause is its own fact, and none may read as "no one has that username":
 *
 * - no lookup token left today (`LOOKUP_TOKENS_EXHAUSTED`): a limit the person
 *   reached, said as one, with the wait when the token source knows it;
 * - no intro token left today (`INTRO_TOKENS_EXHAUSTED`): the lookup found
 *   an account, and reading its intro door
 *   (`introDoorReader`, one intro token) is what this device can no longer pay
 *   for until the next UTC day. A limit, never "try again": said with the phone's
 *   local time of the next issuance, or "tomorrow" (the wallet's day is the UTC
 *   day) when the wallet does not know it. Which bound is spent is its own fact
 *   (the server's `spent`, carried on the error): this device's day (SRCH-008),
 *   the account's devices' day (SRCH-009, its cap, spent by other or removed
 *   devices), or not known (SRCH-010, claiming neither);
 * - an answer proved under another key (`DIRECTORY_PROOF_INVALID`) or a record
 *   that is not the account's (`INTRO_RECORD_UNSIGNED`, `INTRO_RECORD_MALFORMED`):
 *   the search ran and its answer cannot be trusted, so nothing is shown;
 * - the account's own name (`SEARCH_OWN_ACCOUNT`): not a failure, said as "That's you";
 * - a build that cannot search (`DIRECTORY_KEY_NOT_PINNED`, an unknown suite):
 *   the way out is an update;
 * - anything else: a failure to search.
 */
export function humanizeUserSearchError(err: unknown): FriendlyError {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "LOOKUP_TOKENS_EXHAUSTED") {
    const next = (err as { nextIssueAtMs?: unknown }).nextIssueAtMs;
    const waitS =
      typeof next === "number" && Number.isFinite(next) ? Math.ceil((next - Date.now()) / 1000) : 0;
    const when = waitS > 0 ? `in ${waitPhrase(waitS)}` : "later";
    return {
      message: `You've used today's searches. Try again ${when}.`,
      code: "SRCH-003",
      retryable: true,
    };
  }
  if (code === "INTRO_TOKENS_EXHAUSTED") {
    const next = (err as { nextIssueAtMs?: unknown }).nextIssueAtMs;
    const when = joinQuotaWhen(
      typeof next === "number" && Number.isFinite(next) ? next : null,
      Date.now(),
    );
    const spent = (err as { spent?: unknown }).spent;
    if (spent === "device") {
      return {
        message: `This device has used today's searches for new people. You can search again ${when}.`,
        code: "SRCH-008",
        retryable: false,
      };
    }
    if (spent === "account") {
      return {
        message: `Your account's devices have used today's searches for new people. You can search again ${when}.`,
        code: "SRCH-009",
        retryable: false,
      };
    }
    // The bound is not known (null): neither one is claimed.
    return {
      message: `Searches for new people are used up for today. You can search again ${when}.`,
      code: "SRCH-010",
      retryable: false,
    };
  }
  if (code === "SEARCH_OWN_ACCOUNT") {
    return {
      message: "That's you. Search for someone else's username to add them.",
      code: "SRCH-007",
      retryable: false,
    };
  }
  if (code === "DIRECTORY_PROOF_INVALID") {
    return {
      message: "The search answer couldn't be verified, so nothing is shown. Try again later.",
      code: "SRCH-004",
      retryable: true,
    };
  }
  if (code === "INTRO_RECORD_UNSIGNED" || code === "INTRO_RECORD_MALFORMED") {
    return {
      message: "An account was found, but it couldn't be verified, so it isn't shown.",
      code: "SRCH-005",
      retryable: false,
    };
  }
  if (
    code === "DIRECTORY_KEY_NOT_PINNED" ||
    (err instanceof Error && err.name === "UnsupportedSuiteError")
  ) {
    return {
      message: "This version of AnChat can't search for people. Update the app.",
      code: "SRCH-006",
      retryable: false,
    };
  }
  return humanizeError(err, {
    message: "Couldn't search right now. Try again.",
    code: "SRCH-001",
    retryable: true,
  });
}

export const humanizeCallError = (err: unknown, code = "CALL-001"): FriendlyError =>
  humanizeError(err, {
    message: "Couldn't connect. Please try again in a moment.",
    code,
    retryable: true,
  });

/**
 * Nobody was rung: the person's devices refused the ring over their hour's ring
 * budget (RING_BUDGET_SPENT). A limit that passes by itself,
 * said with the wait the server named, rounded up (`waitPhrase`), or "a few
 * minutes" when it named none.
 */
export function ringLimitError(retryAfterSeconds: number | null): FriendlyError {
  const wait = retryAfterSeconds === null ? "a few minutes" : waitPhrase(retryAfterSeconds);
  return {
    message: `Too many calls to this person. Try again in ${wait}.`,
    code: "CALL-006",
    retryable: true,
  };
}

/**
 * The call needs Screenshot Block and the platform's block failed: the call goes on, unprotected,
 * and the user is told so. Shown on the call screen and on Android's in-app ring.
 */
export const screenshotBlockFailedError = (): FriendlyError => ({
  message: "Screenshot Block didn't turn on for this call.",
  code: "CALL-007",
});

/** iPhone: why the call has no picture-in-picture while Screenshot Block protects it. */
export const PIP_OFF_FOR_SCREENSHOT_BLOCK =
  "Picture-in-picture is off while Screenshot Block protects this call.";

/**
 * No call manager is seated: the account has not started serving yet (a switch
 * or sign-in still finishing). Not a failure of the call, and it passes by
 * itself, so it says to wait.
 */
export const callsNotUpYetError = (): FriendlyError => ({
  message: "Calls are starting up. Try again in a moment.",
  code: "CALL-004",
  retryable: true,
});

/**
 * A Space call that the server refused or that failed. A refusal names its
 * reason (the RpcError code); anything else is a failure at the site's code.
 */
export function humanizeSpaceError(err: unknown, siteCode: string): FriendlyError {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  switch (code) {
    case "TIER_GATE":
      return { message: "Hosting a Space needs Premium or VIP.", code: "SPACE-003" };
    case "SPACE_LIVE":
      return {
        message: "This group already has a live Space — join it instead.",
        code: "SPACE-004",
      };
    case "SPACE_FULL":
      return { message: "This Space is full.", code: "SPACE-005" };
    case "KICKED":
      return { message: "You were removed from this Space.", code: "SPACE-006" };
    case "SPACE_ENDED":
      return { message: "This Space has ended.", code: "SPACE-007" };
    case "TOO_MANY_DEVICES":
      return {
        message: "Too many of your devices are already in this Space.",
        code: "SPACE-008",
      };
    case "STAGE_FULL":
      return {
        message: "The stage holds 3 people besides the host. Move someone off it first.",
        code: "SPACE-011",
      };
    case "RATE_LIMITED":
      return { message: "One moment — try again.", code: siteCode, retryable: true };
    case "AUTH_FORBIDDEN":
      if (siteCode === "SPACE-001") {
        return {
          message: "Only the group's owner or an admin can start a Space.",
          code: "SPACE-009",
        };
      }
      return { message: "You can't do that in this Space.", code: siteCode };
  }
  return humanizeError(err, {
    message: "Couldn't reach the Space. Please try again in a moment.",
    code: siteCode,
    retryable: true,
  });
}

/** What a transfer sends: the chain's own coin, another token, or an NFT. */
export type TransferAsset = "native" | "token" | "nft";

/**
 * A transfer that failed, said simply. The wallet SDK's own message names
 * amounts in base units ("Insufficient native token balance. Required:
 * 4936990522485, Available: 0"), which said nothing a user can act on.
 *
 * Read by the error's class or code (@rootwallet-io/root 0.9), never its wording,
 * and told apart by what was sent — the same class means different things:
 *   - InsufficientBalanceError / InsufficientGasError: the chain's own coin is
 *     short. Sending a token or an NFT, there is too little of it for the fee;
 *     sending the coin itself (Max), the amount plus the fee is more than the
 *     balance — "you need some SOL" would be false to someone holding 2 SOL;
 *   - BitcoinInsufficientFundsError: the same for Bitcoin, unless some of the
 *     coins it lacks are not confirmed yet (change from a send, or coins just
 *     received) — then waiting is the answer, not sending less;
 *   - Solana's RPC "insufficient lamports" has no class of its own: read by
 *     that wording, kept narrow;
 *   - TokenError / NFTError "insufficient": the asset itself is short;
 *   - BitcoinDustOutputError for the recipient: too small an amount to carry;
 *   - SDKError TOKEN_METADATA_UNAVAILABLE: the token's decimals could not be
 *     read, so the SDK refused rather than guess them — nothing was sent;
 *   - SDKError INVALID_AMOUNT: the amount's form was refused (the amount field
 *     keeps it to plain decimals within the token's digits, so this is a bug
 *     if it shows);
 *   - SolanaRentError (0.3): the send would leave the sender, or credit a new
 *     account, under Solana's rent-exempt minimum — caught before signing;
 *   - SDKError QUOTE_CHANGED / QUOTE_MISMATCH (0.3): a send held to the
 *     quote the confirmation showed, refused before signing;
 *   - SPLTokenError SPL_TOKEN_BUILD_FAILED for a Token-2022 recipient without a
 *     token account whose size the SDK cannot work out (since 0.9.3 only
 *     a mint extension it does not know), MetaplexError build failures of an NFT,
 *     and TransactionError SEND_TRANSACTION_ERROR for a node refusing the funds: each nothing sent, none a retry;
 *   - after the broadcast (0.3, `sendOutcome`): an outcome not known, a send
 *     still pending, or one that can never land.
 * `feeSymbol` is the coin that pays this chain's fee, or null when not known.
 */
/** The error a wallet SDK error wraps: `cause` (WalletError), or an SDKError's `details` when it is one. */
function wrappedError(err: unknown): unknown {
  if (!(err instanceof Error)) return undefined;
  if (err.cause !== undefined) return err.cause;
  if (err.name === "SDKError") return (err as { details?: unknown }).details;
  return undefined;
}

function errorCode(err: unknown): unknown {
  return err instanceof Error ? (err as { code?: unknown }).code : undefined;
}

/**
 * The SDK refused a Token-2022 send because it would create the recipient's
 * token account and the mint uses an extension the SDK cannot size that account
 * for, so it will not quote the rent low. Since 0.9.3 every other Token-2022 mint is quoted and sent to a new holder, Max
 * included; this refusal is what is left, and it is final for that mint.
 * SPL_TOKEN_BUILD_FAILED carries other refusals too (a non-transferable mint, a
 * mint account that could not be read, which a retry can cure), and this one has
 * no code of its own, so it is told apart by its wording:
 * @rootwallet-io/root-core 0.9.3 `associatedTokenAccountLen`, wrapped by
 * `SPLTokenHandler.token2022AccountLen`.
 */
function isToken2022RecipientUnquotable(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "SPLTokenError" &&
    errorCode(err) === "SPL_TOKEN_BUILD_FAILED" &&
    err.message.includes("which this wallet cannot size a token account for")
  );
}

/**
 * The node refused the broadcast for funds: the SDK's TransactionError
 * SEND_TRANSACTION_ERROR over the provider's error. ethers names it by code
 * (INSUFFICIENT_FUNDS); a node error ethers did not classify keeps only the
 * node's wording, geth's "insufficient funds for intrinsic transaction cost"
 * (as @rootwallet-io/root-core 0.9.3 `sendFailure` wraps it, unchanged since 0.3.2).
 * Root Wallet 0.9.3 counts the OP-stack L1 data fee in Max and every
 * quote on Base, so Max no longer builds such a send; this names any that still
 * reaches the node (an amount typed with the balance moving under it).
 */
function isNodeFundsRefusal(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== "TransactionError") return false;
  if (errorCode(err) !== "SEND_TRANSACTION_ERROR") return false;
  if (errorCode(wrappedError(err)) === "INSUFFICIENT_FUNDS") return true;
  return err.message.toLowerCase().includes("insufficient funds for intrinsic transaction cost");
}

/**
 * The MetaplexError codes of a transfer the SDK could not build (@rootwallet-io/root-core 0.9.4 `MetaplexErrorCode`). A DAS lookup that failed
 * by the network (METAPLEX_FETCH_FAILED) is not one: it keeps the connection
 * wording of the generic path, and a retry may succeed.
 */
const NFT_BUILD_FAILURES: readonly unknown[] = [
  "METAPLEX_COMPRESSED_TRANSFER_FAILED",
  "METAPLEX_BUILD_FAILED",
];

/** The MetaplexError an NFT transfer failed with: `transferNFT` wraps it in SDKError TRANSACTION_FAILED. */
function nftMetaplexCode(err: unknown): unknown {
  const inner =
    err instanceof Error && err.name === "SDKError" && errorCode(err) === "TRANSACTION_FAILED"
      ? wrappedError(err)
      : err;
  return inner instanceof Error && inner.name === "MetaplexError" ? errorCode(inner) : undefined;
}

/** An NFT transfer the SDK could not build. */
function isNftBuildFailure(err: unknown): boolean {
  return NFT_BUILD_FAILURES.includes(nftMetaplexCode(err));
}

export function humanizeTransferError(
  err: unknown,
  sent: { asset: TransferAsset; feeSymbol: string | null },
  fallbackCode = "WALLET-002",
): FriendlyError {
  const name = err instanceof Error ? err.name : "";
  const m = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  const sdkCode = name === "SDKError" ? (err as { code?: unknown }).code : undefined;
  const coin = sent.feeSymbol ?? "of this network's coin";
  if (name === "BitcoinInsufficientFundsError") {
    if (((err as { unconfirmedCount?: number }).unconfirmedCount ?? 0) > 0) {
      return {
        message: "Part of your bitcoin hasn't confirmed yet. Wait a few minutes, or send less.",
        code: "WALLET-025",
      };
    }
    return {
      message: "Not enough BTC left to pay the network fee. Send a little less.",
      code: "WALLET-023",
    };
  }
  if (name === "BitcoinDustOutputError") {
    return {
      message: "That amount is too small for the Bitcoin network to carry. Send a bit more.",
      code: "WALLET-026",
    };
  }
  if (sdkCode === "TOKEN_METADATA_UNAVAILABLE") {
    return {
      message: "Couldn't read this token's details, so nothing was sent. Try again in a moment.",
      code: "WALLET-027",
      retryable: true,
    };
  }
  if (sdkCode === "INVALID_AMOUNT") {
    return { message: "That amount can't be sent for this token.", code: "WALLET-028" };
  }
  // MUTATION: this branch removed — Max says "Couldn't work out the most you can send. Try again." (WALLET-044), a retry that can never succeed.
  if (isToken2022RecipientUnquotable(err)) {
    return {
      message: "This token can't be sent to someone who doesn't hold it yet. Nothing was sent.",
      code: "WALLET-046",
    };
  }
  // MUTATION: this branch removed — the build failure reads as "Send failed" (WALLET-001).
  if (isNftBuildFailure(err)) {
    return {
      message: "This NFT can't be sent from AnChat yet. Nothing was sent.",
      code: "WALLET-048",
    };
  }
  // MUTATION: this branch removed — a network without NFT lookup reads as a retryable "Couldn't send".
  if (nftMetaplexCode(err) === "METAPLEX_DAS_UNAVAILABLE") {
    return {
      message:
        "This network can't look up this NFT, so it can't be sent from here. Nothing was sent.",
      code: "WALLET-049",
    };
  }
  // MUTATION: this branch removed — the node's refusal reads as "Transfer failed".
  if (isNodeFundsRefusal(err)) {
    return sent.asset === "native"
      ? {
          message:
            "The amount plus the network fee is more than your balance. Nothing was sent. Lower the amount and try again.",
          code: "WALLET-047",
        }
      : {
          message: `You need some ${coin} in this wallet to pay the network fee.`,
          code: "WALLET-021",
        };
  }
  const outcome = sendOutcome(err);
  if (outcome === "unknown") {
    return {
      message:
        "We couldn't confirm whether this payment went out. Check your activity in a few minutes before sending again.",
      code: "WALLET-030",
    };
  }
  if (outcome === "pending") {
    return {
      message: "This payment was sent and hasn't confirmed yet. Don't send it again.",
      code: "WALLET-037",
    };
  }
  if (outcome === "dropped") {
    return {
      message: "This payment didn't go through, and nothing was spent. You can send it again.",
      code: "WALLET-038",
      retryable: true,
    };
  }
  if (name === "SolanaRentError") {
    const e = err as { party?: unknown; minimum?: unknown };
    const minimum = typeof e.minimum === "bigint" ? lamportsAsSol(e.minimum) : null;
    if (e.party === "recipient") {
      return {
        message: `This address has no Solana account yet, so it must receive at least ${minimum ?? "the minimum"} SOL.`,
        code: "WALLET-040",
      };
    }
    return {
      message: `Solana keeps ${minimum ?? "a small amount of"} SOL in every account. Send a little less, or use Max.`,
      code: "WALLET-039",
    };
  }
  if (sdkCode === "QUOTE_CHANGED") {
    return {
      message:
        "The network fee changed, so nothing was sent. Check the new cost and confirm again.",
      code: "WALLET-041",
    };
  }
  if (sdkCode === "QUOTE_MISMATCH") {
    return {
      message: "The cost shown was for a different payment, so nothing was sent.",
      code: "WALLET-042",
    };
  }
  if (
    name === "InsufficientBalanceError" ||
    name === "InsufficientGasError" ||
    m.includes("insufficient funds for gas") ||
    m.includes("insufficient lamports")
  ) {
    if (sent.asset === "native") {
      return {
        message: `Not enough ${coin} left to pay the network fee. Send a little less.`,
        code: "WALLET-023",
      };
    }
    return {
      message: `You need some ${coin} in this wallet to pay the network fee.`,
      code: "WALLET-021",
    };
  }
  if ((name === "TokenError" || name === "NFTError") && m.includes("insufficient")) {
    return sent.asset === "nft"
      ? { message: "You no longer hold this NFT.", code: "WALLET-024" }
      : { message: "You don't have enough for this amount.", code: "WALLET-022" };
  }
  return humanizeError(err, {
    message: "Couldn't send. Check the amount and network, then try again.",
    code: fallbackCode,
    retryable: true,
  });
}

/**
 * Whether the wallet SDK refused a password as not this wallet's (0.200:
 * `SDKError` code INCORRECT_PASSWORD, from every call that proves one).
 *
 * Read by name and code, not `instanceof`: `@rootwallet-io/root/react` bundles its own
 * copy of the `SDKError` class, so an error from the provider's wallet is never
 * an instance of the one `@rootwallet-io/root` exports. The message is not a contract.
 */
export function isWrongWalletPassword(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "SDKError" &&
    (err as { code?: unknown }).code === "INCORRECT_PASSWORD"
  );
}

/**
 * Whether the wallet SDK says the wallet stores no recovery phrase (0.200:
 * `SDKError` code NO_MNEMONIC, from `getMnemonic` on a wallet that
 * `importPrivateKey()` created on an empty store). A fact about the account, not a
 * failure: the recovery-phrase screen names it.
 *
 * Read by name and code for the same reason as `isWrongWalletPassword`.
 */
export function isNoRecoveryPhrase(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === "SDKError" &&
    (err as { code?: unknown }).code === "NO_MNEMONIC"
  );
}

/** Lamports as SOL, every digit (890880 → "0.00089088"). */
function lamportsAsSol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const fraction = (lamports % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * What a failed send says about the step that cannot be taken back, its
 * broadcast (wallet SDK 0.3). The SDK judges it
 * on every chain and names it by class:
 *   - "unknown": `BroadcastOutcomeUnknownError` — the transaction was signed and
 *     handed over and the answer was lost (timeout, dropped connection, 5xx, a
 *     foreign answer) — or `SendTrackingError` — it left and following it failed.
 *     Either may land: "try again" would pay a second time;
 *   - "pending": `SendStillPendingError` — it left, the SDK's wait ended before
 *     the chain decided it, and it is still tracked;
 *   - "dropped": `SendDroppedError` — it can never land and spent nothing;
 *   - "refused": anything else — nothing left, or the network refused it.
 * A network that already holds the transaction is a success in 0.3, so a
 * replayed broadcast never reaches here.
 *
 * One fact the SDK cannot know is ours: the gateway answers a function that ran
 * out of time with 429 RATE_LIMITED (Orama classifyInvokeError puts ErrTimeout
 * with the rate limits), and 408 likewise, and rpc-btc-http may have handed the
 * transaction over before it did. The SDK reads a 4xx on the broadcast as a
 * refusal, so a 408 or 429 on `POST /tx` is "unknown" here. (A 429 of the relay
 * budget never reaches the SDK: relayedFetch throws the pause before anything is
 * sent.)
 */
function sendOutcome(err: unknown): "unknown" | "pending" | "dropped" | "refused" {
  if (!(err instanceof Error)) return "refused";
  if (err.name === "BroadcastOutcomeUnknownError" || err.name === "SendTrackingError") {
    return "unknown";
  }
  if (err.name === "SendStillPendingError") return "pending";
  if (err.name === "SendDroppedError") return "dropped";
  if (err.name === "BitcoinHttpError") {
    const e = err as Error & { status?: number; url?: string };
    const isBroadcast = typeof e.url === "string" && /\/tx$/.test(e.url);
    if (isBroadcast && (e.status === 408 || e.status === 429)) return "unknown";
  }
  return "refused";
}

/**
 * A sign-in that failed on the session's device key, by its code —
 * the native module's or the gateway's — never by its text; null for any other
 * failure. Checked before the generic sign-in message: "try again" is wrong for
 * a phone that has nowhere to keep the key, and for a device the account
 * removed.
 *
 * `DEVICE_REVOKED` reaches this only when the erase that answers it failed: a sign-in refused as a revoked device erases the account from the
 * phone and shows the removed notice instead (`eraseAccountRefusedAsRemoved`).
 * What is left to say then is what the person has to do by hand.
 */
export function humanizeDeviceKeyError(err: unknown): FriendlyError | null {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  if (code === "DEVICE_KEY_UNAVAILABLE") {
    return {
      message:
        "This phone can't keep the secure key AnChat signs in with, so it can't sign in here.",
      code: "AUTH-040",
      retryable: false,
    };
  }
  // The phone's own key store (modules/anchat-device-key) — never the
  // gateway's DEVICE_KEY_INVALID / DEVICE_KEY_TAKEN, which are verdicts.
  if (
    code === "DEVICE_KEY_MISSING" ||
    code === "DEVICE_KEY_READ_FAILED" ||
    code === "DEVICE_KEY_SIGN_FAILED" ||
    code === "DEVICE_KEY_DELETE_FAILED"
  ) {
    return {
      message: "Couldn't use this phone's secure key. Please try again.",
      code: "AUTH-041",
      retryable: true,
    };
  }
  if (code === "DEVICE_REVOKED") {
    return {
      message:
        "This phone was removed from your account, and AnChat couldn't erase the account from it. Remove the account from this phone, then add it again.",
      code: "AUTH-042",
      retryable: false,
    };
  }
  // The GATEWAY's restricted session — not the
  // router's DEVICE_PENDING below. Not final: it ends at the next refresh once
  // the device is admitted, so it is worth asking again.
  if (code === "DEVICE_PENDING_APPROVAL") {
    return {
      message:
        "Your account isn't open to this phone yet. Approve it from your other device, then try again.",
      code: "AUTH-046",
      retryable: true,
    };
  }
  if (
    code === "DEVICE_KEY_INVALID" ||
    code === "DEVICE_KEY_TAKEN" ||
    code === "DEVICE_SIGNATURE_INVALID" ||
    code === "DEVICE_PENDING" ||
    code === "DEVICE_MESSAGE_MISMATCH"
  ) {
    return {
      message: "AnChat couldn't confirm this phone, so you aren't signed in.",
      code: "AUTH-043",
      retryable: false,
    };
  }
  return null;
}

/**
 * The gateway refused a sign-in as a REVOKED DEVICE and the proof it gave for it
 * is not the account's: a statement the
 * account's key did not sign, or one that names another phone, account or
 * namespace. Nothing was erased, and the person is told whose fault that is.
 */
export function misbehavingGatewayRemovalMessage(): FriendlyError {
  return {
    message:
      "The server says this phone was removed from your account, but the proof it gave doesn't come from your account, so AnChat didn't believe it and erased nothing. Try again later; if it keeps happening, don't trust this server.",
    code: "AUTH-048",
    retryable: true,
  };
}

/**
 * The gateway refused a sign-in as a REVOKED DEVICE and none of the account's
 * devices vouch for it (an operator's or a function's revoke, or one made before
 * a device signed its removals): no claim was made, so nothing was wrong with
 * the server's answer. Nothing was erased; this phone's key can no longer sign
 * in, so a new one is the way back.
 */
export function unprovenRemovalMessage(): FriendlyError {
  return {
    message:
      "The server says this phone can no longer sign in to your account, but none of your devices removed it, so nothing was erased. To use the account here again, remove it from this phone and add it again.",
    code: "AUTH-049",
    retryable: false,
  };
}

/**
 * What the app says while the namespace refuses this build or this device
 * (AppRefusalBanner): what the user can do, and that their own data is still
 * here.
 */
export function appRefusalMessage(
  refusal: "APP_UPDATE_REQUIRED" | "ATTESTATION_INVALID" | "DEVICE_CANNOT_ATTEST",
): FriendlyError {
  switch (refusal) {
    case "APP_UPDATE_REQUIRED":
      return {
        message:
          "This version of AnChat is no longer supported. Update the app to send and receive again — your chats stay on this phone.",
        code: "AUTH-044",
        retryable: false,
      };
    case "ATTESTATION_INVALID":
      return {
        message:
          "AnChat can't verify this app or this phone, so it can't send or receive. Install AnChat from the official store.",
        code: "AUTH-045",
        retryable: false,
      };
    case "DEVICE_CANNOT_ATTEST":
      return {
        message:
          "This phone could not prove that it runs the genuine AnChat, so it can't send or receive. Restart the phone and open AnChat again — your chats stay on this phone.",
        code: "AUTH-052",
        retryable: false,
      };
  }
}

/**
 * Signup-only: the sign-in token expires while the user sits on the username
 * screen, and the failure is UNRECOVERABLE THERE.
 *
 * The token minted at wallet sign-in lives ~15 minutes. `JwtSessionManager`
 * refuses to refresh it during onboarding — the guard requires
 * `status === "authenticated"`, and by definition there is no account yet;
 * creating one is the point of the screen. So the call goes out unauthenticated,
 * the function answers AUTH_REQUIRED, and every retry does exactly the same.
 * "Start again" is the honest instruction, not a fob-off.
 *
 * Checked BEFORE `humanizeError` because no cross-cutting classifier matches
 * this shape, and DELEGATED after, so the failures that DO have their own
 * correct message keep it — offline is still NET-001, a taken username is still
 * AUTH-016. `retryable: false` because retrying on this screen cannot work.
 *
 * Deliberately NOT added to `classify`: elsewhere in the app an expired token
 * refreshes silently, so "start the whole process again" is only true here. The
 * remedy is context-specific, so the context owns the wording.
 */
export function humanizeSignupError(err: unknown, code = "AUTH-010"): FriendlyError {
  const raw = (
    err instanceof Error ? err.message : typeof err === "string" ? err : ""
  ).toLowerCase();
  if (raw.includes("missing or invalid auth") || raw.includes("auth_required")) {
    return {
      message: "Your sign-in expired before the account was created. Please start again.",
      code: "AUTH-017",
      retryable: false,
    };
  }
  if (raw.includes("signup_cap")) {
    // The namespace's hourly signup cap: nothing is wrong with this
    // signup, and it goes through once the hour moves on.
    return {
      message: "Too many new accounts are being created right now. Try again in a little while.",
      code: "AUTH-032",
      retryable: true,
    };
  }
  return humanizeError(err, {
    message: "Couldn't create your account. Try again.",
    code,
    retryable: true,
  });
}

// ── Device approval + recovery words ────────
//
// Two kinds live here. Failures (a call that threw) go through `humanizeError`
// and are shown with `formatUserError`, code included, like everywhere else.
// Refusals the user caused and can fix on the spot — a word that is not on the
// list, the wrong words, a throttle — are plain statements with a code for the
// registry; the screens show their `message` alone, next to the field.

/** A server refusal carries its reason in `details.reason`, and as its message. */
function refusalReason(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const details = (err as { details?: { reason?: unknown } }).details;
    if (typeof details?.reason === "string") return details.reason;
  }
  return err instanceof Error ? err.message : "";
}

/**
 * The account being full (`DEVICE_LIMIT`, or the same fact raised on this device
 * before anything was signed): one sentence everywhere, final — no "try again" to
 * press, the way out is removing a device on another phone.
 */
function deviceLimitError(err: unknown): FriendlyError | null {
  if (!isDeviceLimit(err)) return null;
  return { message: deviceLimitText(deviceLimitOf(err)), code: "ADM-015", retryable: false };
}

/** Asking the account's devices to let this one in. */
export function humanizeJoinError(err: unknown): FriendlyError {
  const full = deviceLimitError(err);
  if (full) return full;
  const reason = refusalReason(err);
  if (reason === "join_pending") {
    return {
      message:
        "Another request to join this account is already waiting. If it isn't yours, deny it from one of your devices.",
      code: "ADM-004",
    };
  }
  if (reason === "join_quota") {
    return { message: "Too many requests today — try again tomorrow.", code: "ADM-005" };
  }
  if (reason === "already_registered") {
    // The server holds this phone as a device of the account already:
    // asking again is refused the same way, and the way on is the identity
    // check a fresh start runs, which finds it listed.
    return {
      message:
        "This phone is already one of your account's devices. Close AnChat and open it again.",
      code: "ADM-016",
      retryable: false,
    };
  }
  return humanizeError(err, {
    message: "Couldn't reach your other devices. Try again.",
    code: "ADM-003",
    retryable: true,
  });
}

/**
 * What the join screen says about the last thing that went wrong, and whether
 * "Ask again" can help. Read from the error AS THROWN — its code
 * and reason — never from its message: a refusal no new request can change
 * (`retryable: false`: this phone already registered) offers no "Ask again".
 */
export function joinProblemOf(error: unknown): {
  problem: FriendlyError | null;
  askAgain: boolean;
} {
  if (error === null || error === undefined) return { problem: null, askAgain: true };
  const problem = humanizeJoinError(error);
  return { problem, askAgain: problem.retryable !== false };
}

/**
 * A recovery that could not start. Two refusals are final and
 * said as themselves, never "Try again": the account is full
 * (`DEVICE_LIMIT`), or another recovery of the account is already open
 * (`CONFLICT recovery_pending`) — the server holds one at a time, and it ends
 * only when it completes or one of the account's devices cancels it.
 */
export function humanizeRecoveryStartError(err: unknown): FriendlyError {
  const full = deviceLimitError(err);
  if (full) return full;
  if (refusalReason(err) === "recovery_pending") {
    return {
      message:
        "A recovery of this account is already in progress. Another can start only once it has finished or been cancelled on one of your devices.",
      code: "ADM-017",
      retryable: false,
    };
  }
  return humanizeError(err, {
    message: "Couldn't start the recovery. Try again.",
    code: "ADM-008",
    retryable: true,
  });
}

/**
 * The account's head lists no device, so nobody can approve this phone. Not a failure to retry: the way in is a recovery, or none.
 */
/** The own profile cannot be restored on this phone: its state, said plainly. */
export function restoreProfileLost(state: string): FriendlyError {
  switch (state) {
    case "profile-owner-key-lost":
      return {
        message:
          "Your profile couldn't be brought back: its key was lost with your devices. Enter your name and picture again in Settings.",
        code: "RST-005",
      };
    case "escrow-unsupported-suite":
      return {
        message:
          "Your profile is kept safe, but this version of the app can't open it. Update the app to bring it back.",
        code: "RST-005",
      };
    default:
      return {
        message: `The server's copy of your profile couldn't be read (${state}). You can enter it again in Settings.`,
        code: "RST-005",
      };
  }
}

/** A restore step that failed, by its step; `detail` is the step's named error. */
export function restoreStepFailed(
  step: "profile" | "snapshot" | "index" | "group",
  detail: string,
): FriendlyError {
  switch (step) {
    case "profile":
      return {
        message: `Your profile couldn't be read on this phone (${detail}). You can go on; it is asked again later.`,
        code: "RST-001",
      };
    case "snapshot":
      return {
        message: `Your chats couldn't be brought back yet (${detail}). You can go on; this phone tries again when it reconnects.`,
        code: "RST-002",
        retryable: true,
      };
    case "index":
      return {
        message: `Your private groups couldn't be looked up (${detail}). You can go on; this phone tries again later.`,
        code: "RST-003",
        retryable: true,
      };
    case "group":
      return {
        message: `A private group couldn't be read (${detail}). You can go on; this phone tries again later.`,
        code: "RST-004",
        retryable: true,
      };
  }
}

/**
 * The restore's facts could not be read: said by name, with the way on. The error
 * itself is in the log (`restore.read_failed`).
 */
export const restoreReadFailed: FriendlyError = {
  message:
    "This phone couldn't check how your account's restore is going. You can go on; what is still on its way arrives in the background.",
  code: "RST-006",
};

/** "Continue" could not be recorded: the cover stays, says so, and keeps the button. */
export const restoreContinueFailed: FriendlyError = {
  message: "Couldn't go on just now. Try again.",
  code: "RST-007",
  retryable: true,
};

/** The restore ended and the cover could not be taken away: said, with Try again. */
export const restoreLeaveFailed: FriendlyError = {
  message: "This phone couldn't open the app yet. Try again.",
  code: "RST-008",
  retryable: true,
};

export const joinNoApprover: FriendlyError = {
  message: "No device of this account can approve this phone.",
  code: "ADM-013",
};

/** Any other admission step that failed: creating words, recovery, sign-out. */
export const humanizeAdmissionError = (
  err: unknown,
  code: string,
  message: string,
): FriendlyError => deviceLimitError(err) ?? humanizeError(err, { message, code, retryable: true });

/**
 * A recovery the account stopped from another of its devices: the gateway refused
 * this phone's session as revoked while it waited. Final, never "try again" and never ADM-009
 * (which is a check that could not reach the server): the way on is removing the account here.
 */
export const recoveryStopped: FriendlyError = {
  message: "The recovery was stopped from another of your devices. This phone was not added.",
  code: "ADM-041",
  retryable: false,
};

export const recoveryWordsWrong: FriendlyError = {
  message: "Those aren't this account's recovery words.",
  code: "ADM-006",
};

export const recoveryThrottled = (seconds: number): FriendlyError => ({
  message: `Please wait ${seconds} seconds and try again.`,
  code: "ADM-007",
  retryable: true,
});

export const recoveryWordNotOnList: FriendlyError = {
  message: "That isn't one of the recovery words. Check the spelling.",
  code: "ADM-010",
};

export const recoveryWordMismatch = (position: number): FriendlyError => ({
  message: `That isn't word ${position}. Check what you wrote down.`,
  code: "ADM-010",
});

/** A room delete the server refused (not an admin any more): the room is back. */
export const roomDeleteRefused: FriendlyError = {
  message: "You can no longer delete this room, so it is back.",
  code: "GRP-017",
};

/**
 * The first admission of a new group — the members chosen when it was created
 * — refused because one of them can't be added (a participant-add
 * refusal). The group was created and stays; nobody of that list was invited.
 * Names nobody and does not say who blocked whom: a block is its blocker's to
 * keep. Says where to add people instead: the group's own picker, whose
 * admission tells the admin when someone can't be added (GRP-020). It cannot
 * promise to list only those who can be: the picker is local, and who
 * blocked the group is the blocker's to keep.
 */
export const groupCreateInvitationsNotSent: FriendlyError = {
  message:
    "Your group was created, but the people you chose were not invited: one of them can't be added. Add people again from the group's info.",
  code: "GRP-019",
};

/**
 * Promote or demote the server refused: only the group's OWNER
 * changes admin roles. An honest client never sends one (changeMemberRole
 * refuses first), so this is a device whose view of who owns the group was
 * behind, or a modified client; the role it showed is back as the server holds it.
 */
export const memberRoleChangeRefused: FriendlyError = {
  message:
    "Only the group's owner can make someone an admin or take admin away, so the change was undone.",
  code: "GRP-021",
};

/**
 * An admission stopped because the group is full: the cap
 * follows the group OWNER's plan, so it is the owner's to lift, whoever tried to
 * add. `limit` is the cap the plan allows, counted with the owner.
 */
export const groupFull = (limit: number): FriendlyError => ({
  message: `This group is full: its owner's plan allows ${limit} members, you included. Nobody was added.`,
  code: "GRP-022",
});

/** An invitation accepted into a group already full on its owner's plan. */
export const groupFullToJoin = (limit: number): FriendlyError => ({
  message: `This group is full: its owner's plan allows ${limit} members. You weren't added; the invitation is still there.`,
  code: "GRP-031",
});

/**
 * A group at its own ceiling, which no plan lifts: a public
 * group's 1024 members, a private group's 256 with its invitations. `joining`: said
 * to the person who accepted an invitation, which still stands.
 */
export const groupAtMaxMembers = (
  limit: number,
  kind: "public" | "private",
  joining = false,
): FriendlyError => ({
  message: `This group is full: a ${kind} group holds up to ${limit} members${
    kind === "private" ? ", invitations included" : ""
  }. ${joining ? "You weren't added; the invitation is still there." : "Nobody was added."}`,
  code: "GRP-043",
});

/** A group edit refused for a reason with no name of its own: the group is back. */
export const groupUpdateRefused: FriendlyError = {
  message: "The group couldn't be updated, so it is back as it was.",
  code: "GRP-023",
};

/** The link (slug) the owner chose was taken by another group: the old link is back. */
export const groupSlugTaken: FriendlyError = {
  message: "That group link is already taken, so the old link is back. Choose another.",
  code: "GRP-024",
};

/** A group edit this account may no longer make: the group is back as it was. */
export const groupUpdateNotAllowed: FriendlyError = {
  message: "You can no longer make this change to the group, so it is back as it was.",
  code: "GRP-025",
};

/**
 * A ban the server refused: this account may not make it any more —
 * no longer an admin, or an admin banning another admin, which only the owner
 * does. The group's list is back as the server holds it.
 */
export const groupBanRefused: FriendlyError = {
  message:
    "That change to the group's ban list isn't allowed for you any more, so it was undone. Only the owner can ban an admin.",
  code: "GRP-028",
};

/**
 * An admission refused because someone it names is banned from the group. Said to the ADMIN, who must lift the ban first: a ban is the
 * group's fact, not the banned person's to keep from them, so unlike a block it
 * is told. It names no one: the Banned list does.
 */
export const groupAddInviteeBanned: FriendlyError = {
  message:
    "Nobody was added: one of the people you chose is banned from this group. Lift their ban from the group's Banned list first.",
  code: "GRP-029",
};

// ── Private groups ────────────────────────────────────────
//
// The codes the private-group flows throw (`privateGroupFlows.ts`), as strings here:
// this module stays free of the core's imports, and the spec holds each string to
// the core's constant (`tests/specs/private-group-copy.test.ts`).

/** `GROUP_OWNER_CANNOT_LEAVE`: the owner deletes the group or hands it over first. */
export const groupOwnerCannotLeave: FriendlyError = {
  message:
    "You own this group, so you can't leave it. Delete the group or hand it to an admin first.",
  code: "GRP-032",
};

/**
 * `GROUP_TRANSFER_WITHOUT_OFFER`: the heir's offer has not landed on this phone yet. The
 * admin's phone sends it by itself once it reads the promotion, so nobody is told
 * to do anything but wait.
 */
export const groupTransferWithoutOffer: FriendlyError = {
  message:
    "That admin's phone hasn't confirmed it can take the group yet. This happens on its own once their phone is online. Try again in a moment.",
  code: "GRP-033",
};

/** A private group's create the log refused for good: taken back from this device. */
export const privateGroupCreateRefused: FriendlyError = {
  message:
    "The group couldn't be created, and was removed from this device. Try creating it again.",
  code: "GRP-039",
};

/**
 * Why a private group's leave or decline was refused, by name: the write loop's refusal
 * (`GroupLogWriter.onFailed`): its change superseded by the head it met, its entry judged invalid
 * by the group's readers, or the server's refusal.
 */
export function privateGroupLeaveRefused(
  kind: "leave" | "decline",
  refusal: string,
): FriendlyError {
  const why = whyPrivateGroupChangeRefused(refusal);
  return {
    message:
      kind === "leave"
        ? `You haven't left this group: ${why}. Try leaving again.`
        : `The invitation wasn't declined: ${why}. Try again.`,
    code: "GRP-040",
  };
}

/** The write loop's refusal (`code` or `code: reason`) in the person's words. */
function whyPrivateGroupChangeRefused(refusal: string): string {
  return refusal.startsWith("GROUP_CHANGE_SUPERSEDED")
    ? "the group changed before your request was sent"
    : refusal.startsWith("GROUP_CHANGE_INVALID")
      ? "the group's members did not accept it"
      : `the server refused it (${refusal})`;
}

/** What each of the person's own private-group changes is called when it did not happen. */
const PRIVATE_GROUP_CHANGE_NOT_MADE: Readonly<Record<string, string>> = {
  settings: "The group's details weren't changed",
  room: "The group's rooms weren't changed",
  role: "The member's role wasn't changed",
  remove: "The member wasn't removed",
  cancel: "The invitation wasn't taken back",
  ban: "The ban wasn't set",
  unban: "The ban wasn't lifted",
  invite: "Nobody was invited",
  delete: "The group wasn't deleted",
  accept: "You haven't joined the group",
};

/** The change kinds a person makes whose refusal is said by `privateGroupChangeRefused`. */
export const PRIVATE_GROUP_TOLD_CHANGES: readonly string[] = Object.keys(
  PRIVATE_GROUP_CHANGE_NOT_MADE,
);

/**
 * A change the person made to a private group, refused for good by the group's log (the write
 * loop's `onFailed`): what did not happen, and why, by name. Leave and decline have their own
 * words (`privateGroupLeaveRefused`); a duty the device owes on its own is never said here.
 */
export function privateGroupChangeRefused(intent: string, refusal: string): FriendlyError {
  const what = PRIVATE_GROUP_CHANGE_NOT_MADE[intent] ?? "Your change to this group wasn't made";
  return {
    // The log's own name rides along when the words above do not carry it.
    message: `${what}: ${whyPrivateGroupChangeRefused(refusal)}${refusal.startsWith("GROUP_CHANGE_") ? ` (${refusal})` : ""}. Try again.`,
    code: "GRP-042",
  };
}

/** The private-group codes a screen says by name, keyed by the code the core throws. */
export const PRIVATE_GROUP_REFUSALS: Readonly<Record<string, FriendlyError>> = {
  GROUP_OWNER_CANNOT_LEAVE: groupOwnerCannotLeave,
  GROUP_TRANSFER_WITHOUT_OFFER: groupTransferWithoutOffer,
};

/**
 * A private-group action's failure: the named refusals of the flows by their own words,
 * then the cross-cutting shapes and the site's `fallback`, as `humanizeError` does.
 * Reads the thrown error's `code` (a `DomainError`'s) without importing the class.
 */
export function humanizePrivateGroupError(err: unknown, fallback: FriendlyError): FriendlyError {
  const code =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : null;
  if (code && PRIVATE_GROUP_REFUSALS[code]) return PRIVATE_GROUP_REFUSALS[code];
  return humanizeError(err, fallback);
}

/** An admission the server refused for the same reason: nobody was added. */
export const groupAddInviteeBlocked: FriendlyError = {
  message: "Nobody was added: one of the people you chose can't be added to this group.",
  code: "GRP-020",
};

/**
 * The welcome trial the server refused because this phone was given one
 * already (one per device): for this account or another that signed
 * up here. Says what is true and what is not lost: nothing was taken from the
 * account, and Premium stays one purchase away.
 */
export const trialDeviceUsed: FriendlyError = {
  message:
    "There's no welcome trial for this account: this phone has already had one. You can still get Premium any time.",
  code: "PREM-001",
};

/**
 * What a scanned friend QR that could not become a request says,
 * by the name `requestDm` refused it with. The QR names an account, but the
 * text never does: whose code it was is not this screen's to say.
 */
export function friendQrRequestRefusal(code: string): FriendlyError {
  switch (code) {
    case "CANNOT_REQUEST_SELF":
      return {
        message: "That's your own code. Scan your friend's code, or show yours for them to scan.",
        code: "FRD-004",
      };
    case "DM_ALREADY_CONTACT":
      return { message: "You're already friends.", code: "FRD-005" };
    case "BLOCKED_BY_YOU":
      return { message: "You blocked this user. Unblock them to add them.", code: "BLK-003" };
    case "DM_REQUEST_DOOR_MALFORMED":
      return friendCodeMalformed;
    case "DOORS_NOT_READY":
      return doorsNotReady;
  }
  return friendQrRequestNotQueued;
}

/**
 * A request, accept or unblock asked in the first seconds after the account opened, before
 * this phone's first doors were ready (`DOORS_NOT_READY`): nothing was written or sent. It names
 * no mechanism and no person.
 */
export const doorsNotReady: FriendlyError = {
  message: "AnChat is still getting ready. Try again in a moment.",
  code: "FRD-019",
  retryable: true,
};

/** Whether `err` is the refusal `doorsNotReady` speaks for (`DOORS_NOT_READY`). */
export function isDoorsNotReady(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "DOORS_NOT_READY";
}

/** The request could not be written on this phone: nothing was queued. */
export const friendQrRequestNotQueued: FriendlyError = {
  message: "Couldn't save your request on this phone. Try again.",
  code: "FRD-009",
  retryable: true,
};

/** The person whose code it was said no to the request (another phone of theirs showed the code). */
export const friendQrDeclined: FriendlyError = {
  message: "Your request wasn't accepted.",
  code: "FRD-013",
};

/**
 * The request a friend QR made never reached the phone that showed the code:
 * every device of theirs refused it, and it was closed here. Nothing of the
 * person is said: whose code it was is not this screen's to say.
 */
export const friendQrNotDelivered: FriendlyError = {
  message:
    "Your request couldn't reach their phone. Ask them to show a new code and scan it again.",
  code: "FRD-016",
};

/**
 * The scanned code's door answered closed: the code was used, withdrawn or ran out. Nothing is
 * sent through it; the person who showed it can show a new one.
 */
export const friendQrNoLongerWorks: FriendlyError = {
  message: "This code no longer works. Ask your friend to show their code again, then scan it.",
  code: "FRD-018",
};

/**
 * The code's fingerprint is not the identity its door proved: the request
 * is not sent. The person is told to check the code on the other phone.
 */
export const friendQrFingerprintMismatch: FriendlyError = {
  message:
    "This code doesn't match the account it leads to. Nothing was sent. Scan the code again on their phone.",
  code: "FRD-014",
};

/**
 * This phone has not verified its own account yet, so its code could not carry
 * the fingerprint a friend checks it by.
 */
export const friendQrNoOwnIdentity: FriendlyError = {
  message: "Your account is still being checked on this phone. Try again in a moment.",
  code: "FRD-015",
};

/**
 * A friend QR whose door could not be minted: the code cannot be shown yet. A mint the transport
 * held until its wait for a connection ran out (`RequestNeverSentError`, `why` offline) never left
 * the phone: the person is told there is no connection, not that the code failed. By name, as the
 * class is thrown in the data layer.
 * MUTATION: the never-sent request classed by its text — "no connection" matches no shape, and
 *   the person reads "Couldn't make a code".
 */
export function humanizeFriendQrMintError(err: unknown): FriendlyError {
  if (
    err instanceof Error &&
    err.name === "RequestNeverSentError" &&
    (err as { why?: unknown }).why === "offline"
  ) {
    return unreachable;
  }
  return humanizeError(err, {
    message: "Couldn't make a code right now. Try again.",
    code: "FRD-010",
    retryable: true,
  });
}

/** A scanned or opened friend link whose fields are cut short or made up: nothing was sent. */
export const friendCodeMalformed: FriendlyError = {
  message: "That isn't a complete friend code. Scan your friend's code again.",
  code: "FRD-011",
};

/**
 * What a gift code the server refused says, each fact in its
 * own words: a code that does not exist is not one that is used up, and neither
 * is one this account has. A try over the budget (`RATE_LIMITED`, reason
 * `gift_budget`, `retry_after` in seconds) says how long, and never reads as a
 * wrong code. A failure that is not the server's answer (offline, a timeout) is
 * its own text, retryable; no wait is invented when the server named none.
 */
export function humanizeGiftRedeemError(err: unknown): FriendlyError {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  switch (code) {
    case "GIFT_CODE_UNKNOWN":
      return {
        message: "That gift code isn't recognised. Check it and try again.",
        code: "PREM-002",
      };
    case "GIFT_CODE_EXPIRED":
      return { message: "This gift code has expired.", code: "PREM-003" };
    case "GIFT_CODE_REVOKED":
      return { message: "This gift code is no longer valid.", code: "PREM-004" };
    case "GIFT_CODE_EXHAUSTED":
      return { message: "This gift code has already been used up.", code: "PREM-005" };
    case "GIFT_CODE_ALREADY_REDEEMED":
      return { message: "You've already redeemed this gift code.", code: "PREM-006" };
    case "GIFT_LIFETIME_TIER":
      return {
        message: "Your plan is already for life, so this gift code has nothing to add.",
        code: "PREM-008",
      };
    case "GIFT_WOULD_DOWNGRADE":
      return {
        message:
          "You already have VIP, so this Premium gift code would add nothing. Try it again once your VIP ends.",
        code: "PREM-009",
      };
    case "RATE_LIMITED":
      if (refusalReason(err) === "gift_budget") {
        const wait = (err as { details?: { retry_after?: unknown } }).details?.retry_after;
        const when =
          typeof wait === "number" && Number.isFinite(wait) && wait > 0
            ? `in ${waitPhrase(wait)}`
            : "later";
        return {
          message: `Too many tries — try again ${when}.`,
          code: "PREM-007",
          retryable: true,
        };
      }
  }
  return humanizeError(err, {
    message: "Couldn't redeem the gift code right now. Try again.",
    code: "PREM-011",
    retryable: true,
  });
}

/** What was typed is not a gift code (16 letters and digits): nothing was sent. */
export const giftCodeMalformed: FriendlyError = {
  message: "A gift code has 16 letters and digits, like ABCD-EFGH-JKMN-PQRS. Check what you typed.",
  code: "PREM-010",
};

/** The seed field refuses the recovery words — the two must never be confused. */
export const recoveryWordsInSeedField: FriendlyError = {
  message: "These look like your 6 recovery words. Enter your 12-word recovery phrase here.",
  code: "AUTH-018",
};

/** The seed field holds a count no recovery phrase has: nothing was restored. */
export function recoveryPhraseWordCount(words: number): FriendlyError {
  return {
    message: `A recovery phrase has 12 or 24 words. You entered ${words}.`,
    code: "AUTH-019",
  };
}

/**
 * The Recent Activity read of a chain or token page failed. Said as an error with
 * Retry, never as "No activity yet": a failed read is not an empty wallet.
 */
export const walletActivityLoadFailed: FriendlyError = {
  message: "Couldn't load activity.",
  code: "WALLET-012",
  retryable: true,
};

/**
 * What a chain's failed balance read says, never an empty or stale
 * list drawn as current: the whole read failed with a last-known balance shown
 * ("refresh"), or with nothing to show ("load"), or only the token list failed
 * while the native balance was read ("tokens"). Each is retryable.
 */
export function walletBalanceFailed(kind: "balance" | "tokens", hasRows: boolean): FriendlyError {
  if (kind === "tokens") {
    return { message: "Couldn't refresh tokens.", code: "WALLET-034", retryable: true };
  }
  return hasRows
    ? { message: "Couldn't refresh.", code: "WALLET-032", retryable: true }
    : { message: "Couldn't load balance.", code: "WALLET-033", retryable: true };
}

/**
 * The wallet relay budget of a chain's provider is spent: a pause
 * with an end, not a failed read. Nothing is asked before it ends, so it says
 * when, in whole minutes, and offers no Retry before then; `null` once it has
 * ended and nothing has been asked since.
 */
export function walletRelayPaused(minutesLeft: number | null): FriendlyError {
  return {
    message:
      minutesLeft === null
        ? "Wallet data was paused. Retry now."
        : `Wallet data paused. Retry in ${minutesLeft} min.`,
    code: "WALLET-035",
    retryable: true,
  };
}

/**
 * The account's prices budget is spent (oh.RelayPrices): a
 * cache miss of the prices endpoint asks nothing before `retry_after`. Said as
 * that, with when, in whole minutes, so a row without a price is never read as a
 * token without one; the prices already on screen stay. Prices are asked again
 * by the next refresh once it ends.
 */
export function walletPricesPaused(minutesLeft: number): FriendlyError {
  return {
    message: `Prices paused. Updated again in ${minutesLeft} min.`,
    code: "WALLET-036",
    retryable: true,
  };
}

/** A send's recipient was picked for another chain: nothing was sent. */
export const sendRecipientOtherChain: FriendlyError = {
  message: "Pick the recipient again for this token. Nothing was sent.",
  code: "WALLET-020",
};

/**
 * An EVM token whose decimals the network did not give. Its balance is
 * unknown, not a guess at some scale, and an amount cannot be put to it: nothing
 * is offered to send. Shown beside the disabled amount field, before any tap.
 */
export const tokenDecimalsUnknown: FriendlyError = {
  message:
    "This token's details aren't available, so its balance is unknown and it can't be sent from here.",
  code: "WALLET-031",
};

/**
 * A deny of a new phone's join request the server refused for good:
 * each reason by name. The first three are about THIS phone — the request is
 * still waiting, and the way to stop it is another device. Never "denied".
 */
export function denyRefused(reason: string | null): FriendlyError {
  switch (reason) {
    case "approver_not_active":
      return {
        message:
          "The new phone was not denied: this phone is no longer an active device of your account. Deny it from another of your devices.",
        code: "ADM-023",
        retryable: false,
      };
    case "signer_expired":
      return {
        message:
          "The new phone was not denied: this phone was inactive when it sent the deny. Deny it from a device you use.",
        code: "ADM-024",
        retryable: false,
      };
    case "signature_invalid":
      return {
        message:
          "The new phone was not denied: the AnChat nodes could not verify this phone's deny. Deny it from another of your devices.",
        code: "ADM-025",
        retryable: false,
      };
    case "no_join_request":
    case "join_not_pending":
      return {
        message:
          "That request was no longer waiting when the deny arrived — another of your devices may have answered it. Check My devices.",
        code: "ADM-026",
        retryable: false,
      };
    default:
      return {
        message: "The new phone was not denied. Deny it again, or from another of your devices.",
        code: "ADM-027",
        retryable: false,
      };
  }
}

/**
 * A recovery cancel the server refused for good: each reason by
 * name. Never "cancelled" — the recovery may well have gone through.
 */
export function recoveryCancelRefused(reason: string | null): FriendlyError {
  switch (reason) {
    case "recovery_completed":
      return {
        message:
          "The recovery was not cancelled: the other phone was already added to your account. If it isn't yours, remove it in My devices.",
        code: "ADM-033",
        retryable: false,
      };
    case "recovery_replaced":
      return {
        message:
          "The recovery you cancelled was replaced by a newer one. If that one isn't yours, cancel it too.",
        code: "ADM-034",
        retryable: false,
      };
    case "canceller_not_active":
      return {
        message:
          "The recovery was not cancelled: this phone is no longer an active device of your account. Cancel it from another of your devices.",
        code: "ADM-035",
        retryable: false,
      };
    case "signer_expired":
      return {
        message:
          "The recovery was not cancelled: this phone was inactive when it sent the cancel. Cancel it from a device you use.",
        code: "ADM-036",
        retryable: false,
      };
    case "canceller_joined_after_recovery":
      return {
        message:
          "The recovery was not cancelled: this phone joined your account after the recovery started. Cancel it from a device that was on your account before.",
        code: "ADM-037",
        retryable: false,
      };
    case "signature_invalid":
      return {
        message:
          "The recovery was not cancelled: the AnChat nodes could not verify this phone's cancel. Cancel it from another of your devices.",
        code: "ADM-038",
        retryable: false,
      };
    case "no_recovery":
      return {
        message: "There was no recovery left to cancel when the cancel arrived. Check My devices.",
        code: "ADM-039",
        retryable: false,
      };
    default:
      return {
        message:
          "The recovery was not cancelled. Cancel it again, or from another of your devices.",
        code: "ADM-040",
        retryable: false,
      };
  }
}

/** The approving device refused a request its own checks did not pass. */
export const joinRequestUnverified: FriendlyError = {
  message: "This request could not be verified and was not approved.",
  code: "ADM-021",
};

export const joinDeviceListedUnderOtherKey: FriendlyError = {
  message:
    "Your account already lists this phone with a different key, so it was not approved. Check My devices.",
  code: "ADM-022",
};

/**
 * The platform's biometric check threw: we do not know whether this
 * phone can prompt for a biometric. The lock the owner set stays up, and this is
 * what the lock screen (and App Lock settings) say instead of "unavailable".
 */
export const biometricCheckFailed: FriendlyError = {
  message: "Couldn't check Face ID / fingerprint on this phone. Try again.",
  code: "LOCK-001",
  retryable: true,
};

/**
 * The stored App Lock settings (or the PIN's length) could not be read.
 * The phone may simply be locked or just restarted. The app stays covered; this is
 * never read as "no lock".
 */
export const lockSettingsUnreadable: FriendlyError = {
  message: "Couldn't read your App Lock settings. Unlock your phone and try again.",
  code: "LOCK-002",
  retryable: true,
};

/**
 * The stored App Lock record is DAMAGED: it reads, but it is not
 * something this app wrote, so reading again returns the same thing. The lock
 * screen offers the way out the PIN pad's "Forgot PIN?" offers.
 */
export const lockSettingsDamaged: FriendlyError = {
  message:
    "Your App Lock settings on this phone are damaged and can't be read. You can remove this account from this phone and set it up again.",
  code: "LOCK-004",
};

/**
 * The phone's secure hardware cannot hold the App Lock PIN's key (no Secure
 * Enclave, the iOS Simulator, a Keystore that would keep it in software). A PIN
 * is never kept in software instead: the owner is pointed at the other lock.
 */
export const pinHardwareUnavailable: FriendlyError = {
  message:
    "This phone can't keep an App Lock PIN in its secure hardware, so a PIN can't be set here. Use Face ID / fingerprint instead.",
  code: "LOCK-005",
};

/**
 * The stored PIN record predates the hardware-bound PIN check
 * (`pin.record_outdated`): this build can never check it. The lock screen offers
 * a new PIN, proven with the recovery phrase, and, second, the removal.
 */
export const pinRecordOutdated: FriendlyError = {
  message:
    "Your App Lock PIN was set by an earlier version of AnChat and can't be checked any more. Enter your recovery phrase to set a new PIN.",
  code: "LOCK-006",
};

/**
 * The same, for an account with no recovery phrase on this phone (imported from
 * a private key): nothing proves the owner here, so only the removal is offered.
 */
export const pinRecordOutdatedNoPhrase: FriendlyError = {
  message:
    "Your App Lock PIN was set by an earlier version of AnChat and can't be checked any more. This account has no recovery phrase on this phone to prove it's yours, so the only way back is to remove it from this phone and import it again.",
  code: "LOCK-008",
};

/** The 12 words are not a recovery phrase (a word off the list, a typo): not counted. */
export const recoveryPhraseNotValid: FriendlyError = {
  message: "That isn't a valid recovery phrase. Check each word and try again.",
  code: "LOCK-009",
};

/** A recovery phrase, but not this account's: counted as a wrong PIN is. */
export const recoveryPhraseNotThisAccount: FriendlyError = {
  message: "That recovery phrase isn't this account's.",
  code: "LOCK-010",
};

/** The new PIN could not be set from the phrase (a store or the hardware failed); nothing changed. */
export const pinResetFailed: FriendlyError = {
  message: "Couldn't set your new PIN. Nothing was changed. Try again.",
  code: "LOCK-011",
  retryable: true,
};

/** Setting, changing or checking a PIN in the App Lock settings failed; nothing changed. */
export const pinSetFailed: FriendlyError = {
  message: "Couldn't update your PIN. Nothing was changed. Try again.",
  code: "LOCK-007",
  retryable: true,
};

/** The PIN check failed to run: not a wrong PIN, and it unlocks nothing. */
export const pinCheckFailed: FriendlyError = {
  message: "Couldn't check your PIN. Try again.",
  code: "LOCK-003",
  retryable: true,
};

/**
 * A privacy exception grant the server refused because another of the account's
 * devices decided that exception after this one last synced: the
 * grant is removed here, and the protection the other device left applies.
 */
export const privacyExceptionDecidedElsewhere: FriendlyError = {
  message:
    "That exception was changed on another of your devices after this one last synced, so it was not added. Your protection still applies there. Add it again if you still want it.",
  code: "PRIV-003",
};

/**
 * This account's profile key (`K_p`) was on no device that is left: the seed restores the account, never its profile. The name and
 * the photo are entered again; contacts keep the profile they already hold and
 * ask for the new key, which their devices answer by themselves.
 */
export const profileOwnerKeyLost: FriendlyError = {
  message:
    "Your profile could not be restored on this phone. Enter your name and photo again so your contacts can see them.",
  code: "PROF-001",
};

/**
 * A recovery with the recovery words found the profile escrow (protocol P6) and
 * could not restore from it: no escrow, a stale or damaged one, one that does not open, or a
 * root the published profile is not sealed under (`users.profile_lost_reason` names which).
 * The same state as `profileOwnerKeyLost` (PROF-001), told as the outcome of a restore.
 */
export const profileEscrowNotRestored: FriendlyError = {
  message: "We couldn't restore your profile. Enter your name and photo again.",
  code: "PROF-001",
};

/**
 * The profile escrow is sealed under a cipher suite this build cannot read (`escrow-unsupported-suite`): nothing is lost — the opening key is kept for up to
 * 30 days — and an updated app restores the profile.
 */
export const profileEscrowUpdateApp: FriendlyError = {
  message: "Update the app to restore your profile and your friends.",
  code: "PROF-007",
};

/**
 * The server's copy of this account's own profile could not be read (`own-blob-unreadable`,
 * `ProfileDistribution.ownBlobUnreadable`): it is said by name, never drawn as "no profile", and
 * nothing is minted over it until a readable copy or a new publish replaces it.
 */
export const profileOwnBlobUnreadable: FriendlyError = {
  message:
    "Your profile on the network can't be read right now. Save your name and photo again to replace it.",
  code: "PROF-009",
};

/**
 * Which text the own profile's lost state is told with: a restore that ran and failed
 * (`escrow-*`, its cause recorded) is `profileEscrowNotRestored`; no escrow attempt at all (no
 * opening key: a device that joined by approval, or one recovered before the escrow existed) is
 * `profileOwnerKeyLost`.
 */
export function profileLostMessage(reason: string | null | undefined): FriendlyError {
  if (reason && reason.startsWith("escrow-") && reason !== "escrow-no-opening-key") {
    return profileEscrowNotRestored;
  }
  return profileOwnerKeyLost;
}

/**
 * A username change the server refused (taken, reserved, or a free account renaming): the name the server holds is back on this phone, and nothing
 * the person typed after it was lost.
 */
export const usernameChangeRefused: FriendlyError = {
  message: "That username could not be used, so your username is back to what it was.",
  code: "PROF-002",
};

/**
 * Five pair codes in a row were already taken by other accounts: none is
 * kept. Invite Only has no code until the person refreshes it.
 */
export const pairCodeNotAvailable: FriendlyError = {
  message: "Couldn't find a free invite code right now. Tap refresh to try again.",
  code: "PROF-003",
  retryable: true,
};

/** The reason a pair-code write is refused under its budget (`oramahost/paircodebudget.go`). */
export const PAIR_CODE_BUDGET_REASON = "pair_code_budget";

/**
 * What Settings says while the account's pair-code write waits on the server's budget,
 * or null when it does not. The write waits the time the server named
 * (`serverNamedWait`) and goes at the row's `next_attempt_at`; every device keeps showing the
 * code the server holds until it lands. A row that waits for anything
 * else (the connection, a session) says nothing here: it is no budget, and no time is known
 * for it.
 */
export function pairCodeWaitingNote(
  row: { failed_reason: string | null; next_attempt_at: string | null } | null,
  nowMs: number,
): FriendlyError | null {
  if (!row || row.failed_reason !== PAIR_CODE_BUDGET_REASON || !row.next_attempt_at) return null;
  const at = Date.parse(row.next_attempt_at);
  if (!Number.isFinite(at)) return null;
  // MUTATION: the passed wait not checked — the note still says "in 1 minute" while the
  // row is on its way.
  if (at <= nowMs) return null;
  return {
    message: `A new code is coming in ${waitPhrase((at - nowMs) / 1000)}. Until then, your current code still works.`,
    code: "PROF-008",
  };
}

/** A new code drawn on this device is on its way: the current one is shown until it is accepted. */
export const pairCodeComing: FriendlyError = {
  message: "A new code is coming. Until then, your current code still works.",
  code: "PROF-010",
};

/** Another device changed the code; its mail has not arrived: this phone holds no code to show. */
export const pairCodeOnItsWay: FriendlyError = {
  message: "Your new code is on its way from the device that changed it.",
  code: "PROF-011",
};

/**
 * A picture or a video sent by a build before the one file format:
 * the core refuses it by name (`LegacyEnvelope`) and nothing tries it again.
 * Told apart from a file still loading, a key still on its way and a
 * dropped connection, which all drew the same bare icon.
 */
export const mediaFromOlderVersion: FriendlyError = {
  message: "Sent from an older version of AnChat",
  code: "MEDIA-030",
};

/**
 * A voice memo just recorded whose preview never loaded it: the file is
 * damaged or empty, so it is not sent; the person deletes it and records again.
 */
export const voiceMemoUnplayable: FriendlyError = {
  message: "This recording can't be played. Delete it and record again.",
  code: "MEDIA-014",
};

/** The one thing that is true to do about a refused database. */
export type DatabaseRefusalAction = "remove_account" | "update_app";

export interface DatabaseRefusal {
  /** Says what is wrong, in the person's words; the screen names the account above it. */
  friendly: FriendlyError;
  action: DatabaseRefusalAction;
}

/**
 * What the screen says for each way an account's database refused to open
 * (`DbKeyError`, dbKey.ts) and the one action that is true for it. It
 * used to be none: the refusal was logged and the "encryption" spinner stayed up
 * for ever. Three are about the account's file on this phone and end in removing
 * the account from it (its recovery phrase brings it back); two are about this
 * BUILD and end in updating the app — removing the account would not help, and
 * would erase a file a correct build can open.
 */
export function databaseRefusal(code: DbKeyFailure): DatabaseRefusal {
  switch (code) {
    case "db.key_lost":
      return {
        friendly: {
          message:
            "The key that opens this account's messages on this phone is gone, so they can't be read here. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-001",
        },
        action: "remove_account",
      };
    case "db.key_wrong":
      return {
        friendly: {
          message:
            "This account's messages on this phone can't be opened with the key this phone holds for it. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-002",
        },
        action: "remove_account",
      };
    case "db.plaintext_refused":
      return {
        friendly: {
          message:
            "This account's messages on this phone were stored unencrypted by an older version of AnChat, and this version does not read them. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-003",
        },
        action: "remove_account",
      };
    case "db.cipher_missing":
      return {
        friendly: {
          message:
            "This version of AnChat can't encrypt its database, so it won't open your messages. Update the app. Your messages stay on this phone.",
          code: "DB-004",
        },
        action: "update_app",
      };
    case "db.key_refused":
      return {
        friendly: {
          message:
            "This version of AnChat can't make the key that opens your messages. Update the app. Your messages stay on this phone.",
          code: "DB-005",
        },
        action: "update_app",
      };
    case "atrest.layout_unsupported":
      return {
        friendly: {
          message:
            "This account's messages on this phone were stored by an older version of AnChat in a way this version no longer reads. Remove the account from this phone and create a new account.",
          code: "DB-006",
        },
        action: "remove_account",
      };
    case "atrest.history_key_lost":
      return {
        friendly: {
          message:
            "The key that opens this account's message history on this phone is gone, so it can't be read here. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-007",
        },
        action: "remove_account",
      };
    case "atrest.history_key_wrong":
      return {
        friendly: {
          message:
            "This account's message history on this phone can't be opened with the key this phone holds for it. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-008",
        },
        action: "remove_account",
      };
    case "db.layout_behind_baseline":
      return {
        friendly: {
          message:
            "This account's messages on this phone were stored by an older version of AnChat that this version can't bring up to date. Remove the account from this phone, then sign in again with your recovery phrase.",
          code: "DB-009",
        },
        action: "remove_account",
      };
  }
}

/** The one thing that is true to do about a phone store that cannot be opened. */
export type PhoneStoreRefusalAction = "restore_words" | "update_app";

export interface PhoneStoreRefusal {
  friendly: FriendlyError;
  action: PhoneStoreRefusalAction;
}

/** The phone store's refusals a restore with the 12 words answers, each with its support code. */
const PHONE_STORE_RESTORE_SUPPORT: Readonly<Record<string, string>> = {
  "phone_store.key_lost": "DB-010",
  "phone_store.key_wrong": "DB-011",
  "phone_store.key_malformed": "DB-012",
  "db.plaintext_refused": "DB-013",
};

/**
 * The support code of a phone store that keeps failing to open for a reason that is neither the
 * phone's lock nor a refusal (`PhoneStoreFailedScreen`): one code, the failure's own name is in
 * the log beside it (`storeFailed.shown`).
 */
export const PHONE_STORE_FAILED_SUPPORT_CODE = "DB-014";

/**
 * What the screen says when the phone store cannot be opened (`store_unopenable`, authStore), and
 * the one action that is true for it. The data behind a lost, wrong or malformed key, or a plain
 * file, cannot be read by any build: the person restores with the 12 words. A build that cannot key
 * the store (`db.cipher_missing`, `db.key_refused`) is told to update, as for an account's
 * database: a correct build opens the file, so nothing is offered to erase. Null for a code no
 * screen is drawn for.
 */
export function phoneStoreRefusal(code: string): PhoneStoreRefusal | null {
  const support = PHONE_STORE_RESTORE_SUPPORT[code];
  if (support) {
    return {
      friendly: {
        message:
          "AnChat can't open its data on this phone. You can restore your account with your 12 words.",
        code: support,
      },
      action: "restore_words",
    };
  }
  if (code === "db.cipher_missing" || code === "db.key_refused") {
    return { friendly: databaseRefusal(code).friendly, action: "update_app" };
  }
  return null;
}

/**
 * A profile change the server refused for good: the values it holds are back on
 * this phone, so nothing shows here that the person's contacts do not see.
 */
export const profileChangeRefused: FriendlyError = {
  message: "Your profile change could not be saved, so your profile is back to what it was.",
  code: "PROF-004",
};

/** The photo's file is held by another owner (`avatar_not_owned`): choose the photo again. */
export const profilePhotoRefused: FriendlyError = {
  message: "That photo could not be used for your profile. Choose it again to upload a new copy.",
  code: "PROF-005",
};

/** The signing device lapsed or is not on the account's roster (`signer_expired`). */
export const profileSignerRefused: FriendlyError = {
  message: "This phone can no longer change your profile. Change it from another of your devices.",
  code: "PROF-006",
};

/** The message a refused `profile.publish` is told with, by the server's named reason. */
export function profilePublishRefusal(reason: string | null | undefined): FriendlyError {
  if (reason === "avatar_not_owned" || reason === "stored_too_large") return profilePhotoRefused;
  if (reason === "signer_expired" || reason === "profile_signer_not_a_device") {
    return profileSignerRefused;
  }
  return profileChangeRefused;
}

/**
 * A device link's failure, in its own sentence (LNK-…). Every name
 * has one; `link-device-limit` is the account-full sentence (ADM-015's words),
 * `link-qr-wrong-kind` names the screen the code belongs to, and
 * `link-peer-aborted` says the other side's reason when it named one this build
 * knows.
 */
export function deviceLinkProblem(
  reason: string,
  peerReason: string | null = null,
  side: "existing" | "new" = "new",
  retryAtMs: number | null = null,
  nowMs: number = Date.now(),
): FriendlyError {
  if (reason === "link-device-limit") {
    return { message: deviceLimitText(), code: "LNK-002", retryable: false };
  }
  // The day's link codes used: this phone's own, or the account's; with when the next day
  // starts on this phone's clock.
  if (reason === "link-tokens-spent") {
    return {
      message: `This phone has no link codes left for today. Try again ${joinQuotaWhen(
        retryAtMs,
        nowMs,
      )}, or show the code on another of your phones.`,
      code: "LNK-041",
      retryable: false,
    };
  }
  if (reason === "link-tokens-spent-account") {
    return {
      message: `Your account has no link codes left for today. Try again ${joinQuotaWhen(
        retryAtMs,
        nowMs,
      )}.`,
      code: "LNK-042",
      retryable: false,
    };
  }
  // The join quota: on the existing phone with the time the oldest request leaves the day;
  // on the new phone (a peer reason, no time) "tomorrow".
  if (
    reason === "link-join-quota" ||
    (reason === "link-peer-aborted" && peerReason === "link-join-quota")
  ) {
    return {
      message: `Your account can add up to 3 devices a day. Try again ${joinQuotaWhen(
        reason === "link-join-quota" ? retryAtMs : null,
        nowMs,
      )}.`,
      code: "LNK-037",
      retryable: false,
    };
  }
  // The backstop (the new phone's join request was not made) on the existing phone: there is
  // no request to approve, unlike the new phone's own "approval interrupted".
  if (
    side === "existing" &&
    reason === "link-peer-aborted" &&
    peerReason === "link-approval-interrupted"
  ) {
    return {
      message:
        "The new phone couldn't ask to join your account. Nothing more was sent. Start again.",
      code: "LNK-030",
    };
  }
  if (
    side === "new" &&
    reason === "link-peer-aborted" &&
    peerReason === "link-admission-unavailable"
  ) {
    return {
      message:
        "Your other phone couldn't check your account with the network. Nothing was sent. Start again.",
      code: "LNK-039",
    };
  }
  if (reason === "link-qr-wrong-kind") {
    return {
      message:
        side === "new"
          ? "That's a friend code. To link this phone, scan the code from Settings → My devices → Link a new device on your other phone."
          : "That's a code for linking a new device. Scan it on the new phone, under \u201cI already have an account\u201d.",
      code: "LNK-006",
    };
  }
  if (reason === "link-peer-aborted" && peerReason === "link-code-mismatch") {
    return {
      message:
        "The code typed on your other phone didn't match this one, so nothing was sent. Start again with a new code.",
      code: "LNK-014",
    };
  }
  if (reason === "link-peer-aborted" && peerReason === "link-step-up-refused") {
    return {
      message: "Your other phone didn't confirm it was you, so nothing was sent. Start again.",
      code: "LNK-015",
    };
  }
  // The existing phone's leave, said on the new phone only. On the existing phone it is never
  // its peer's (D writes no cancel; a slot-5 "link-cancelled" is a QR holder's): the generic line.
  if (reason === "link-peer-aborted" && peerReason === "link-cancelled") {
    return side === "new"
      ? { message: "The other phone cancelled. Start again.", code: "LNK-040" }
      : { message: DEVICE_LINK_MESSAGES["link-peer-aborted"].message, code: "LNK-018" };
  }
  if (reason === "link-peer-aborted" && peerReason && peerReason !== "link-peer-aborted") {
    const inner = DEVICE_LINK_MESSAGES[peerReason];
    if (inner) return { message: inner.message, code: inner.code };
  }
  const known = DEVICE_LINK_MESSAGES[reason];
  if (known) return { message: known.message, code: known.code };
  return { message: "The link didn't finish. Start again with a new code.", code: "LNK-009" };
}

/**
 * "after 14:30", "tomorrow after 09:10", or "tomorrow" when the time is not known: the
 * phone's local clock (a device join's quota, a search's intro tokens, SRCH-008).
 */
function joinQuotaWhen(retryAtMs: number | null, nowMs: number): string {
  if (retryAtMs === null) return "tomorrow";
  const at = new Date(retryAtMs);
  const time = at.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return at.toDateString() === new Date(nowMs).toDateString()
    ? `after ${time}`
    : `tomorrow after ${time}`;
}

const DEVICE_LINK_MESSAGES: Record<string, { code: string; message: string }> = {
  "link-not-member": {
    code: "LNK-001",
    message: "This phone can't link another device: it isn't an active device of your account.",
  },
  "link-no-phrase": {
    code: "LNK-003",
    message: "This account was imported from a private key and cannot be linked by code.",
  },
  "link-token-unavailable": {
    code: "LNK-004",
    message: "Couldn't prepare a link code. Check your connection and try again.",
  },
  "link-join-pending": {
    code: "LNK-038",
    message:
      "Another phone is already waiting to join your account. Approve or deny it on one of your devices first.",
  },
  "link-admission-unavailable": {
    code: "LNK-039",
    message: "Couldn't check your account with the network. Nothing was sent. Try again.",
  },
  "link-qr-unreadable": {
    code: "LNK-005",
    message: "That isn't a link code. Scan the code shown on your other phone again.",
  },
  "link-qr-unsupported": {
    code: "LNK-007",
    message: "That code was made by a newer AnChat. Update AnChat on this phone.",
  },
  "link-qr-expired": {
    code: "LNK-008",
    message: "That code has expired. Start again on your other phone to get a new one.",
  },
  "link-relay-unavailable": {
    code: "LNK-009",
    message: "Couldn't reach the network to link your device. Try again.",
  },
  "link-rendezvous-gone": {
    code: "LNK-010",
    message: "This link has ended. Start again on your other phone to get a new code.",
  },
  "link-slot-taken": {
    code: "LNK-011",
    message:
      "Another phone answered this code first. Someone else may have scanned your code. Make sure nobody can see your screen, and start again.",
  },
  "link-hello-malformed": {
    code: "LNK-012",
    message: "The new phone sent something this phone can't read. Nothing was sent. Start again.",
  },
  "link-commit-mismatch": {
    code: "LNK-013",
    message: "The new phone's answer didn't match what it promised. Nothing was sent. Start again.",
  },
  "link-code-mismatch": {
    code: "LNK-014",
    message:
      "The codes didn't match, so nothing was sent. Start again on this phone to get a new code.",
  },
  "link-step-up-refused": {
    code: "LNK-015",
    message: "Linking needs you to confirm it's you. Nothing was sent. Start again.",
  },
  "link-challenge-malformed": {
    code: "LNK-016",
    message: "The other phone sent something this phone can't read. Start again with a new code.",
  },
  "link-expired": {
    code: "LNK-017",
    message: "The link took too long. Start again on your other phone to get a new code.",
  },
  "link-peer-aborted": {
    code: "LNK-018",
    message: "The other phone stopped the link. Start again with a new code.",
  },
  "link-grant-not-mine": {
    code: "LNK-019",
    message:
      "This phone couldn't open what the other phone sent. Nothing was imported. Start again.",
  },
  "link-grant-malformed": {
    code: "LNK-020",
    message: "What the other phone sent can't be read. Nothing was imported. Start again.",
  },
  "link-grant-transcript-mismatch": {
    code: "LNK-021",
    message:
      "What the other phone sent belongs to another link. Nothing was imported. Start again.",
  },
  "link-phrase-invalid": {
    code: "LNK-022",
    message: "What the other phone sent isn't a valid recovery phrase. Nothing was imported.",
  },
  "link-account-mismatch": {
    code: "LNK-023",
    message:
      "The account sent doesn't match what the network says. Nothing was kept on this phone.",
  },
  "link-account-exists-here": {
    code: "LNK-024",
    message: "This account is already on this phone. Open it from the account list.",
  },
  "link-chain-behind": {
    code: "LNK-025",
    message: "Waiting for your account's device list to catch up\u2026",
  },
  "link-chain-mismatch": {
    code: "LNK-026",
    message:
      "Your account's device list on the network doesn't match your other phone's. Nothing was kept on this phone.",
  },
  "link-sign-in-failed": {
    code: "LNK-027",
    message:
      "The network refused this phone's sign-in to your account. Nothing was kept. Start again with a new code.",
  },
  "link-sign-in-unreachable": {
    code: "LNK-036",
    message:
      "Couldn't reach the network to sign in. Your account is on this phone: try again when you're connected.",
  },
  "link-request-mismatch": {
    code: "LNK-028",
    message:
      "The new phone asked to join with different keys than the code confirmed, so it wasn't approved automatically. Check the request card before approving it.",
  },
  "link-challenge-taken": {
    code: "LNK-029",
    message:
      "Another of your devices is answering the new phone. Approve it there with the code it shows.",
  },
  "link-approval-interrupted": {
    code: "LNK-030",
    message:
      "The new phone is waiting for approval. Approve it from one of your devices with the code it shows.",
  },
  "link-chain-unreachable": {
    code: "LNK-031",
    message:
      "Couldn't reach the network to check your account's device list. Your account stays on this phone: approve it from one of your devices with the code it shows.",
  },
  "link-internal-error": {
    code: "LNK-032",
    message: "Something went wrong on this phone. Start again with a new code.",
  },
  "link-own-chain-unavailable": {
    code: "LNK-033",
    message:
      "This phone couldn't confirm your account's device list. Nothing was sent. Try again in a moment.",
  },
  "link-phrase-unreadable": {
    code: "LNK-034",
    message: "This phone couldn't read your recovery phrase. Nothing was sent. Try again.",
  },
  "link-approval-failed": {
    code: "LNK-035",
    message:
      "The new phone couldn't be approved from here. Approve it from one of your devices with the code it shows.",
  },
};
