/**
 * CompositionRoot — single point that wires every singleton in the local-first
 * infrastructure together.
 *
 * Call `createLocalFirstInfra()` once at app boot (after auth is ready) and
 * pass the returned object around as `infra`. The returned object exposes the
 * shared singletons every use case + UI hook depends on.
 *
 * NOT yet auto-wired into AuthProvider — that integration step requires running
 * the app to verify, which is the next manual step. See the README at the
 * bottom of this file for the recommended bootstrap sequence.
 */

import { historyClosed } from "@/infrastructure/db/historyClosed";
import { onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import { registerOwedOwnCopies } from "@/data/attachments/owedOwnCopies";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import { GroupLogControlInbox } from "@/infrastructure/grouplog/control";
import { noteHeldNoticeReceipt } from "@/infrastructure/grouplog/GroupLogApplier";
import { groupKeyTrustWanted } from "@/infrastructure/grouplog/keyTrust";
import {
  ownSealOf,
  reachWhenReady,
  RelationsNotWiredError,
  type RelationsRuntime,
} from "@/infrastructure/delivery/relationsRuntime";
import {
  committedReadRelationOf,
  committedReadRelationsOf,
  readRelationOf,
  relationOf,
  wantRelationOf,
  profileMailCarried,
} from "@/infrastructure/delivery/planeOf";
import { keyReconcileAsker } from "@/infrastructure/crypto/keyReconcileAsk";
import { countingTurns, labelledDb } from "@/infrastructure/db/labelledDb";
import { ArrivalsFirst, serveInOrder } from "@/infrastructure/delivery/servingOrder";
import { StartSocket, whenRelationsComing } from "@/infrastructure/delivery/relationsComing";
import { PlaneCount } from "@/infrastructure/delivery/planeCount";
import { PoolFill } from "@/infrastructure/delivery/poolFill";
import { startupMark, startupMeasuring } from "@/infrastructure/startup/startupMark";
import { wakePull, type WakePullOutcome } from "@/infrastructure/delivery/wakePull";
import { makeLiveStart, type LiveProfile } from "@/infrastructure/liveStart";
import {
  prekeyBundleByRelation,
  servedSignedPrekeyByRelation,
} from "@/infrastructure/delivery/keysByRelation";
import {
  depositSealer,
  dmEventCodec,
  IntroTokenLedger,
  lateBoundPorts,
  transportDoorOf,
  transportDoorSource,
} from "@/infrastructure/delivery/accountDelivery";
import {
  rpcPrekeyBundle,
  servedSignedPrekeyId,
  type PrekeyBundleSource,
} from "@/core/use-cases/session/establishSession";
import {
  makeAfterCommit,
  makeDeliveryTargets,
  makeDepositOpener,
  makeDoorPrekeyBundle,
  makeDoorRosterRefresh,
  makeDoorSealBundle,
  makeDoorServedSignedPrekey,
  makeDoorSignerKey,
  makeSenderRosters,
  refreshBehindRoster,
  ServedKeysCache,
  type DoorKeyPool,
} from "@/infrastructure/delivery/deliveryPorts";
import { devInfra, type DoorClaimOnly, type PrekeyClaimOnly } from "@/variants/devInfra";
import {
  deliveryRegistrar,
  NotWiredError,
  registerDmEvent,
  registerDmOp,
  type DepositOpener,
  type DoorClass,
  type DoorOp,
  type GroupBodySealer,
  type HeldDoor,
  type PeerVanished,
} from "@/infrastructure/delivery/interfaces";
import { DOORS_CHANGED, depositDoorState } from "@/infrastructure/delivery/DepositScheduler";
/** Something waits on a contact's door (a held deposit, a copy): the door pass is asked for. */
const DOOR_PASS_WANTED = "door_pass_wanted";
import { makeRosterProofSource } from "@/infrastructure/delivery/rosterProofSource";
import { runDoorPassSteps, type DoorPassStep } from "@/infrastructure/delivery/doorPassSteps";
import {
  blockedByRecord,
  DoorKeeper,
  listContacts,
  newEventId,
  peerRingKey,
  queueRingFlags,
  readContact,
  type AccountRecordList,
  type HeldDoor as KeeperDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { flagHandedDoors, raiseHandedDoorsOnUnblock } from "@/core/use-cases/blocks/blockCalls";
import { CallOverDoors } from "@/calling/delivery/CallOverDoors";
import { CallInbox } from "@/calling/delivery/CallInbox";
import { handedRingKey, OWN_RING_KEY_GENERATION } from "@/data/crypto/v2/ringKey";
import { nativeRingAead } from "@/data/crypto/v2/ringSeal";
import { PresenceByDoor } from "@/infrastructure/delivery/presenceByDoor";
import { reconcilePresenceFlagsOnce } from "@/infrastructure/delivery/presenceFlagsReconcile";
import { DoorProfiles } from "@/infrastructure/delivery/doorProfile";
import {
  makeIntroDoorReader,
  makeUsernameTagReader,
} from "@/infrastructure/delivery/introDoorReader";
import {
  ServedRosterVerifier,
  verifyOwnServedKeys,
} from "@/infrastructure/delivery/servedRosterVerifier";
import {
  closeRequestThatDidNotStand,
  contactRowPlanner,
  registerContactDelivery,
  type ContactDeliveryDeps,
  type ContactRetryDeps,
} from "@/infrastructure/delivery/contactDelivery";
import { registerAttachmentCapsDelivery } from "@/infrastructure/delivery/attachmentCapsDelivery";
import { registerCallsSeenDelivery } from "@/infrastructure/delivery/callsSeenDelivery";
import {
  registerArchiveKeysDelivery,
  settleOwedOpenRefused,
  wireOwedArchiveOpens,
} from "@/infrastructure/delivery/archiveKeysDelivery";
import { MISSED_CALLS_SEEN_ELSEWHERE } from "@/calling/missedCallsSeen";
import { registerOwnRingWordDelivery } from "@/infrastructure/delivery/ownRingWordDelivery";
import { OWN_RING_WORD, ownRingWordOf } from "@/calling/ownRingWord";
import { CAPS_WANTED, capsAnswerer } from "@/core/use-cases/attachments/capsWant";
import { prefetchThumbnail } from "@/core/use-cases/attachments/prefetchThumbnail";
import { ownGhostTrailOn } from "@/core/use-cases/settings/ghostTrail";
import { thumbnailClaimIdOf } from "@/data/crypto/v2/thumbnailClaim";
import { OutgoingFileLostError } from "@/shared/attachmentErrors";
import {
  registerGroupContentPlane,
  registerGroupControlPlane,
} from "@/infrastructure/delivery/groupPlane";
import {
  makeHeldCopyKeys,
  queueKeyWant,
  type HeldCopyKeys,
} from "@/infrastructure/delivery/groupKeyWant";
import { GroupCopyKeyRepository } from "@/data/repositories/GroupCopyKeyRepository";
import {
  makeGroupMembershipSource,
  privateChainVerdict,
  privateNoStateYet,
} from "@/infrastructure/delivery/groupChainRead";
import {
  makeGroupDepositOpener,
  makeGroupDepositSealer,
} from "@/infrastructure/delivery/groupDeposit";
import { makeGroupPayloadOpener } from "@/infrastructure/crypto/groupPayloadOpener";
import {
  makeGroupBodySealer,
  type GroupBodySealerDeps,
} from "@/infrastructure/crypto/groupBodySealer";
import {
  makeSenderKeyRehander,
  wireSenderKeyRehand,
  type SenderKeyRehander,
} from "@/infrastructure/crypto/senderKeyRehander";
import { generateUUID } from "@/shared/uuid";
import { TierCertRepository } from "@/data/repositories/TierCertRepository";
import { TierCertService } from "@/infrastructure/tierCerts/TierCertService";
import { pinnedTierKey } from "@/data/crypto/v2/tierKeyPin";
import {
  AccountKeyUnknownError,
  GroupFlowsNotWiredError,
  groupFlowsOf,
  installGroupFlows,
} from "@/core/use-cases/groups/groupFlowsRuntime";
import { runOwedReaddress } from "@/core/use-cases/groups/readdressOwed";
import { chainVanishProofHolds, makeVanishProofCheck } from "@/core/use-cases/groups/vanishProof";
import {
  judgeVanishViaGroups,
  queueVanishedRemovals,
  vanishedMembersPass,
} from "@/core/use-cases/groups/vanishedMember";
import {
  decodeTierCertB64,
  encodeTierCertB64,
  isPaidTier,
  verifyTierCert,
  type TierCert,
} from "@/data/crypto/v2/tierCert";
import { CallCapPool } from "@/calling/delivery/CallCapPool";
import { GroupCallSeats } from "@/calling/mesh/groupCallSeats";
import type { GroupCallKit } from "@/calling/managers/meshCalls";
import { TierKeyError } from "@/data/crypto/v2/tierKeyPin";
import { refuseIfThisDeviceStopped } from "@/infrastructure/crypto/deviceRemoved";
import {
  DOOR_EPOCH_MS,
  DOOR_PASS_DEBOUNCE_MS,
  DOOR_PASS_INTERVAL_MS,
  ARRIVALS_FIRST_BOUND_MS,
} from "@/config/deliveryTiming";
import { dmContentPlanners } from "@/core/use-cases/dm/registrations";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import type { IncomingRequestDeps } from "@/core/use-cases/dm/requestDm";
import { DM_REQUEST_OP, expireRequestWithin } from "@/core/use-cases/dm/dmRelation";
import {
  judgeRequestTiers,
  REQUEST_TIER_CHECK_WANTED,
} from "@/infrastructure/delivery/requestTierJudge";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { liveDevices } from "@/data/crypto/v2/roster";
import {
  heldRosterOf,
  makePeerVanished,
  type VanishedMembersPort,
} from "@/core/use-cases/dm/peerVanished";
import { announceTierChanged } from "@/core/use-cases/dm/contactSignals";
import { checkFriendQr, friendQrFingerprint } from "@/core/use-cases/friends/verifyFriendQr";
import { loadSelfIdentity } from "@/core/use-cases/peerTrust/selfIdentity";
import { verifyPeer } from "@/core/use-cases/peerTrust/verifyPeer";
import { isPersonBlocked } from "@/core/use-cases/blocks/blockPerson";
import { announceWallets, localWalletFacts } from "@/core/use-cases/wallets/contactWallets";
import { makeContactLiveness } from "@/infrastructure/delivery/contactLiveness";
import {
  OWN_CREDENTIAL_RENEWED,
  OWN_PRIMARY_MOVED,
} from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { DeliveryKeyMemo } from "@/infrastructure/delivery/deliveryKeyMemo";
import { heldChainOf } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { endCallsOnBlock } from "@/calling/endCallsOnBlock";
import { LocalTokenWallet, wrapKeyTokenSealer } from "@/infrastructure/tokens/TokenWallet";
import {
  GLOG_ISSUE_OP,
  GlogTokenWallet,
  pauseOnLifetime,
} from "@/infrastructure/tokens/GlogTokenWallet";
import { GroupLogStore, OWN_SIBLING_REOWED } from "@/infrastructure/grouplog/GroupLogStore";
import { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import { GroupCardRepository } from "@/data/repositories/GroupCardRepository";
import { GroupCards } from "@/infrastructure/profile/GroupCards";
import { outboxOpFailedOf } from "@/infrastructure/grouplog/GroupLogWriter";
import { rosterLinkHash } from "@/data/crypto/v2/roster";
import { GroupKeysSource } from "@/infrastructure/grouplog/groupKeys";
import { makeGroupLogFacade, type GroupLogFacade } from "@/infrastructure/grouplog/facade";
import {
  buildGroupLogStack,
  GroupLogDuties,
  ownHandOverPendingOf,
  GroupLogWayBack,
  secureUnitRandom,
  type GroupLogStack,
} from "@/infrastructure/grouplog/wiring";
import { RosterClaimVerifier } from "@/infrastructure/grouplog/rosterClaims";
import {
  deviceSignerOf,
  ownDeviceKeyResolver,
  OwnRosterChain,
} from "@/infrastructure/grouplog/ownDevice";
import { PairDoors } from "@/infrastructure/grouplog/pairDoors";
import { makeRpcGroupLogTransport } from "@/infrastructure/grouplog/rpcTransport";
import { pinnedGlogReceiptKeys } from "@/data/crypto/v2/glogReceiptPin";
import {
  CALL_BLOCK_LAID,
  CONTACTS_CHANGED,
  GROUP_KEYS_RECORD_CHANGED,
  OWN_DEVICE_DOORS_LAID,
} from "@/infrastructure/records/recordProjections";
import { DirectoryPublisher } from "@/infrastructure/directory/DirectoryPublisher";
import {
  anonymousDirectoryInvoke,
  directoryWiring,
  wireDirectory,
} from "@/infrastructure/directory/directoryWiring";
import { makeIntroDoorFinder } from "@/infrastructure/delivery/doorlessContacts";

/** C3's relations of one account and C1's ports that need this device's identity. */
interface AccountRelations {
  runtime: RelationsRuntime;
  ports: DeliveryPorts;
  /** A call's handshake bundles, read through the contact's door (call pool). */
  callPrekeyBundle: PrekeyBundleSource;
  /** The key a contact's device signs its profile with, read through its door. */
  profileSignerKey: ReturnType<typeof makeDoorSignerKey>;
  /** A contact's bundle for a seal that is not a deposit, claimed through its door. */
  sealPrekeyBundle: PrekeyBundleSource;
  /** The signed prekey a contact's device serves now, read through its door. */
  servedSignedPrekey: ReturnType<typeof makeDoorServedSignedPrekey>;
  /**
   * One one-time prekey claimed through a contact's door, nothing kept: the development
   * app's prekey drain only (`@variant/dev-infra`); `null` in the production app.
   */
  prekeyClaimOnly: PrekeyClaimOnly | null;
  publisher: DirectoryPublisher;
  /** Stops the directory publisher and the tier signal to the contacts. */
  stopPublisher: () => void;
}
import { sealedFileSize } from "@/data/crypto/core/files";
import {
  GROUP_MESSAGE_KEY_TTL_MS,
  GroupMessageKeyRepository,
  MessageAddressedDeviceRepository,
} from "@/data/repositories/RetryRecordRepositories";
import { AppState, Platform } from "react-native";
import {
  advanceToldThrough,
  eraseNotificationDirectory,
  writePeekShare,
  writeNotificationDirectory,
} from "anchat-notify";
import { NotificationDirectoryRepository } from "@/data/repositories/NotificationDirectoryRepository";
import { NotificationDirectoryWriter } from "@/infrastructure/notify/NotificationDirectoryWriter";
import { ringDirectoryReader } from "@/infrastructure/notify/ringDirectory";
import { PeekShareWriter } from "@/infrastructure/notify/PeekShareWriter";
import { peekFunctionUrl } from "@/infrastructure/notify/peekUrl";
import { PeekKeeper } from "@/infrastructure/delivery/peekKeeper";
import {
  MAILBOX_STATE_CHANGED,
  MailboxStateRepository,
} from "@/data/repositories/MailboxStateRepository";
import { DeviceSessionBindingRepository } from "@/data/repositories/DeviceSessionBindingRepository";
import { HeldCallRingRepository } from "@/data/repositories/HeldCallRingRepository";
import { eraseCallDeclinesOf } from "@/calling/native/callDeclineLedger";
import { erasePhoneRecordsOf } from "@/infrastructure/notify/phoneRecords";
import { headlessCallJudgeFor } from "@/calling/delivery/headlessRingWiring";
import { lateMissedNotices } from "@/calling/lateMissedNotices";
import {
  addNtfyDepositWakeListener,
  addNtfyPrekeysLowListener,
  dismissNtfyConversationNotifications,
  postNtfyOpenedMessage,
  stopNtfySubscription,
} from "anchat-ntfy";
import { OWN_READ_LANDED } from "@/infrastructure/delivery/ownReadLanded";
import { wakeMark } from "@/infrastructure/notify/wakeMark";
import { dismissReadChatNotifications } from "@/services/readChatNotifications";
import { dismissErasedChatNotifications } from "@/services/erasedChatNotifications";
import {
  notificationMark,
  type NotificationMark,
} from "@/infrastructure/delivery/depositNotifications";
import { GROUP_INVITATION_LAID_IN, OpenedTeller } from "@/infrastructure/delivery/openedTeller";
import { ChangeEmitter, LocalDb } from "@/infrastructure/db";
import type { Tx } from "@/infrastructure/db";
import { Logger, logger as defaultLogger } from "@/infrastructure/logger";
import { singleDrain } from "@/shared/singleDrain";
import { WsRpcClient, type WsRpcClientOptions } from "@/infrastructure/sync/WsRpcClient";
import { ResilientRpcClient } from "@/infrastructure/sync/ResilientRpcClient";
import { DeviceRevocationWatch } from "@/infrastructure/sync/DeviceRevocationWatch";
import { makeQuiesceOnStop, stoppedDeviceQuiesce } from "@/infrastructure/sync/quiesceOnStop";
import { thisDeviceStop, type ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import {
  EncryptionService,
  type IEncryptionService,
} from "@/infrastructure/crypto/EncryptionService";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { CallCryptoAdapter, type CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { reconcileQueuedGroups } from "@/infrastructure/crypto/settleReconcile";
import { onWalletAnnounceFacts } from "@/infrastructure/delivery/walletAnnounceSignals";
import { cryptoModelOf } from "@/infrastructure/crypto/cryptoModelOf";
import {
  ARCHIVE_KEYS_COLLECTED,
  type GroupMessageCrypto,
} from "@/infrastructure/crypto/GroupMessageCrypto";
import {
  ARCHIVE_HANDOVER_OP,
  HANDOVER_RELEASED_BY,
  readQueuedHandOvers,
  queueArchiveKeyPackage,
  ARCHIVE_KEYS_EVENT,
} from "@/core/use-cases/archive/handOverArchiveKey";
import {
  archiveKeyLinkConversationOf,
  queueArchiveKeyLink,
} from "@/core/use-cases/archive/archiveKeyLinks";
import { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import { prunePeerEpochs } from "@/core/use-cases/groups/prunePeerEpochs";
import { sweepSkippedKeys } from "@/core/use-cases/crypto/sweepSkippedKeys";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import {
  JOIN_ADMINS_CHANGED,
  ProfileKeyRepository,
  type ProfileKeySealer,
} from "@/data/repositories/ProfileKeyRepository";
import { PROFILE_WANTED } from "@/data/repositories/userStub";
import { PROFILE_PUBLISH_OP, queueProfilePublish } from "@/core/use-cases/profile/publishProfile";
import {
  ownPublishToFollow,
  reconcileOwnProfile,
} from "@/core/use-cases/profile/reconcileOwnProfile";
import { settleEndedPublish } from "@/core/use-cases/profile/settleEndedPublish";
import {
  MAILBOX_RINGS_OFF_OP,
  PROFILE_INCOGNITO_CHANGED,
  reassertCallsOff,
  settleUnconfirmedVanishAtBoot,
} from "@/core/use-cases/settings";
import { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import { onAccountEnded } from "@/infrastructure/account/accountEnded";
import { AccountEndedGate } from "@/infrastructure/sync/AccountEndedGate";
import { logStepFailure, rerunOnceIfInterrupted } from "@/infrastructure/sync/failureLog";
import {
  GROUP_RESTORE_CHANGED,
  noteRestoreServing,
  openRestorePath,
} from "@/data/repositories/AccountRestoreRepository";
import type { SqlArg } from "@/infrastructure/db/types";
import {
  clearUnconfirmedVanish,
  holdUnconfirmedVanish,
  noteUnconfirmedVanishOutcome,
  readUnconfirmedVanish,
} from "@/data/repositories/vanishUnconfirmed";
import { pushTopicKeeper } from "@/infrastructure/notify/pushTopicRuntime";
import type { MailboxPushTopicPayload } from "@/infrastructure/notify/PushTopicKeeper";
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import {
  ProfileSync,
  PROFILE_SIBLING_UPDATED,
  publishCarriedFields,
} from "@/infrastructure/profile/ProfileSync";
import { listOwnSnapshots, restoreOwnProfileFields } from "@/infrastructure/profile/profileRows";
import { ProfilePublisher } from "@/infrastructure/profile/ProfilePublisher";
import { ProfileEscrow } from "@/infrastructure/profile/ProfileEscrow";
import { readVerifiedProfileCommitment } from "@/core/use-cases/deviceIdentity/profileAtRemoval";
import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import {
  KEYRING_UPDATED,
  PROFILE_KEYRING_UNREADABLE,
  ProfileKeyring,
} from "@/infrastructure/profile/ProfileKeyring";
import {
  AccountRecordSync,
  recordsTopic,
  registerAccountRecordApplyHandlers,
  ACCOUNT_RECORDS_CURRENT,
} from "@/infrastructure/records/AccountRecordSync";
import { keptRecordsRoot } from "@/infrastructure/records/recordsRoot";
import { isDeviceOnlyConversation } from "@/infrastructure/sync/deviceOnlyConversation";
import { AccountRecordRepository } from "@/data/repositories/AccountRecordRepository";
import { recordedPrimaryDeviceId } from "@/core/use-cases/deviceIdentity/ownDeviceFacts";
import type { CloseDm } from "@/core/use-cases/conversations";
import { ProfileDistribution } from "@/infrastructure/profile/ProfileDistribution";
import { readAudience } from "@/infrastructure/profile/profileAudience";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  PROFILE_MAIL_OP,
  PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
  mootOfSealedProfileMail,
  pairCodeAtSeq,
  prepareProfileMail,
  type PairCodeRow,
} from "@/infrastructure/profile/profileMail";
import {
  JOIN_REQUEST_ANSWERED,
  settleJoinRequestAdmins,
} from "@/infrastructure/profile/joinRequestAdmins";
import { JOIN_REQUEST_OPENED } from "@/infrastructure/sync/applyHandlers/joinRequests";
import { JoinRequestsOpened } from "@/infrastructure/sync/joinRequestsOpened";
import { forgetDrawnRequests } from "@/shared/drawnJoinRequests";
import {
  PROFILE_SIGNER_NOT_PUBLISHED,
  makeRetiredSignerKey,
  makeSignerKeyResolver,
  ProfileSignerNotPublishedError,
  type SignerKeyResolver,
} from "@/infrastructure/profile/profileSigner";
import { requireHealthyRng } from "@/data/crypto/rng/healthCheck";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import {
  getWrapKey,
  keychainDeliveryKeyStore,
  keychainPeekKeyStore,
  openSenderKeyCopy,
  sealSenderKeyCopy,
  openArchiveKeyBytes,
  openDeviceIdentitySecret,
  openProfileKeyBytes,
  reconcileDeliveryKeysHeld,
  sealArchiveKeyBytes,
  sealProfileKeyBytes,
  SEALED_MESSAGE_PREFIX,
  keychainGlogWayBackStore,
  keychainProfileEscrowOpenStore,
} from "@/data/crypto/v2/secretStore";
import { fetchRosterChain } from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import * as FileSystem from "expo-file-system/legacy";
import * as Application from "expo-application";
import {
  reopenConversationsAwaitingKey,
  sweepUpdateRequiredAfterUpdate,
} from "@/infrastructure/sync/updateRequiredSweep";
import persistentCache from "@/shared/persistentCache";
import { setAttachmentStillNamed } from "@/shared/attachmentCache";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";
import {
  soleCopyKeysOf,
  UNPINNED_ATTACHMENTS_SQL,
  type UnpinnedAttachmentRef,
} from "@/shared/soleCopyKeys";
import {
  drainConversationWipes,
  drainOwedNotificationDismissals,
  type WipeAttachmentRow,
} from "@/core/use-cases/conversations/wipeConversation";
import {
  CONVERSATION_WIPE_ARMED,
  MESSAGES_PURGED,
  isConversationClosed,
} from "@/data/repositories/conversationWipes";
import {
  filesOfAttachment,
  forgetOwnCacheEntries,
  rowsNamePath,
} from "@/core/use-cases/conversations/wipeFiles";
import {
  activeMediaAccount,
  avatarsDirFor,
  outgoingThumbnailPathFor,
  releaseMediaAccount,
  setMediaAccount,
} from "@/shared/mediaPaths";
import { dropMediaKey, holdDerivedMediaKey, PlainMediaError } from "@/shared/plainMedia";
import { openAtRestLayout } from "@/infrastructure/db/atRestLayout";
import { DbKeyError } from "@/infrastructure/db/dbKey";
import { drainHistory, wireHistoryVault } from "@/infrastructure/db/historyDrain";
import {
  REOPEN_JOBS,
  armReopenJob,
  registerReopenJob,
  runArmedReopenJobs,
} from "@/infrastructure/db/historyReopenWork";
import {
  nativeHistoryKeySource,
  reportHistoryKeyPosture,
} from "@/infrastructure/keychain/historyKeyNative";
import {
  HISTORY_LOCKED,
  HISTORY_UNLOCKED,
  HistoryLockedError,
  historyVaultOf,
} from "@/data/crypto/v2/historyVault";
import {
  AccountIdentityLockedError,
  accountSignerOf,
  loadAccountIdentity,
  withAccountIdentity,
} from "@/data/crypto/v2/accountIdentityStore";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { ACCOUNT_SUSPENDED_REASON, HISTORY_LOCKED_REASON } from "@/infrastructure/sync/outboxWait";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { authStore } from "@/state/stores/authStore";
import { appRefusalStore } from "@/state/stores/appRefusal";
import { attestAfterRefusal } from "@/infrastructure/auth/deviceAttestation";
import { upgradeRefusalOf } from "@/infrastructure/sync/upgradeRefusal";
import { makeRevokedRosterReview } from "@/infrastructure/sync/revokedRosterReview";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { SDK_CONFIG } from "@/infrastructure/sdk/config";
import {
  gatewayVersionStore,
  makeGatewayVersionReader,
} from "@/infrastructure/gateway/GatewayVersion";
import { fetchWithin } from "@/infrastructure/sdk/boundedFetch";
import {
  rebaseLostLinkAsThisAccount,
  signAdmissionAsThisAccount,
  signRoleChangeAsThisAccount,
  recordOwnAdmissionLinkAsThisAccount,
  signDepartureAsThisAccount,
} from "@/infrastructure/crypto/groupStateSigning";
import {
  DEVICE_SESSION_BOUND,
  DEVICE_SESSION_UNBOUND,
  DeviceSessionBinder,
} from "@/infrastructure/auth/DeviceSessionBinder";
import { ENV } from "@/config/env";
import { RevokedSessionEnder } from "@/infrastructure/auth/RevokedSessionEnder";
import { createSessionKeyGate, type SessionKeyGate } from "@/infrastructure/auth/sessionKeyGate";
import { removalListingOf } from "@/infrastructure/auth/sessionBindingProof";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { endOwnGatewaySession } from "@/infrastructure/auth/deviceSessionKey";
import { encodeRemovalEvidence } from "@/infrastructure/auth/revocationEvidence";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { ed25519FromSeed } from "@/data/crypto/v2/deviceIdentity";
import { decodeJwtPayload } from "@/auth/jwt";
import {
  ACCOUNT_UNFINISHED,
  OutboxFlusher,
  OUTBOX_BACKOFF_MS,
  OUTBOX_MAX_ATTEMPTS,
  ROSTER_WRITING_OPS,
} from "@/infrastructure/sync/OutboxFlusher";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import {
  installDevSenderKeyRotationHook,
  setDevSenderKeyRotation,
} from "@/config/senderKeyRotation";
import { ServerClock } from "@/infrastructure/time/ServerClock";
import { LapsedCopyRechecks } from "@/infrastructure/crypto/LapsedCopyRechecks";
import { RecentRosterReads } from "@/infrastructure/crypto/RecentRosterReads";
import {
  isLostRosterRace,
  lostRosterChangeFrom,
  rebuildLostRosterChange,
} from "@/core/use-cases/deviceIdentity/rebuildLostRosterChange";
import { rebuildOrOwe } from "@/core/use-cases/deviceIdentity/owedRosterRebuild";
import {
  reconcileJoinRequests,
  restoreRefusedApprove,
} from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { SYNC_AWAITING_ADMISSION, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { makeCatchUp } from "@/infrastructure/sync/catchUp";
import { RestrictedSubscribeRetake } from "@/infrastructure/sync/restrictedSubscribeRetake";
import { KeyReconcileQueue } from "@/infrastructure/sync/KeyReconcileQueue";
import {
  senderKeyReconcileFailure,
  senderKeyReconcileGate,
  senderKeyReconcileWaitFields,
} from "@/infrastructure/sync/senderKeyReconcileGate";
import { featureFlags, type FeatureFlags } from "@/infrastructure/featureFlags";
import {
  RpcError,
  type GatewayPolicyRefusal,
  type OutboxRow,
  type RpcClient,
} from "@/infrastructure/sync/types";
import {
  DEVICE_IDENTITY_PENDING,
  DeviceIdentityPendingError,
  isSessionBindingRefusal,
} from "@/infrastructure/sync/types";

import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RetryRequestQueue, type RetryRequestPayload } from "@/infrastructure/sync/retryRequests";
import {
  InfraLifetime,
  QUIESCE_BUDGET_MS,
  attemptEach,
  closeStack,
  isStopError,
  quiesceStack,
} from "@/infrastructure/infraLifetime";
import { RetryEvaluator } from "@/infrastructure/sync/RetryEvaluator";
import { RetryAnswerQueue } from "@/infrastructure/sync/retryAnswers";
import { PEER_ROSTER_ADVANCED } from "@/data/crypto/v2/peerTrust";
import {
  MessageRetryRepository,
  RetryAnswerRepository,
  RetryBarrierRepository,
  SELF,
  type BarrierFact,
} from "@/data/repositories/MessageRetryRepository";
import { evaluateRetries } from "@/core/use-cases/messages/evaluateRetries";
import { signRetryRequestDeposit } from "@/core/use-cases/messages/signRetryRequest";
import { sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import {
  failQueuedUpload,
  runQueuedUpload,
  type QueuedUploadDeps,
} from "@/core/use-cases/attachments/runQueuedUpload";
import { discardPendingAvatarFiles, discardSealedFiles } from "@/data/attachments/outgoingFiles";
import {
  failAvatarUpload,
  runAvatarUpload,
  type AvatarUploadDeps,
} from "@/core/use-cases/profile/runAvatarUpload";
import { rememberOwnAvatarCopy } from "@/shared/avatarCache";
import type { AttachmentType as ManagedAttachmentType } from "@/data/attachments/AttachmentManager";
import { presenceSharedWith } from "@/core/use-cases/session/sessionConfirm";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import {
  SENDER_TRUST_REVIEWED,
  wireDelivery,
  type DeliveryPorts,
} from "@/infrastructure/delivery/wireDelivery";
import type { WrapKeyHold } from "@/infrastructure/delivery/deliveryWriteBatch";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import { doorCallerFor, type DoorSocketLike } from "@/infrastructure/delivery/DoorSocketPool";
import { formatStrictTime, roundDownToStep } from "@/data/crypto/v2/strictTime";
import { loadThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { enqueueSessionConfirm } from "@/core/use-cases/session/sessionConfirm";
import { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import { NoticesSeenRepository } from "@/data/repositories/NoticesSeenRepository";
import { discardReportFile } from "@/data/attachments/outgoingFiles";
import { AccountSuspensionRepository } from "@/data/repositories/AccountSuspensionRepository";
import { WalletKnownRecipientRepository } from "@/data/repositories/WalletKnownRecipientRepository";
import { clearRelayPauses } from "@/features/wallet/relayPause";
import { abandonLinkPreviews } from "@/features/chats/services/linkPreview";
import { signedPrekeyNamedByEnvelope } from "@/core/use-cases/deviceIdentity/signedPrekeysNamedByUnopened";
import { SignedPrekeyKeeper } from "@/infrastructure/sync/SignedPrekeyKeeper";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { GroupMessageOneShotKeyRepository } from "@/data/repositories/GroupMessageOneShotKeyRepository";
import { HANDSHAKE_DEPOSIT_KINDS } from "@/infrastructure/delivery/depositPipeline";
import { GroupDepartureDrainRunner } from "@/infrastructure/sync/groupDepartureDrainRunner";
import {
  OneTimePrekeyKeeper,
  PREKEYS_LOW_WAKE,
  type OneTimePrekeyLookOutcome,
} from "@/infrastructure/sync/OneTimePrekeyKeeper";
import { replenishOneTimePrekeys } from "@/core/use-cases/deviceIdentity/replenishOneTimePrekeys";
import { ONE_TIME_PREKEY_CONSUMED } from "@/data/repositories/DevicePrekeySecretRepository";
import { settlePrekeysPublished } from "@/infrastructure/sync/prekeyPublishAck";
import { settlePairCodeWrite } from "@/infrastructure/sync/pairCodeAck";
import {
  convergeStaleWriteThrough,
  restoreRefusedThrough,
} from "@/infrastructure/sync/outboxVersion";
import { SPK_POLICY } from "@/config/signedPrekeyPolicy";
import { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import { SuiteFloorRepository } from "@/data/repositories/SuiteFloorRepository";
import {
  OWN_ROSTER_LOST_DEVICE,
  OWN_ROSTER_RECORDED,
  ownRosterTopic,
} from "@/data/crypto/v2/ownRosterDiff";
import { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import {
  OwnDeviceAdmissionRepository,
  ownAdmissionTopic,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { OwnDeviceListedRepository } from "@/data/repositories/OwnDeviceListedRepository";
import { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";
import { AccountRecoveryStateRepository } from "@/data/repositories/AccountRecoveryStateRepository";
import {
  outboxHoldOf,
  outboxHoldOfPublished,
  type OutboxHold,
  makeStandingPublisher,
  thisDeviceStanding,
  thisDeviceStandingTopic,
  type ThisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";
import { makePublishedValue } from "@/infrastructure/publishedValue";
import {
  OWN_DEVICES_LOADING,
  ownDevicesTopic,
  pendingDevicesTopic,
  readOwnDevices,
  makeOwnDevicesWatch,
  readPendingDevices,
  subscribeRosterOrRemovalMoved,
  type OwnDevicesView,
} from "@/infrastructure/sync/ownDevicesView";
import type { PendingDevice } from "@/data/crypto/v2/ownRosterDiff";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import { SenderKeyRecipientRepository } from "@/data/repositories/SenderKeyRecipientRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import { drainGroupRekeys } from "@/core/use-cases/groupState/drainGroupRekeys";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { RosterRebuildOwedRepository } from "@/data/repositories/RosterRebuildOwedRepository";
import { drainGroupDepartures } from "@/core/use-cases/groupState/drainGroupDepartures";
import {
  fetchOwnerVanishProof,
  pendingSuccessions,
} from "@/core/use-cases/groupState/succeedVanishedOwner";
import {
  drainOwedAvatarErases,
  drainOwedFileErases,
} from "@/core/use-cases/conversations/fileEraseOwed";
import { servedOwnRosterVersion } from "@/core/use-cases/deviceIdentity/refreshOwnRoster";
import {
  SenderTrustRefresher,
  type RosterRefreshResult,
} from "@/infrastructure/sync/SenderTrustRefresher";
import { reopenAfterSenderRefresh } from "@/infrastructure/sync/senderTrustReopen";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";
import {
  makeInitiatorAuthenticator,
  makeSendingDeviceJudge,
} from "@/infrastructure/crypto/initiatorAuthenticator";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageFetchesOwedRepository } from "@/data/repositories/MessageFetchesOwedRepository";
import {
  MessageRangeRepository,
  claimMessageRange,
  conversationOfTopic,
} from "@/data/repositories/messageRanges";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationMuteRepository,
  ConversationPinRepository,
} from "@/data/repositories/ConversationMutePinRepositories";
import { ConversationBackgroundRepository } from "@/data/repositories/ConversationBackgroundRepository";
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { ConversationFolderRepository } from "@/data/repositories/ConversationFolderRepository";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import {
  GROUP_ADMIN_TOPIC_ENDED,
  GROUP_ADMIN_TOPIC_STARTED,
  GROUP_JOIN_REQUESTS_WANTED,
  followHeldAdminTopics,
  groupAdminsTopic,
  GroupBanRepository,
} from "@/data/repositories/GroupBanRepository";
import { reconcileGroupJoinRequests } from "@/infrastructure/sync/reconcileGroupJoinRequests";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
  PARTICIPANTS_CHANGED,
  PARTICIPANT_ROWS_PROJECTED,
} from "@/data/repositories/ParticipantRoomRepositories";
import { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { GroupCallRepository } from "@/data/repositories/GroupCallRepository";
import { SpaceRepository } from "@/data/repositories/SpaceRepository";
import type { SpaceIntent } from "@/infrastructure/sync/applyHandlers/spaces";
import { UserDeviceRepository } from "@/data/repositories/UserDeviceRepository";
import {
  ATTACHMENT_THUMBNAIL_READABLE,
  AttachmentRepository,
} from "@/data/repositories/AttachmentRepository";
import { isTransportDown } from "@/shared/transportDown";
import {
  NOT_YET_AVAILABLE_DELAYS_MS,
  isStorageNotYetAvailable,
} from "@/shared/storageAvailability";
import { Signaling, type ISignaling } from "@/infrastructure/signaling";
import { TurnService } from "@/infrastructure/turn/TurnService";
import { TurnCapStore } from "@/infrastructure/turn/TurnCapStore";

import { registerAllApplyHandlers } from "@/infrastructure/sync/applyHandlers";
import { wireConversationReconcile } from "@/infrastructure/sync/reconcileConversations";
import { wireOwedDrain } from "@/infrastructure/sync/owedDrainWiring";
import { DEVICE_MAIL_WAKE, drainDeviceMail } from "@/infrastructure/sync/deviceMail";
import { wireBlocksReconcile } from "@/infrastructure/sync/reconcileBlocks";
import { makeAccountVanishCheck } from "@/infrastructure/sync/accountVanishCheck";
import { isVanishInProgress } from "@/shared/vanishInProgress";
import { DEVICE_ACTING, makeDeviceMembership } from "@/infrastructure/sync/deviceMembership";
import { restoreRefusedRoomDeletes } from "@/core/use-cases/groups/restoreRefusedRoomDelete";
import { rollbackRefusedRoomCreates } from "@/core/use-cases/groups/rollbackRefusedRoomCreate";
import { settleOwedAccountErase } from "@/features/settings/services/owedAccountErase";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { tierWithin } from "@/features/subscription/tierWithin";
import {
  ed25519KeyPairFromSeed,
  ed25519SignDetached,
  randomBytes,
  x25519PublicKey,
} from "@/data/crypto/core";

/**
 * How long a retained pairwise session may sit unused before it is dropped. A retained session is kept for envelopes still in flight under it; a
 * month without one means none are coming.
 */
const RETAINED_SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

interface CompositionRootOptions {
  /** WS transport options (the rpc-router socket). */
  ws?: Partial<WsRpcClientOptions>;
  /** Override the auth-token getter; required for any non-test transport. */
  getAuthToken?: () => Promise<string | null>;
  /** Override the default LocalDb filename (tests). Default: "db.sqlite". */
  databaseName?: string;
  /** Override the SQLite open function (tests). */
  openDbFn?: (name: string, directory?: string) => Promise<unknown>;
  /** Override the default logger / encryption / featureFlags. */
  logger?: Logger;
  encryption?: IEncryptionService;
  featureFlagsOverride?: FeatureFlags;
  /**
   * Current authenticated account's server identity (`users.user_id`, a
   * random UUID minted at signup — NOT the seed-derived `rootId`, and NOT a
   * wallet address). Used as:
   *  - the per-account SQLite profile directory key (`profiles/{currentUserId}/db.sqlite`)
   *  - the binding for the SyncEngine's idle-topic subscriptions
   *    (`user/{uid}/feed|profile|account|requests|blocks`)
   *  - the `selfUserId` exposed to apply handlers / use cases for "current
   *    account" filtering of cross-user events.
   * Wallets that authenticated the session live in `authStore.walletAddress`
   * and are passed separately when needed for signing / blockchain ops.
   */
  currentUserId?: string;
}

export type { LiveProfile } from "@/infrastructure/liveStart";

export interface LocalFirstInfra {
  // Foundation
  db: LocalDb;
  emitter: ChangeEmitter;
  /**
   * Whether the history vault of the account this stack was built for is open. Its transitions are `HISTORY_UNLOCKED` / `HISTORY_LOCKED` on `emitter`.
   */
  historyOpen: () => boolean;
  logger: Logger;
  encryption: IEncryptionService;
  /** The v2 direct-message machinery. */
  directCrypto: DirectMessageCrypto;
  /**
   * This account's wrap key, read once for a batch (a page of device mail) and wiped after it
   * (`withWrapKeyHeld`): no Keychain read waits inside the batch's transactions.
   */
  holdWrapKey: WrapKeyHold;
  /** The v2 group machinery. */
  groupCrypto: GroupMessageCrypto;
  /** Call signaling on v2 — per-call sessions in the call domain. */
  callCrypto: CallCrypto;
  /** A 1:1 call's frames through doors: ring seals, deposits and relays. */
  callDoors: CallOverDoors;
  /**
   * The development build's prekey drain: ONE one-time prekey of
   * `pool` claimed from a contact's device through its door, and nothing kept —
   * no roster judged, no bundle cached, no session (`@variant/dev-infra`).
   * `drainPrekeys` refuses to run outside the development variant.
   */
  doorPrekeyClaimOnly: (
    peerUserId: string,
    deviceId: string,
    pool: DoorKeyPool,
  ) => Promise<DoorClaimOnly>;
  /** Where a 1:1 call's frames come in, stored and relayed. */
  callInbox: CallInbox;
  /** A group call's seat ops on call caps, its veto round's judge and ledger, its history. */
  groupCalls: GroupCallKit;
  /**
   * Record that a conversation holds group messages waiting on a sender key. Pure — the fetch happens after the sync batch settles.
   *
   * On the infra rather than only in the apply deps because the APPLY HANDLER
   * IS NOT THE ONLY WRITER of message rows: `sync.backfill` writes them
   * directly, and a row written without recording this intent is a message
   * nothing will ever come back for.
   */
  enqueueSenderKeyPull: (conversationId: string) => void;
  /**
   * The card key an opened group message carried, stored as its proved sender's in the message's
   * transaction (`ProfileDistribution.receiveMessageCardKey`). On the infra for the reason
   * above: the backfill and a history page open messages without the apply handler, and a row
   * they write owes its author's name as the live apply's does.
   */
  onMessageCardKey: (
    senderUserId: string,
    key: { epoch: number; key: Uint8Array },
    tx: Tx,
  ) => Promise<void>;
  /**
   * The app set the icon's badge to `count` (iOS): the notification directory's `badgeBase` is
   * rewritten now, so the extension adds what it tells to the number the icon shows (a deposit
   * push carries no count). Every setter of the badge calls it (`useNotificationSetup`); a no-op on
   * a build that shares no badge (Android).
   */
  directoryBadgeSet: (count: number) => void;
  /**
   * Ask for a missing key from a READ rather than from an apply.
   *
   * The apply path records intent for a row that has just arrived, and the
   * settled-batch drain acts on it. A row already stored and waiting produces
   * no batch and therefore no drain — which for a public group's archive is the
   * MAIN case, not an edge one: a member who joins reads history that landed
   * before they arrived, so the rows are already there and no event is coming.
   */
  requestKeyReconcile: (conversationId: string, opts?: { immediate?: boolean }) => void;
  /**
   * A row the chat cannot open waits for `key` (`awaitedKeyOf`): the reconcile is asked ONCE per
   * (conversation, key), and again only after a key of that conversation arrived, the socket
   * connected again, or a wants wake ran (`keyReconcileAsk.ts`). The read
   * path's door; never behind a time floor.
   */
  requestKeyReconcileFor: (conversationId: string, key: string) => void;
  featureFlags: FeatureFlags;
  /**
   * Whether this device acts for its account right now: a device of it whose session is bound to it. Account reads and
   * writes made in the background — presence, subscription tiers — are
   * refused to a pending, denied, removed or unbound device; they ask this
   * first rather than be refused. A reader that got "not yet" listens for
   * `DEVICE_ACTING` on `emitter` and asks again then.
   */
  isThisDeviceMember: () => boolean;
  /**
   * Start `work` as a job of this stack (`InfraLifetime.run`): a quiesce waits
   * for it before the database closes, and nothing starts once the stack is
   * closing. For work the UI starts on the stack's behalf — the background warm
   * of a screen's data — which would otherwise run against a
   * closed database. `onFailure` reports; it is skipped when the failure is the
   * stack closing or this device being stopped.
   */
  runJob: (label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void) => void;
  /**
   * Whether the account is an accepted, current member of a conversation: the
   * rule the server's ParticipationOf applies to a room ping. Not the device's
   * standing (`isThisDeviceMember`).
   */
  isConversationMember: (conversationId: string, userId: string) => Promise<boolean>;
  /**
   * This session has been bound to this device in this process; `DEVICE_SESSION_BOUND` is emitted the first time. Until then
   * the router takes nothing that acts for the account from a listed device.
   */
  hasBoundSession: () => boolean;
  /**
   * Look at this device's one-time prekey pool once, on the server's word that
   * it ran low, and wait for the answer — for the headless task that builds this
   * stack just for that (runHeadlessPrekeyLook). Everything else asks the
   * keeper by an event and waits for nothing.
   */
  lookAtOneTimePrekeys: () => Promise<OneTimePrekeyLookOutcome>;
  /**
   * The mailbox pulled and what it opened told (Android): the
   * headless deposit task's view (`runHeadlessMailboxPull`).
   */
  mailboxNotifications: {
    /** Notifications this stack has posted so far (`OpenedTeller`). */
    posted: () => number;
    /** Pull and open; the puller tells what each page laid in. */
    pull: () => Promise<void>;
    /**
     * A pull for the account's word on a ring the caller ended here (`call.ring-word`), asked while the device acts: never beside a push wake's own pull,
     * which reads the word itself. One pull runs at a time (a pull running reads once more).
     */
    pullForRingWord: () => void;
    /**
     * The retry passes running now settled (`WiredDelivery.passesSettled`): a page files a
     * not-fresh sender's deposit for a pass it does not wait for, and the push's run waits here.
     */
    passesSettled: () => Promise<void>;
    whenServing: (budgetMs: number) => Promise<boolean>;
    /**
     * A push wake's pull (`wakePull.ts`): against the kept mailbox once the records
     * were listed on this device, or `serve_first` with nothing pulled.
     */
    wakePull: () => Promise<WakePullOutcome>;
    /** This device is a member of the roster and its mailbox is registered, now. */
    serving: () => boolean;
    /**
     * The notification mark taken when the person last left the app (the app
     * went to the background), or at the stack's start before any pull; null
     * until the first is read. What arrived after it is what a push tap is for
     * (`depositTap.ts`).
     */
    awayMark: () => NotificationMark | null;
  };
  /** Server time, as this device has measured it. */
  serverClock: ServerClock;

  // Sync transport + engine
  rpc: RpcClient;
  signaling: ISignaling;
  outboxFlusher: OutboxFlusher;
  syncEngine: SyncEngine;
  /**
   * The one catch-up: the initial backfill first when it is not
   * complete, then the delta pass. What a user's pull-to-refresh asks for;
   * nothing outside the sync engine runs the delta pass on its own.
   */
  catchUp: () => Promise<void>;
  turnService: TurnService;

  // Repositories
  outboxRepo: OutboxRepository;
  /** Acknowledges stored message versions to the server's owed queue. */
  /**
   * Whether this session runs on the gateway device key this device took: asked before a new identity is drawn, and before the device
   * names itself to the server.
   */
  sessionKey: SessionKeyGate;
  /** Protocol: private halves of this device's prekeys. */
  devicePrekeySecretRepo: DevicePrekeySecretRepository;
  /** The numbers of this device's signed prekeys (migration 0149). */
  signedPrekeyMarkRepo: SignedPrekeyMarkRepository;
  /** Which received requests the user has seen (migration 0167). */
  requestsSeenRepo: RequestsSeenRepository;
  /** Which notices the user has seen (migration 0178), read with AnChat's notices to the account (0313). */
  noticesSeenRepo: NoticesSeenRepository;
  /** The account's suspension as this device holds it. */
  accountSuspensionRepo: AccountSuspensionRepository;
  /** The addresses this account has sent to, kept (migration 0280). */
  walletKnownRecipientRepo: WalletKnownRecipientRepository;
  /** Forced rotation and the proof-gated purge of retired signed prekeys. */
  signedPrekeyKeeper: SignedPrekeyKeeper;
  /** Protocol: one ratchet session per peer DEVICE. */
  ratchetSessionRepo: RatchetSessionRepository;
  peerTrustRepo: PeerTrustRepository;
  rosterRevokedIdRepo: RosterRevokedIdRepository;
  /** How this device is becoming a device of its account (migration 0080). */
  ownDeviceAdmissionRepo: OwnDeviceAdmissionRepository;
  /** When this device was listed by its account's roster (migration 0179). */
  ownDeviceListedRepo: OwnDeviceListedRepository;
  /** What this device, added to the account, has been handed by its sibling (migration 0260). */
  ownHandoverRepo: OwnHandoverRepository;
  /** Requests from new devices to join this account (migration 0081). */
  accountJoinRequestRepo: AccountJoinRequestRepository;
  /** A recovery of this account, and failed unlocks (migration 0082). */
  accountRecoveryStateRepo: AccountRecoveryStateRepository;
  groupStateRepo: GroupStateRepository;
  ownRosterRepo: OwnRosterRepository;
  /** This device's own account-signed credential (migration 0057). */
  ownDeviceCredentialRepo: OwnDeviceCredentialRepository;
  /** Why a stored message is not open yet, or never will be (migration 0060). */
  messageOpenStateRepo: MessageOpenStateRepository;
  /** Who each version was meant for. */
  messageAddressedDeviceRepo: MessageAddressedDeviceRepository;
  /** The chain key of each group message this device authored. */
  groupMessageKeyRepo: GroupMessageKeyRepository;
  /** The versions this device asked its senders for again. */
  messageRetryRepo: MessageRetryRepository;
  /**
   * Something that could open a shut message finished, at `atIso` — when it
   * BEGAN (`retry_barrier`). Evaluates the retries again.
   */
  noteRetryFact: (subject: string, fact: BarrierFact, atIso: string) => Promise<void>;
  /** When to ask senders again; `conversationOpened` is a user action. */
  retryEvaluator: RetryEvaluator;
  /** When to answer what was asked of this account, and take what was sent back. */
  /** Groups a device revocation still has to re-key (migration 0062). */
  groupRekeyOwedRepo: GroupRekeyOwedRepository;
  /** The public groups' archive keys this device holds: a device approval owes each. */
  archiveKeyRepo: ArchiveKeyRepository;
  /**
   * A holder's background wake for a want: the wants-pending pass, and the
   * reconciles it queued run to their end (the answers sent). Resolves to the conversations
   * reconciled, or null for a device with no identity yet; throws when the server could not
   * be asked.
   */
  answerPendingArchiveWants: () => Promise<number | null>;
  /**
   * Re-key every group a device revocation left owed. Called right after
   * a revocation; also runs after every settled sync until nothing is owed.
   */
  drainGroupRekeys: () => Promise<void>;
  /**
   * Where this device stands in its account, as the stack last read it, or null
   * before a read. The only reader: screens subscribe to
   * `thisDeviceStandingTopic(userId)`, which is emitted on every change of the
   * full value, and read it here; none reads the database itself.
   */
  deviceStanding: () => ThisDeviceStanding | null;
  /** Read it now as a job of the stack and return it; null once the stack is closing. */
  refreshDeviceStanding: () => Promise<ThisDeviceStanding | null>;
  /**
   * The devices "was this you?" asks about, as the stack last read them (the
   * roster record and the queued removals), published on `pendingDevicesTopic`.
   * Null until the first read: that is not the same fact as an empty list.
   */
  pendingDevices: () => PendingDevice[] | null;
  /** The own-devices list as the stack last read it, published on `ownDevicesTopic`. */
  ownDevices: () => OwnDevicesView;
  /** Start reading the list (and keep it current) until the returned stop is called. */
  watchOwnDevices: () => () => void;
  /** Read the list now as a job of the stack; resolves once it is published. */
  refreshOwnDevices: () => Promise<void>;
  syncStateRepo: SyncStateRepository;
  messageRepo: MessageRepository;
  /** What this device holds of each conversation, as ranges. */
  messageRangeRepo: MessageRangeRepository;
  /** The bodies a public group's feed notices left to fetch. */
  messageFetchesOwedRepo: MessageFetchesOwedRepository;
  receiptRepo: MessageReceiptRepository;
  reactionRepo: MessageReactionRepository;
  messagePinRepo: MessagePinRepository;
  conversationRepo: ConversationRepository;
  muteRepo: ConversationMuteRepository;
  pinRepo: ConversationPinRepository;
  backgroundRepo: ConversationBackgroundRepository;
  privacyExceptionRepo: ConversationPrivacyExceptionRepository;
  folderRepo: ConversationFolderRepository;
  blockRepo: BlockRepository;
  /**
   * The relations and doors package. Throws RelationsNotWiredError
   * until the delivery plane and the account records build it.
   */
  readonly relations: RelationsRuntime;
  /**
   * Settles true once `relations` is built (the device was admitted and its
   * mailbox registered), false when the stack is torn down first. For a reader
   * that starts before that, e.g. a screen mounted at launch: it waits for the
   * fact instead of reading `relations` and throwing.
   */
  whenRelationsWired: () => Promise<boolean>;
  /**
   * `whenRelationsWired`, waited for only while the relations are on their way: the serving run
   * has begun, or the account is started and its socket open (or on the start's first try). Settles
   * false at once when nothing is bringing them, when the socket drops meanwhile, or at `untilMs`
   * (the clock's ms). For a person's act that cannot wait for a connection that is not there.
   */
  whenRelationsComing: (untilMs: number) => Promise<boolean>;
  /** A group's ban list, apart from the personal blocks above. */
  groupBanRepo: GroupBanRepository;
  participantRepo: ConversationParticipantRepository;
  roomRepo: GroupRoomRepository;
  userRepo: UserRepository;
  userSettingsRepo: UserSettingsRepository;
  /** The keys of the encrypted profile this device holds. */
  profileKeyRepo: ProfileKeyRepository;
  /**
   * The read path of the encrypted profile and the ONLY writer of a peer's
   * profile columns. Asked by id; acts only while the device serves
   * its account.
   */
  profileSync: ProfileSync;
  /**
   * The own-device keyring: the contacts' profile keys this account's devices
   * share through ONE object on the server, so a new device that got the root by mail
   * reads them all without opening a chat. Acts only while the device serves its account.
   */
  profileKeyring: ProfileKeyring;
  /**
   * The account records: mutes, chat pins, folders, backgrounds, blocks,
   * contacts and doors, sealed to the account's own devices. Written by `put` in a use
   * case's transaction; followed on `user/<uid>/records`.
   */
  accountRecords: AccountRecordSync;
  /**
   * The private groups' log, account-wide: what an open `R` records (the
   * `group-keys` record, the way back's keys). Nothing else opens `R` for a group.
   */
  groupLog: GroupLogFacade;
  /**
   * The profile-root escrow (protocol P6): what an open `R` records (the
   * `profile-escrow-key` record, and at a recovery the opening key, BEFORE `recovery.start`), and
   * the opening key's deletion when a recovery ends without this device.
   */
  profileEscrow: Pick<ProfileEscrow, "recoveryKeyOpen" | "discardOpeningKey">;
  /** The profile as this device verifies it now: what a roster link's removals commit to. */
  profileRemovalCommitment: () => Promise<ProfileAtRemoval>;
  /** The private groups' log projection store: what a screen reads a group's head through. */
  groupLogStore: GroupLogStore;
  /**
   * The account records as this device holds them, by kind (read-only): what a
   * group call's add reads its contacts' call grants from.
   */
  accountRecordList: AccountRecordList;
  /** C3's close of a direct chat, which a DIRECT `deleteConversation` calls. */
  closeDm: CloseDm;
  /**
   * How a profile key reaches the people it is for: grants, wants,
   * rotation and the own-device key bundle. Acts only while the device serves its
   * account.
   */
  profileDistribution: ProfileDistribution;
  callHistoryRepo: CallHistoryRepository;
  /**
   * The "Missed call" notice of a ring this device learned of only after it was over
   * (`noticeLateMissedCall`): a job of this stack that waits for the next read of its mailbox
   * (bounded, ended with the stack), then posts if the call is still an unseen miss. Answers the
   * job, which never rejects, so a caller in the background can hold the OS's time on it.
   * `orRunning`: the ring came from a page of the pull that runs — its tip is the read waited for.
   * A stack already closing posts at once (no job starts there): never a missed call untold.
   */
  noticeLateMissedCall: (
    input: { callId: string; callerName?: string | null },
    opts?: { orRunning?: boolean },
  ) => Promise<void>;
  /**
   * A missed call's notice that waits on something else first (`lateMissedNotices.hold`): a job
   * of this stack, settled with the late notices (`lateMissedNoticesSettled`).
   */
  holdMissedNotice: (work: (stackGone: () => boolean) => Promise<void>) => Promise<void>;
  /**
   * Every late ring's notice still waiting, settled: a headless pull awaits them before its stack
   * is torn down and before the OS ends its task.
   */
  lateMissedNoticesSettled: () => Promise<void>;
  /** The local copies of mesh calls of up to 4: what the history reads. */
  groupCallRepo: GroupCallRepository;
  spaceRepo: SpaceRepository;
  userDeviceRepo: UserDeviceRepository;
  attachmentRepo: AttachmentRepository;
  /**
   * Remove the sealed files of attachments that never left this phone — what a
   * take-back of such a message owes.
   */
  discardSealedAttachments: (attachmentIds: readonly string[]) => Promise<void>;

  /**
   * The current account's stable `users.user_id` (rootId) this infra was built
   * for, or null in test builds that pass `openDbFn` without a user. Captured at
   * construction — logout/login rebuilds the infra, so a stale value is
   * impossible. Lets code that only needs "who am I" (e.g. an indexed
   * self-keyed lookup) avoid threading the id through every call site.
   */
  selfUserId: () => string | null;

  /**
   * The account finished signup on this device: start syncing, subscribing and
   * reconciling (sync engine, idle topics, presence, connect-time reconciles).
   * Until then the stack serves onboarding only — local db, outbox, rpc.
   * Idempotent; called by `infraLifecycle`.
   *
   * `"wake"`: a killed app's push wake, built to pull the mailbox and post. It binds
   * the session and nothing else: no outbox, no sync engine, no profile, keyring, escrow or
   * distribution work, and the device's admission is HELD (`DeviceMembership.holdAdmissions`), so
   * the serving run, the reconciles and the looks do not start beside the pull. The wake pulls
   * by its own way (`mailboxNotifications.wakePull`); `endWakeProfile` then starts the rest.
   */
  goLive: (profile?: LiveProfile) => Promise<void>;
  /**
   * The wake has posted: the held admission is released (the serving run and what
   * else starts on it) and the whole live start runs; answers that start. A stack that did not go
   * live as a wake, or already ended it, answers its live run as it stands.
   */
  endWakeProfile: () => Promise<void>;

  /**
   * End everything this stack runs in the background, stop its RPC, and wait
   * for it (one budget; a piece that outlives it is named). Idempotent, and
   * what `shutdown()` begins with. The ERASE paths call it right after they
   * stop rpc/outbox/sync and BEFORE `db.wipeAccount()`, which closes the
   * database: `shutdown()` runs only later, from `infraLifecycle`, and until
   * then background work would run on the closed one.
   */
  quiesce: () => Promise<void>;

  /** Dispose all background workers and close DB. */
  shutdown: () => Promise<void>;
}

/**
 * The seed root of `userId`, from the signed-in account — the only account an
 * infra is built for. Throws when the signed-in account is not `userId`: a
 * database keyed with another account's root would be unreadable, and one keyed
 * with no root would not be encrypted.
 */
function signedInRootIdOf(userId: string): string {
  const { userId: signedIn, rootId } = authStore.getState();
  if (signedIn !== userId || !rootId) {
    throw new Error(
      `[CompositionRoot] the database of ${userId} is keyed by its root id, and the signed-in account is not it`,
    );
  }
  return rootId;
}

/**
 * Create + initialize the entire local-first infrastructure stack.
 *
 * Idempotent at the LocalDb level (multiple calls would try to open multiple
 * handles — DON'T do that; cache the returned object).
 */
export async function createLocalFirstInfra(
  opts: CompositionRootOptions = {},
): Promise<LocalFirstInfra> {
  const logger = opts.logger ?? defaultLogger;
  const flags = opts.featureFlagsOverride ?? featureFlags;

  // 1. Foundation — per-account SQLite under `profiles/{accountId}/`.
  // `currentUserId` is the account's users.user_id UUID — not the seed-derived
  // rootId (SeedStorage), and not a wallet address: wallets are credentials
  // linked to the account, never used as account keys. Each
  // authenticated session owns one SQLite file. See LocalDb top-of-file
  // comment for the isolation guarantees and the rationale for moving off
  // the device-shared DB.
  if (!opts.currentUserId && !opts.openDbFn) {
    throw new Error(
      "[CompositionRoot] currentUserId is required for per-account DB isolation (or pass openDbFn for tests)",
    );
  }

  // An account that was Forgotten and is built again owes the erase of what the
  // Forget left in its directories, and builds nothing until it is done.
  // First of all: the media binding, the cache and the database below are the
  // directories it erases. Throws when it cannot be finished — this build fails
  // by name, and a database that is half-erased is not opened as the account's.
  if (opts.currentUserId) await settleOwedAccountErase(opts.currentUserId);

  // THIS instance — set once it is assembled, cleared the moment it starts
  // shutting down. The hooks below belong to this account's stack and must act
  // on it, never on whatever `getLocalFirstInfra()` happens to hold when they
  // fire: during a teardown that is null, and once the next account is built it
  // is somebody else's database.
  let self: LocalFirstInfra | null = null;
  // The background work this stack starts and `shutdown()` waits for before it
  // closes the database: a job, a timer or a wait that outlived the
  // stack ran against a closed LocalDb and a stopped RPC.
  const lifetime = new InfraLifetime();
  // Start-up upkeep runs after the arrived messages are read and stored (`servingOrder.ts`):
  // each upkeep kick below that asks for the database goes through `arrivals.after`.
  const arrivals = new ArrivalsFirst({
    after: (ms, fn) => lifetime.after(ms, fn),
    boundMs: ARRIVALS_FIRST_BOUND_MS,
    released: () => startupMark("upkeep_released"),
  });
  // What this phone asks of its address at a start, counted for the start's measurement
  // (`plane.summary`): names and counts only. A development build's alone: a release build
  // counts nothing.
  const planeCount = startupMeasuring() ? new PlaneCount() : undefined;
  const ownInfra = (): LocalFirstInfra => {
    if (!self) {
      throw new Error("[CompositionRoot] this infra is not assembled yet or is shutting down");
    }
    return self;
  };
  // THE catch-up (`sync/catchUp.ts`): the initial backfill first when
  // it is not complete, then the delta pass. Every trigger below runs it.
  const catchUp = makeCatchUp({
    backfill: async () => {
      const userId = opts.currentUserId;
      if (!userId) throw new Error("[CompositionRoot] a catch-up needs an account");
      const { runInitialBackfill } = await import("@/infrastructure/sync/backfillSnapshot");
      return runInitialBackfill(ownInfra(), userId, () => !lifetime.closing);
    },
    fullSync: () => syncEngine.fullSync(),
    closing: () => lifetime.closing,
  });
  // Bind the attachment media cache to THIS account (same per-account boundary
  // as the SQLite DB). Without this the cache index is device-global and the
  // Storage screen merges every account's cached media (see persistentCache
  // top-of-file). The bind is synchronous and sits beside `setMediaAccount`: `setAccount` swaps the index in this turn, so no reader of the
  // new account runs before it; the promise it returns is only the flush of the
  // outgoing account's index, which swallows its own failure and has nothing to
  // order against. It used to be a fire-and-forget dynamic import, and a reader
  // in that window was answered from the previous account's index.
  if (opts.currentUserId) void persistentCache.setAccount(opts.currentUserId);
  // Every file this account writes goes under its own directory (mediaPaths),
  // so erasing the account is deleting that directory.
  setMediaAccount(opts.currentUserId ?? null);
  const emitter = new ChangeEmitter();
  // The admins' topic lifecycle is driven by commands whose
  // handlers need their payload: never coalesced by a sync batch.
  for (const topic of [
    GROUP_ADMIN_TOPIC_STARTED,
    GROUP_ADMIN_TOPIC_ENDED,
    GROUP_JOIN_REQUESTS_WANTED,
    // A join request answered names the group whose admins are granted first.
    JOIN_REQUEST_ANSWERED,
    // A join request opened names its requester, read ahead of its card.
    JOIN_REQUEST_OPENED,
  ]) {
    emitter.declareCommand(topic);
  }
  // Server time: measured on every own-roster read, read by every
  // roster link this device signs and every "has this device lapsed" question.
  const serverClock = new ServerClock();
  // Development builds only: the console handle that lowers the
  // sender-key rotation thresholds, so a rotation can be watched on a device, and
  // the same lowering from the build's env, for a phone
  // with no debugger attached.
  if (__DEV__) {
    installDevSenderKeyRotationHook();
    if (ENV.DEV_SENDER_KEY_MAX_MESSAGES !== null) {
      setDevSenderKeyRotation({ maxMessages: ENV.DEV_SENDER_KEY_MAX_MESSAGES });
    }
  }
  // One per account session: DMs, calls and group key hand-overs share it, so a
  // listed lapse is read again once, whoever asks first.
  const lapsedRechecks = new LapsedCopyRechecks();
  // One per account session too: a peer roster verified a moment ago stands in for the refresh
  // the seals of the next few seconds owe it (`deviceTarget`), whoever read it.
  const recentRosterReads = new RecentRosterReads();
  const db = new LocalDb(emitter, {
    accountId: opts.currentUserId,
    // The database file is the account's (user id) and its key is the seed
    // root's: the signed-in account holds both, and an infra is only
    // ever built for it (`infraLifecycle`).
    rootId: opts.currentUserId ? signedInRootIdOf(opts.currentUserId) : undefined,
    databaseName: opts.databaseName,
    openFn: opts.openDbFn,
  });
  console.log(`[bootstrap] createLocalFirstInfra called for user=${opts.currentUserId}`);
  const t0 = Date.now();
  await db.initialize();
  // The wake's timeline (`wakeMark`).
  wakeMark("db_open");
  console.log(`[bootstrap] db.initialize done in ${Date.now() - t0}ms`);
  // The at-rest layout (`atRestLayout.ts`): a database of layout 1
  // is refused by name here, a new one gets its inbox key, and the account's
  // history vault is registered — open when the device is unlocked, closed (every
  // history read waits) when it is locked. Before anything below reads or writes a
  // history value.
  //
  // The media this account writes is ciphertext under a key derived from the
  // HISTORY key (plainMedia.ts): held while the vault is open, and
  // "locked" (never "absent") while it is not. The unlock drain re-seals what the
  // locked phone wrote to the inbox (`historyDrain.ts`).
  let unwireHistory: () => void = () => {};
  // Whether this account's history vault is open. A stack built with no
  // account (tests' `openDbFn`) has no vault, so no history can be opened: false.
  let historyOpen: () => boolean = () => false;
  if (opts.currentUserId) {
    const mediaAccount = opts.currentUserId;
    const vault = await openAtRestLayout(
      {
        getFresh: (sql, args) => db.getFresh(sql, args as SqlArg[]),
        execute: (sql, args) => db.execute(sql, args as SqlArg[]),
      },
      signedInRootIdOf(mediaAccount),
      nativeHistoryKeySource,
    );
    reportHistoryKeyPosture(signedInRootIdOf(mediaAccount));
    unwireHistory = wireHistoryVault(vault, {
      holdMediaKey: key => holdDerivedMediaKey(mediaAccount, key),
      // The vault closed: the media key and the decrypted text go (`historyClosed.ts`).
      mediaLocked: reason => historyClosed(mediaAccount, reason),
      drain: () => drainHistory(db, vault),
      // The history key gone or wrong at an unlock after the open: the open's own refusal,
      // on the same screen (remove the account and add it again).
      keyRefused: err => {
        // Only a key gone or wrong is routed here; one the OS did not hand over is retried.
        if (err.code === "atrest.history_key_unavailable") return;
        const refusal = new DbKeyError(err.code, err.message);
        void import("@/infrastructure/infraLifecycle").then(m =>
          m.refuseOpenInfra(mediaAccount, refusal),
        );
      },
    });
    // What waits for the unlock outside the vault's own wiring listens on the emitter
    // (`HISTORY_UNLOCKED`): emitted on every transition of this account's vault to open.
    const unwireUnlockEvent = vault.onUnlocked(() =>
      emitter.emit(HISTORY_UNLOCKED, { rootId: vault.rootId }),
    );
    // The sender's own copies a send could not write while the vault was closed: paid at every
    // opening, and now if it is open (`owedOwnCopies.ts`).
    const payOwedOwnCopies = () =>
      import("@/data/attachments/AttachmentManager")
        .then(m =>
          m
            .getAttachmentManager()
            .payOwedOwnCopies(
              mediaAccount,
              async attachmentId =>
                (await db.getFresh<{ held: number }>(
                  "SELECT 1 AS held FROM message_attachments WHERE attachment_id = ?",
                  [attachmentId],
                )) !== null,
            ),
        )
        .catch(err => logStepFailure("attachment.own_copies_pay_failed", err));
    // The account's history keeps an owed copy's file key (`owedOwnCopies.ts`), and a payment
    // can be asked for when a message is written.
    const unregisterOwed = registerOwedOwnCopies(mediaAccount, {
      vault: {
        seal: bytes => vault.seal(bytes),
        open: sealed => vault.open(sealed, "owed own copy key"),
      },
      pay: payOwedOwnCopies,
      owed: () => armReopenJob(REOPEN_JOBS.owedOwnCopies),
    });
    // The plaintext scratch an earlier process's unfinished send left (a picker's copy, the
    // compressors' output): once per account per process, only what predates it.
    if (!sendScratchSwept.has(mediaAccount)) {
      sendScratchSwept.add(mediaAccount);
      void import("@/features/settings/services/eraseAccountFiles")
        .then(m => m.sweepSendScratch(mediaAccount))
        .catch(err => logStepFailure("attachment.send_scratch_sweep_failed", err));
    }
    // Paid at an opening when one is owed (`historyReopenWork.ts`), and once per process: an
    // earlier one may have left some.
    const offOwedJob = registerReopenJob(REOPEN_JOBS.owedOwnCopies, {
      run: payOwedOwnCopies,
      stillOpen: () => vault.isOpen(),
      armed: true,
    });
    const unwireOwedOwnCopies = () => {
      offOwedJob();
      unregisterOwed();
    };
    // And its lock (`HISTORY_LOCKED`): a render that listed history reads again and says "locked".
    // Only for a device lock (or a read that answered locked): when the background time ends, or
    // a closed vault is about to be read again, the screens drop their text and draw as waiting
    // (`historyClosed.ts`, `decryptedText.ts`), never "locked".
    const unwireLockEvent = vault.onLocked(reason => {
      if (reason === "device") emitter.emit(HISTORY_LOCKED, { rootId: vault.rootId });
    });
    historyOpen = () => vault.isOpen();
    const unwireVault = unwireHistory;
    unwireHistory = () => {
      unwireUnlockEvent();
      unwireOwedOwnCopies();
      unwireLockEvent();
      unwireVault();
    };
  }
  // The media cache evicts nothing the storage network no longer holds a copy of: the files of released attachments, read fresh at the moment of
  // each eviction. Registered as soon as the database answers, because the cache
  // is bound to the account before the rest of the stack is up.
  const unwireSoleCopyReader = registerSoleCopyReader(async () =>
    soleCopyKeysOf(await db.getAllFresh<UnpinnedAttachmentRef>(UNPINNED_ATTACHMENTS_SQL)),
  );

  // 2. Wrap LocalDb as a DbHandle for repositories.
  // The cast collapses LocalDb's typed SqlArg[] signature to the repos'
  // structural `unknown[]` shape — the array elements are bind-compatible at
  // runtime; this is a pure variance shim.
  const dbHandle = {
    execute: db.execute.bind(db),
    get: db.get.bind(db),
    getAll: db.getAll.bind(db),
    // Repos read through `get`/`getAll`, which use the concurrent READ
    // connection. `getFresh` is the WRITE-handle read, for the few values that
    // are read straight after being written and where a stale answer is a
    // correctness bug rather than a slow one (see LocalDb.getFresh).
    // `runInTransaction` is the other route to the WRITE connection, and the
    // only one that waits its turn: the outbox selects, claims and reads back
    // through it so it never lands inside another caller's open transaction, and the terminal-mark probe asks through it.
    getFresh: db.getFresh.bind(db),
    getAllFresh: db.getAllFresh.bind(db),
    runInTransaction: db.runInTransaction.bind(db),
    // THE GAUGES HAVE TO BE ON THE LIST TOO.
    //
    // This object is an explicit allowlist, and the cast below erases anything
    // a repo asks for that is not on it. A repo calling `this.db.writeActivity?.()`
    // therefore got `undefined` and, defaulting it, reported ZERO — so three
    // rounds of slow-read diagnosis came back "no write contention, no read
    // contention" from an instrument that was never plugged in. The numbers were
    // not wrong; they were never numbers.
    //
    // Anything added to a repo's DbHandle has to be added here as well. The cast
    // means the compiler will not remind you.
    writeActivity: db.writeActivity.bind(db),
    readActivity: db.readActivity.bind(db),
    readTally: db.readTally.bind(db),
  } as unknown as {
    execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
    get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
    getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
    getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
    getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
    runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
    writeActivity: () => { completed: number; active: boolean };
    readActivity: () => { inFlight: number; started: number; coalesced: number };
    readTally: () => Record<string, number>;
  };

  // 3. Repositories
  // Scope outbox reads + writes to the current user so a re-login on the
  // same device can't inherit stale rows from the previous user. Without
  // this scoping the OutboxFlusher would retry the previous user's pending
  // RPC ops under the new user's JWT — server rejects each with
  // "user_id must match caller" and the retries pile up into a 429 storm.
  const outboxRepo = new OutboxRepository(dbHandle, opts.currentUserId ?? null);
  // Asking senders again for what this device cannot open: the
  // retry's own lifecycle, what must have run first, and when to ask.
  const messageRetryRepo = new MessageRetryRepository(dbHandle);
  const retryBarrierRepo = new RetryBarrierRepository(dbHandle);
  // Which plane a request goes on: C1's `relationOf`, bound at the merge.
  const retryRequests = new RetryRequestQueue(outboxRepo, relationOf);
  // Its deps start work owned by parts built further down (the refresher, the
  // reconcile, the sync engine, the flusher); none runs before they exist —
  // the first kick is the first fact noted, and every fact comes from them.
  const retryEvaluator = new RetryEvaluator({
    evaluate: input => {
      const userId = opts.currentUserId;
      if (!userId) throw new Error("[CompositionRoot] retry evaluation needs an account");
      return evaluateRetries(input, {
        db: labelledDb(db, "retries"),
        selfUserId: userId,
        retries: messageRetryRepo,
        barrier: retryBarrierRepo,
        requests: retryRequests,
        presenceShared: senderUserId => presenceSharedWith(db, userId, senderUserId),
        blockedWith: async senderUserId =>
          (await blockRepo.isUserBlocked(userId, senderUserId)) ||
          (await blockRepo.isUserBlocked(senderUserId, userId)),
        isConversationClosed,
      });
    },
    requestRoster: userId => senderTrust.request(userId),
    requestReopen: userId => senderTrust.wake(userId),
    requestKeys: conversationId => requestKeyReconcile(conversationId),
    requestCatchUp: () => {
      lifetime.run(
        "retry.catch_up",
        () => catchUp(),
        err => logStepFailure("retry.catch_up_failed", err),
      );
    },
    flush: () => outboxFlusher.kick(),
  });
  // Answering what is asked of this account, and taking what is sent back.
  const retryAnswerRepo = new RetryAnswerRepository(dbHandle);
  // A contact's resend rests under this device's own seal until it is planned;
  // the crypto adapter is assembled below, before any answer is judged.
  const retryAnswerQueue = new RetryAnswerQueue(outboxRepo, {
    seal: bytes => ownSealOf(directCrypto).seal(bytes),
  });
  const isAcceptedRow = (p: { left_at: string | null; acceptance_status: string | null } | null) =>
    p !== null && p.left_at === null && (p.acceptance_status ?? "ACCEPTED") === "ACCEPTED";
  // DOES THIS DEVICE ACT FOR ITS ACCOUNT RIGHT NOW? A
  // member of its roster — set from the standing once it is read below, and on
  // every change of it — whose session the server has bound to it (set by the
  // binder below). Everything this stack does in the background FOR THE
  // ACCOUNT — the settle passes, the reconcile and presence seed on connect,
  // and (through `isThisDeviceMember`) the UI's presence and subscription
  // reads — asks this first. A pending, denied, removed or unbound device
  // would only be refused. Starting WHILE running, it tells the connect-time
  // work (`onAdmitted`).
  const membership = makeDeviceMembership();
  /** Run `work` now if this device acts for its account, else once it starts to. */
  const onceActing = (work: () => void): void => {
    if (membership.isMember()) {
      work();
      return;
    }
    const off = membership.onAdmitted(() => {
      off();
      work();
    });
  };
  /**
   * This device's id when it stands on its account's roster, or why not yet.
   * Answering and landing act in this device's name: a device still being
   * made (no identity) or admitted (not listed) has nothing asked of it and
   * nothing sent to it, and the server would refuse it. Deferred by name, not
   * failed: `own_device_registered` runs both once it stands.
   */
  const retryDevice = async (): Promise<{ deviceId: string } | { deferred: string }> => {
    const userId = opts.currentUserId;
    if (!userId) return { deferred: "no-account" };
    const identity = await devicePrekeySecretRepo.findIdentity();
    if (!identity) return { deferred: "no-identity" };
    const standing = await thisDeviceStanding(
      {
        ownRoster: ownRosterRepo,
        admission: ownDeviceAdmissionRepo,
        openRestorePath: id => openRestorePath(db, id),
      },
      userId,
      identity.device_id,
      serverClock.nowMs(),
    );
    if (standing.kind !== "member") return { deferred: standing.kind };
    // Listed and not bound yet: the router would refuse it. The binding's
    // `onAdmitted` runs both.
    if (!membership.isSessionBound()) return { deferred: "session-unbound" };
    return { deviceId: identity.device_id };
  };
  let signedPrekeyKeeper: SignedPrekeyKeeper | null = null;
  /** Assembled below with the repositories it reads. */
  let kickPeerEpochPrune: (() => void) | null = null;
  /** Assembled below with the stores it needs. */
  let kickSkippedKeySweep: (() => void) | null = null;
  /** A barrier fact finished at `atIso` (when it BEGAN): evaluate again. */
  const noteRetryFact = async (subject: string, fact: BarrierFact, atIso: string) => {
    await retryBarrierRepo.note(subject, fact, atIso);
    retryEvaluator.kick();
    // A pass that read every topic, or the mailbox to its end, is the moment a
    // retired signed prekey's purge may become provable. Assembled
    // later in this function; no fact can be noted before then.
    if (subject === SELF && (fact === "synced" || fact === "mailbox-drained")) {
      signedPrekeyKeeper?.kickPurge();
      // The same two facts are what a retired peer sender-key epoch's deletion
      // waits for: a pass that began after its window ended.
      kickPeerEpochPrune?.();
      // And the moment the skipped message keys past their age are swept: the
      // same two passes, the same place.
      kickSkippedKeySweep?.();
    }
  };
  // A handshake this device answered owes its initiator a confirmation, queued with the session it made.
  const queueSessionConfirm = (
    tx: Tx,
    session: { peerUserId: string; peerDeviceId: string; sessionId: string },
  ) => {
    const selfUserId = opts.currentUserId;
    if (!selfUserId) throw new Error("[CompositionRoot] a session confirm needs an account");
    return enqueueSessionConfirm(tx, outboxRepo, session, selfUserId, relationOf);
  };
  // A retired signed prekey opens bootstraps for the GRACE after its successor
  // was accepted, on the SERVER's clock.
  const devicePrekeySecretRepo = new DevicePrekeySecretRepository(dbHandle, {
    serverNowMs: () => serverClock.nowMs(),
    graceMs: SPK_POLICY.graceMs,
  });
  const signedPrekeyMarkRepo = new SignedPrekeyMarkRepository(dbHandle);
  const requestsSeenRepo = new RequestsSeenRepository(dbHandle);
  const noticesSeenRepo = new NoticesSeenRepository(dbHandle);
  const accountSuspensionRepo = new AccountSuspensionRepository(dbHandle);
  // Every method takes its `tx`: no DbHandle method is asked of it.
  const walletKnownRecipientRepo = new WalletKnownRecipientRepository();
  const ratchetSessionRepo = new RatchetSessionRepository(dbHandle);
  // The pairs' session-suite floors and the marks that outlive a session (migration 0291): read by every send and open through the session store, raised in the
  // transaction that commits a confirmation.
  const suiteFloorRepo = new SuiteFloorRepository(dbHandle);
  const senderKeyRepo = new SenderKeyRepository(dbHandle);
  const archiveKeyRepo = new ArchiveKeyRepository(dbHandle);
  const peerTrustRepo = new PeerTrustRepository(dbHandle);
  const rosterRevokedIdRepo = new RosterRevokedIdRepository(dbHandle);
  const ownDeviceAdmissionRepo = new OwnDeviceAdmissionRepository(dbHandle);
  // Reads and writes only through a transaction's `tx`, so it holds no handle.
  const ownDeviceListedRepo = new OwnDeviceListedRepository();
  const ownHandoverRepo = new OwnHandoverRepository(dbHandle);
  const groupCardRepo = new GroupCardRepository(dbHandle);
  /**
   * The account's hand-over takes an own device's ask for the root, when this device is the one
   * that hands it over (`GroupLogDuties.onSiblingAsked`); set while the group log runs.
   */
  let siblingAskedByHandover: ((deviceId: string) => Promise<boolean>) | null = null;
  /** Whether this device pays an own device's hand-over now (`GroupLogDuties.paysNow`), once built. */
  let ownSiblingPaidHere: ((deviceId: string) => Promise<boolean>) | null = null;
  /**
   * This account's profile key or a block moved: the private groups whose slot no longer
   * carries what it would carry now have it written again (`GroupLogRuntime.rewriteStaleSlots`).
   * Set while the group log runs; a change that comes while it does not is found by the daily
   * pass at its start, which asks the same question of the device's own rows.
   */
  let rewriteStaleGroupSlots: ((reason: string) => void) | null = null;
  /**
   * The card key a GROUP message carried, stored as its proved sender's in the message's own
   * transaction, and that sender's profile asked for once the transaction has committed. One
   * port for every path that stores a group message: the private groups' applier, the sync's
   * open (live, history, backfill) and both reopens. Bound once the after-commit port exists;
   * no message is applied before then.
   */
  let storeMessageCardKey: (
    senderUserId: string,
    key: { epoch: number; key: Uint8Array },
    tx: Tx,
  ) => Promise<void> = async () => undefined;
  const accountJoinRequestRepo = new AccountJoinRequestRepository(dbHandle);
  const accountRecoveryStateRepo = new AccountRecoveryStateRepository(dbHandle);
  const groupStateRepo = new GroupStateRepository(dbHandle);
  const ownRosterRepo = new OwnRosterRepository(dbHandle);
  const ownDeviceCredentialRepo = new OwnDeviceCredentialRepository(dbHandle);
  const senderKeyRecipientRepo = new SenderKeyRecipientRepository(dbHandle);
  const messageOpenStateRepo = new MessageOpenStateRepository(dbHandle);
  // What this device remembers to answer a retry (migration 0117).
  const messageAddressedDeviceRepo = new MessageAddressedDeviceRepository(dbHandle);
  const groupMessageKeyRepo = new GroupMessageKeyRepository(dbHandle);
  const groupRekeyOwedRepo = new GroupRekeyOwedRepository(dbHandle);
  const groupDepartureOwedRepo = new GroupDepartureOwedRepository(dbHandle);
  const syncStateRepo = new SyncStateRepository(dbHandle);
  const messageRepo = new MessageRepository(dbHandle);
  // The chat window's plan reads AHEAD of the lane's queue: its
  // question is what has committed by now (a fill or a jump it awaited is), and behind the queue
  // it waited 0.5-1.1 s of the 0.7-1.2 s a room took to open, the rows themselves 50-110 ms.
  const chatWindowReads = db.freshReadsAhead("chat-window");
  const messageRangeRepo = new MessageRangeRepository({
    getAllFresh: (sql, args) => chatWindowReads.getAllFresh(sql, args as never),
    getFresh: (sql, args) => chatWindowReads.getFresh(sql, args as never),
  });
  const messageFetchesOwedRepo = new MessageFetchesOwedRepository(dbHandle);
  const receiptRepo = new MessageReceiptRepository(dbHandle);
  const reactionRepo = new MessageReactionRepository(dbHandle);
  const messagePinRepo = new MessagePinRepository(dbHandle);
  const conversationRepo = new ConversationRepository(dbHandle);
  const muteRepo = new ConversationMuteRepository(dbHandle);
  const pinRepo = new ConversationPinRepository(dbHandle);
  const backgroundRepo = new ConversationBackgroundRepository(dbHandle);
  const privacyExceptionRepo = new ConversationPrivacyExceptionRepository(dbHandle);
  const folderRepo = new ConversationFolderRepository();
  const blockRepo = new BlockRepository(dbHandle);
  const groupBanRepo = new GroupBanRepository(dbHandle);
  const participantRepo = new ConversationParticipantRepository(dbHandle);
  const roomRepo = new GroupRoomRepository(dbHandle);
  const userRepo = new UserRepository(dbHandle);
  const userSettingsRepo = new UserSettingsRepository(dbHandle);
  const accountRecordRepo = new AccountRecordRepository(dbHandle);
  // The profile keys sit sealed under the Keychain-held wrap key, like every other
  // key this device keeps. The key is read once and held: a transaction that
  // seals must not wait on the Keychain, and a failed read is not remembered.
  let profileWrapKey: Promise<Uint8Array> | null = null;
  const wrapKeyForProfiles = (): Promise<Uint8Array> => {
    profileWrapKey ??= (async () => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("[CompositionRoot] the profile keys need the signed-in seed");
      return getWrapKey(rootId);
    })().catch(err => {
      profileWrapKey = null;
      throw err;
    });
    return profileWrapKey;
  };
  const profileKeySealer: ProfileKeySealer = {
    seal: async key => sealProfileKeyBytes(key, await wrapKeyForProfiles()),
    open: async sealed => openProfileKeyBytes(sealed, await wrapKeyForProfiles()),
  };
  const profileKeyRepo = new ProfileKeyRepository(dbHandle, profileKeySealer);
  const callHistoryRepo = new CallHistoryRepository(dbHandle);
  const groupCallRepo = new GroupCallRepository(dbHandle);
  const spaceRepo = new SpaceRepository(dbHandle);
  const userDeviceRepo = new UserDeviceRepository(dbHandle);
  const attachmentRepo = new AttachmentRepository(dbHandle);

  // 4. Transport: the rpc-router persistent WebSocket.
  const getAuthToken: () => Promise<string | null> = opts.getAuthToken ?? (async () => null);

  // The namespace refused this build or this device,
  // said by the router on a call, or by the gateway's attestation policy
  // refusing the socket. An attestation owed is made; the rest is shown.
  const policyRefused = (code: GatewayPolicyRefusal): void => {
    // INVALID is of the attestation itself: another would be the same. An
    // update required is judged on the build the token's attestation names —
    // an updated app attests again, and only a refusal of that is final.
    if (code === "ATTESTATION_INVALID") {
      appRefusalStore.set(code);
      return;
    }
    const address = authStore.getState().walletAddress;
    if (!address) {
      logger.error(
        "attest.required_without_session",
        new Error("refused with no wallet in session"),
      );
      return;
    }
    void attestAfterRefusal(address, code);
  };
  const wsUrl = opts.ws?.url ?? "wss://gateway.example/v1/functions/rpc-router/ws";
  // Asked of the gateway after a refused upgrade: an answer that never comes
  // is a question unanswered, and the socket reconnects as usual.
  const probeFetch = fetchWithin(noStoreFetch, 10_000);

  let rpc: RpcClient = new WsRpcClient({
    url: wsUrl,
    onPolicyRefused: policyRefused,
    upgradeRefusal: token => upgradeRefusalOf(wsUrl, token, probeFetch),
    getAuthToken,
    // Stated on every frame, so the router refuses a device its account
    // removed on every call (`oh.ConnectionRefusal`) — not only where a
    // function asks. Null before this install has provisioned.
    deviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? null,
    ...opts.ws,
  });
  // Wrap the transport in the per-op circuit breaker so both the outbox and
  // interactive reads get backpressure against a degraded gateway (a cold-WASM
  // invoke can wedge the single-threaded rpc-router ~15s). The
  // wrapper is transparent: same RpcClient contract, only `invoke` is guarded.
  const resilientRpc = new ResilientRpcClient(rpc);
  rpc = resilientRpc;
  // Outermost, so a refusal of THIS DEVICE is heard from every call — the
  // circuit breaker's own fast-fails included, which never carry that code.
  rpc = new DeviceRevocationWatch(
    rpc,
    // Immediate: a refusal inside a fullSync's coalescing batch would reach
    // its listeners without its code otherwise (`ChangeEmitter.emit`).
    (op, code) => emitter.emitImmediate("server_refused_device", { op, code }),
    op => emitter.emit("server_refused_account", { op }),
    op => emitter.emit(ACCOUNT_UNFINISHED, { op }),
    (_op, code) => appRefusalStore.set(code),
    () => appRefusalStore.clear(),
    (op, code) => emitter.emitImmediate(DEVICE_SESSION_UNBOUND, { op, code }),
    // The gateway holds this session restricted (DEVICE_PENDING_APPROVAL). A device AnChat has admitted needs only a refresh to be
    // served: the session manager coalesces, so a burst of refused calls is one
    // refresh. A device AnChat has NOT admitted is refused first by the router
    // (DEVICE_PENDING) and never lands here.
    op => {
      void import("@/infrastructure/auth").then(({ getJwtSessionManager }) =>
        getJwtSessionManager()
          .requestRefresh()
          .catch(err => logStepFailure("session.restricted_refresh_failed", err, { op })),
      );
    },
  );
  // Outermost of all: once this account has ENDED on this device (its vanish
  // acked or verified), every request fails here as `AccountEndedError`, before anything is sent.
  rpc = new AccountEndedGate(rpc, () => opts.currentUserId ?? null);

  // 4c. The v2 direct-message machinery.
  //
  // Constructed with a LOADER, not a config: the wrap key is a Keychain read
  // and the device identity is a sealed row, neither of which is guaranteed to
  // exist while the app is still booting. It resolves on the first DM sent or
  // received — by which time the device has provisioned — and caches.
  // 4b'. Whose first message this is.
  //
  // A handshake from a device this device cannot place yet — a contact's new
  // phone, our own — is neither accepted nor refused: the row waits, the
  // sender's roster is refreshed here, and what waited on them is opened again.
  // Constructed before both crypto adapters because both judge senders.
  const refreshOwnRoster = async (): Promise<void> => {
    const userId = opts.currentUserId;
    const rootId = authStore.getState().rootId;
    if (!userId || !rootId)
      throw new Error("[CompositionRoot] own roster refresh needs an account");
    const { reviewOwnRosterAfterChange } = await import("@/data/crypto/v2/bootstrapDeviceIdentity");
    await reviewOwnRosterAfterChange(userId, rootId);
  };
  const senderTrust = new SenderTrustRefresher({
    refresh: async (userId): Promise<RosterRefreshResult> => {
      // Noted with the time it BEGAN: a version shut after that is not covered.
      const startedAtIso = new Date().toISOString();
      let read: RosterRefreshResult = { readRoster: true };
      if (userId === opts.currentUserId) {
        await refreshOwnRoster();
      } else {
        const { refreshPeerTrustCoalesced } =
          await import("@/presentation/hooks/peerTrustRefreshGate");
        const began = recentRosterReads.stamp();
        const result = await refreshPeerTrustCoalesced(userId);
        // A read the profile mail sealed in the next few seconds may lean on (a join
        // requester's roster read ahead of its card, and of the want this device sends it).
        recentRosterReads.noteRefresh(
          userId,
          result,
          await peerTrustRepo.findRoster(userId, "fresh"),
          began,
        );
        // Only these two read a roster this device can judge a device against: the chain
        // reached a head (accepted) or the head it holds (unchanged). Everything else —
        // absent, skipped, refused, rolled back, equivocation, not yet valid — read none.
        if (result.roster !== "accepted" && result.roster !== "unchanged") {
          read = {
            readRoster: false,
            why: `${result.roster}${result.detail ? `: ${result.detail}` : ""}`,
          };
        }
      }
      if (read.readRoster) await noteRetryFact(userId, "roster-checked", startedAtIso);
      return read;
    },
    reopen: async (userId, cause) => {
      const startedAtIso = new Date().toISOString();
      await reopenAfterSenderRefresh(
        userId,
        {
          // Device mail kept for this very roster (a profile want from a stranger
          // this device only looked up) is taken now, not at the next connect.
          // Only that sender's: the other waiting mail waits on other senders' facts.
          takeWaitingMail: sender =>
            drainDeviceMail(ownInfra(), () => membership.isMember(), { sender }),
          // The roster version this device now holds goes with a review: only the deposits judged
          // by an older one are asked again. Read fresh: the refresh just wrote it.
          wakeWaitingDeposits: async (reviewed, why) => {
            if (why === "woken") {
              emitter.emit(SENDER_TRUST_REVIEWED, { userId: reviewed, cause: "woken" });
              return;
            }
            const rosterVersion =
              reviewed === opts.currentUserId
                ? ((await ownRosterRepo.find(reviewed, "fresh"))?.roster_version ?? 0)
                : ((await peerTrustRepo.findRoster(reviewed, "fresh"))?.roster_version ?? 0);
            emitter.emit(SENDER_TRUST_REVIEWED, {
              userId: reviewed,
              cause: "refreshed",
              rosterVersion,
            });
          },
        },
        cause,
      );
      await noteRetryFact(userId, "reopened", startedAtIso);
    },
  });

  // A session with one of a sender's devices landed: what that device wrote
  // after its handshake, and this device could not place, can open now
  // (`no-session`). Announced after the commit by `RatchetSessionStore.sealInto`.
  const unwireSessionWake = emitter.on("ratchet_session_established", payload => {
    const userId = payload?.userId;
    if (typeof userId === "string") senderTrust.wake(userId);
  });

  // A contact ended (a DM deleted — the verification goes, the pin stays) or an
  // account was purged (everything goes): whatever the refresher concluded
  // about them goes too, or a contact re-added later is never refreshed
  // (`SenderTrustRefresher.forget`).
  const unwireTrustForgotten = emitter.on("peer_trust_forgotten", payload => {
    const userId = payload?.userId;
    if (typeof userId === "string") senderTrust.forget(userId);
  });
  // A refresh that found no door of a contact's to read through is asked again
  // when a door of theirs is merged and on every connect (`SenderTrustRefresher.doorArrived`).
  const unwireTrustDoors = emitter.on(DOORS_CHANGED, payload => {
    const userId = (payload as { userId?: unknown } | undefined)?.userId;
    if (typeof userId === "string") senderTrust.doorArrived(userId);
  });
  // A sender whose refresh found no relation (its mail arrived before the row that relates it, a
  // join request's) is asked again when who is in which conversation moves.
  const unwireTrustRelations = emitter.on(PARTICIPANTS_CHANGED, () =>
    senderTrust.relationsMayHaveChanged(),
  );
  const unwireTrustConnect = rpc.onStateChange((state: string) => {
    if (state === "connected") senderTrust.reconnected();
  });

  const loadDirectConfig = async (): Promise<DirectMessageCryptoConfig> => {
    const userId = opts.currentUserId;
    // NOT `currentUserId`. The two are different values and the difference is
    // invisible until something tries to open a sealed row: `getWrapKey` is
    // keyed on the SEED-scoped `rootId` that `bootstrapDeviceIdentityV2`
    // sealed the identity under (`useCryptoV2Bootstrap` reads it from
    // authStore), while `currentUserId` is the account's `users.user_id`.
    // Asking for the wrong one returns a perfectly valid wrap key that
    // decrypts nothing — "sealed secret failed to authenticate", which reads
    // like corruption rather than the wrong key.
    const rootId = authStore.getState().rootId;
    if (!userId || !rootId) {
      throw new Error("[CompositionRoot] direct crypto needs an authenticated account");
    }
    const identityRow = await devicePrekeySecretRepo.findIdentity();
    if (!identityRow) {
      // Not an error state to paper over: until `bootstrapDeviceIdentity` has
      // run there is no device identity to encrypt with, and a message sent
      // "anyway" would be one nobody can read.
      throw new Error("[CompositionRoot] this device has not provisioned its v2 identity yet");
    }
    const wrapKey = await getWrapKey(rootId);
    const identity = openDeviceIdentitySecret(identityRow.sealed_secret, wrapKey);
    const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
    if (!selfAccountPublicKey) {
      // Without it this device can verify neither its own roster nor a first
      // message from its own other devices.
      throw new Error("[CompositionRoot] this account has no published account key");
    }
    const trustDeps = {
      selfUserId: userId,
      selfAccountPublicKey,
      peerTrust: peerTrustRepo,
      ownRoster: ownRosterRepo,
    };
    return {
      // The account id rosters are keyed on — not the wrap key's rootId.
      selfUserId: userId,
      serverTime: serverClock,
      lapsedRechecks,
      recentRosterReads,
      selfDeviceId: identityRow.device_id,
      selfIdentity: {
        secret: identity.x25519Priv,
        public: x25519PublicKey(identity.x25519Priv),
      },
      wrapKey,
      installSalt: deriveInstallSalt(wrapKey),
      // Every own copy is sealed under the account's history key:
      // the vault the at-rest layout registered when the database was opened.
      history: historyVaultOf(rootId),
      // A device's keys for a seal that is not a deposit, on the road its
      // account's relation names (`keysByRelation.ts`): `prekeys.fetch` for a
      // group co-member, the door for a contact, nothing for anyone else.
      prekeyBundle: prekeyBundleByRelation({
        selfUserId: userId,
        readRelationOf: committedReadRelationOf,
        account: rpcPrekeyBundle(rpc),
        door: (peerUserId, peerDeviceId, domain) => {
          if (!accountRelations) throw new RelationsNotWiredError();
          return accountRelations.sealPrekeyBundle(peerUserId, peerDeviceId, domain);
        },
      }),
      servedSignedPrekey: servedSignedPrekeyByRelation({
        selfUserId: userId,
        readRelationOf: committedReadRelationOf,
        account: (peerUserId, peerDeviceId) => servedSignedPrekeyId(rpc, peerUserId, peerDeviceId),
        door: (peerUserId, peerDeviceId) => {
          if (!accountRelations) throw new RelationsNotWiredError();
          return accountRelations.servedSignedPrekey(peerUserId, peerDeviceId);
        },
      }),
      sessions: new RatchetSessionStore(
        ratchetSessionRepo,
        rootId,
        suiteFloorRepo,
        queueSessionConfirm,
      ),
      peerTrust: peerTrustRepo,
      refreshPeerTrust: async peerUserId => {
        const { refreshPeerTrustCoalesced } =
          await import("@/presentation/hooks/peerTrustRefreshGate");
        // The verdict is returned: a send tells a roster not published yet from
        // one that was refused.
        return refreshPeerTrustCoalesced(peerUserId);
      },
      ownRoster: ownRosterRepo,
      selfAccountPublicKey,
      refreshOwnRoster,
      authenticateInitiator: makeInitiatorAuthenticator({
        ...trustDeps,
        senderTrust,
        serverTime: serverClock,
        revokedIds: rosterRevokedIdRepo,
      }),
      judgeSendingDevice: makeSendingDeviceJudge({
        ...trustDeps,
        senderTrust,
        serverTime: serverClock,
        revokedIds: rosterRevokedIdRepo,
      }),
      selfCredential: async via => {
        const row = await ownDeviceCredentialRepo.find(identityRow.device_id, via);
        if (!row) {
          // Every new session this device starts would be refused by its
          // responder. The boot log's `ownCredential` says why.
          throw new Error("[CompositionRoot] this device holds no credential of its own");
        }
        return fromBase64(row.credential);
      },
      // The signing key, re-opened from the sealed identity row for
      // each deposit seal and held no longer than it (never kept in this config).
      loadDeviceSigningKey: async () =>
        ed25519FromSeed(openDeviceIdentitySecret(identityRow.sealed_secret, wrapKey).ed25519Seed)
          .secretKey,
      prekeySecrets: devicePrekeySecretRepo,
    };
  };
  // ONE resolution for both the message and the call adapters: the config holds
  // the wrap key and the identity secret, and a second load would keep a
  // second copy of each for the life of the app. Dropped on failure, so a
  // device not provisioned yet can succeed later.
  let directConfig: Promise<DirectMessageCryptoConfig> | null = null;
  const sharedDirectConfig = (): Promise<DirectMessageCryptoConfig> => {
    if (!directConfig) {
      directConfig = loadDirectConfig().catch(err => {
        directConfig = null;
        throw err;
      });
    }
    return directConfig;
  };
  const directCrypto: DirectMessageCryptoAdapter = new DirectMessageCryptoAdapter(
    sharedDirectConfig,
  );

  // Call signaling on v2: the same identity, credential and
  // verified rosters as a message, over sessions that live only as long as the
  // call. Its one durable write is the consumed one-time prekey.
  const callCrypto = new CallCryptoAdapter(async () => {
    const config = await sharedDirectConfig();
    return {
      ...config,
      consumeOneTimePrekey: async keyId => {
        const deleted = await db.runInTransaction(tx =>
          devicePrekeySecretRepo.deleteOneTimePrekey(config.selfDeviceId, keyId, tx),
        );
        if (deleted !== 1) {
          // Spent by another open of the same handshake, already: a second
          // session from one one-time prekey is a replay, and refused.
          throw new Error(`one-time prekey ${keyId} was already consumed`);
        }
      },
      // A call's handshake reads the peer's call-pool bundle through its door,
      // which the relations hold (built with this device's identity).
      callPrekeyBundle: (peerUserId, peerDeviceId, domain) => {
        if (!accountRelations) throw new RelationsNotWiredError();
        return accountRelations.callPrekeyBundle(peerUserId, peerDeviceId, domain);
      },
      // A group call's control frames ride the message sessions (3A.4).
      direct: directCrypto,
      runInTransaction: work => db.runInTransaction(work),
    };
  });

  // Built here rather than earlier: the facade needs the v2 reader, and the
  // reader needs the rpc client that was just constructed.
  const encryption: IEncryptionService = opts.encryption ?? new EncryptionService(directCrypto);

  // 4d. The v2 group machinery. Same lazy-loader shape as the
  // direct one, and for the same reason: it needs the Keychain and the sealed
  // identity row, neither of which is guaranteed while the app is booting.
  const groupCrypto: GroupMessageCryptoAdapter = new GroupMessageCryptoAdapter(async () => {
    const userId = opts.currentUserId;
    const rootId = authStore.getState().rootId;
    if (!userId || !rootId) {
      throw new Error("[CompositionRoot] group crypto needs an authenticated account");
    }
    const identityRow = await devicePrekeySecretRepo.findIdentity();
    if (!identityRow) {
      throw new Error("[CompositionRoot] this device has not provisioned its v2 identity yet");
    }
    const wrapKey = await getWrapKey(rootId);
    const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
    if (!selfAccountPublicKey) {
      // Without it the group state chain cannot be verified, and every send
      // would be refused for a reason that reads as a group problem rather
      // than a device one.
      throw new Error("[CompositionRoot] this account has no published account key");
    }
    const sessions = new RatchetSessionStore(
      ratchetSessionRepo,
      rootId,
      suiteFloorRepo,
      queueSessionConfirm,
    );
    // Needed only by the archive path, which signs with the ACCOUNT identity
    // (see archiveKey.ts). The config lives as long as the adapter, so it holds the
    // identity's SIGNER, never its secret (`accountIdentityStore.ts`):
    // the secret is unsealed under the history key at each archive send and zeroed
    // after it; while the device is locked the send waits (`HISTORY_LOCKED`). The
    // config itself loads locked: opening a group message signs nothing.
    const accountIdentity = await accountSignerOf(rootId);
    if (!accountIdentity) {
      // The same class of refusal as the missing identity row above: without it
      // this device cannot sign anything, and a message sent unsigned is one
      // every recipient refuses — for a reason that would read as a group
      // problem rather than a device one.
      throw new Error("[CompositionRoot] group crypto needs this account's identity to sign");
    }
    const groupTrustDeps = {
      selfUserId: userId,
      selfAccountPublicKey,
      peerTrust: peerTrustRepo,
      ownRoster: ownRosterRepo,
      senderTrust,
    };
    return {
      selfUserId: userId,
      serverTime: serverClock,
      lapsedRechecks,
      selfDeviceId: identityRow.device_id,
      ownDeviceRegistration: async () => {
        // The server keys every device-scoped request on the registration an
        // admission brings (genesis, approval, recovery). Listed is registered.
        const standing = await thisDeviceStanding(
          {
            ownRoster: ownRosterRepo,
            admission: ownDeviceAdmissionRepo,
            openRestorePath: id => openRestorePath(db, id),
          },
          userId,
          identityRow.device_id,
          serverClock.nowMs(),
        );
        // Inactive is still registered: its writes wait for a revive.
        if (standing.kind === "member" || standing.kind === "inactive") return "registered";
        if (standing.kind === "vanished") return "vanished";
        if (standing.kind === "removed") return "removed";
        if (standing.kind === "displaced") return "displaced";
        if (standing.kind === "lapsed") return "lapsed";
        if (
          standing.kind === "admission" &&
          standing.admission.path === "join" &&
          standing.admission.status === "denied"
        ) {
          return "refused";
        }
        return "pending";
      },
      selfAccountPublicKey,
      wrapKey,
      installSalt: deriveInstallSalt(wrapKey),
      rpc,
      db,
      groupState: groupStateRepo,
      vanishProofHolds: chainVanishProofHolds,
      attachments: attachmentRepo,
      openState: messageOpenStateRepo,
      senderKeyRecipients: senderKeyRecipientRepo,
      peerTrust: peerTrustRepo,
      rosterRevokedIds: rosterRevokedIdRepo,
      ownRoster: ownRosterRepo,
      refreshOwnRoster,
      authenticateInitiator: makeInitiatorAuthenticator({
        ...groupTrustDeps,
        serverTime: serverClock,
        revokedIds: rosterRevokedIdRepo,
      }),
      judgeSendingDevice: makeSendingDeviceJudge({
        ...groupTrustDeps,
        serverTime: serverClock,
        revokedIds: rosterRevokedIdRepo,
      }),
      senderTrust,
      messages: messageRepo,
      groupMessageKeys: groupMessageKeyRepo,
      addressedDevices: messageAddressedDeviceRepo,
      noteKeysPulled: (conversationId, startedAtIso) =>
        noteRetryFact(conversationId, "keys-pulled", startedAtIso),
      // In the settling transaction, so nothing is kicked from here: no retry
      // is ever asked in an archive group, and the purge reads the fact after
      // its own pull returns.
      noteKeysPulledIn: (conversationId, startedAtIso, tx) =>
        retryBarrierRepo.note(conversationId, "keys-pulled", startedAtIso, tx),
      rooms: roomRepo,
      prekeySecrets: devicePrekeySecretRepo,
      sessions,
      senderKeys: new SenderKeyStore(senderKeyRepo, rootId),
      direct: directCrypto,
      freshChainMaterial: () => {
        requireHealthyRng();
        return { chainKey: randomBytes(32), signingSeed: randomBytes(32) };
      },
      sealTo: (targets, plaintext, nowIso, nowMs) =>
        directCrypto.sealToDevices({ targets, plaintext, nowIso, nowMs }),
      relationOf: userId => relationOf(userId),
      // The profile key rides the sender-key distribution.
      profileGrantFor: target => profileDistribution.grantForTarget(target),
      recordProfileGrants: (grants, tx) => profileDistribution.recordDistributedGrants(grants, tx),
      onProfileGrant: (bytes, session, tx, selfDeviceId) =>
        profileDistribution.receiveDistributedGrant(bytes, session, tx, selfDeviceId),
      // The admitting member's own card rides the archive key it hands a newcomer.
      cardForAdmission: () => profileDistribution.cardForAdmission(),
      onCardHandover: (bytes, session, tx) =>
        profileDistribution.receiveCardHandover(bytes, session, tx),
      // Every message and edit sealed into a public group carries its author's card key,
      // and a reopened row hands over the one it carried.
      ownCardKey: () => profileDistribution.ownCardKey(),
      onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),

      // --- The archive path (public groups). --------------------------------
      archiveKeys: archiveKeyRepo,
      // Read per call, from the local row. Not cached: a creator's optimistic
      // row carries a guess until the server's create lands, and a value
      // captured before that would outlive the correction.
      // No row is deliberately not 'sender-keys': a conversation this device has
      // not stored is one nothing has told us about. Both refuse; neither guesses.
      // A ROOM THAT DOES NOT KNOW ITS MODEL CAN STILL BE TOLD, BY ITS PARENT, and
      // "unknown" (a row that does not say) is kept apart from "not stored" (no
      // row at all): see cryptoModelOf.
      cryptoModelFor: (conversationId: string) =>
        cryptoModelOf(
          {
            findConversation: id => conversationRepo.findById(id),
            parentGroupOf: id => roomRepo.getParentGroupId(id),
          },
          conversationId,
        ),
      // Ed25519 secret of THIS device. A shared key authenticates nobody, so an
      // archive message carries the signature of the device that wrote it —
      // without which any member could write as any other.
      // The ACCOUNT identity, not the device's: an archive message claims
      // "Alice wrote this", which is the claim a safety number verifies.
      accountSigningSecretKey: async () => {
        const opened = await accountIdentity.unseal();
        return opened.secretKey;
      },
      freshBytes: (length: number) => {
        requireHealthyRng();
        return randomBytes(length);
      },
      sealKeyBytes: (key: Uint8Array) => sealArchiveKeyBytes(key, wrapKey),
      openKeyBytes: (sealed: string) => openArchiveKeyBytes(sealed, wrapKey),
      emitter,
      archiveMessagesExist: conversationId =>
        messageRepo.hasMessageOfVersion(conversationId, ARCHIVE_ENCRYPTION_VERSION),
      queuedHandOvers: async conversationId =>
        readQueuedHandOvers(await outboxRepo.queuedHandOvers(conversationId), async (id, why) => {
          await outboxRepo.markFailed(id, why);
        }),
      wakeHandOvers: async outboxIds => {
        const { updated } = await outboxRepo.makeHandOversDue(outboxIds);
        if (updated > 0) outboxFlusher.kick();
        return updated;
      },
      // An own device still owed its hand-over, or with a key package row still to go: its
      // wants are the package's to answer.
      ownHandOverPending: deviceId =>
        ownHandOverPendingOf({
          paysNow: ownSiblingPaidHere,
          hasUnsentPackageTo: id => outboxRepo.hasUnsentDmControlTo(ARCHIVE_KEYS_EVENT, id),
        })(deviceId),
      // Our own key for our own messages; the PINNED anchor for everyone
      // else's. Never the server's copy: an account key taken from the wire at
      // read time is an account key the server chose, which is the whole
      // substitution the pinning exists to refuse.
      signerPublicKey: async (peerUserId: string) => {
        if (peerUserId === userId) return selfAccountPublicKey;
        const anchor = await peerTrustRepo.findAccountIdentity(peerUserId);
        return anchor ? fromBase64(anchor.account_public_key) : null;
      },
    };
  });

  const tRpc = Date.now();
  await rpc.start();
  console.log(`[bootstrap] rpc.start done in ${Date.now() - tRpc}ms`);

  // 5. Signaling channel — ephemeral pub/sub for live call/space messages.
  const signaling = new Signaling(rpc);

  // 6. SyncEngine — construct now, start later in parallel with the
  // outbox flusher to shave 100-300ms off boot.
  //
  // Apply handlers record group-key reconcile INTENT into this queue
  // (a pure fold, no network). The SyncEngine drains it via `onSettled` AFTER a
  // sync batch settles — the whole fullSync loop done, or a live wake committed —
  // so the grant reconcile reads FINAL membership (every cross-topic
  // `participant.removed-self` has landed) and the self-participant guard is
  // authoritative. Kills the AUTH_FORBIDDEN storm at the root instead of firing
  // grants mid-replay on point-in-time state.
  // The sender-key return path, drained from SETTLED state for the same
  // reason the group-key reconcile is: an apply handler runs INSIDE the
  // transaction that advances the topic cursor, so a pull from there holds the
  // write lock across a round trip — and the pull needs a transaction of its
  // own, which deadlocks outright. It did: the receiving device wedged its
  // write connection, and every later send sat at "encrypting…" while the chat
  // never finished loading. The handler records intent; the network happens
  // here, where nothing is held.
  // A group the server says this account is not in, which this device still
  // holds as its own: the departure never reached it. The
  // conversation's own reconcile asks the server and converges the row
  // (`reconcileConversationParticipants`). One per group at a time: the share
  // pulls of a purge and the sender-key drain can both meet the same refusal.
  const refusedMembershipsInFlight = new Set<string>();
  const convergeRefusedMembership = (conversationId: string): void => {
    if (refusedMembershipsInFlight.has(conversationId)) return;
    refusedMembershipsInFlight.add(conversationId);
    lifetime.run(
      "conversation.refused_membership_reconcile",
      async () => {
        try {
          const m = await import("@/infrastructure/sync/reconcileConversations");
          await m.reconcileConversationParticipants(ownInfra(), conversationId);
        } finally {
          refusedMembershipsInFlight.delete(conversationId);
        }
      },
      err =>
        logStepFailure("conversation.refused_membership_reconcile_failed", err, { conversationId }),
    );
  };
  const senderKeyPullQueue = new KeyReconcileQueue();
  const reconcileSenderKeysOnSettle = async (): Promise<void> => {
    if (senderKeyPullQueue.size === 0) return;
    // This device's standing, asked once for the loop (and only once a group reaches its
    // reconcile), handed to each group's: three fresh reads instead of three a group. Asked
    // again by the next loop; the standing's own listeners keep their fresh reads.
    let reconciled = 0;
    const { standingReads } = await reconcileQueuedGroups(
      senderKeyPullQueue.drain(),
      () => groupCrypto.ownDeviceRegistration(),
      async (conversationId, standing) => {
        try {
          // Erased (or being erased) from this device: no key is fetched and no
          // message opened for it. Read on the write connection — the
          // arming commit may be the one just made.
          if (
            await isConversationClosed(
              { get: (sql, args) => db.getFresh(sql, args) },
              conversationId,
            )
          ) {
            return;
          }
          // A conversation that exists on devices only (a DM, a private group, a room
          // of one) has no server membership to wait for and no server keys: its keys
          // travel in the delivery plane, never through this reconcile.
          if (
            await isDeviceOnlyConversation(
              { get: (sql, args) => db.getFresh(sql, args) },
              conversationId,
            )
          ) {
            return;
          }
          // Not a member the SERVER has confirmed (a request not yet accepted, a
          // tap whose op is still in the outbox, a join request awaiting its
          // approval) is no participant, and the server would refuse the keys: the
          // event that confirms the row records this reconcile again.
          const selfUserId = opts.currentUserId;
          if (!selfUserId)
            throw new Error("[CompositionRoot] sender-key reconcile needs an account");
          const gate = await senderKeyReconcileGate(
            { get: (sql, args) => db.getFresh(sql, args) },
            conversationId,
            selfUserId,
          );
          if (!gate.start) {
            logger.info(
              "senderKeyReconcile.waits_for_server_acceptance",
              senderKeyReconcileWaitFields(conversationId, gate),
            );
            return;
          }
          const registration = await standing();
          reconciled++;
          await groupCrypto.reconcile(conversationId, { registration });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          const outcome = await senderKeyReconcileFailure(
            { get: (sql, args) => db.getFresh(sql, args) },
            conversationId,
            err,
          );
          // A failure of any kind but a close releases the read path's asks onto the floored door
          // (`keyAsker`): its rows ask again, at most once a floor. A closed conversation asks
          // nothing more.
          // MUTATION: not released — one failed reconcile leaves its rows shut until a reopen.
          if (outcome !== "closed_meanwhile") keyAsker.failed(conversationId);
          // Refused for good: what a key package left owed here is settled, not asked at every start.
          await settleOwedOpenRefused(conversationId, outcome, id =>
            db.runInTransaction(tx => archiveKeyRepo.openSettled(id, tx)),
          );
          if (outcome === "closed_meanwhile") {
            logger.info("senderKeyReconcile.closed_meanwhile", { conversationId, error });
          } else if (outcome === "not_a_participant") {
            // The device holds a server-confirmed membership the server denies:
            // converged by the conversation's own reconcile.
            logger.warn("senderKeyReconcile.not_a_participant", { conversationId, error });
            convergeRefusedMembership(conversationId);
          } else {
            logStepFailure("senderKeyReconcile.failed", err, { conversationId });
          }
        }
      },
    );
    // Development builds only: the standing's reads against the groups it served.
    if (__DEV__ && reconciled > 0) {
      logger.debug("senderKeyReconcile.loop_counts", {
        groups: reconciled,
        standing_reads: standingReads,
      });
    }
  };

  // THE READ PATH NEEDS A WAY TO ASK, AND UNTIL NOW IT HAD NONE.
  //
  // `reconcileSenderKeysOnSettle` runs after a sync batch. That covers a key
  // that goes missing while messages are ARRIVING — which is every case the
  // sender-key path has, because a row that cannot be opened was just applied.
  //
  // It does not cover a device that opens a conversation whose rows are already
  // stored and waiting, with nothing new to sync. No batch, no settle, no
  // reconcile — and for a public group's archive that is not an edge case, it
  // is the main one: a member who joins reads history that landed before they
  // arrived, so the rows are already there and no event is coming.
  //
  // Bounded on two axes: one drain at a time, and a floor between requests per
  // conversation for the callers that hear a SIGNAL (a want heard can be this device's
  // own echo, `applyArchiveKeySignal`) or open a chat. The read path does not come
  // through the floor: it asks once per key and again after a fact (`keyAsker`, below).
  const RECONCILE_COOLDOWN_MS = 5000;
  const lastReconcileAt = new Map<string, number>();

  /**
   * DRAINS UNTIL THE QUEUE IS EMPTY, and the first version did not.
   *
   * `reconcileSenderKeysOnSettle` takes a SNAPSHOT of the queue and works
   * through it. A request that arrives while that is in flight is enqueued
   * after the snapshot was taken — so with a single pass it was accepted,
   * recorded as "asked", and then never acted on. The conversation sat in the
   * queue with its cooldown ticking, and the next request inside five seconds
   * was refused as a duplicate of a drain that had already ignored it.
   *
   * That is how a holder hears a want and does nothing at all, which is what a
   * device showed: the asker asked, the ephemeral signal arrived, and no
   * reconcile ever ran on the other side.
   */
  // One drain at a time, every caller waiting for it (`singleDrain`).
  const drainKeyReconciles = singleDrain(
    () => senderKeyPullQueue.size > 0,
    reconcileSenderKeysOnSettle,
    err => logStepFailure("senderKeyReconcile.drain_failed", err),
  );

  /**
   * ASKING is rate-limited. BEING ANSWERED is not — and conflating them cost a
   * round on a device.
   *
   * The floor exists because asking can loop: the signal that carries a want is
   * broadcast to the conversation, so the device that asked hears itself, and
   * answering that by asking again spins. A DELIVERY cannot loop — it happens
   * only because some other device actually uploaded a share for us — and it is
   * the one event that must never be dropped, because it is the thing the asker
   * has been waiting for.
   *
   * With one floor over both, the sequence that fails is the ordinary one: ask,
   * be answered two seconds later, and refuse to look because we asked
   * recently. The key sat on the server and the messages stayed shut.
   */
  const requestKeyReconcile = (
    conversationId: string,
    opts: { immediate?: boolean } = {},
  ): boolean => {
    if (!opts.immediate) {
      const last = lastReconcileAt.get(conversationId) ?? 0;
      if (Date.now() - last < RECONCILE_COOLDOWN_MS) return false;
      lastReconcileAt.set(conversationId, Date.now());
    }
    senderKeyPullQueue.enqueue(conversationId);
    // Off the render tick: this goes to the network, and one caller is a decode
    // inside a list render. Always scheduled — the drain itself is what decides
    // whether there is already one running, and it now re-checks the queue
    // before finishing, so a request that lands mid-drain is still served.
    lifetime.after(0, () =>
      lifetime.run(
        "senderKeyReconcile.drain",
        () => drainKeyReconciles(),
        err => logStepFailure("senderKeyReconcile.drain_failed", err),
      ),
    );
    return true;
  };

  // THE READ PATH ASKS ONCE PER KEY, and asks again after a fact. It used to
  // ask on every render of an awaiting row behind the 5 s floor above: a key nobody could hand
  // over ran the reconcile, and published a want, every 5 s for as long as the chat was open.
  // Released by a key of the conversation arriving (`ARCHIVE_KEYS_COLLECTED`, a sender key
  // landed), the socket connecting again, and a wants wake (below, where each is heard).
  // A failed reconcile releases its asks onto the floored door (`keyAsker.failed`, from the
  // drain's catch), and the app coming back to the front releases them all: the server wakes a
  // holder again only on a new ask of a standing want.
  const keyAsker = keyReconcileAsker(
    conversationId => void requestKeyReconcile(conversationId, { immediate: true }),
    conversationId => requestKeyReconcile(conversationId),
  );
  const unwireKeyAsksConnect = rpc.onStateChange((state: string) => {
    if (state === "connected") keyAsker.releaseAll();
  });
  // The user's return (`onAppStanding`): a held excursion (a photo picker) is none.
  const unwireKeyAsksForeground = onAppStanding(edge => {
    if (edge === "return") keyAsker.releaseAll();
  });

  // A refusal signal names its code. One that does not is a bug in its emitter,
  // said by name — and the standing is still read, or the device would stay
  // stopped until relaunch.
  const refusalCode = (payload: unknown, topic: string): string => {
    const code = (payload as { code?: unknown } | undefined)?.code;
    if (typeof code === "string") return code;
    logger.error("device.refusal_without_code", undefined, { topic });
    return "unreported";
  };

  // THE SERVER SAYS THIS DEVICE WAS REMOVED — from any call, since the router
  // refuses them all (`DeviceRevocationWatch`). Review our own roster NOW
  // rather than wait for the announcement: the review is what RECORDS the
  // removal (`self_revoked_at`, signed by the account — the server's word
  // alone does not lock a screen), and from then on this device seals,
  // syncs, sends and registers nothing (`quiesceIfRemoved`).
  //
  // A DEVICE_REVOKED refusal is a race the gateway is already running: it cuts
  // the socket seconds later, and a cut device cannot fetch the roster. So it
  // reviews directly, once per burst, and never behind the sender-trust
  // cooldown that held it back past the cut. A lapsed device
  // (DEVICE_EXPIRED) is a different question — its standing is read from the
  // roster it holds — and keeps asking the sender-trust refresher.
  const revokedRosterReview = makeRevokedRosterReview({
    review: async () => {
      // The review reads the process's one infra and the signed-in account's
      // key: for another account's stack it would verify the wrong roster.
      if (authStore.getState().userId !== opts.currentUserId) {
        throw new Error("the signed-in account changed under the revoked-device review");
      }
      await refreshOwnRoster();
    },
    stopOf: async () => {
      const userId = opts.currentUserId;
      return userId ? thisDeviceStop(ownRosterRepo, userId, "fresh") : null;
    },
    now: () => Date.now(),
  });
  const unwireDeviceRevoked = emitter.on("server_refused_device", payload => {
    const userId = opts.currentUserId;
    if (!userId) return;
    if (refusalCode(payload, "server_refused_device") !== "DEVICE_REVOKED") {
      senderTrust.request(userId);
      return;
    }
    lifetime.run(
      "device.revoked_review",
      () => revokedRosterReview.onRefusal(),
      err => logStepFailure("device.revoked_review_failed", err),
    );
  });

  // WAS THIS ACCOUNT VANISHED FROM ANOTHER DEVICE?. Asked when
  // the router says our wallet maps to no account, and when the account topic
  // announces a vanish — both only suspicions. The answer is the vanish
  // statement a device of the account signed, verified against the roster this
  // device verified (`confirmAccountVanished`). Only a verified one is
  // recorded; from then on this device stops (`thisDeviceStop`) and offers
  // only to erase itself. Single-flight, and at most once a minute: every call
  // a vanished account makes is refused, and each refusal asks again.
  const { check: checkAccountVanished } = makeAccountVanishCheck({
    userId: () => opts.currentUserId ?? null,
    selfVanishing: isVanishInProgress,
    alreadyVanished: async userId =>
      !!(await ownRosterRepo.find(userId, "fresh"))?.account_vanished_at,
    accountPublicKey: async () => {
      // The key must be THIS infra's account's. The rootId comes from the
      // auth store, as everywhere here; an account switched underneath this
      // (not yet torn down) infra is said for what it is, not reported later
      // as a vanish that did not verify.
      const { rootId, userId: signedIn } = authStore.getState();
      if (signedIn !== opts.currentUserId) {
        throw new Error("the signed-in account changed under this check");
      }
      const key = rootId ? await getSelfAccountPublicKey(rootId) : null;
      if (!key) throw new Error("this account has no account key on this device");
      return key;
    },
    confirm: async input => {
      const { confirmAccountVanished } =
        await import("@/core/use-cases/deviceIdentity/confirmAccountVanished");
      return confirmAccountVanished(input, {
        rpc,
        ownRoster: ownRosterRepo,
        revokedIds: rosterRevokedIdRepo,
        clock: serverClock,
      });
    },
    record: (userId, vanishedAt) =>
      db.runInTransaction(async tx => {
        await ownRosterRepo.markAccountVanished(userId, vanishedAt, tx);
        tx.emit(ownRosterTopic(userId));
      }),
    logger,
    closing: () => lifetime.closing,
  });
  // The check reports its own failures (it never rejects), so the handler here
  // has nothing to add; the job is for shutdown to wait on it.
  const unwireAccountMissing = emitter.on("server_refused_account", () => {
    lifetime.run(
      "account.vanish_check",
      async () => void (await checkAccountVanished("account_not_found")),
      err => logStepFailure("account.vanish_check_unreported", err),
    );
  });
  // THIS ACCOUNT HAS ENDED: the moment its vanish is known (the ack's commit
  // here, or a sibling's verified statement), its requests are refused at the RPC client
  // (`AccountEndedGate`) and its WRITERS stop — the outbox flusher, the sync engine, the
  // delivery plane's sockets and pull. The lifetime is NOT closed here: the
  // standing's publication and the erase that follows (`installAccountEndedErase`, outside this
  // stack) run as its jobs and close it themselves through the teardown's `quiesce`.
  // MUTATION: `quiesce()` here — the standing never publishes "vanished" and nothing erases.
  const unwireAccountEnded = onAccountEnded(endedUserId => {
    if (endedUserId !== opts.currentUserId) return;
    logger.info("account.ended_writers_stopping", {});
    const stopFailed = (what: string) => (err: unknown) =>
      logStepFailure("account.ended_stop_failed", err, { what });
    outboxFlusher.stop().catch(stopFailed("outbox"));
    syncEngine.stop().catch(stopFailed("sync"));
    stopDelivery().catch(stopFailed("delivery"));
  });
  const unwireVanishAnnounced = emitter.on("account_vanish_announced", () => {
    lifetime.run(
      "account.vanish_check",
      async () => void (await checkAccountVanished("announced")),
      err => logStepFailure("account.vanish_check_unreported", err),
    );
  });

  // A ROSTER LINK OF OURS LANDED: re-read our own chain, so the head this
  // device builds its next change on is the one it just wrote (and a genesis
  // makes this device a member of its own account).
  const unwireRosterWritten = emitter.on("own_roster_written", () => {
    const userId = opts.currentUserId;
    if (userId) senderTrust.request(userId);
  });

  // A ROSTER LINK OF OURS LOST THE RACE to one another device of ours wrote
  // first (CONFLICT). Rebuilt on the new head after re-deciding the
  // same intent — never retried as it was, never dropped. Any other refusal of
  // a roster op is a real refusal and stays failed, visibly.
  //
  // A lost roster change whose rebuild met the lock (the account identity is sealed
  // under the history key) is OWED, durably (`roster_rebuild_owed`,
  // migration 0322): rebuilt at the first unlock after the open (`HISTORY_UNLOCKED`, or
  // the start when the device is already unlocked), across a restart, once
  // (`rebuildOrOwe` takes the row).
  const rosterRebuildOwedRepo = new RosterRebuildOwedRepository(dbHandle);
  // Owed rebuilds act for the account: run once it is live (`goLive`), never before.
  let owedRosterRebuildsLive = false;
  const rebuildLostRoster = (op: string, outboxId: string, fromOwed = false): void => {
    const userId = opts.currentUserId;
    if (!userId) return;
    lifetime.run(
      "roster.rebuild_after_conflict",
      async () => {
        const rootId = authStore.getState().rootId;
        if (!rootId) throw new Error("the lost roster change has no signed-in account");
        // A rebuild runs whenever the outbox learns of the loss, a locked background
        // launch included. It signs as the account, whose secret opens only unlocked: locked, the loss is owed and rebuilt at the unlock.
        const step = await rebuildOrOwe({ outboxId, op }, fromOwed, {
          owed: rosterRebuildOwedRepo,
          openIdentity: () => loadAccountIdentity(rootId),
          nowIso: () => new Date().toISOString(),
          rebuild: (lost, signing) => rebuildLostRosterSigned(userId, rootId, lost, signing),
        });
        if (step !== "rebuilt") {
          logger.info("roster.rebuild_waits_unlock", { op, step });
          armReopenJob(REOPEN_JOBS.rosterRebuilds);
        }
      },
      // Reported, not swallowed: the change the user asked for did not happen,
      // and the device list still shows it as not done.
      err => {
        logStepFailure("roster.rebuild_failed", err, { op: op });
        // An approve that lost its race and could not be rebuilt will not land:
        // the request still waits on the server, so it is put back on the list
        // to answer instead of staying `approving` for good.
        if (op === "device.approve") {
          lifetime.run(
            "joinRequests.restore_after_failed_rebuild",
            () =>
              restoreRefusedApprove(
                { outboxId, restoredTo: "pending", nowIso: new Date().toISOString() },
                { db, outbox: outboxRepo, joinRequests: accountJoinRequestRepo },
              ),
            restoreErr =>
              logStepFailure("joinRequests.restore_after_failed_rebuild_failed", restoreErr),
          );
        }
      },
    );
  };
  const runOwedRosterRebuilds = (why: string): Promise<void> => {
    if (!owedRosterRebuildsLive) return Promise.resolve();
    return lifetime.job(
      "roster.rebuilds_owed",
      async () => {
        const owed = await rosterRebuildOwedRepo.list();
        if (owed.length > 0) logger.info("roster.rebuilds_owed", { count: owed.length, why });
        for (const lost of owed) rebuildLostRoster(lost.op, lost.outboxId, true);
      },
      err => logStepFailure("roster.rebuilds_owed_failed", err, { why }),
    );
  };
  const rebuildLostRosterSigned = async (
    userId: string,
    rootId: string,
    lost: { outboxId: string; op: string },
    signing: AccountIdentityKeyPair,
  ): Promise<void> => {
    const { outboxId, op } = lost;
    const row = await outboxRepo.findById(outboxId);
    const identity = await devicePrekeySecretRepo.findIdentity();
    if (!row || !identity) {
      throw new Error("the lost roster change can no longer be read back");
    }
    const wrapKey = await getWrapKey(rootId);
    const outcome = await rebuildLostRosterChange(
      {
        userId,
        deviceId: identity.device_id,
        accountIdentity: signing,
        wrapKey,
        lost: lostRosterChangeFrom(row.payload),
        nowIso: new Date().toISOString(),
        issuedAt: headIssuedAt =>
          serverClock.issuedAtNotBefore(headIssuedAt, LIFETIME_POLICY.signedTimeQuantumMs),
        policy: LIFETIME_POLICY,
        groupsToRekey: await conversationRepo.listActiveGroupIdsForUser(userId),
      },
      {
        db,
        rpc,
        clock: serverClock,
        outbox: outboxRepo,
        rekeyOwed: groupRekeyOwedRepo,
        ownRoster: ownRosterRepo,
        sessions: ratchetSessionRepo,
        revokedIds: rosterRevokedIdRepo,
        prekeySecrets: devicePrekeySecretRepo,
        ownCredential: ownDeviceCredentialRepo,
        joinRequests: accountJoinRequestRepo,
        activeGroupIds: () => conversationRepo.listActiveGroupIdsForUser(userId),
        deliveryKeys: keychainDeliveryKeyStore(rootId, wrapKey),
        profileCommitment: () => profileRemovalCommitment(),
      },
    );
    logger.info("roster.rebuilt_after_conflict", { op: op, outcome: outcome.kind });
  };
  const unwireRosterConflict = emitter.on("outbox_op_failed", payload => {
    const p = payload as
      | {
          op?: string;
          code?: string;
          outboxId?: string;
          reason?: string | null;
          exhausted?: boolean;
        }
      | undefined;
    const userId = opts.currentUserId;
    if (!userId || !p?.op || !ROSTER_WRITING_OPS.has(p.op) || !p.outboxId || !p.code) return;
    // Out of attempts is not a refusal: the change is parked and sent
    // again at the next boot, so the list is not re-read to undo it.
    if (p.exhausted) {
      logger.warn("roster.op_parked", { op: p.op, code: p.code });
      return;
    }
    if (!isLostRosterRace(p.code, p.reason ?? null)) {
      // A real refusal, visible on its row. An approve refused for good is
      // taken off `approving` by the failure handler (`restoreRefusedApprove`), which can only judge from the reason; the
      // list is re-read from the server so it says what is true.
      if (p.op === "device.approve") {
        lifetime.run(
          "joinRequests.reconcile_after_refusal",
          () =>
            reconcileJoinRequests(
              { userId, nowIso: new Date().toISOString() },
              { db, rpc, joinRequests: accountJoinRequestRepo, outbox: outboxRepo },
            ),
          err => logStepFailure("joinRequests.reconcile_after_refusal_failed", err),
        );
      }
      logger.warn("roster.op_refused", { op: p.op, code: p.code, reason: p.reason ?? null });
      return;
    }
    rebuildLostRoster(p.op, p.outboxId);
  });

  // THIS DEVICE WAS JUST REGISTERED, so every key request refused before it
  // can be made now (`GroupMessageCryptoConfig.ownDeviceRegistration`). A new
  // phone's first reconciles race its own registration at sign-in; without
  // this, the rows they were for stayed behind a spinner until something
  // unrelated happened to reconcile each conversation again.
  // ...and what a retry deferred for it (`retryDevice`): asked, answered,
  // landed now that it stands. Both once the device starts to act — listed
  // AND its session bound (`membership`, `onceActing`): listed and not bound,
  // the router refuses them all.
  const kickRetries = (): void => {
    retryEvaluator.kick();
  };
  const unwireRegisteredRetries = membership.onAdmitted(kickRetries);
  const unwireRegisteredReconcile = emitter.on("own_device_registered", () =>
    onceActing(() =>
      lifetime.run(
        "groupCrypto.registered_reconcile",
        async () => {
          const waiting = await messageRepo.listConversationsAwaitingGroupKey(
            [GROUP_V2_ENCRYPTION_VERSION, ARCHIVE_ENCRYPTION_VERSION],
            SEALED_MESSAGE_PREFIX,
          );
          logger.info("groupCrypto.registered_reconcile", { conversations: waiting.length });
          for (const conversationId of waiting) {
            requestKeyReconcile(conversationId, { immediate: true });
          }
        },
        err => logStepFailure("groupCrypto.registered_reconcile_failed", err),
      ),
    ),
  );

  // AFTER AN APP UPDATE, what the earlier build could not read is asked again.
  // The sweep puts the
  // `update-required` verdicts back to `awaiting-key` in one transaction; the
  // reopen they are owed is read from the rows themselves, at EVERY boot once
  // this device acts and at every reconnect — never a queue in memory, which a
  // kill or an offline first boot lost for good.
  const awaitingKeyPass = (trigger: "boot" | "reconnect") =>
    reopenConversationsAwaitingKey(
      {
        messages: messageRepo,
        requestReopen: conversationId => requestKeyReconcile(conversationId),
      },
      trigger,
    );
  onceActing(() =>
    lifetime.run(
      "messages.update_sweep",
      async () => {
        const userId = opts.currentUserId;
        if (!userId) return;
        await sweepUpdateRequiredAfterUpdate({
          userId,
          runningBuild: Application.nativeBuildVersion ?? null,
          db,
        });
        await awaitingKeyPass("boot");
      },
      err => logStepFailure("messages.update_sweep_failed", err),
    ),
  );
  // WHAT AN OWN DEVICE'S KEY PACKAGE LEFT OWED (`archive_open_owed`): each conversation's
  // reconcile, queued in the order the chat list shows them, so the chats on the screen open
  // first; asked again on every fact that may unblock one (`wireOwedArchiveOpens`), and at every
  // boot once this device acts: a kill between the package and the reconciles loses nothing.
  const owedArchiveOpens = wireOwedArchiveOpens({
    emitter,
    onConnected: fn =>
      rpc.onStateChange((state: string) => {
        if (state === "connected") fn();
      }),
    onForeground: fn =>
      onAppStanding(edge => {
        if (edge === "return") fn();
      }),
    // On the write connection, one statement each (no transaction): the part's commit may be
    // the one just made.
    listOwed: () => {
      const selfUserId = opts.currentUserId;
      if (!selfUserId) throw new Error("[CompositionRoot] the owed opens need an account");
      return archiveKeyRepo.listOpenOwed(selfUserId, {
        getAll: (sql, args) => db.getAllFresh(sql, args as SqlArg[]),
      });
    },
    isOwed: conversationId =>
      archiveKeyRepo.isOpenOwed(conversationId, {
        get: (sql, args) => db.getFresh(sql, args as SqlArg[]),
      }),
    requestReconcile: (conversationId, immediate) =>
      void requestKeyReconcile(conversationId, { immediate }),
    // A key of the conversation arrived: what waited on it is due (cards, links, hand-overs).
    keyArrived: conversationId => emitter.emitImmediate(ARCHIVE_KEYS_COLLECTED, { conversationId }),
    run: (label, work) =>
      lifetime.run(label, work, err => logStepFailure("archiveCrypto.owed_opens_failed", err)),
  });
  onceActing(() => owedArchiveOpens.requeue("boot"));
  const unwireOwedArchiveOpens = () => owedArchiveOpens.dispose();
  const unwireAwaitingKeyReconnect = rpc.onStateChange((state: string) => {
    // `acting`: not beside a push wake's pull; the release runs the boot pass.
    if (state !== "connected" || !membership.acting()) return;
    lifetime.run(
      "messages.awaiting_key_reconnect",
      () => awaitingKeyPass("reconnect"),
      err => logStepFailure("messages.awaiting_key_reconnect_failed", err),
    );
  });

  // Read-state catch-up, driven from SETTLED state.
  //
  // It re-sends this device's LOCAL read cursors so the server's unread count (and
  // therefore the push badge) matches what the user has actually read. It used to
  // run from wireConversationReconcile on the bare "connected" transition — but on
  // a fresh install / re-import the local cursors do not exist yet at that moment;
  // they are rebuilt by the sync replay that follows. So it found zero cursors,
  // sent nothing, and latched — leaving the client→server direction dead for the
  // entire session on exactly the devices that needed it most.
  //
  // Running it here fixes the ordering: `onSettled` fires after a sync batch has
  // settled, so the cursors the replay restored are visible. The latch is only set
  // on a run that actually enqueued something — a run with nothing to send has
  // accomplished nothing and must not count as done. Per-account by construction
  // (this closure is rebuilt by createLocalFirstInfra for each account).
  let didReadStateCatchUp = false;
  const reconcileReadStateOnSettle = async (): Promise<void> => {
    if (didReadStateCatchUp) return;
    // A stack that is not assembled or is being torn down has no read state
    // worth reconciling — the work belongs to the session that is ending.
    if (!self) {
      logger.debug("conversation.read_state_reconcile_skipped", { reason: "infra_not_live" });
      return;
    }
    try {
      const { reconcileReadState } = await import("@/infrastructure/sync/reconcileConversations");
      const enqueued = await reconcileReadState(ownInfra());
      if (enqueued > 0) didReadStateCatchUp = true;
    } catch (err) {
      // Cancelled because THIS stack shut down mid-run (its rpc rejects every
      // in-flight call on stop). The session it belonged to has ended; there is
      // nothing to report and nothing to retry.
      if (!self) {
        logger.debug("conversation.read_state_reconcile_cancelled", { reason: "infra_shut_down" });
        return;
      }
      // At the level of what it is (failureLog): a request refused after this account ended
      // (a vanish) is a state, not a failure.
      logStepFailure("conversation.read_state_reconcile_failed", err);
    }
  };

  // One settle hook, both deferred passes. Sequential + independently guarded so a
  // failure in one never starves the other.
  //
  // Re-keys owed by a device revocation (migration 0062). Single-flight:
  // a settle and the revocation itself can both ask at once, and two passes
  // over the same group would append two links for one revocation.
  let rekeyDrain: Promise<void> | null = null;
  let sweptRetainedSessions = false;
  let sweptGroupMessageKeys = false;
  // Asked once per connection: set again whenever the socket
  // connects, cleared once the server has answered.
  let pendingWantsDue = true;
  const unwirePendingWantsOnConnect = rpc.onStateChange((state: string) => {
    if (state === "connected") pendingWantsDue = true;
  });
  /**
   * THE WANTS-PENDING PASS, one function for its two callers: a holder
   * asks which wants it is certain to be able to answer, and requests the gated
   * reconcile of each conversation where it holds a key. Run once per connection
   * from the settle below, and by a holder's background wake for a want
   * (`answerPendingArchiveWants`): a holder whose app was not running never heard
   * the want's live frame, and the server owes it a silent wake instead. Throws when it could not
   * be asked; resolves to the conversations it queued, or null for a device with
   * no identity yet (nothing to answer with, said apart from "none waiting").
   */
  const readPendingWants = async (): Promise<number | null> => {
    const identity = await devicePrekeySecretRepo.findIdentity();
    if (!identity) return null;
    const res = (await rpc.invoke("archivekey.wants-pending", {
      device_id: identity.device_id,
    })) as { conversation_ids?: unknown };
    const ids = Array.isArray(res.conversation_ids)
      ? res.conversation_ids.filter((id): id is string => typeof id === "string")
      : [];
    if (ids.length > 0) logger.info("archiveCrypto.pending_wants", { conversations: ids.length });
    let queued = 0;
    for (const conversationId of ids) {
      // Only where this device holds a key at all: a want it could
      // never answer would otherwise come back on every connect.
      if ((await archiveKeyRepo.listForConversation(conversationId)).length === 0) {
        continue;
      }
      requestKeyReconcile(conversationId, { immediate: true });
      queued += 1;
    }
    return queued;
  };
  const drainGroupRekeysNow = (): Promise<void> => {
    rekeyDrain ??= runGroupRekeyDrain().finally(() => {
      rekeyDrain = null;
    });
    return rekeyDrain;
  };
  // Members who left while the chain still lists them (migration 0092).
  // Single-flight for the same reason as the re-key drain, and woken at the
  // time a resting debt falls due rather than read on every settle (`GroupDepartureDrainRunner`).
  const departureDrain = new GroupDepartureDrainRunner({
    pass: async () => {
      const userId = opts.currentUserId;
      const rootId = authStore.getState().rootId;
      if (!userId || !rootId) return null;
      // The identity opened for this pass, zeroed when it ends.
      const opened: AccountIdentityKeyPair[] = [];
      try {
        return await drainGroupDepartures(
          { selfUserId: userId, nowIso: new Date().toISOString() },
          {
            db,
            groupState: groupStateRepo,
            vanishProofHolds: chainVanishProofHolds,
            peerTrust: peerTrustRepo,
            sessions: ratchetSessionRepo,
            revokedIds: rosterRevokedIdRepo,
            outbox: outboxRepo,
            clock: serverClock,
            rpc,
            owed: groupDepartureOwedRepo,
            activeGroupIds: () => conversationRepo.listActiveGroupIdsForUser(userId),
            publishInFlight: conversationId => outboxRepo.hasOwnChainLinkInFlight(conversationId),
            // A vanished owner's proof, for the successor's link (succeedVanishedOwner).
            vanishProofOf: userId => fetchOwnerVanishProof(rpc, userId),
            // A succession owed from state, not only from the hand-over's event.
            pendingSuccessions: () =>
              pendingSuccessions(userId, {
                ownedGroups: id => groupDepartureOwedRepo.groupsOwnedBy(id),
                groupState: groupStateRepo,
              }),
            // Read only when a debt is due now: the drain decides that first.
            signer: async () => {
              const accountIdentity = await loadAccountIdentity(rootId);
              if (!accountIdentity) {
                throw new Error(
                  "a departure is due, but this device holds no account identity to sign",
                );
              }
              opened.push(accountIdentity);
              return { accountIdentity, selfAccountPublicKey: accountIdentity.publicKey };
            },
          },
        );
      } catch (err) {
        // Locked: the debts stay owed (`group_departure_owed`), nothing is paid or
        // proposed, and the unlock runs the pass again (`HISTORY_UNLOCKED`).
        if (err instanceof AccountIdentityLockedError) {
          logger.info("groupState.departure_drain_waits_unlock", {});
          armReopenJob(REOPEN_JOBS.groupDepartures);
          return null;
        }
        throw err;
      } finally {
        for (const identity of opened) identity.secretKey.fill(0);
      }
    },
    // Our own next send binds to the head just written.
    onDrained: result => {
      for (const p of result.proposed) groupCrypto.markChainStale(p.conversationId);
    },
    startJob: (label, work) =>
      lifetime.run(label, work, err => logStepFailure("groupState.departure_drain_failed", err)),
    nowMs: () => Date.now(),
  });
  const drainGroupDeparturesNow = (): Promise<void> => departureDrain.run();
  const runGroupRekeyDrain = async (): Promise<void> => {
    const userId = opts.currentUserId;
    const rootId = authStore.getState().rootId;
    if (!userId || !rootId) return;
    // Only reach for the identity when something is owed: this runs on every settle.
    if ((await groupRekeyOwedRepo.list()).length === 0) return;
    let accountIdentity: AccountIdentityKeyPair | null;
    try {
      accountIdentity = await loadAccountIdentity(rootId);
    } catch (err) {
      // Locked: the re-keys stay owed (`group_rekey_owed`), and the
      // unlock runs the drain again (`HISTORY_UNLOCKED`).
      if (err instanceof AccountIdentityLockedError) {
        logger.info("groupState.rekey_drain_waits_unlock", {});
        armReopenJob(REOPEN_JOBS.groupRekeys);
        return;
      }
      throw err;
    }
    if (!accountIdentity) {
      throw new Error("group re-key owed, but this device holds no account identity to sign");
    }
    try {
      await drainRekeysSigned(userId, accountIdentity);
    } finally {
      accountIdentity.secretKey.fill(0);
    }
  };
  const drainRekeysSigned = async (
    userId: string,
    accountIdentity: AccountIdentityKeyPair,
  ): Promise<void> => {
    const result = await drainGroupRekeys(
      {
        selfUserId: userId,
        selfAccountPublicKey: accountIdentity.publicKey,
        nowIso: new Date().toISOString(),
      },
      {
        db,
        groupState: groupStateRepo,
        vanishProofHolds: chainVanishProofHolds,
        peerTrust: peerTrustRepo,
        sessions: ratchetSessionRepo,
        revokedIds: rosterRevokedIdRepo,
        outbox: outboxRepo,
        clock: serverClock,
        rpc,
        accountIdentity,
        owed: groupRekeyOwedRepo,
        activeGroupIds: () => conversationRepo.listActiveGroupIdsForUser(userId),
        servedOwnRosterVersion: () =>
          servedOwnRosterVersion({ userId, accountPublicKey: accountIdentity.publicKey }, { rpc }),
      },
    );
    // Our own next send binds to the head just written, which this device does
    // not hold until the chain is fetched again.
    for (const p of result.proposed) groupCrypto.markChainStale(p.conversationId);
    const fields = {
      proposed: result.proposed.length,
      paid: result.paid.map(p => `${p.conversationId}:${p.by}`).join(","),
      waiting: result.waiting.map(w => `${w.conversationId}:${w.outcome}`).join(","),
    };
    // Waiting on something already on its way is the ordinary state for the
    // seconds after a revocation; anything else is worth a warning.
    const stuck = result.waiting.some(
      w => w.outcome !== "revocation-in-flight" && w.outcome !== "proposal-in-flight",
    );
    if (stuck) logger.warn("groupState.rekeys_still_owed", fields);
    else logger.info("groupState.rekeys_drained", fields);
  };

  // SINGLE-FLIGHT, and it has to be. The SyncEngine fires `onSettled` per live
  // event, fire-and-forget (SyncEngine.ts, post-wake path), so a replay batch of
  // forty-three events dispatches forty-three of these concurrently. A boolean
  // latch cannot hold that: `didReadStateCatchUp` is READ before an `await` and
  // WRITTEN after it, so every concurrent caller passes the check before the
  // first one closes it — measured on device as forty identical
  // `read_state_reconciled` runs and a dozen redundant group-key rewraps, all on
  // the boot path, where the device has the least headroom. (Nothing corrupted:
  // the outbox dedupes on `idempotency_key`. It was forty times the same work.)
  //
  // The in-flight PROMISE is the latch — the only thing a concurrent caller can
  // observe before the work finishes. `rerun` covers intent recorded while a
  // pass was running: `reconcileGroupKeysOnSettle` drains a queue that later
  // events refill, so dropping a late settle would silently skip a grant. The
  // flag is cleared at the TOP of each iteration and checked at the bottom with
  // no `await` between the check and the release, so no signal can slip through.
  // Conversations this user is out of — erased from the device.
  // Local only, so not gated on the network or on membership: at launch, on
  // foreground and after every settle. Single-flight; a call that lands while a
  // drain runs is answered by that drain plus one more pass, so an intent armed
  // meanwhile is not left for the next trigger. Guarded on its own so an erase
  // waiting for a file costs no caller anything.
  let wipeDrainInFlight: Promise<void> | null = null;
  // The group log's held invitations, followed once an erase is carried out (set
  // while the group log runs).
  let heldInvitationsOnWipe: (() => void) | null = null;
  let checkpointOwed = false;
  let wipeDrainRerun = false;
  const drainWipes = (): Promise<void> => {
    if (wipeDrainInFlight) {
      wipeDrainRerun = true;
      return wipeDrainInFlight;
    }
    wipeDrainInFlight = (async () => {
      try {
        do {
          wipeDrainRerun = false;
          if (!self) return; // a stack being torn down erases nothing more
          try {
            const wipeDeps: Parameters<typeof drainConversationWipes>[0] = {
              db,
              outbox: outboxRepo,
              filesOf: filesOfAttachment,
              mediaAccount: activeMediaAccount,
              // A file, never a directory: the erase names only files, so a
              // directory at a named path is not what the row meant.
              removeFile: async path => {
                const info = await FileSystem.getInfoAsync(path);
                if (info.exists && info.isDirectory) {
                  logger.warn("conversation.wipe_directory_refused", {});
                  return;
                }
                await FileSystem.deleteAsync(path, { idempotent: true });
              },
              // In the wipe's own account's index: the index is bound
              // asynchronously at stack creation, so a drain at launch could
              // otherwise reach the previous account's.
              // Re-checked before every key. `quiesce()` waits for a drain, but
              // only within its budget: one that outlives it (a stalled file
              // call) must find, when it wakes, that the next account's stack
              // has bound the index to itself.
              forgetCacheKeys: async (keys, accountId) => {
                const stillOurs = () => {
                  if (activeMediaAccount() !== accountId) {
                    throw new Error("media account changed under the erase");
                  }
                };
                stillOurs();
                await persistentCache.setAccount(accountId);
                const { kept } = await forgetOwnCacheEntries(
                  {
                    get: key => persistentCache.peek(key),
                    delete: (key, uri) => persistentCache.delete(key, uri),
                  },
                  keys,
                  accountId,
                  stillOurs,
                );
                if (kept > 0) logger.warn("conversation.wipe_cache_entries_kept", { count: kept });
              },
              unsubscribe: topic => syncEngine.unsubscribeTopic(topic),
              forgetFromMemory: (conversationId, messageIds) => {
                groupCrypto.forgetChain(conversationId);
                void import("@/presentation/hooks/useMessages").then(m =>
                  m.forgetConversationFromMemory(conversationId, messageIds),
                );
              },
              // An erase's posted notifications, owed from its commit (migration
              // 0261): rejects when the OS refuses, and the debt stays for the next drain.
              dismissNotifications: conversationId =>
                dismissErasedChatNotifications(conversationId, {
                  platform: Platform.OS,
                  dismissAndroid: dismissNtfyConversationNotifications,
                  // Fetched when an iPhone dismisses, as for a chat read elsewhere below.
                  dismissIos: async id => {
                    const { PushNotificationService } =
                      await import("@/services/PushNotificationService");
                    return PushNotificationService.dismissNotificationsForConversation(id);
                  },
                }),
            };
            const wipes = await drainConversationWipes(wipeDeps);
            if (wipes.wiped + wipes.reopened + wipes.pending + wipes.failed > 0) {
              logger.info("conversation.wipes_drained", { ...wipes });
            }
            // The notifications the erases owe, these and any a killed app left (migration 0261).
            const notified = await drainOwedNotificationDismissals(wipeDeps);
            if (notified.dismissed + notified.failed > 0) {
              logger.info("conversation.wipe_notifications_drained", { ...notified });
            }
            // After the dismissals: a re-invitation told now is not taken down with the erase.
            if (wipes.wiped > 0) heldInvitationsOnWipe?.();
            // Files a purge named before deleting their rows (migration 0093):
            // after the erases, so a file one of them still needed is theirs.
            const files = await drainOwedFileErases(wipeDeps);
            if (files.erased + files.pending > 0) {
              logger.info("conversation.file_erases_drained", { ...files });
            }
            // And the avatars they owe (migration 0094).
            const avatars = await drainOwedAvatarErases({
              ...wipeDeps,
              cacheEntries: async accountId => {
                if (activeMediaAccount() !== accountId) {
                  throw new Error("media account changed under the erase");
                }
                await persistentCache.setAccount(accountId);
                return [...(await persistentCache.getAll())].map(([key, e]) => ({
                  key,
                  uri: e.uri,
                }));
              },
              avatarsDir: avatarsDirFor,
              forgetEntries: async (entries, accountId) => {
                for (const { key, uri } of entries) {
                  if (activeMediaAccount() !== accountId) {
                    throw new Error("media account changed under the erase");
                  }
                  // Only while the key still names the file listed.
                  await persistentCache.delete(key, uri);
                }
              },
            });
            if (avatars.erased + avatars.pending > 0) {
              logger.info("conversation.avatar_erases_drained", { ...avatars });
            }
            // A wipe that threw may have done so after its erase committed.
            if (wipes.wiped > 0 || wipes.failed > 0) checkpointOwed = true;
          } catch (err) {
            // A drain that threw part-way may have erased some conversations
            // before it did: their pages' old images are owed a checkpoint.
            checkpointOwed = true;
            logStepFailure("conversation.wipe_drain_failed", err);
          }
          // What was erased leaves the WAL too (LocalDb.checkpointTruncate) —
          // outside the drain's own failure: an owed checkpoint is not held
          // back by an erase that keeps failing. One a reader kept busy is
          // retried by the next drain (launch, foreground, settle).
          if (checkpointOwed) {
            try {
              const cp = await db.checkpointTruncate();
              checkpointOwed = cp.busy !== 0;
              if (checkpointOwed) logger.warn("conversation.wipe_checkpoint_busy", { ...cp });
            } catch (err) {
              logStepFailure("conversation.wipe_checkpoint_failed", err);
            }
          }
        } while (wipeDrainRerun);
      } finally {
        wipeDrainInFlight = null;
      }
    })();
    return wipeDrainInFlight;
  };
  // An erase armed is carried out at once, on its own — not queued behind a
  // settle's network passes, where a re-invite could land first.
  const unwireWipeArmed = emitter.on(CONVERSATION_WIPE_ARMED, () => {
    void drainWipes();
  });
  // A purged account's messages leave memory with their rows — before the
  // drain erases their files, so no warm window paints them and fetches a
  // file again (the purge emits this first). During a catch-up the emitter
  // coalesces and drops payloads: then WHICH messages is unknown, and every
  // message's plaintext goes.
  // A downloaded file is kept only while a row names it, by the erase's own
  // naming: a download that outlived its row's purge or erase deletes its file.
  setAttachmentStillNamed(async (attachment, path) => {
    const accountId = activeMediaAccount();
    if (!accountId) return false; // its account is gone: so is its storage
    const rows = await db.getAllFresh<WipeAttachmentRow>(
      `SELECT attachment_id, message_id, attachment_type, file_name, encrypted_file_url,
              mime_type, thumbnail_url, file_hash, client_local_path
         FROM message_attachments
        WHERE message_id = ? OR encrypted_file_url = ? OR file_hash = ?`,
      [
        attachment.message_id ?? null,
        attachment.encrypted_file_url || null,
        attachment.file_hash ?? null,
      ],
    );
    return rowsNamePath(rows, accountId, path);
  });
  const unwireMessagesPurged = emitter.on(MESSAGES_PURGED, payload => {
    const conversationId = payload?.conversationId;
    const messageIds = payload?.messageIds;
    import("@/presentation/hooks/useMessages")
      .then(m =>
        typeof conversationId === "string" && Array.isArray(messageIds)
          ? m.forgetConversationFromMemory(conversationId, messageIds as string[])
          : m.forgetAllMessagesFromMemory(),
      )
      .catch(() => logger.error("conversation.purged_memory_forget_failed"));
  });

  let settleInFlight: Promise<void> | null = null;
  let settleRerun = false;
  const onSyncSettled = async (): Promise<void> => {
    // A device that is not (yet, or any longer) a device of its account has no
    // account state to settle: the server refuses every one of these passes,
    // and each refusal was logged after every sync — hundreds an hour from one
    // phone left on its "not approved" screen. They run once it is a member.
    if (!membership.isMember()) return;
    if (settleInFlight) {
      settleRerun = true;
      return settleInFlight;
    }
    settleInFlight = (async () => {
      try {
        do {
          settleRerun = false;
          // A stack being torn down (an account switch, a logout) settles no
          // more: its database is closing under it. Nothing is lost — every
          // pass below works from durable state the next stack for this
          // account picks up.
          if (!self) return;
          // Each pass below is guarded on its own: with one shared run instead
          // of forty, a throw in one pass would otherwise skip the rest for
          // that whole settle — and a group whose keys could not be fetched
          // must not cost every other group its reconcile.
          // Erases first: before the sender-key pass, which would otherwise
          // fetch keys and open messages of a conversation about to go, and
          // before the read-state pass, which is not guarded on its own — a
          // throw there must not keep a left conversation on the device.
          await drainWipes();
          try {
            // THROUGH THE ONE DRAIN, never beside it. This called the pass
            // directly, past the guard that keeps one drain at a time — so a
            // settle and a chat's own request reconciled the same conversation
            // at once: twice the fetch, the sealing and the database writes,
            // each pass refusing the other's session writes, and the same rows
            // reopened twice. A drain already running
            // takes this settle's work too: it re-reads the queue until empty.
            await drainKeyReconciles();
          } catch (err) {
            logStepFailure("senderKeyReconcile.settle_failed", err);
          }
          await reconcileReadStateOnSettle();
          // WANTS WAITING FOR THIS DEVICE, once per connection.
          // A want's signal is live: a holder that was offline when it went out
          // never heard it, and the asker waited for the next time it happened
          // to ask again. So a holder that connects
          // asks which wants it is certain to be able to answer, and answers
          // them through the same gated reconcile. Kept due if the read failed.
          if (pendingWantsDue) {
            try {
              // A device with no identity yet asks nothing, and stays due.
              if ((await readPendingWants()) !== null) pendingWantsDue = false;
            } catch (err) {
              logStepFailure("archiveCrypto.pending_wants_failed", err);
            }
          }
          // Retained pairwise sessions nobody has written on in a month, once
          // per process: kept past that they only hold keys a stale
          // copy of the session could use. Local and cheap; never the active
          // session. Latched only once it ran.
          if (!sweptRetainedSessions) {
            try {
              const cutoff = new Date(Date.now() - RETAINED_SESSION_IDLE_MS).toISOString();
              const pruned = await db.runInTransaction(tx =>
                ratchetSessionRepo.pruneRetainedIdle(cutoff, tx),
              );
              sweptRetainedSessions = true;
              if (pruned > 0) logger.info("ratchetSession.retained_pruned", { sessions: pruned });
            } catch (err) {
              logStepFailure("ratchetSession.retained_prune_failed", err);
            }
          }
          // The keys of authored group messages past the life of a body: nothing they open can still be asked for. Once per
          // process, latched only once it ran.
          if (!sweptGroupMessageKeys) {
            try {
              const cutoff = new Date(Date.now() - GROUP_MESSAGE_KEY_TTL_MS).toISOString();
              const pruned = await db.runInTransaction(tx =>
                groupMessageKeyRepo.pruneBefore(cutoff, tx),
              );
              sweptGroupMessageKeys = true;
              if (pruned > 0) logger.info("groupCrypto.message_keys_pruned", { keys: pruned });
            } catch (err) {
              logStepFailure("groupCrypto.message_keys_prune_failed", err);
            }
          }
          // Groups a device revocation still owes a re-key. Guarded on
          // its own: a group that cannot be re-keyed yet must not cost the
          // settle its other passes.
          //
          // And the teardown check again, because this pass goes to the
          // network and the database: the passes above take long enough for
          // an account switch to start closing the stack under it.
          if (!self) return;
          try {
            await drainGroupRekeysNow();
          } catch (err) {
            logStepFailure("groupState.rekey_drain_failed", err);
          }
          // Members who left while the chain still lists them. Its own guard,
          // for the same reason.
          if (!self) return;
          try {
            await drainGroupDeparturesNow();
          } catch (err) {
            logStepFailure("groupState.departure_drain_failed", err);
          }
          // Senders whose first message this device could not judge.
          // Also scheduled when recorded; draining here too means a refresh
          // that failed offline is retried on the next settled batch.
          await senderTrust.drain();
        } while (settleRerun);
      } finally {
        settleInFlight = null;
        settleRerun = false;
      }
    })();
    return settleInFlight;
  };

  // On a sync.deltas gap (cursor behind 7d retention), re-run a
  // snapshot backfill. runBackfill re-seeds every topic cursor to its current MAX
  // (the watermark) + refreshes state, recovering the pruned events. Its own
  // in-flight guard collapses a burst of per-topic gap reports into one backfill.
  // THE ACCOUNT RECORDS: sealed to the account's own devices with
  // the seed-derived records root, compare-and-set on the server, projected into
  // the local tables the screens read in the transaction that writes them.
  const accountRecords = new AccountRecordSync({
    selfUserId: () => opts.currentUserId ?? null,
    syncState: syncStateRepo,
    // A sibling of the primary may now keep the account's doors (`dutyHere`): the pass runs.
    onCurrent: () => emitter.emit(ACCOUNT_RECORDS_CURRENT),
    ownDeviceId: async () => {
      const deviceId = (await devicePrekeySecretRepo.findIdentity())?.device_id;
      if (!deviceId)
        throw new Error("[CompositionRoot] account records need this device's identity");
      return deviceId;
    },
    isPrimary: async () => {
      const userId = opts.currentUserId;
      const deviceId = (await devicePrekeySecretRepo.findIdentity())?.device_id;
      if (!userId || !deviceId) return false;
      return (await recordedPrimaryDeviceId(userId, { ownRoster: ownRosterRepo })) === deviceId;
    },
    db: labelledDb(db, "records"),
    repo: accountRecordRepo,
    projections: {
      muteRepo,
      pinRepo,
      folderRepo,
      backgroundRepo,
      privacyExceptions: privacyExceptionRepo,
      // Another device's call block, laid here: the doors this device knows it handed that person
      // are silenced again in the record's transaction. No keeper is needed to
      // queue a ring flag, and none may exist yet at the first records sync.
      silenceDoorsHandedTo: (tx, peerUserId) =>
        flagHandedDoors(tx, peerUserId, false, {
          doors: {
            queueRingFlagsFor: (via, doors, opts) => queueRingFlags(via, outboxRepo, doors, opts),
          },
          now: Date.now,
        }),
      // Another device's unblock over a block this device held: the doors it silenced under it
      // ring again for an active contact (the mirror of N6).
      raiseDoorsHandedTo: (tx, peerUserId) =>
        raiseHandedDoorsOnUnblock(tx, peerUserId, {
          doors: {
            queueRingFlagsFor: (via, doors, opts) => queueRingFlags(via, outboxRepo, doors, opts),
          },
          now: Date.now,
        }),
      // Another device's calls-off, laid over what this device held: every mailbox told again,
      // behind a reassert this device sent from its older copy.
      queueRingsOff: async (tx, off) => {
        await outboxRepo.enqueue(tx, {
          op: MAILBOX_RINGS_OFF_OP,
          idempotency_key: generateUUID(),
          payload: { off },
        });
      },
    },
    outbox: outboxRepo,
    rpc,
    root: keptRecordsRoot(() => (opts.currentUserId ? signedInRootIdOf(opts.currentUserId) : null)),
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
    // This device's own door pool on the server: a restore's wait for another device of the
    // account is counted from here (nothing can be delivered here before it).
    ownPoolLanded: async tx => {
      const userId = opts.currentUserId;
      if (userId) await noteRestoreServing(tx, userId, Date.now());
    },
  });
  // Answers the snapshot's run, joined when one is already running, or the records'
  // whole listing, so the engine can read the topic again once the run or the listing
  // brought its cursor to the mark.
  const recoverFromSyncGap = (
    topic: string,
    prunedThroughSeq: number | null = null,
  ): Promise<void> | undefined => {
    const selfUserId = opts.currentUserId ?? null;
    if (!selfUserId) return;
    if (!self) {
      logger.debug("sync.gap_recovery_skipped", { topic, reason: "infra_not_live" });
      return;
    }
    // The records topic's gap is read back whole from the records themselves,
    // never from a snapshot: the server's snapshot holds none. The listing moves the
    // topic's cursor to the mark, and its answer is what the engine waits for.
    // MUTATION: not returned — the engine never reads the topic again after the heal.
    if (topic === recordsTopic(selfUserId)) {
      return accountRecords.onTopicGap(topic, prunedThroughSeq);
    }
    logger.warn("sync.gap_recovery_backfill", { topic });
    return lifetime.job(
      "sync.gap_recovery",
      async () => {
        const { runBackfill } = await import("@/infrastructure/sync/backfillSnapshot");
        await runBackfill(ownInfra(), selfUserId);
      },
      err => logStepFailure("sync.gap_recovery_failed", err, { topic }),
    );
  };
  const syncEngine = new SyncEngine({
    rpc,
    db,
    syncState: syncStateRepo,
    emitter,
    onSettled: onSyncSettled,
    onGap: recoverFromSyncGap,
    catchUp,
    onCaughtUp: async startedAtIso => {
      await noteRetryFact(SELF, "synced", startedAtIso);
    },
    // The account records are judged on their own topic: a device back after days waits for the
    // records its siblings changed, never for every other feed of the account. One feed stuck
    // behind (a gap the snapshot cannot heal) kept a sibling of a closed primary from every door
    // duty for the whole session.
    // MUTATION: on `onCaughtUp` — one topic behind and no stand-in duty runs in the session.
    onTopicReachedEnd: topic => {
      const selfUserId = opts.currentUserId;
      if (selfUserId && topic === recordsTopic(selfUserId)) accountRecords.noteCaughtUp();
    },
    // "" before provisioning: the server floors a device it does not know yet at
    // now, which is right — nothing written before it exists was sealed to it.
    deviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
    // A conversation topic's page is a writer of message rows, and proves the
    // interval it covers: claimed with the rows, in their transaction.
    onPageCovered: async (topic, covered, tx) => {
      const conversationId = conversationOfTopic(topic);
      if (conversationId) await claimMessageRange(tx, conversationId, covered.from, covered.to);
    },
  });
  // `record.changed {record_id, version}` on the records topic: the intent, the
  // record fetched by the sync after.
  registerAccountRecordApplyHandlers(syncEngine, accountRecords);
  registerAllApplyHandlers(syncEngine, {
    // A feed notice leaves the body to the conversation's own pull
    // while this device follows that topic and is not refused it.
    followsConversation: (conversationId: string) => {
      const topic = `conversation/${conversationId}`;
      return syncEngine.isSubscribed(topic) && !syncEngine.isRefused(topic);
    },
    addressedDevices: messageAddressedDeviceRepo,
    messageRetryRepo,
    departureOwed: groupDepartureOwedRepo,
    joinRequests: accountJoinRequestRepo,
    recoveryState: accountRecoveryStateRepo,
    messageRepo,
    messageOpenStateRepo,
    reactionRepo,
    messagePinRepo,
    attachmentRepo,
    conversationRepo,
    privacyExceptionRepo,
    blockRepo,
    groupBanRepo,
    participantRepo,
    roomRepo,
    userRepo,
    userSettingsRepo,
    callHistoryRepo,
    // This user's membership of a group ended: a Space this
    // device sits in there is over, after the batch like the Space intents.
    noteMembershipEnded: (conversationId: string) => {
      setTimeout(() => {
        void import("@/calling/managers/CallManager")
          .then(m => m.peekCallManager()?.membershipEnded(conversationId))
          .catch((err: unknown) =>
            logStepFailure("call.membership_ended_failed", err, { conversationId }),
          );
      }, 0);
    },
    spaceRepo,
    // A Space this device may be sitting in ended, or this user was removed or
    // muted in it: the call reacts after the batch, outside the transaction.
    noteSpaceIntent: (intent: SpaceIntent) => {
      setTimeout(() => {
        void import("@/calling/managers/CallManager")
          .then(m => m.peekCallManager()?.onSpaceIntent(intent))
          .catch((err: unknown) =>
            logStepFailure("space.intent_failed", err, {
              kind: intent.kind,
              spaceId: intent.spaceId,
            }),
          );
      }, 0);
    },
    outboxRepo,
    directCrypto,
    groupCrypto,
    // Captured at construction. Logout/login rebuilds the infra so a
    // stale value here is impossible — the new infra binds the new uid.
    selfUserId: () => opts.currentUserId ?? null,
    // The account's suspension changed. The rows that waited on
    // ACCOUNT_SUSPENDED go on the next pass, which judges the hold afresh.
    noteSuspensionChanged: () =>
      outboxFlusher.releaseOnNextPass({ reason: ACCOUNT_SUSPENDED_REASON }),
    peerTrust: peerTrustRepo,
    // A contact's roster moved — fetch and verify it after the batch, so
    // sends, key hand-overs and first-message judgements see the new devices.
    requestRosterRefresh: (userId: string) => senderTrust.request(userId),
    // The server announced that an account's tier changed.
    forgetTier: (userId: string) => subscriptionService.forgetTier(userId),
    // A membership change means someone may now be owed a key. Recorded as
    // intent — an apply runs inside the transaction that advances the cursor
    // and must not go to the network — and drained post-settle, on FINAL
    // membership, by the sender-key reconcile.
    enqueueKeyReconcile: (conversationId: string) => senderKeyPullQueue.enqueue(conversationId),
    // Membership just landed: a subscription taken for this conversation before
    // it (accept from inside the chat) is re-taken after the commit. So is its
    // admins' topic: a group this device
    // creates registers that topic at the tap, before the server holds the group,
    // and the router refuses it until the creation lands. A topic this device
    // does not follow, or one the router took, is left alone (drainGranted).
    noteConversationAuthorized: (conversationId: string) => {
      syncEngine.noteAuthorized(`conversation/${conversationId}`);
      syncEngine.noteAuthorized(groupAdminsTopic(conversationId));
    },
    // An ephemeral key signal asks through the rate-limited door, never the
    // batch queue — see `applyArchiveKeySignal` for the spin it prevents.
    requestKeyReconcile,
    // The retry receipt a pairwise ratchet has no way to send: a device saying
    // our sealed envelopes do not open for it. Recorded now, acted on by the
    // reconcile requested on the line above — which is why this comes first.
    noteUnopenable: input => groupCrypto.noteUnopenable(input),
    // A message whose key has not arrived records that it is waiting.
    enqueueSenderKeyPull: (conversationId: string) => senderKeyPullQueue.enqueue(conversationId),
    // An opened group message hands over the card key its author put in it.
    onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),
    // The chain moved (ours or another admin's). The next send binds to
    // the head that includes it.
    markGroupChainStale: (conversationId: string) => groupCrypto.markChainStale(conversationId),
  });
  // A calls-only block another device of the account made, laid here from its record:
  // the call this device is rung for by that person is over. A command (its payload names the
  // person), dispatched after the commit.
  emitter.declareCommand(CALL_BLOCK_LAID);
  const unwireCallBlockLaid = emitter.on(CALL_BLOCK_LAID, payload => {
    const blockedUserId = (payload as { userId?: unknown } | undefined)?.userId;
    const blockerUserId = opts.currentUserId;
    if (typeof blockedUserId !== "string" || !blockerUserId) return;
    void import("@/calling/managers/CallManager")
      .then(m =>
        m
          .peekCallManager()
          ?.endedByBlock(blockerUserId, blockedUserId, "CALLS", { fromServer: true }),
      )
      .catch((err: unknown) => logStepFailure("call.ended_by_calls_block_failed", err));
  });

  // WHERE THIS DEVICE STANDS IN ITS ACCOUNT, known before anything
  // is sent. A device waiting to be admitted is refused every write by the
  // server, so its outbox holds rather than turning each queued write into a
  // refusal it cannot retry; the hold lifts when a verified roster lists it.
  const readStanding = async (): Promise<ThisDeviceStanding | null> => {
    const userId = opts.currentUserId;
    if (!userId) return null;
    const deviceId = (await devicePrekeySecretRepo.findIdentity())?.device_id ?? null;
    return thisDeviceStanding(
      {
        ownRoster: ownRosterRepo,
        admission: ownDeviceAdmissionRepo,
        openRestorePath: id => openRestorePath(db, id),
      },
      userId,
      deviceId,
      serverClock.nowMs(),
    );
  };
  const initialStanding = await readStanding();
  // The ONE reader of the standing is this stack: what it last read
  // is published here, and the outbox hold and every screen read this value.
  const standingPublisher = makeStandingPublisher(initialStanding, () => {
    if (opts.currentUserId) emitter.emit(thisDeviceStandingTopic(opts.currentUserId));
  });
  const currentHold = (): OutboxHold => outboxHoldOfPublished(standingPublisher.current());
  // Null, not the boot standing: the first `refreshStanding` (run once below,
  // after wiring) is a move, so a companion already inactive at boot — the
  // usual case, a phone in a drawer woken by a push — takes itself off push
  // like one that lapsed mid-session.
  let lastStandingKind: ThisDeviceStanding["kind"] | null = null;
  membership.set(initialStanding?.kind === "member");

  // 7. Outbox flusher — start in parallel with SyncEngine. Both depend on
  // `rpc` (already started) and operate independently of each other; the
  // serial chain that lived here was an accident, not a constraint.
  // The outbox uploads a message's sealed attachments. The storage
  // client and the manager that holds it load when the first upload runs, not
  // when the account's stack is built.
  const queuedUploads: QueuedUploadDeps = {
    db,
    outbox: outboxRepo,
    attachments: attachmentRepo,
    messageRepo,
    // The session signed in now: the upload goes out under its token, so it is
    // asked to be the account that owns the job.
    sessionAccount: () => authStore.getState().userId,
    // The reservation before the upload: the sealed size
    // alone, the padded one the core's file format gives the plaintext size.
    reserve: async input => {
      await rpc.invoke("attachment.reserve", {
        attachment_id: input.attachmentId,
        sealed_bytes: input.sealedBytes,
      });
    },
    // The uploader's claim of a stored object, before the message that reveals it can be
    // sent: a step of the upload job, keyed by its claim id.
    claim: async request => {
      await rpc.invoke("attachment.claim", request.payload, {
        idempotencyKey: request.idempotencyKey,
      });
    },
    sealedBytesOf: sealedFileSize,
    // A video's thumbnail is its own stored file: its claim id from its
    // key, its size the sealed file's waiting to go (nothing around it).
    thumbnailObjectOf: async input => {
      const keyHex = await directCrypto.openAttachmentKey(input.sealedThumbnailKey);
      const info = await FileSystem.getInfoAsync(
        outgoingThumbnailPathFor(input.accountId, input.attachmentId),
      );
      if (!info.exists || typeof info.size !== "number" || info.size <= 0) {
        throw new OutgoingFileLostError(input.attachmentId);
      }
      return { claimId: thumbnailClaimIdOf(keyHex), sealedBytes: info.size };
    },
    // The fetch caps of the stored files, minted by the uploader under its
    // session, into the message's own copy.
    caps: {
      mintCaps: async input => {
        const [{ withStorageAuthRetry }, { mintFileFetchCaps }] = await Promise.all([
          import("@/data/attachments/storageAuth"),
          import("@/data/attachments/storageTransfer"),
        ]);
        return withStorageAuthRetry(() => mintFileFetchCaps(input.fileId, input.count));
      },
      openOwnCopy: sealed => directCrypto.openOwn(sealed),
      // The send on its way is sent from this copy, vault or not (`sendCapsules.ts`).
      sealOwnCopy: body =>
        directCrypto.sealForSelf(body.text, body.linkPreview, body.attachmentKeys, {}),
    },
    upload: async input =>
      (await import("@/data/attachments/AttachmentManager")).getAttachmentManager().uploadSealed({
        accountId: input.accountId,
        attachmentId: input.attachmentId,
        hasThumbnail: input.hasThumbnail,
        sessions: input.sessions,
        onSession: input.onSession,
        beforeEach: input.beforeEach,
        abortSignal: input.signal,
        onProgress: input.onProgress,
      }),
    discardSealed: discardSealedFiles,
    rememberSentCopy: async input =>
      (await import("@/data/attachments/AttachmentManager"))
        .getAttachmentManager()
        .rememberSentCopy({
          fileId: input.fileId,
          localPath: input.localPath,
          type: input.type.toLowerCase() as ManagedAttachmentType,
          fileHash: input.fileHash,
        }),
    deleteStoredFiles: async fileIds =>
      (await import("@/data/attachments/AttachmentManager"))
        .getAttachmentManager()
        .deleteStoredFiles(fileIds),
  };
  // The outbox uploads the own avatar's sealed picture: the attachments' own
  // upload, with an id of its own and no message to complete.
  const avatarUploads: AvatarUploadDeps = {
    db,
    outbox: outboxRepo,
    userRepo,
    sessionAccount: () => authStore.getState().userId,
    upload: async input => {
      // An avatar keeps the content-addressed upload: it is no attachment.
      return (await import("@/data/attachments/AttachmentManager"))
        .getAttachmentManager()
        .uploadSealedAvatar({
          accountId: input.accountId,
          avatarId: input.avatarId,
          abortSignal: input.signal,
        });
    },
    discardSealed: discardSealedFiles,
    discardPendingFiles: discardPendingAvatarFiles,
    rememberOwnCopy: rememberOwnAvatarCopy,
  };
  // THE ENCRYPTED PROFILE. The signer of a profile is a
  // device of the account's VERIFIED roster, its key taken from the credential the
  // roster commits to (profileSigner.ts); the sync reads peers' blobs, the
  // publisher writes this account's own, and neither acts before the device
  // serves its account (`membership`).
  const accountSignerKey = makeSignerKeyResolver({
    trustOf: async userId => {
      const rootId = authStore.getState().rootId;
      const selfUserId = opts.currentUserId;
      if (!rootId || !selfUserId)
        throw new Error("[CompositionRoot] profile trust needs an account");
      const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
      if (!selfAccountPublicKey) {
        throw new Error("[CompositionRoot] this account has no published account key");
      }
      return localMemberTrust(
        userId,
        { selfUserId, selfAccountPublicKey, peerTrust: peerTrustRepo, ownRoster: ownRosterRepo },
        "fresh",
      );
    },
    refreshTrust: async userId => {
      if (userId === opts.currentUserId) {
        await refreshOwnRoster();
        return;
      }
      const { refreshPeerTrustCoalesced } =
        await import("@/presentation/hooks/peerTrustRefreshGate");
      await refreshPeerTrustCoalesced(userId);
    },
    fetchCredential: (userId, deviceId) =>
      rpc.invoke("prekeys.fetch", {
        user_id: userId,
        device_id: deviceId,
        pool: "msg",
        claim_one_time: false,
      }),
    nowMs: () => serverClock.nowMs(),
    ownDeviceKey: async (userId, deviceId) => {
      if (userId !== opts.currentUserId) return null;
      if ((await readDeviceInstallId(devicePrekeySecretRepo)) !== deviceId) return null;
      const row = await ownDeviceCredentialRepo.find(deviceId, "fresh");
      return row ? decodeCredential(fromBase64(row.credential)).ed25519Pub : null;
    },
  });
  // The one decider: a contact's signer is read through its door, as its
  // blob is — the account plane refuses both for a contact (the server
  // holds no DM relation). This account and a group co-member on the account
  // plane. An account this device holds no relation with is asked nowhere: its
  // blob is not fetched either (`ProfileSync`), so there is nothing to verify.
  // A signer not active at the head (no longer listed, or listed and lapsed) is
  // judged at the roster version its blob names, by the evidence served with it: the
  // door path's half (the account path has it inside).
  const retiredSignerKey = makeRetiredSignerKey({
    nowMs: () => serverClock.nowMs(),
    trustOf: async userId => {
      const rootId = authStore.getState().rootId;
      const selfUserId = opts.currentUserId;
      if (!rootId || !selfUserId)
        throw new Error("[CompositionRoot] profile trust needs an account");
      const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
      if (!selfAccountPublicKey) {
        throw new Error("[CompositionRoot] this account has no published account key");
      }
      return localMemberTrust(
        userId,
        { selfUserId, selfAccountPublicKey, peerTrust: peerTrustRepo, ownRoster: ownRosterRepo },
        "fresh",
      );
    },
    refreshTrust: async userId => {
      const { refreshPeerTrustCoalesced } =
        await import("@/presentation/hooks/peerTrustRefreshGate");
      await refreshPeerTrustCoalesced(userId);
    },
  });
  const profileSignerKey: SignerKeyResolver = async (userId, deviceId, at) => {
    if (userId === opts.currentUserId) return accountSignerKey(userId, deviceId, at);
    // A signer's key is a READ of the person's keys, so it goes where the profile was read:
    // a requested contact who shares a public group is read on the account plane, not through
    // an asking door that can never be read (the profile arrived and was
    // refused `profile-signer-unknown`, the signer asked through the door).
    // MUTATION: `relationOf` here — a requested co-member's profile is read and then refused.
    const relation = await readRelationOf(userId);
    // MUTATION: `none` falling to the account plane — `prekeys.fetch` names a
    // stranger to the server.
    if (relation === "none") {
      logger.info("profile.signer_not_asked", { userId, deviceId, reason: "no_relation" });
      return null;
    }
    if (relation === "account") return accountSignerKey(userId, deviceId, at);
    if (!accountRelations) throw new RelationsNotWiredError();
    const answer = await accountRelations.profileSignerKey(userId, deviceId);
    if (answer.kind === "key") return answer.ed25519Pub;
    if (at && at.evidence !== undefined && at.evidence !== null) {
      return retiredSignerKey(userId, deviceId, at);
    }
    if (answer.kind === "not-published") {
      logger.info("profile.signer_not_published", { userId, deviceId, detail: answer.detail });
      throw new ProfileSignerNotPublishedError(userId, deviceId, answer.detail);
    }
    logger.warn("profile.signer_not_served", { userId, deviceId, reason: answer.reason });
    return null;
  };
  // The vanish judge the delivery builds later (`makePeerVanished`, below), bound here so a
  // profile read that meets `ACCOUNT_VANISHED` ends the contact the same way.
  let profilePeerVanished: PeerVanished | null = null;
  const profileSync = new ProfileSync({
    selfUserId: () => opts.currentUserId ?? null,
    acts: () => membership.isMember(),
    rpc,
    // A contact's profile through its door, a group co-member's by
    // `profile.fetch`, an unrelated account's not at all: `readRelationOf` and
    // the relations' reader, bound at the merge. A batch's relations in one statement.
    readRelationsOf: committedReadRelationsOf,
    doorProfiles: { read: async peer => (await wiredRelationsOf()).profiles.read(peer) },
    peerVanished: async input =>
      profilePeerVanished ? profilePeerVanished.vanished(input) : "unverifiable",
    db,
    keys: profileKeyRepo,
    signerKey: profileSignerKey,
    // The own blob's fields a queued publish carries stay; the others are laid.
    carriedFields: (userId, tx) => publishCarriedFields(outboxRepo, userId, tx),
    // A blob it cannot open: a `profile.want` goes to the owner's devices.
    onKeyMissing: e => profileDistribution.onKeyMissing(e),
    // The server holds no profile of this account and the root is here: queued again, unless a
    // publish is on its way, a version was recorded, or the row has no name.
    onOwnNotPublished: async userId => {
      const outcome = await db.runInTransaction(tx =>
        reconcileOwnProfile(tx, userId, { outbox: outboxRepo, keys: profileKeyRepo }),
      );
      logger.info("profile.own_reconciled", { outcome: outcome.kind });
    },
    // A contact read live at a new version: the own-device keyring carries it to the siblings. Bound late: the keyring is built just below, before any pass runs.
    queueKeyring: async tx => {
      await profileKeyring.queuePublish(tx);
    },
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
  });
  const profileKeyring = new ProfileKeyring({
    selfUserId: () => opts.currentUserId ?? null,
    acts: () => membership.isMember(),
    rpc,
    db: labelledDb(db, "profiles"),
    keys: profileKeyRepo,
    outbox: outboxRepo,
    profileSync,
    // The last-read profiles ride the keyring: read from the rows, and a sibling's
    // newer one written through ProfileSync, the one writer of a peer's profile columns.
    snapshots: {
      listLocal: tx => {
        const self = opts.currentUserId;
        if (!self) throw new Error("[CompositionRoot] the keyring's snapshots need an account");
        return listOwnSnapshots(tx, self);
      },
      apply: (tx, snapshots) => profileSync.applySnapshots(tx, snapshots),
    },
    // The own row says `profile-keyring-unreadable` while the server's keyring cannot be read, and
    // stops saying it when it can — never over a state the profile itself holds.
    // An account with no keyring yet is its own fact for the hand-over notice (not "not read").
    keyringNone: (userId, epoch) =>
      db.runInTransaction(tx => ownHandoverRepo.keyringNone(userId, epoch, tx)),
    setUnreadable: async (userId, on) => {
      await db.runInTransaction(async tx => {
        const { rowsAffected } = on
          ? await tx.execute(
              `UPDATE users SET profile_state = ? WHERE user_id = ? AND profile_state IS NULL`,
              [PROFILE_KEYRING_UNREADABLE, userId],
            )
          : await tx.execute(
              `UPDATE users SET profile_state = NULL WHERE user_id = ? AND profile_state = ?`,
              [userId, PROFILE_KEYRING_UNREADABLE],
            );
        if (rowsAffected > 0) tx.emit("users_changed", { userId });
      });
    },
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
  });
  // A public group's members leave their card key for the group on the server, so a
  // newcomer reads every member's name with nobody's phone running (`GroupCards`).
  const groupCards = new GroupCards({
    selfUserId: () => opts.currentUserId ?? null,
    selfDeviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
    acts: () => membership.isMember(),
    rpc,
    db: labelledDb(db, "profiles"),
    cards: groupCardRepo,
    keys: profileKeyRepo,
    outbox: outboxRepo,
    archive: groupCrypto,
    queueKeyring: tx => profileKeyring.queuePublish(tx),
    profileSync,
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
    // The stack's own wait: it ends with the stack, so a read that waits for a key
    // never outlives it.
    sleep: ms => lifetime.wait(() => () => undefined, ms),
  });
  // WHAT A ROSTER LINK'S REMOVALS COMMIT TO: the account's stored
  // profile as THIS device verifies it through the reader rule, with its own root.
  const profileRemovalCommitment = (): Promise<ProfileAtRemoval> => {
    const userId = opts.currentUserId;
    if (!userId) throw new Error("[CompositionRoot] a removal's profile needs an account");
    return readVerifiedProfileCommitment({
      userId,
      rpc,
      ownRoot: async () => {
        const own = await profileKeyRepo.getOwnFresh(userId);
        return own ? { epoch: own.epoch, root: own.root } : null;
      },
      signerKey: profileSignerKey,
    });
  };
  // THE PROFILE-ROOT ESCROW: the key record an open R puts, the seal every new
  // epoch carries (verified against the recovery key this device's VERIFIED own roster commits
  // to), and the restore a recovered device runs once it is a member.
  // The `recovery_pub` this device's VERIFIED own roster commits to, or null while it holds
  // none: what every record an open R wrote is held against (the escrow key, the group keys).
  const ownRecoveryPubOf = async (userId: string): Promise<Uint8Array | null> => {
    const seen = await ownRosterRepo.find(userId, "fresh");
    if (!seen?.roster_blob || !seen.account_sig) return null;
    return parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig).recoveryPub;
  };
  const profileEscrow = new ProfileEscrow({
    selfUserId: () => opts.currentUserId ?? null,
    db,
    records: accountRecords,
    ownRecoveryPub: ownRecoveryPubOf,
    openingKeyStore: () => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("[CompositionRoot] the escrow's opening key needs an account");
      return keychainProfileEscrowOpenStore(rootId);
    },
    rpc,
    signerKey: profileSignerKey,
    nowMs: () => serverClock.nowMs(),
    // The opening key's purpose ends with a root held, or with this device's recovery ended.
    rootHeld: async userId => (await profileKeyRepo.getOwnFresh(userId)) !== null,
    recoveryEnded: async userId => {
      const row = await ownDeviceAdmissionRepo.find(userId, "fresh");
      return (
        row?.path === "recovery" &&
        (row.status === "cancelled" ||
          row.status === "stale" ||
          row.status === "device-limit" ||
          row.status === "stopped")
      );
    },
  });
  const profilePublisher = new ProfilePublisher({
    rpc,
    db,
    outbox: outboxRepo,
    keys: profileKeyRepo,
    keyring: profileKeyring,
    escrow: profileEscrow,
    // The roster version a publish names: this account's recorded verified head.
    rosterVersion: async userId => {
      const seen = await ownRosterRepo.find(userId, "fresh");
      if (!seen?.roster_blob || !seen.account_sig) {
        throw new Error("[CompositionRoot] a publish needs this account's verified roster");
      }
      return parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig).rosterVersion;
    },
    refreshOwnRoster: async () => {
      await refreshOwnRoster();
    },
    // The escrow key record has not reached this device (it is put while R is open, on another
    // device or before a reinstall): the account's records are listed again.
    requestRecordsPull: () =>
      lifetime.run(
        "profile.escrow_records_pull",
        () => accountRecords.listWhole("asked"),
        err => logStepFailure("profile.escrow_records_pull_failed", err),
      ),
    signerKey: profileSignerKey,
    deviceId: async () => {
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new DeviceIdentityPendingError("publish a profile");
      return identity.device_id;
    },
    ownerKeyMissing: userId => profileDistribution.ownerKeyMissing(userId),
    // An ordinary publish owes its holders a change notice, in the commit that lands its version,
    // and the devices the presence rule mails unasked (read before it, A2b); a rotation re-grants
    // the old epoch's holders in that commit.
    queueChangeNotices: (tx, e, unasked) => profileDistribution.queueChangeNotices(tx, e, unasked),
    changeNoticeTargets: userId => profileDistribution.changeNoticeTargets(userId),
    regrantNewEpoch: (tx, e) => profileDistribution.regrantNewEpoch(tx, e),
    signer: async () => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("[CompositionRoot] signing a profile needs an account");
      const identityRow = await devicePrekeySecretRepo.findIdentity();
      // Not yet provisioned (a signup's first publish): a named wait, held without an attempt.
      if (!identityRow) throw new DeviceIdentityPendingError("sign a profile");
      const identity = openDeviceIdentitySecret(
        identityRow.sealed_secret,
        await getWrapKey(rootId),
      );
      return {
        deviceId: identityRow.device_id,
        secretKey: ed25519FromSeed(identity.ed25519Seed).secretKey,
      };
    },
    // A first publish queued for the person found a profile there: the row draws it.
    onAlreadyPublished: () => profileSync.ownPublishSettled(),
    // The new key epoch's grants and the read of the result: ProfileDistribution
    // (grants) subscribes to this; the account's own row is read again either way.
    onProfilePublished: e => {
      // The publish settled: the own blob is read again, and the fields it held back laid.
      profileSync.ownPublishSettled();
      // A rotation wrote the keyring under the new root: read what it holds beyond this device's.
      if (e.rotated) profileKeyring.request("published");
      profileDistribution.onProfilePublished(e);
      // A new profile key: the card key each public group holds is the old one.
      if (e.rotated) groupCards.requestReconcile("profile-rotated");
      // And so is the key this account's slot in each private group carries.
      // MUTATION: not asked — the slot keeps the old epoch's key until the set next moves.
      if (e.rotated) rewriteStaleGroupSlots?.("profile-rotated");
    },
  });
  // The outbox's lifecycle guard is built later: work handed before it is, is not held.
  let holdWhilePreparing: ((name: string, work: Promise<void>) => void) | null = null;
  const profileDistribution: ProfileDistribution = new ProfileDistribution({
    selfUserId: () => opts.currentUserId ?? null,
    acts: () => membership.isMember(),
    selfDeviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
    db: labelledDb(db, "profiles"),
    keys: profileKeyRepo,
    // The unasked pass is the primary's (ProfileDistribution header): read from the verified
    // own roster this device holds, fresh.
    isPrimaryDevice: async () => {
      const userId = opts.currentUserId;
      const deviceId = (await devicePrekeySecretRepo.findIdentity())?.device_id;
      if (!userId || !deviceId) return false;
      return (await recordedPrimaryDeviceId(userId, { ownRoster: ownRosterRepo })) === deviceId;
    },
    // The scheduler's own rule on the very door source it plans through (`ports.doors`, what
    // `lateBoundPorts` hands it): one answer to "can this deposit be placed" and "where it is
    // placed". Before the relations are built it says so by name.
    depositDoor: depositDoorState(() => accountRelations?.ports.doors ?? null),
    relationsWired: () => whenRelationsWired(),
    mail: {
      outbox: outboxRepo,
      relationOf,
      // A want goes where its profile is read, but never to an account known only from the
      // messages it wrote: that relation is for reads alone.
      wantRelationOf,
      profileMailCarried,
      ownSeal: ownSealOf(directCrypto),
      readsIn: tx => {
        const selfUserId = opts.currentUserId;
        if (!selfUserId) throw new Error("[CompositionRoot] profile mail needs an account");
        return {
          selfUserId,
          selfDeviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
          ownKey: () => profileKeyRepo.getOwn(selfUserId, tx),
          audienceOf: async userId =>
            (await readAudience(tx, selfUserId, [userId])).get(userId) ?? null,
          pairCode: async () =>
            pairCodeAtSeq(
              await tx.get<PairCodeRow>(
                `SELECT invite_code, invite_code_seq, invite_code_awaited FROM user_settings WHERE user_id = ?`,
                [selfUserId],
              ),
            ),
          isIncognito: () => ownGhostTrailOn(tx, selfUserId),
        };
      },
      forgetGrant: (request, tx) => profileDistribution.forgetGrant(request, tx),
    },
    outbox: outboxRepo,
    directCrypto,
    rpc,
    profileSync,
    queueKeyring: async tx => {
      await profileKeyring.queuePublish(tx);
    },
    handover: ownHandoverRepo,
    siblingHandoverRefused: (deviceId, tx) => {
      const self = opts.currentUserId;
      if (!self) throw new Error("[CompositionRoot] a hand-over refusal needs an account");
      return groupLogStore.siblingHandoverRefused(self, deviceId, serverClock.nowMs(), tx);
    },
    // Not the device that hands over (or its group log not running yet): the root alone.
    onSiblingAsked: async deviceId =>
      siblingAskedByHandover ? siblingAskedByHandover(deviceId) : false,
    onRootArrived: () => {
      profileKeyring.request("root-arrived");
      groupCards.requestReconcile("root-arrived");
      // A sibling rotated: the slot this device wrote carries the epoch it left.
      rewriteStaleGroupSlots?.("root-arrived");
    },
    groupCards: { resolve: (ownerUserId, heldEpoch) => groupCards.resolve(ownerUserId, heldEpoch) },
    queueRotation: (userId, rotateFrom, tx) =>
      queueProfilePublish({ userId, fields: [], rotateFrom }, { outbox: outboxRepo }, tx),
    hasPendingPublish: userId => outboxRepo.hasUnsettledOp(PROFILE_PUBLISH_OP, userId),
    isIncognito: (userId, tx) => ownGhostTrailOn(tx ?? { get: db.getFresh.bind(db) }, userId),
    storePairCode: (code, seq, tx) => {
      const userId = opts.currentUserId;
      if (!userId) throw new Error("[CompositionRoot] a pair code needs an account");
      return userSettingsRepo.adoptServerPairCode(userId, code, seq, tx);
    },
    markOwnState: async (userId, state, reason) => {
      await db.runInTransaction(async tx => {
        await tx.execute(
          `UPDATE users SET profile_state = ?, profile_lost_reason = ? WHERE user_id = ?`,
          [state, reason, userId],
        );
        tx.emit("users_changed", { userId });
      });
    },
    escrow: profileEscrow,
    emit: (topic, payload) => emitter.emit(topic, payload),
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
    // A join request's grants, prepared under background time when the app is not on screen.
    holdBackgroundTime: (name, work) => holdWhilePreparing?.(name, work),
  });
  const joinRequestsOpened = new JoinRequestsOpened({
    selfUserId: opts.currentUserId ?? null,
    db,
    readAhead: userId => senderTrust.relationArrived(userId),
    administered: userIds => profileDistribution.requestsNowAdministered(userIds),
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    onFailure: err => logStepFailure("join_requests.opened_failed", err),
  });
  // A relation changed — a request, a membership, a block — or the pair code did:
  // the grants owed are derived again from the rows (ProfileDistribution header).
  const profileRelationOffs = [
    // A publish of this account refused for good: the fields it held back from the
    // own blob are laid now (a parked one still carries its fields: nothing to lay yet).
    emitter.on("outbox_op_failed", payload => {
      const p = payload as { op?: string; exhausted?: boolean } | undefined;
      if (p?.op === PROFILE_PUBLISH_OP && p.exhausted !== true) profileSync.ownPublishSettled();
    }),
    // A join request this device made was answered: the people it asked are granted first, from
    // here, whichever device of the account this is. Subscribed BEFORE `conversations_changed`,
    // which the same commit says next.
    emitter.on(JOIN_REQUEST_ANSWERED, payload => {
      const conversationId = (payload as { conversationId?: unknown } | undefined)?.conversationId;
      if (typeof conversationId === "string") {
        profileDistribution.onJoinRequestAnswered(conversationId);
      }
    }),
    emitter.on("conversations_changed", () =>
      profileDistribution.requestReconcile("conversations"),
    ),
    // Someone asked to join a group this account decides on (`join-request.created` applied),
    // judged again on what is committed and handled once per ask (`JoinRequestsOpened`): its
    // roster is read now, ahead of the card it is sending, and any of its mail that arrived
    // before the request and waited for a relation is judged again (`relationArrived`). A want
    // this account sent it under an earlier relation stops holding the next one back, and its
    // profile is read in full, so a missing key is asked for now (`requestsNowAdministered`,
    // one call per page); that want is the fallback for a card that does not come by itself.
    emitter.on(JOIN_REQUEST_OPENED, payload => joinRequestsOpened.opened(payload)),
    // WAITS RELEASED BY THEIR FACT (changes 1135, 1136). A burst of these events is ONE release:
    // the flusher takes the request on its next pass, behind its kick debounce
    // (`releaseOnNextPass`). Only rows waiting for that reason are freed, and where the event
    // names the account only its rows. No event announces a prekey publication: for a
    // recipient's (or the signer's) keys the roster events are a nudge, and the real bound is
    // the growing recheck floor plus the age cap that parks a wait older than the events horizon.
    // The event names a conversation: only mail to someone with a row in it looks again (a
    // join request that landed, a member let in or gone); a recipient still without a shared
    // conversation waits on (no attempt spent), and one owed nothing now is judged moot as it
    // is taken. A change in a conversation the recipient is not in changes nothing for it.
    // MUTATION: every such mail released — each participant write anywhere sends them all again.
    // The same for rows a projection wrote (a group log's members, a rejoin restored) and for
    // the admins kept for one of this account's join requests (a requester holds no row of them).
    // Coalesced per conversation by the flusher's release (one UPDATE per pass), so a burst of
    // projections is one release.
    ...[PARTICIPANTS_CHANGED, PARTICIPANT_ROWS_PROJECTED, JOIN_ADMINS_CHANGED].map(topic =>
      emitter.on(topic, payload => {
        const conversationId = (payload as { conversationId?: unknown } | undefined)
          ?.conversationId;
        if (typeof conversationId !== "string") return;
        outboxFlusher.releaseOnNextPass({
          reason: PROFILE_MAIL_NO_SHARED_CONVERSATION,
          op: PROFILE_MAIL_OP,
          payloadPath: "$.recipient_user_id",
          participantOf: conversationId,
        });
      }),
    ),
    // A peer's roster advanced: a device it lists may have published its keys by now, a hand-over
    // that found the member's roster behind can go on, and a profile signed by that account
    // can be read.
    emitter.on(PEER_ROSTER_ADVANCED, payload => {
      const userId = (payload as { userId?: string } | undefined)?.userId;
      if (!userId) return;
      outboxFlusher.releaseOnNextPass({
        reason: PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
        op: PROFILE_MAIL_OP,
        payloadPath: "$.recipient_user_id",
        value: userId,
      });
      outboxFlusher.releaseOnNextPass({
        reason: PROFILE_SIGNER_NOT_PUBLISHED,
        payloadPath: "$.user_id",
        value: userId,
      });
      outboxFlusher.releaseOnNextPass({
        reason: HANDOVER_RELEASED_BY.rosterAdvanced,
        op: ARCHIVE_HANDOVER_OP,
      });
    }),
    // This account's own roster was written (a device approved): its siblings' mail and its own
    // profile's signer look again.
    emitter.on("own_roster_written", () => {
      if (!opts.currentUserId) return;
      outboxFlusher.releaseOnNextPass({
        reason: PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
        op: PROFILE_MAIL_OP,
        payloadPath: "$.recipient_user_id",
        value: opts.currentUserId,
      });
      outboxFlusher.releaseOnNextPass({ reason: PROFILE_SIGNER_NOT_PUBLISHED });
    }),
    // Who is in which conversation moved — a request sent or answered, an invitation accepted, a
    // join request sent or approved: every participant writer says so on this one topic.
    emitter.on(PARTICIPANTS_CHANGED, () => profileDistribution.requestReconcile("participants")),
    // This account joined a public group, or its exception for one moved: its card
    // row there is owed, or owed no longer.
    emitter.on(PARTICIPANTS_CHANGED, () => groupCards.requestReconcile("participants")),
    // A send that minted an archive key says so only by the conversation moving.
    emitter.on("conversations_changed", () => groupCards.requestReconcile("conversations")),
    // A message or a reaction moved in a conversation: under Ghost Trail, this account's
    // own write placed in a public group lets its card show there (`writesChanged`
    // reads only the conversations it watches, and asks a pass only for an own write).
    emitter.on("messages_changed_global", (p?: { conversationId?: unknown }) =>
      groupCards.writesChanged(p?.conversationId),
    ),
    emitter.on("reactions_changed_global", (p?: { conversationId?: unknown }) =>
      groupCards.writesChanged(p?.conversationId),
    ),
    ...(opts.currentUserId
      ? [
          emitter.on(`blocked_changed:${opts.currentUserId}`, () =>
            profileDistribution.requestReconcile("blocks"),
          ),
          // A block made or lifted, by this account or of it, moves the tier its slot
          // carries in every private group it shares with that account. Only a block
          // this account made AND whose holder this device granted rotates the key
          // (`settleHolders`); every other case reaches the slot from here.
          // MUTATION: not asked — a co-member that blocked this account goes on reading
          //   its full key from the slot written before the block.
          emitter.on(`blocked_changed:${opts.currentUserId}`, () =>
            rewriteStaleGroupSlots?.("blocks"),
          ),
        ]
      : []),
    // A device of this account approved here is handed the keys by the account's hand-over
    // (`GroupLogDuties.handOverToNewSiblings`, on the recorded head): owed until the device can
    // take them, retried, durable. Sending them at the approval itself was refused
    // `no-device` (the device had no signed prekey yet) and never owed again.
    // This account's verified roster lost a device — removed here or by a sibling, erased by
    // Forget, pruned for disuse: it held the root, so the epoch is taken back at once. Observed where the roster change is recorded (reviewOwnRoster), whichever
    // device made it.
    emitter.on(OWN_ROSTER_LOST_DEVICE, () => profileDistribution.onOwnDeviceRemoved()),
    // Ghost Trail was turned off: what the presence rule sends by itself is owed now.
    emitter.on(PROFILE_INCOGNITO_CHANGED, () =>
      profileDistribution.requestReconcile("incognito-changed"),
    ),
    // Ghost Trail on: the rows that name this account in its public groups come
    // down. Off: they are owed again.
    emitter.on(PROFILE_INCOGNITO_CHANGED, () => groupCards.requestReconcile("incognito-changed")),
    // A device joined or left an account we hold a relation with: it is owed (or no longer owed)
    // a grant now, not at the next message.
    emitter.on(PEER_ROSTER_ADVANCED, () => profileDistribution.requestReconcile("holder-roster")),
    // A peer's roster advanced: a device of theirs this phone is in a call with may have been
    // removed. The call drops it now, by name: the gateway no longer
    // closes a removed device's cap sockets, so this rule is the line.
    emitter.on(PEER_ROSTER_ADVANCED, payload => {
      const userId = (payload as { userId?: string } | undefined)?.userId;
      if (!userId) return;
      void import("@/calling/managers/CallManager")
        .then(m => m.peekCallManager()?.peerRosterAdvanced(userId))
        .catch((err: unknown) => logStepFailure("call.peer_roster_check_failed", err, {}));
    }),
    // A holder's doors changed (one opened): a holder the pass found door-less is granted now,
    // not at the next message — the door state is in the pass's signature.
    emitter.on(DOORS_CHANGED, payload => profileDistribution.doorsChanged(payload?.userId)),
    // This device became (or stopped being) the primary: the unasked pass is the primary's, so
    // it starts or stops now, not at the next message.
    emitter.on(OWN_PRIMARY_MOVED, () => profileDistribution.requestReconcile("primary")),
    emitter.on("profile_pair_code_changed", () => {
      lifetime.run(
        "profile.pair_code_to_siblings",
        () => profileDistribution.sendPairCodeToAll(),
        err => logStepFailure("profile.pair_code_to_siblings_failed", err),
      );
    }),
  ];
  const unwireProfileRelations = (): void => profileRelationOffs.forEach(off => off());
  const unwireProfileWanted = emitter.on(PROFILE_WANTED, () => profileSync.requestBare());
  // Another device of this account wrote the keyring: read it and merge what this one lacks.
  const unwireKeyringUpdated = emitter.on(KEYRING_UPDATED, () => profileKeyring.request("event"));
  const unwireProfileSibling = emitter.on(PROFILE_SIBLING_UPDATED, () => {
    const me = opts.currentUserId;
    if (me) profileSync.request([me], "sibling-updated");
  });
  // The screens' reads that were answered "not yet" (a tier asked before the session was bound)
  // are told the device acts now, and ask again (`DEVICE_ACTING`). A tier read that failed while
  // the session was not in fact bound (the server refused it, a rebind followed) is no answer to
  // keep through that: it is dropped first, so the re-ask reaches the server.
  // MUTATION: not emitted — a cold start's tier badges stay hidden until some later sync.
  // MUTATION: the failed reads kept — the re-ask after a rebind is answered from the failure.
  const unwireActingNews = membership.onAdmitted(() => {
    subscriptionService.forgetFailedReads();
    emitter.emit(DEVICE_ACTING);
  });
  // A device that starts to act AFTER its connection came up has had its first look skipped.
  const unwireProfileAdmitted = membership.onAdmitted(() => {
    profileSync.requestBare();
    profileKeyring.request("admitted");
    profileDistribution.requestReconcile("admitted");
    groupCards.requestReconcile("admitted");
    // A member with no profile root (a recovery) restores it now, never only when the own sync
    // reaches "no key".
    profileDistribution.restoreOwnRootIfMissing("admitted");
  });
  // A look that ended without the root (the escrow's fetch failed, offline at the admission) has
  // no other trigger: it is asked again when the connection comes back and when the app returns.
  // Each look is one escrow read at most, and none while one runs.
  const unwireOwnRootReconnect = rpc.onStateChange((state: string) => {
    // `acting`: not beside a push wake's pull; the release's admission asks it.
    if (state === "connected" && membership.acting()) {
      profileDistribution.restoreOwnRootIfMissing("connected");
      // What a pass could not finish while the connection was down (a join request's grant
      // whose admins' rosters were being read) is looked at again: a remembered pass costs one
      // signature read.
      profileDistribution.requestReconcile("connected");
    }
  });
  const unwireOwnRootForeground = onAppStanding(edge => {
    if (edge === "return" && membership.isMember()) {
      profileDistribution.restoreOwnRootIfMissing("foreground");
    }
  });
  // THE DELIVERY PLANE'S TRANSPORT: the scheduler the flusher
  // hands every `dm.*` row to, the door sockets, and the mailbox puller with its
  // pipeline. The seams the DM content, doors and records packages implement are
  // passed here; until they are, each throws NotWiredError by name.
  const deliveryUserId = opts.currentUserId;
  if (!deliveryUserId) {
    throw new Error(
      "[CompositionRoot] the delivery plane runs for an account, and none is signed in",
    );
  }
  // THE ACCOUNT'S TOKENS: intro tokens a first contact pays
  // with and lookup tokens a private lookup pays with, issued blind on the
  // account's socket and held sealed under the account's wrap key. One wallet
  // per account; refilled when the account goes live.
  const tokenWallet = new LocalTokenWallet({
    userId: deliveryUserId,
    namespace: ENV.NAMESPACE_ID,
    issue: request => rpc.invoke("intro.issue", request),
    tier: async () => {
      const { subscriptionService } =
        await import("@/features/subscription/services/SubscriptionService");
      return (await subscriptionService.resolveTier(deliveryUserId, { fresh: true })).tier;
    },
    sealer: wrapKeyTokenSealer(signedInRootIdOf(deliveryUserId)),
    db: labelledDb(db, "tokens"),
    now: () => serverClock.nowMs(),
  });
  const introTokenLedger = new IntroTokenLedger(tokenWallet);
  // THE GROUP LOG'S ACCOUNT-WIDE HALF: its token wallet (write and
  // read tokens of the server's day, issued blind through `log.issue`), its projection store,
  // and the `R`-derived publics of the `group-keys` record (owner keys are the held owner
  // roots', read by the log itself). They exist from the stack's start: `R` is opened during onboarding and during a
  // recovery, before this device serves the account. The log itself runs once it serves it
  // (`buildRelations`).
  const groupLogRootId = signedInRootIdOf(deliveryUserId);
  const glogWallet = new GlogTokenWallet({
    userId: deliveryUserId,
    namespace: ENV.NAMESPACE_ID,
    issue: request => rpc.invoke(GLOG_ISSUE_OP, request),
    sealer: wrapKeyTokenSealer(groupLogRootId),
    db,
    now: () => serverClock.nowMs(),
    random: secureUnitRandom,
    sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
    pause: pauseOnLifetime(lifetime),
    // The work never rejects (the wallet says its failure by name); the handler is the job
    // scope's contract, reached only if that ever changes.
    background: (label, work) =>
      lifetime.run(label, work, err =>
        logStepFailure("glog_wallet.background_threw", err, { label }),
      ),
  });
  const groupLogStore = new GroupLogStore();
  // The record is held against the verified own roster's recovery key on every read.
  const groupKeysSource = new GroupKeysSource({
    records: accountRecords,
    accountId: deliveryUserId,
    ownRecoveryPub: () => ownRecoveryPubOf(deliveryUserId),
  });
  const glogWayBackStore = keychainGlogWayBackStore(groupLogRootId);
  const groupLogFacade = makeGroupLogFacade({
    selfUserId: deliveryUserId,
    ownRecoveryPub: () => ownRecoveryPubOf(deliveryUserId),
    db,
    records: accountRecords,
    store: groupLogStore,
    groupKeys: groupKeysSource,
    wayBack: glogWayBackStore,
    nowMs: () => serverClock.nowMs(),
  });
  // The record laid (this device's put, or a sibling's arriving): read again.
  const unwireGroupKeysRecord = emitter.on(GROUP_KEYS_RECORD_CHANGED, () => {
    lifetime.run(
      "glog.group_keys_reload",
      () => groupKeysSource.reload(),
      err => logStepFailure("glog.group_keys_reload_failed", err),
    );
  });
  // What a pull opened while the person is not looking at the app is owed its
  // notification (the deposit push names nothing, so the device
  // composes from what it opened). Only the Android build posts from JS (the
  // ntfy module); iOS composes in its notification service extension.
  // Android posts in front too: `main` showed a message of ANOTHER chat while
  // the app was open and held back only the chat on screen. That one chat is the
  // native composer's call (`WakeComposer.isViewing`: the app in front AND the
  // conversation `ChatScreen` reported through `setNtfyActiveConversation`), read
  // at the moment of the post, so "in front" here is only "this build never
  // posts from JS".
  const openedTeller = new OpenedTeller({
    // Its reads go ahead of the write lane's queue (`LocalDb.freshReadsAhead`): a wake's page is
    // told the moment it committed, not after the reconnect's catch-up queued behind it (posted 8 s after its rows landed).
    db: db.freshReadsAhead("notify"),
    selfUserId: deliveryUserId,
    inFront: () => Platform.OS !== "android",
    post: (n, options) =>
      postNtfyOpenedMessage(
        deliveryUserId,
        n.conversationId,
        n.messageId,
        n.kind,
        n.roomConversationId,
        n.senderUserId,
        {
          personName: n.personName,
          groupName: n.groupName,
          roomName: n.roomName,
          update: options.update,
        },
      ),
  });
  // A private group's invitation is told by name: its row is deleted by the follow, so no
  // interval of rows holds it (`openedTeller.ts`). A command, so a coalescing batch keeps its id.
  emitter.declareCommand(GROUP_INVITATION_LAID_IN);
  const unwireInvitationLaidIn = emitter.on(GROUP_INVITATION_LAID_IN, payload => {
    const { conversationId, inviterUserId } =
      (payload as { conversationId?: unknown; inviterUserId?: unknown } | undefined) ?? {};
    if (
      typeof conversationId !== "string" ||
      conversationId === "" ||
      typeof inviterUserId !== "string" ||
      inviterUserId === ""
    ) {
      logger.error(
        "mailbox.invitation_laid_in_unnamed",
        new Error("group_invitation_laid_in names no conversation or no inviter"),
      );
      return;
    }
    openedTeller.invitationLaidIn(conversationId, inviterUserId);
  });
  // A chat this account read on another of its devices, applied here by a pull or the feed
  // (`ownReadLanded.ts`): its notifications go, every other chat's stay. A command, so a
  // coalescing batch keeps each chat's id.
  emitter.declareCommand(OWN_READ_LANDED);
  const unwireOwnReadLanded = emitter.on(OWN_READ_LANDED, payload => {
    const { conversationId } = (payload as { conversationId?: unknown } | undefined) ?? {};
    if (typeof conversationId !== "string" || conversationId === "") {
      logger.error("notify.read_chat_unnamed", new Error("own_read_landed names no conversation"));
      return;
    }
    lifetime.run(
      "notify.dismiss_read_chat",
      () =>
        dismissReadChatNotifications(conversationId, {
          platform: Platform.OS,
          dismissAndroid: dismissNtfyConversationNotifications,
          // Fetched when an iPhone dismisses, not at the top of the module: the service
          // pulls expo-device and the notification UI layer, which nothing else the
          // composition root builds needs (and which every spec that builds it, the
          // call handlers' among them, cannot load).
          dismissIos: async id => {
            const { PushNotificationService } = await import("@/services/PushNotificationService");
            return PushNotificationService.dismissNotificationsForConversation(id);
          },
        }),
      err => logStepFailure("notify.dismiss_read_chat_failed", err),
    );
  });
  // Missed calls another device of this account saw (`calls.seen`, `missedCallsSeen.ts`),
  // applied here by a pull — a quiet wake's included: those calls' notices go, and only those.
  // A command, so a coalescing batch keeps each apply's ids.
  emitter.declareCommand(MISSED_CALLS_SEEN_ELSEWHERE);
  const unwireMissedCallsSeen = emitter.on(MISSED_CALLS_SEEN_ELSEWHERE, payload => {
    const { callIds } = (payload as { callIds?: unknown } | undefined) ?? {};
    if (!Array.isArray(callIds) || !callIds.every(id => typeof id === "string")) {
      logger.error(
        "notify.missed_calls_seen_unnamed",
        new Error("missed_calls_seen_elsewhere names no calls"),
      );
      return;
    }
    lifetime.run(
      "notify.dismiss_missed_calls_seen",
      async () => {
        // Fetched when it runs, as the iPhone's chat remover above: the notice module pulls
        // expo-notifications, which the specs that build this root cannot load.
        const { dismissMissedCallNotices } = await import("@/calling/missedCallNotice");
        await dismissMissedCallNotices(new Set(callIds as string[]));
      },
      err => logStepFailure("notify.dismiss_missed_calls_seen_failed", err),
    );
  });
  // A ring another device of this account answered or declined (`call.ring-word`,
  // `ownRingWord.ts`), its rows already settled by the pull: a ring still sounding here
  // ends as answered or declined elsewhere, a ring end waiting for the word settles with it, and
  // a missed-call notice already posted for it goes. A command: each apply's call is kept.
  emitter.declareCommand(OWN_RING_WORD);
  const unwireOwnRingWord = emitter.on(OWN_RING_WORD, payload => {
    const said = ownRingWordOf(payload);
    if (!said) {
      logger.error("call.ring_word_unnamed", new Error("own_ring_word names no call"));
      return;
    }
    lifetime.run(
      "call.ring_word_landed",
      async () => {
        // Fetched when it runs, as the notice remover above: the call manager and the notice
        // module pull native modules the specs that build this root cannot load.
        const { peekCallManager } = await import("@/calling/managers/CallManager");
        await peekCallManager()?.ownWordArrived(said.callId, said.word);
        const { dismissMissedCallNotices } = await import("@/calling/missedCallNotice");
        await dismissMissedCallNotices(new Set([said.callId]));
      },
      err => logStepFailure("call.ring_word_landing_failed", err),
    );
  });
  // A request or an invitation posted before its person's name was known (a stranger's profile
  // comes through its door after the request) is named in place once it lands (`openedTeller.ts`).
  const unwireOpenedTellerPeople = emitter.on("users_changed", () => {
    lifetime.run(
      "mailbox.name_notifications",
      () => openedTeller.peopleChanged(),
      err => logStepFailure("mailbox.notification_naming_failed", err),
    );
  });
  // THE GROUP HALF OF THE TRANSPORT: the 0x20 wrap, and the open of a group
  // deposit. The head is C1's chosen chain, read through the deposit's own transaction.
  const groupMembership = makeGroupMembershipSource({ store: groupLogStore });
  // `GroupBodySealer` (step the sender chain ONCE for an act's plaintext, mint first when the
  // head moved): built with the relations like the opener below, because it needs this device's
  // id and the chain's local head. Until then a group send is a named `NotWiredError` on its
  // row (retried), never a drop and never a send under a key nobody holds.
  let groupBodySealer: GroupBodySealer | null = null;
  const groupSealerPort: GroupBodySealer = {
    seal: (tx, input) => {
      if (!groupBodySealer) throw new NotWiredError("the group body sealer");
      return groupBodySealer.seal(tx, input);
    },
  };
  // Built with the relations (it needs this device's id and the served keys); until then a
  // group deposit waits by name, as a DM deposit does through `lateBoundPorts`.
  let groupDepositOpener: Pick<DepositOpener, "open" | "reverify"> | null = null;
  const groupOpenerOf = (): Pick<DepositOpener, "open" | "reverify"> => {
    if (!groupDepositOpener) throw new NotWiredError("the group deposit opener");
    return groupDepositOpener;
  };
  // A held group copy's keys, built with the group stack below (its own key, its kept
  // keys, its rosters): a copy planned before it is a `NotWiredError`, never a copy owed nothing.
  let heldCopyKeysPort: HeldCopyKeys | null = null;
  const heldCopyKeysOf = (): HeldCopyKeys => {
    if (!heldCopyKeysPort) throw new NotWiredError("the held group copy keys");
    return heldCopyKeysPort;
  };
  const groupCopyKeyRepo = new GroupCopyKeyRepository();
  const peekKeyStoreOfAccount = async () => {
    const rootId = authStore.getState().rootId;
    if (!rootId) throw new Error("delivery: the peek key needs the signed-in seed");
    return keychainPeekKeyStore(rootId, await wrapKeyForProfiles());
  };
  // The keys this device's credential commits to, brought in line with it first, as every
  // reader of the stored keys does. One function: the deposit pipeline reads the ring
  // through it, and so does what is shared with the iPhone's notification extension. Held
  // between pages (`DeliveryKeyMemo`) until a renewal is adopted, the previous key's
  // retention, or another account.
  const deliveryKeyMemo = new DeliveryKeyMemo({
    accountOf: () => authStore.getState().rootId ?? null,
    nowMs: () => Date.now(),
    read: async () => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("delivery: the delivery keys need the signed-in seed");
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("delivery: this device holds no identity yet");
      const own = await ownDeviceCredentialRepo.find(identity.device_id, "fresh");
      if (!own) throw new Error("delivery: this device holds no credential of its own");
      return reconcileDeliveryKeysHeld(
        keychainDeliveryKeyStore(rootId, await wrapKeyForProfiles()),
        decodeCredential(fromBase64(own.credential)).deliveryKeysHash,
        Date.now(),
      );
    },
  });
  const readDeliveryKeys = (): Promise<DeliveryKeyRing> => deliveryKeyMemo.ring();
  // A renewal adopted (the one writer of the credential a ring is read under): the ring is read
  // again. A command, so it fires at the adoption's commit even inside a sync's coalescing batch:
  // a page between the two would hold the key the credential no longer commits to.
  // MUTATION: not invalidated — every deposit sealed to the renewed key is refused unopenable.
  emitter.declareCommand(OWN_CREDENTIAL_RENEWED);
  const unwireDeliveryKeyRenewed = emitter.on(OWN_CREDENTIAL_RENEWED, () =>
    deliveryKeyMemo.invalidate("credential-renewed"),
  );
  // THIS DEVICE'S PEEK KEY (iPhone notification extension): minted once, sealed under the
  // account's wrap key; its public half goes with `mailbox.register`, its seed to the extension.
  const peekKeeper = new PeekKeeper({
    read: async () => (await peekKeyStoreOfAccount()).read(),
    write: async seed => (await peekKeyStoreOfAccount()).write(seed),
    erase: async () => (await peekKeyStoreOfAccount()).erase(),
  });
  // A 1:1 call's frames: the pipeline hands the stored ones here, the mailbox
  // topic's `relay` wakes the relayed ones; the calling side attaches as their reader.
  const ownMailboxId = async (): Promise<string | null> =>
    (await new MailboxStateRepository(dbHandle).current())?.mailbox_id ?? null;
  const callInbox = new CallInbox({
    deliveryKeys: readDeliveryKeys,
    ownMailboxId,
    // The rings a headless pull kept for the app, handed on at the attach.
    heldRings: new HeldCallRingRepository(dbHandle),
  });
  // The delivery plane is stopped once: by an ended account's writers' stop or by the quiesce,
  // whichever comes first, and the other waits on the same run.
  let deliveryStopped: Promise<void> | null = null;
  let unwireDeliveryUnlock: () => void = () => {};
  const stopDelivery = (): Promise<void> => {
    unwireDeliveryUnlock();
    return (deliveryStopped ??= delivery.dispose());
  };
  // The wrap key for a page of deposits, a turn of seals or a page of device mail: read before
  // the batch's first transaction, wiped after it. The session store's own account's, never the
  // one signed in when the batch begins.
  const holdDeliveryWrapKey: WrapKeyHold = work => directCrypto.holdWrapKey(work);
  const delivery = wireDelivery({
    calls: callInbox,
    group: {
      sealer: makeGroupDepositSealer({
        selfUserId: deliveryUserId,
        selfDeviceId: async () => {
          const identity = await devicePrekeySecretRepo.findIdentity();
          if (!identity) throw new Error("delivery: this device holds no identity yet");
          return identity.device_id;
        },
        // A removed device deposits nothing, as the DM seal refuses.
        refuseIfStopped: tx => refuseIfThisDeviceStopped(ownRosterRepo, deliveryUserId, tx),
      }),
      opener: {
        open: (input, tx) => groupOpenerOf().open(input, tx),
        reverify: (input, tx) => groupOpenerOf().reverify(input, tx),
      },
      // A group message that waited on its key past its first ask: the sender device is asked
      // for it (`group.key-want`), in the wait's own transaction.
      keyWanted: (wait, tx) =>
        queueKeyWant(
          {
            chainFor: (conversationId, t) =>
              privateChainVerdict({ store: groupLogStore }, conversationId, t),
            waiting: new DepositWaitingRepository(dbHandle),
            outbox: outboxRepo,
            nowMs: () => serverClock.nowMs(),
            // The sender's chain of that epoch held here: the want asks for keys only.
            holdsChain: async (w, t) =>
              (await senderKeyRepo.find(
                w.groupId,
                w.senderUserId,
                w.senderDeviceId,
                w.epoch,
                t,
              )) !== null,
          },
          wait,
          tx,
        ).then(() => undefined),
      // A content copy is openable when delivered: its key owed in its jobs' transaction.
      heldCopyKeys: {
        oweCopies: (tx, payload, devices) => heldCopyKeysOf().oweCopies(tx, payload, devices),
      },
    },
    holdWrapKey: holdDeliveryWrapKey,
    // A deposit from a sender this device holds no roster of: a private group's co-member is
    // reached through the group (`reachSender`), whose adopted door makes the deposit due again.
    senderUnknown: senderUserId => {
      // A contact's deposit waits for a door of theirs: the door pass asks for one.
      // MUTATION: not wired — the deposit waits for the hourly pass.
      emitter.emit(DOOR_PASS_WANTED, { reason: "sender_waits" });
      lifetime.run(
        "glog.reach_sender",
        async () => {
          const runtime = groupLogStack?.runtime;
          if (!runtime) {
            logger.info("glog.reach_sender_unwired", {});
            return;
          }
          // The door it adopted makes the waiting deposit due again.
          if (await runtime.reachSender(senderUserId)) {
            emitter.emit(DOORS_CHANGED, { userId: senderUserId });
          }
        },
        err => logStepFailure("glog.reach_sender_failed", err),
      );
    },
    // A copy waits for a door (any kind): the account is reached through every live private group
    // listing it (`reachForAwaitingCopy`), whose adopted door makes the copy due again
    // (DOORS_CHANGED, emitted by the adoption's own transaction).
    peerCopyAwaitsDoor: userId => {
      // The door pass asks the contact for a door (or looks it up).
      emitter.emit(DOOR_PASS_WANTED, { reason: "copy_waits" });
      lifetime.run(
        "glog.reach_awaiting_copy",
        async () => {
          const runtime = groupLogStack?.runtime;
          if (!runtime) {
            logger.info("glog.reach_awaiting_copy_unwired", {});
            return;
          }
          // Sent again once when the app's suspension cut the call off: the copy waits
          // for this reach, and the return's own ask may have come before the
          // cut-off call failed.
          await rerunOnceIfInterrupted("glog.reach_awaiting_copy", () =>
            runtime.reachForAwaitingCopy(userId),
          );
        },
        err => logStepFailure("glog.reach_awaiting_copy_failed", err),
      );
    },
    // A carried roster proof advanced a sender's roster: the private groups listing the account
    // read their logs once for that advance.
    carriedRosterAdvanced: (senderUserId, rosterVersion) =>
      lifetime.run(
        "glog.read_on_roster_advance",
        async () => {
          const runtime = groupLogStack?.runtime;
          if (!runtime) {
            logger.info("glog.read_on_roster_advance_unwired", {});
            return;
          }
          await runtime.readOnRosterAdvance(senderUserId, rosterVersion);
        },
        err => logStepFailure("glog.read_on_roster_advance_failed", err),
      ),
    appState: () => AppState.currentState,
    // The signed prekey a held handshake names: read under this device's identity keys
    // at its filing, so the signed prekey purge keeps the pair until the handshake is judged.
    handshakeSignedPrekey: async envelope => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("delivery: reading a handshake needs the signed-in seed");
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("delivery: this device holds no identity yet");
      const secret = openDeviceIdentitySecret(identity.sealed_secret, await getWrapKey(rootId));
      return signedPrekeyNamedByEnvelope(envelope, {
        x25519Secret: secret.x25519Priv,
        mlkemSeed: secret.mlkemSeed,
      });
    },
    told: openedTeller,
    // The waiting deposits' retry runs only once the relations it judges through are built.
    relationsBuilt: () => accountRelations !== null,
    // A deposit that met an empty pool while the first doors are on their way stops its page
    // by name, and their landing pulls again (no keeper yet: no fill either).
    doorsComing: () => accountRelations?.runtime.doors.doorsComing() ?? false,
    arrivals,
    // The group log starts when the register's pull stored its first page: one start at a time.
    firstRoundEnded: () => runGroupLogStart(0),
    planeCount,
    // The start's timeline: the serving run's first pull ended, and where the write
    // connection's time went until then and in the thirty seconds after (`db.lane_summary`).
    firstPullEnded: () => {
      startupMark("first_pull_ended");
      if (!startupMeasuring()) return;
      db.summaryEnd("first_pull_ended");
      lifetime.after(30_000, () => db.summaryEnd("first_pull_ended_30s", true));
    },
    // The mailbox read to its end is what a retry waits for (the owed queue's old fact).
    drained: startedAtIso => noteRetryFact(SELF, "mailbox-drained", startedAtIso),
    // The clock the served keys cache stamps its reads with (`doorKeys.clock`): "read after the
    // page" is one clock's comparison.
    readClock: () => serverClock.nowMs(),
    db: dbHandle,
    rpc,
    emitter,
    outbox: outboxRepo,
    socketUrl: wsUrl,
    namespace: ENV.NAMESPACE,
    openSocket: url => new WebSocket(url) as unknown as DoorSocketLike,
    selfUserId: deliveryUserId,
    // The plane's decider answers nobody once this stack begins closing (`StackClosedError`): a
    // job still running ends at its next question, said as a shutdown.
    closing: () => lifetime.closing,
    selfDeviceId: async () => {
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("delivery: this device holds no identity yet");
      return identity.device_id;
    },
    // The keys this device's credential commits to, brought in line with it
    // first, as every reader of the stored keys does.
    deliveryKeys: readDeliveryKeys,
    // The public half of the device's peek key, sent with every `mailbox.register`.
    peekPublicKey: async () => (await peekKeeper.ensure()).publicKeyB64,
    // What the device keeps at rest of a delivery (a planned event, an opened
    // deposit waiting), sealed in the account's history like its own messages: to the inbox key while the device is locked, and opened only
    // while it is unlocked (`HistoryLockedError` otherwise: the caller waits).
    ownSeal: {
      seal: async bytes => historyVaultOf(signedInRootIdOf(deliveryUserId)).seal(bytes),
      open: async sealed =>
        historyVaultOf(signedInRootIdOf(deliveryUserId)).open(sealed, "kept delivery"),
    },
    // What a copy is signed and stamped with (the sender certificate): this
    // device's identity key, the account's roster head it has verified, and the
    // server's now — never the device clock.
    selfSealContext: async () => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("delivery: sealing needs the signed-in seed");
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("delivery: this device holds no identity yet");
      const roster = await ownRosterRepo.find(deliveryUserId, "fresh");
      if (!roster) throw new Error("delivery: this device holds no verified roster of its own");
      const secret = openDeviceIdentitySecret(identity.sealed_secret, await getWrapKey(rootId));
      return {
        deviceSigningKey: ed25519KeyPairFromSeed(secret.ed25519Seed).secretKey,
        ownRosterVersion: roster.roster_version,
        serverNowMs: serverClock.nowMs(),
      };
    },
    maxAttempts: OUTBOX_MAX_ATTEMPTS,
    backoffMs: OUTBOX_BACKOFF_MS,
    // Bound late: the flusher is built below and kicked only once it runs.
    kickOutbox: () => outboxFlusher.kick(),
    // The own-copy runner steps nothing while the account's socket is down.
    connected: () => rpc.getConnectionState() === "connected",
    // A message version records the device and session each copy was sealed
    // on, in the seal's transaction: a contact's retry is answered from it.
    addressed: messageAddressedDeviceRepo,
    introTokens: introTokenLedger,
    // Answered through the relations once this device's identity builds them.
    ports: lateBoundPorts(() => accountRelations?.ports ?? null),
  });
  // The next read of this device's mailbox, for a late ring's notice (`noticeLateMissedCall`): a
  // pull is asked for while the device acts (one running reads once more), so the wait is the
  // pull's, not the bound's.
  // A device not registered yet reads nothing; its register pull settles the wait. The stack's end
  // ends the wait (`lifetime.wait`).
  // MUTATION: no pull asked — a late ring on a device already caught up waits out the bound.
  const waitForMailboxRead = async (
    boundMs: number,
    orRunning: boolean,
  ): Promise<"read" | "failed" | "bound" | "ended"> => {
    let outcome: "read" | "failed" | "bound" | "ended" = "bound";
    await lifetime.wait(done => {
      const off = delivery.puller.onNextRead(
        o => {
          outcome = o === "stopped" ? "ended" : o;
          done();
        },
        { orRunning },
      );
      // As the connect pull: a push wake pulls by its own way, and its pull's tip or the
      // stack's end settles the wait.
      if (membership.acting()) void delivery.puller.pullSaid("late_ring");
      return off;
    }, boundMs);
    return outcome === "bound" && lifetime.closing ? "ended" : outcome;
  };
  // The late rings' notices, jobs of this stack (`lateMissedNotices.ts`).
  const lateNotices = lateMissedNotices({
    lifetime,
    mailboxRead: (boundMs, orRunning) => waitForMailboxRead(boundMs, orRunning),
    stillUnseen: callId => db.runInTransaction(tx => callHistoryRepo.isUnseenMissed(callId, tx)),
    appActive: () => AppState.currentState === "active",
    onFailure: err => logStepFailure("call.missed_notice_late_failed", err),
  });
  // What met the closed vault, at its opening (`historyReopenWork.ts`), armed by the refusal:
  // the kept events that waited to be opened are due on both of the pipeline's lanes, and the
  // outbox's rows that waited to open a value of the history go on its next pass. Both once per
  // process too: an earlier one may have left them. Unwired with the delivery plane's stop.
  const deliveryVault = historyVaultOf(signedInRootIdOf(deliveryUserId));
  const offKeptDeliveries = registerReopenJob(REOPEN_JOBS.keptDeliveries, {
    run: () => delivery.pipeline.historyUnlocked(),
    stillOpen: () => deliveryVault.isOpen(),
    armed: true,
  });
  const offHistoryWaits = registerReopenJob(REOPEN_JOBS.historyWaits, {
    run: () => {
      // The own copies apart from their rows that met the closed vault, beside the rows.
      delivery.scheduler.historyUnlocked();
      return outboxFlusher.releaseOnNextPass({ reason: HISTORY_LOCKED_REASON });
    },
    stillOpen: () => deliveryVault.isOpen(),
    armed: true,
  });
  unwireDeliveryUnlock = () => {
    offKeptDeliveries();
    offHistoryWaits();
  };
  let mailboxServed = false;
  const mailboxServedWaiters = new Set<() => void>();
  let awayMark: NotificationMark | null = null;
  const takeAwayMark = (why: string) =>
    lifetime.run(
      "mailbox.away_mark",
      async () => {
        awayMark = await notificationMark(db);
      },
      err => logStepFailure("mailbox.away_mark_failed", err, { why }),
    );
  // At the start, before any pull: what a cold start's first pull lays in is new.
  takeAwayMark("start");
  const mailboxNotifications = {
    awayMark: () => awayMark,
    posted: () => openedTeller.posted(),
    pull: () => delivery.puller.pull("push"),
    // MUTATION: pulled during a push wake — a second pull runs beside the wake's.
    pullForRingWord: () => {
      if (membership.acting()) void delivery.puller.pullSaid("ring_word");
    },
    passesSettled: () => delivery.passesSettled(),
    // A push wake's own way to the pull (`wakePull.ts`): the kept mailbox, once the
    // records were listed here; else the serving run goes first.
    wakePull: () =>
      wakePull({
        listed: () => accountRecordRepo.listedOnce(),
        keptMailbox: async () => (await new MailboxStateRepository(dbHandle).current()) !== null,
        buildRelations: async () => {
          await buildRelations();
        },
        pull: () => delivery.puller.pull("push"),
      }),
    serving: () => mailboxServed && membership.isMember(),
    whenServing: (budgetMs: number): Promise<boolean> =>
      mailboxServed
        ? Promise.resolve(true)
        : new Promise<boolean>(resolve => {
            const settle = (served: boolean) => {
              clearTimeout(timer);
              mailboxServedWaiters.delete(onServed);
              resolve(served);
            };
            const onServed = () => settle(true);
            const timer = setTimeout(() => settle(false), budgetMs);
            mailboxServedWaiters.add(onServed);
          }),
  };
  // What the pull opens is told by the puller itself, for every reason it runs
  // (`openedTeller`): a wake only asks for a pull.
  const pullForWake = (reason: "wake" | "push") => void delivery.puller.pullSaid(reason);
  // A `relay` wake carries a call's frame (`mailbox.relay`): the call inbox opens it,
  // and nothing is pulled for it (it is never stored).
  syncEngine.routeWakes(delivery.wakeTopic, event =>
    event.type === "relay" ? void callInbox.relayed(event.data) : pullForWake("wake"),
  );
  // The account's records root, from which every ring key derives.
  const ringRecordsRoot = keptRecordsRoot(() =>
    opts.currentUserId ? signedInRootIdOf(opts.currentUserId) : null,
  );
  // The ring keys and the mailbox, derived again only when the active contacts or the mailbox
  // changed (`ringDirectory.ts`): what the directory writes and the call service opens with.
  const ringDirectory = ringDirectoryReader({
    selfUserId: deliveryUserId,
    contacts: async () =>
      (await listContacts(accountRecordRepo, ["active"])).map(c => ({
        peerUserId: c.peerUserId,
        generation: c.contact.generation,
        state: c.contact.state,
        stateAt: c.contact.state_at,
      })),
    mailboxId: ownMailboxId,
    withRoot: work => ringRecordsRoot.withRoot(work),
    now: () => Date.now(),
  });
  const relationPorts = () => {
    if (!accountRelations) throw new RelationsNotWiredError();
    return accountRelations.ports;
  };
  const callDoors = new CallOverDoors({
    selfUserId: deliveryUserId,
    selfDeviceId: async () => {
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("call: this device holds no identity yet");
      return identity.device_id;
    },
    doors: {
      openDoorFor: (peer, o) => relationPorts().doors.openDoorFor(peer, o),
      ownDoor: () => relationPorts().doors.ownDoor(),
      markClosedNow: (peer, doorId) =>
        db.runInTransaction(tx => relationPorts().doors.markClosed(peer, doorId, tx)),
    },
    targets: {
      devicesOf: (userId, door, o) => relationPorts().targets.devicesOf(userId, door, o),
      targetOf: (userId, deviceId, door, o) =>
        relationPorts().targets.targetOf(userId, deviceId, door, o),
    },
    // A call's frames: the person is in the call.
    pool: doorCallerFor(delivery.pool, "interactive", "contact"),
    peerRingKey: peer => peerRingKey(db, peer),
    ringKeys: async () => (await ringDirectory.read()).keys,
    ownRingKey: () =>
      ringRecordsRoot.withRoot(
        root => handedRingKey(root, deliveryUserId, OWN_RING_KEY_GENERATION).key,
      ),
    ownMailboxId,
    aead: nativeRingAead,
  });
  // A GROUP CALL ON ANONYMOUS SEATS: the device's pool of call caps, the seat ops on
  // the anonymous call-cap sockets (the door sockets' pool, keyed by the cap's token: never the
  // account's own socket), the judge of the veto round, its ledger and the local history.
  // The device's TURN caps, minted with the call caps; TURN credentials are minted on
  // their sockets alone (TurnService: relay only, a credential per call, a named refusal).
  const turnCapStore = new TurnCapStore({ db, now: () => serverClock.nowMs() });
  const callCapPool = new CallCapPool({
    db,
    rpc,
    turnCaps: turnCapStore,
    // A call ringing or live here: the 1:1 or group call the signaling holds, or the one the
    // call manager seated from a push before any frame came.
    callUnderway: async () => {
      if (callInbox.hasCall()) return true;
      const { peekCallManager } = await import("@/calling/managers/CallManager");
      return peekCallManager()?.isInCall() ?? false;
    },
    now: () => serverClock.nowMs(),
  });
  const turnService = new TurnService({
    caps: turnCapStore,
    socket: {
      // A TURN cap's socket takes `turn.credentials` alone (rpc-router); the pool frames the name.
      callWithToken: (token, op, payload) =>
        doorCallerFor(delivery.pool, "interactive", "cap").callWithToken(
          token,
          op as unknown as DoorOp,
          payload,
        ),
    },
    logger,
    now: () => serverClock.nowMs(),
  });
  const groupCallSeats = new GroupCallSeats({
    pool: callCapPool,
    socket: {
      // The pool's `DoorOp` names the door ops; a call cap's socket takes the seat ops alone
      // (rpc-router `callCapSocketOps`), and the pool only frames the name it is given.
      callWithToken: (token, op, payload) =>
        doorCallerFor(delivery.pool, "interactive", "cap").callWithToken(
          token,
          op as unknown as DoorOp,
          payload,
        ),
    },
  });
  const blockedEitherWay = async (userId: string): Promise<boolean> => {
    const self = deliveryUserId;
    const [a, b, c, d] = await Promise.all([
      blockRepo.isUserBlocked(self, userId),
      blockRepo.isCallBlocked(self, userId),
      blockRepo.isUserBlocked(userId, self),
      blockRepo.isCallBlocked(userId, self),
    ]);
    return a || b || c || d;
  };
  const groupCalls: GroupCallKit = {
    seats: groupCallSeats,
    judge: {
      // On the WRITE connection, as the ring's judge reads (`CallSignaling.freshRecords`): a
      // party's seat is judged on a relation the user may have changed a moment ago.
      isActiveContact: async userId => {
        const contact = await readContact({ get: (sql, args) => db.getFresh(sql, args) }, userId);
        return contact?.state === "active" && contact.doors_from_peer.length > 0;
      },
      hasRingKey: async userId => (await peerRingKey(db, userId)) !== null,
      blockedEitherWay,
      ownTierCert: async () => {
        const cert = await tierCertService?.ownCert();
        return cert ? { encoded: encodeTierCertB64(cert), paid: isPaidTier(cert.tier) } : null;
      },
      paidCertOf: (encoded, userId) => {
        let cert: TierCert;
        try {
          cert = decodeTierCertB64(encoded);
        } catch {
          // A certificate that does not read is no paid tier: the caller refuses by name.
          return false;
        }
        return (
          cert.userId === userId &&
          isPaidTier(cert.tier) &&
          verifyTierCert(cert, pinnedTierKey(ENV.NAMESPACE_ID), serverClock.nowMs()).ok
        );
      },
    },
    vetoLedger: db,
    history: {
      record: view =>
        db.runInTransaction(tx =>
          groupCallRepo.applyView(view, new Date().toISOString(), tx, deliveryUserId),
        ),
      endOwnPart: (callId, reason) =>
        db.runInTransaction(tx =>
          groupCallRepo.endOwnPart(callId, deliveryUserId, reason, new Date().toISOString(), tx),
        ),
      forget: callId => db.runInTransaction(tx => groupCallRepo.deleteLocal(callId, tx)),
    },
    contacts: async () =>
      (await listContacts(accountRecordRepo, ["active"])).map(c => c.peerUserId),
    // The pull's own settling: an answer waits for it (MeshCalls.heldRing), and every
    // caller that does not wait says its failure.
    pull: () => delivery.puller.pull("push"),
    now: () => Date.now(),
  };
  // THE CONTENT PLANE: the planners of the content ops and the appliers of
  // the content events, registered for this stack (the transport's teardown
  // clears the registry).
  for (const [op, planner] of dmContentPlanners({
    messageRepo,
    reactionRepo,
    pinRepo: messagePinRepo,
    outbox: outboxRepo,
    directCrypto,
    now: () => Date.now(),
  })) {
    registerDmOp(op, planner);
  }
  for (const [type, applier] of dmContentAppliers({
    infra: () => ownInfra(),
    selfUserId: () => deliveryUserId,
  })) {
    registerDmEvent(type, applier);
  }
  // The private groups' content plane: the six `grp.*` planners and the six
  // content appliers, beside the DM's.
  registerGroupContentPlane({
    planners: {
      messageRepo,
      reactionRepo,
      pinRepo: messagePinRepo,
      outbox: outboxRepo,
      directCrypto,
      now: () => Date.now(),
      groupSealer: groupSealerPort,
      membership: groupMembership,
      // Every message and edit of a private group carries its author's card key.
      ownCardKey: tx => profileDistribution.ownCardKey(tx),
    },
    appliers: {
      infra: () => ownInfra(),
      membership: groupMembership,
      selfUserId: deliveryUserId,
      onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),
    },
  });
  // THE RELATIONS AND DOORS, with the transport's ports that need this
  // device's identity: built once the device serves the account (its identity
  // exists then), before its mailbox is read. Until then each port and
  // `infra.relations` refuse by name.
  const servedKeys = new ServedKeysCache();
  const servedRosters = new ServedRosterVerifier({
    selfUserId: deliveryUserId,
    db,
    peerTrust: peerTrustRepo,
    sessions: ratchetSessionRepo,
    revokedIds: rosterRevokedIdRepo,
    clock: serverClock,
  });
  const afterCommit = makeAfterCommit(emitter, lifetime);
  storeMessageCardKey = async (senderUserId, key, tx) => {
    const outcome = await profileDistribution.receiveMessageCardKey(senderUserId, key, tx);
    // Only a key that was stored has anything to do after the commit: a message whose key
    // is already held queues no job.
    if (!outcome.stored) return;
    afterCommit.afterCommit(tx, async () => outcome.after(), "profile.message_card_key");
  };
  let accountRelations: AccountRelations | null = null;
  // The door pool's fill at the start and its retries (`poolFill.ts`): what the keeper's gate
  // for a person's request, accept or unblock waits on while the first doors are minted.
  /** `pool_ready` was marked in this start (`startFull` sets it back). */
  let poolReadyMarked = false;
  const poolFill = new PoolFill({
    ensurePool: () => {
      const relations = accountRelations;
      if (!relations) throw new NotWiredError("DoorKeeper (the relations)");
      return relations.runtime.doors.ensurePool();
    },
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    after: (ms, fn) => lifetime.after(ms, fn),
    isMember: () => membership.isMember(),
    closing: () => lifetime.closing,
    now: () => Date.now(),
    owedChanged: () => accountRelations?.runtime.doors.poolChanged(),
    ready: () => {
      // The start's first doors, once a start: the door pass lands a fill on every pass after.
      // MUTATION: marked at every landing — the timeline says `pool_ready` at every door pass.
      if (!poolReadyMarked) {
        poolReadyMarked = true;
        startupMark("pool_ready");
      }
      // A page stopped at the empty pool while these doors were on their way: read again now,
      // not at the next wake or minute.
      // MUTATION: not asked — the request that stopped the page waits for the next pull.
      if (delivery.pipeline.takeStoppedForDoors()) void delivery.puller.pullSaid("doors");
      // An accept whose requeue met the empty pool goes now.
      const keeper = accountRelations?.runtime.doors;
      if (keeper) {
        lifetime.run(
          "doors.deferred_accepts",
          () => keeper.retryDeferredAccepts(),
          err => logStepFailure("doors.deferred_accepts_failed", err),
        );
      }
    },
  });
  // The group log: built with the relations, started when the device serves the
  // account (`startGroupLog`), torn down with them (`stopGroupLog`). A `grp.log-append` row the
  // outbox claims before then waits here (as a `dm.*` row waits for the relations).
  let groupLogStack: GroupLogStack | null = null;
  let startGroupLog: (() => Promise<void>) | null = null;
  let stopGroupLog: (() => void) | null = null;
  /**
   * The group log's held-invitation pass (`GroupLogRuntime.heldInvitationsPass`), run on the
   * socket's connect and a return from the background while the log is started (a follow lost with its socket waited for the next daily read).
   */
  let groupLogInvitationPass: ((reason: string) => void) | null = null;
  const groupLogWaiters = new Set<(stack: GroupLogStack | null) => void>();
  const whenGroupLogWired = (): Promise<GroupLogStack | null> =>
    groupLogStack
      ? Promise.resolve(groupLogStack)
      : new Promise<GroupLogStack | null>(resolve => groupLogWaiters.add(resolve));
  const settleGroupLogWaiters = (stack: GroupLogStack | null): void => {
    for (const settle of [...groupLogWaiters]) settle(stack);
    groupLogWaiters.clear();
  };
  /**
   * Start the group log; a start that failed (the own roster chain not read: offline, a
   * gateway starting) is said by name, the rows that waited go back to PENDING, and it is
   * tried again after a backoff bounded at 30 minutes, for as long as the stack runs.
   */
  let groupLogStarting = false;
  const runGroupLogStart = (attempt: number): void => {
    // One start at a time: an ask while one runs, or once attached, joins it. Two asks close
    // together (the pull's first round, a retry) built two stacks.
    // MUTATION: no guard — two starts both pass `startGroupLog`'s check and build two stacks.
    if (groupLogStarting || groupLogStack) return;
    groupLogStarting = true;
    lifetime.run(
      "glog.start",
      async () => {
        try {
          await startGroupLog?.();
        } finally {
          groupLogStarting = false;
        }
        if (groupLogStack) startupMark("glog_attached");
      },
      err => {
        logStepFailure("glog.start_failed", err, { attempt });
        settleGroupLogWaiters(null);
        if (lifetime.closing || !startGroupLog) return;
        const delay = Math.min(30 * 60_000, 30_000 * 2 ** attempt);
        setTimeout(() => {
          if (!lifetime.closing && startGroupLog && !groupLogStack) runGroupLogStart(attempt + 1);
        }, delay);
      },
    );
  };
  // The account's groups' services, built with the relations (`buildRelations`).
  let senderKeyRehander: SenderKeyRehander | null = null;
  let tierCertService: TierCertService | null = null;
  /** The pinned tier key, or null when the build pins none (`pnpm tier-keys`): named, never "Free". */
  const tierKeyOrNull = (): Uint8Array | null => {
    try {
      return pinnedTierKey(ENV.NAMESPACE_ID);
    } catch (err) {
      if (err instanceof TierKeyError && err.code === "TIER_KEY_NOT_PINNED") return null;
      throw err;
    }
  };
  let relationsBuilding: Promise<AccountRelations> | null = null;
  // A `dm.*` row the outbox claims before this device's relations exist waits
  // for them here. The outbox starts at go-live and the relations are built
  // when the device is admitted, so a row left from the last run was handed to
  // a transport with nothing behind it: "DoorSource is not wired", logged as an
  // error, and the row sent to backoff. Ended with `false`
  // at shutdown (the row stays INFLIGHT and is revived at boot) and when
  // `mailbox.serving` fails (the row goes back to PENDING, `deliveries.run`).
  const relationsWaiters = new Set<(wired: boolean) => void>();
  const whenRelationsWired = (): Promise<boolean> =>
    accountRelations
      ? Promise.resolve(true)
      : new Promise<boolean>(resolve => relationsWaiters.add(resolve));
  const settleRelationsWaiters = (wired: boolean): void => {
    for (const settle of [...relationsWaiters]) settle(wired);
    relationsWaiters.clear();
  };
  /** The serving run has begun and not failed: its first step builds the relations. */
  let servingBegun = false;
  /** The account's start ran (`startFull`), and whether its socket can still bring anything. */
  const startSocket = new StartSocket();
  const relationsComing = (): boolean =>
    servingBegun || startSocket.comingWith(rpc.getConnectionState());
  // Registered before any waiter's handler: the waiters read `coming` after this saw the change.
  // A person's door gate reads again too: offline, no fill lands.
  const unwireStartSocket = rpc.onStateChange(state => {
    startSocket.seen(state);
    accountRelations?.runtime.doors.poolChanged();
  });
  const whenRelationsComingNow = (untilMs: number): Promise<boolean> =>
    whenRelationsComing(
      {
        wired: () => accountRelations !== null,
        coming: relationsComing,
        onWired: settle => {
          relationsWaiters.add(settle);
          return () => relationsWaiters.delete(settle);
        },
        onStateChange: changed => rpc.onStateChange(() => changed()),
        now: () => Date.now(),
        after: (ms, fn) => {
          const timer = setTimeout(fn, ms);
          return () => clearTimeout(timer);
        },
      },
      untilMs,
    );
  const relationsOf = (): RelationsRuntime => {
    if (!accountRelations) throw new RelationsNotWiredError();
    return accountRelations.runtime;
  };
  /**
   * A door read a background job starts at boot (a contact's profile, a handle's tag) waits for
   * the relations to be wired instead of failing `relations-not-wired` (the
   * first profile pass after every boot logged `profile.door_read_failed` as an error and the
   * handle checks were not answered). Not wired at all (the stack is closing): refused by name.
   */
  const wiredRelationsOf = async (): Promise<RelationsRuntime> => {
    if (!(await whenRelationsWired())) throw new RelationsNotWiredError();
    return relationsOf();
  };
  // Development builds only: what the door keeper asks of the write connection (its fresh reads,
  // its transactions, the own roster's reads), said per door pass (`doors.pass_counts`). A person's
  // act through the keeper during a pass is counted with it.
  const doorTurns = { ownRoster: 0, fresh: 0, transactions: 0 };
  const buildRelations = (): Promise<AccountRelations> => {
    relationsBuilding ??= (async () => {
      const identity = await devicePrekeySecretRepo.findIdentity();
      if (!identity) throw new Error("[CompositionRoot] the relations need this device's identity");
      const deviceId = identity.device_id;
      const isPrimary = async () =>
        (await recordedPrimaryDeviceId(deliveryUserId, { ownRoster: ownRosterRepo })) === deviceId;
      const publisher = new DirectoryPublisher({
        userId: deliveryUserId,
        deviceId,
        directory: {
          namespace: ENV.NAMESPACE_ID,
          invoke: anonymousDirectoryInvoke,
          tokens: tokenWallet,
        },
        records: accountRecords,
        signAsThisDevice: message => signAsThisDevice(message),
        db,
        outbox: outboxRepo,
        emitter,
      });
      const doorsDb = __DEV__
        ? countingTurns(labelledDb(dbHandle, "doors"), doorTurns)
        : labelledDb(dbHandle, "doors");
      const keeper = new DoorKeeper({
        db: doorsDb,
        records: accountRecords,
        // Its own handle on the records, over the keeper's database (whose turns a development
        // build counts): the same wiring in every build.
        recordList: new AccountRecordRepository(doorsDb),
        rpc,
        outbox: outboxRepo,
        selfUserId: deliveryUserId,
        deviceId,
        isPrimary: async () => {
          if (__DEV__) doorTurns.ownRoster++;
          return isPrimary();
        },
        // Any device whose records are current keeps the doors once the primary is late
        // (`dutyHere`).
        recordsCurrent: () => accountRecords.current(),
        introTokensSpare: reserve => findIntroDoorByName.spare(reserve),
        wantsDoor: async peerUserId =>
          (await new DepositJobRepository(dbHandle).awaitsDoorFor(peerUserId)) ||
          (await new DepositWaitingRepository(dbHandle).heldUnknownFrom(peerUserId)),
        ghostTrailOn: tx => ownGhostTrailOn(tx, deliveryUserId),
        republishDirectory: async () => {
          await publisher.republish();
        },
        recordsRoot: ringRecordsRoot,
        heldPeerRosterVersion: async (peerUserId, tx) =>
          (await peerTrustRepo.findRoster(peerUserId, tx))?.roster_version ?? null,
        peerRosterDeviceIds: async (peerUserId, tx) => {
          const r = await peerTrustRepo.findRoster(peerUserId, tx);
          if (!r) return null;
          return new Set(
            parseRosterBlob(r.roster_blob, r.account_sig, r.cosig).devices.map(d => d.deviceId),
          );
        },
        // The devices the verified own roster lists: an own or intro door of any other is dead.
        ownDeviceIds: async tx => {
          if (__DEV__ && !tx) doorTurns.ownRoster++;
          const seen = await ownRosterRepo.find(deliveryUserId, tx ?? "fresh");
          if (!seen?.roster_blob || !seen.account_sig) return null;
          const link = parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig);
          return new Set(link.devices.map(d => d.deviceId));
        },
        // Both of the above from one fresh read: what a door pass asks once at its start.
        ownStanding: async () => {
          if (__DEV__) doorTurns.ownRoster++;
          const seen = await ownRosterRepo.find(deliveryUserId, "fresh");
          if (!seen?.roster_blob || !seen.account_sig)
            return { primary: false, ownDeviceIds: null };
          const link = parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig);
          return {
            primary: link.primaryDeviceId === deviceId,
            ownDeviceIds: new Set(link.devices.map(d => d.deviceId)),
          };
        },
        timing: { doorEpochMs: DOOR_EPOCH_MS },
        serverNowMs: () => serverClock.nowMs(),
        serverTimeMeasured: () => serverClock.measured(),
        fillDueInMs: () => poolFill.dueInMs(),
        connected: () => rpc.getConnectionState() === "connected",
        wait: (arm, timeoutMs) => lifetime.wait(arm, timeoutMs),
        closing: () => lifetime.closing,
      });
      // C3's door reads go out on the transport's door sockets: presence and profiles, which
      // can wait.
      const backgroundDoors = doorCallerFor(delivery.pool, "background", "contact");
      const doorCalls = {
        call: <Res>(door: KeeperDoor, op: DoorOp, payload: Record<string, unknown>) =>
          backgroundDoors.call(transportDoorOf(door), op, payload) as Promise<Res>,
      };
      // A friend made by QR is verified on both sides (as on main): the scanner
      // after its check of the QR, the shown side when the scanner's fingerprint
      // in the request matches the identity it pinned (requestDm.ts). One writer.
      const markFriendVerified = async (peerUserId: string): Promise<boolean> => {
        const self = await selfIdentity();
        if (!self) {
          logger.warn("friend_qr.verify_unavailable", { reason: "no-self-identity" });
          return false;
        }
        await verifyPeer(
          { peerUserId, self, nowIso: new Date(serverClock.nowMs()).toISOString() },
          { db, peerTrust: peerTrustRepo },
        );
        logger.info("friend_qr.verified", {});
        return true;
      };
      const relation: IncomingRequestDeps = {
        db,
        records: accountRecords,
        outbox: outboxRepo,
        doors: keeper,
        selfUserId: deliveryUserId,
        isBlocked: (tx, peer) => isPersonBlocked(tx, peer),
        // The contact rule's own side: this account's tier, read through `tx`.
        ownTier: tx => tierWithin(tx, deliveryUserId),
        // A new request waits behind the account's publish while the server holds no profile.
        ownPublishToFollow: tx =>
          ownPublishToFollow(tx, deliveryUserId, { outbox: outboxRepo, keys: profileKeyRepo }),
        // The request shows who is asking, the accept who accepted: one
        // grant per device of the peer's roster this device holds verified (read
        // before the request through their door, or the reply door before an
        // accept), each the child of the request's or accept's own row.
        queueProfileGrant: async (tx, peerUserId, parentOutboxId, opts) => {
          const roster = await heldRosterOf(
            { heldRoster: (userId: string, via: Tx) => peerTrustRepo.findRoster(userId, via) },
            peerUserId,
            tx,
          );
          if (!roster) {
            // Not read through a door yet: no device to grant to. Said; the
            // grant goes when the roster is held (the reconcile's audience).
            logger.warn("profile.relation_grant_no_roster", {});
            return;
          }
          await profileDistribution.queueRelationGrant(
            tx,
            peerUserId,
            parentOutboxId,
            roster.devices.map(d => d.deviceId),
            { ownCode: opts?.ownCode === true },
          );
        },
        peerTrust: peerTrustRepo,
        // Recorded in the request's own transaction: own identity read under it.
        friendVerification: {
          selfIdentity: tx => selfIdentity(tx),
          nowIso: () => new Date(serverClock.nowMs()).toISOString(),
        },
      };
      const heldRosters = {
        heldRoster: (userId: string, tx: Tx) => peerTrustRepo.findRoster(userId, tx),
      };
      // This account's identity as a safety number reads it: the friend
      // QR's fingerprint, and the verification a matched code records.
      const selfIdentity = (via?: Tx) =>
        loadSelfIdentity(
          {
            userId: deliveryUserId,
            rootId: authStore.getState().rootId,
            accountPublicKey: getSelfAccountPublicKey,
            ownRoster: ownRosterRepo,
          },
          via,
        );
      const doorKeys = {
        selfUserId: deliveryUserId,
        caller: delivery.pool,
        verifier: servedRosters,
        // This account's siblings: judged against its own roster, held verified
        // by its own review — never pinned or held as a peer's.
        ownKeys: async (devices: unknown) =>
          verifyOwnServedKeys(
            {
              selfUserId: deliveryUserId,
              ownRoster: async () => {
                const row = await ownRosterRepo.find(deliveryUserId, "fresh");
                return row?.roster_blob && row.account_sig
                  ? parseRosterBlob(row.roster_blob, row.account_sig, row.cosig)
                  : null;
              },
              selfAccountPublicKey: async () => (await sharedDirectConfig()).selfAccountPublicKey,
              clock: serverClock,
            },
            devices,
          ),
        refreshOwnRoster,
        cache: servedKeys,
        afterRosterVersion: async (userId: string) =>
          userId === deliveryUserId
            ? ((await ownRosterRepo.find(userId, "fresh"))?.roster_version ?? 0)
            : (await heldChainOf(userId, { peerTrust: peerTrustRepo })).afterVersion,
        introTokenFor: (door: HeldDoor) => introTokenLedger.take(door.doorId),
        introTokenRefused: (door: HeldDoor, token: IntroToken, code: string) =>
          introTokenLedger.refused(door.doorId, token, code),
        clock: serverClock,
      };
      const rosters = makeSenderRosters({
        ...doorKeys,
        doors: transportDoorSource(keeper),
        closeDoorNow: (peerUserId, doorId) => keeper.markClosedNow(peerUserId, doorId),
        tokens: delivery.pool,
        // A held deposit's sender read meeting the vanished account's door: its proof judged as
        // every door's is (the `account.vanishing` was dropped unjudged).
        // `peerVanished` is built below; a read happens only once the stack runs.
        accountVanished: (userId, proof) => peerVanished.vanished({ userId, proof }),
      });
      // The sender's roster version this device holds, read through the deposit's `tx`: the DM
      // opener and the group opener judge a certificate against the same fact. With the deposit's
      // standing, the row its judge of the sending device read (`localMemberTrust`), not a
      // second read of it.
      const heldRosterVersionOf = async (
        userId: string,
        tx: Tx,
        standing?: DepositStanding,
      ): Promise<number | null> => {
        if (userId === deliveryUserId) {
          const read = () => ownRosterRepo.find(userId, tx);
          const own = standing ? await standing.heldRoster(tx, "own", userId, read) : await read();
          return own?.roster_version ?? null;
        }
        const read = () => peerTrustRepo.findRoster(userId, tx);
        const peer = standing ? await standing.heldRoster(tx, "peer", userId, read) : await read();
        return peer?.roster_version ?? null;
      };
      // The sender's roster is behind its certificate: its door is read again outside the
      // deposit's transaction, and what waited on it is asked again (`DOORS_CHANGED`).
      const onSenderRosterBehind = (userId: string): void => {
        lifetime.run(
          "delivery.roster_behind",
          async () => {
            // Raised only when what is held moved: an unchanged answer wakes nothing.
            if (await refreshBehindRoster(userId, rosters, servedKeys)) {
              emitter.emit(DOORS_CHANGED, { userId });
            }
          },
          err => logStepFailure("delivery.roster_refresh_failed", err),
        );
      };
      const signRequest = (payload: RetryRequestPayload) =>
        signRetryRequestDeposit(payload, {
          userId: deliveryUserId,
          loadDevice: async () => {
            const cosigner = await thisDeviceCosigner();
            return { deviceId, secretKey: cosigner.secretKey, suite: cosigner.credential.suite };
          },
          loadCredentialBytes: async () => (await thisDeviceCosigner()).credentialBytes,
          requestedAtIso: () => serverClock.issuedAtIso(1),
          deviceNowMs: () => Date.now(),
        });
      const thisDeviceCosigner = async () => {
        const rootId = authStore.getState().rootId;
        if (!rootId) throw new Error("[CompositionRoot] a retry request needs the signed-in seed");
        return loadThisDeviceCosigner(deviceId, {
          prekeySecrets: devicePrekeySecretRepo,
          ownCredential: ownDeviceCredentialRepo,
          wrapKey: await getWrapKey(rootId),
        });
      };
      const retry: ContactRetryDeps = {
        signRequest,
        landing: {
          selfDeviceId: deviceId,
          retries: messageRetryRepo,
          messages: messageRepo,
          isConversationClosed,
          directCrypto,
          writeDeps: {
            attachments: attachmentRepo,
            openState: messageOpenStateRepo,
            addressedDevices: messageAddressedDeviceRepo,
          },
        },
        answering: {
          selfUserId: deliveryUserId,
          selfDeviceId: deviceId,
          serverNowMs: () => serverClock.nowMs(),
          heldRoster: (userId, tx) => heldRosterOf(heldRosters, userId, tx),
          // A block is this account's record, read through the deposit's tx.
          blockedWith: (userId, tx) => blockedByRecord(tx, userId),
          presenceShared: (userId, tx) => presenceSharedWith(tx, deliveryUserId, userId),
          isMember: async (conversationId, userId, tx) =>
            isAcceptedRow(await participantRepo.find(conversationId, userId, tx)),
          conversationType: async (conversationId, tx) =>
            (await conversationRepo.findById(conversationId, tx))?.conversation_type ?? null,
          isConversationClosed,
          messages: messageRepo,
          addressedFor: (messageId, versionId, tx) =>
            messageAddressedDeviceRepo.forVersion(messageId, versionId, tx),
          openOwn: sealed => directCrypto.openOwn(sealed),
          answers: retryAnswerRepo,
          activeSessionId: async (userId, peerDeviceId, tx) =>
            (await ratchetSessionRepo.listForPeer(userId, tx)).find(
              r => r.peer_device_id === peerDeviceId && r.active === 1,
            )?.session_id ?? null,
          retireSession: (userId, peerDeviceId, tx) =>
            ratchetSessionRepo.retireActive(userId, peerDeviceId, tx),
          queue: retryAnswerQueue,
        },
        answered: () => outboxFlusher.kick(),
        retries: messageRetryRepo,
        closed: () => retryEvaluator.kick(),
      };
      // A VANISHED MEMBER LEAVES THE GROUP: the vanish flow's port to the private
      // groups — the groups' own pins judge a proof for an account this device holds no roster
      // for, and an admin device queues the removal of a verified vanish. The rules' context is
      // read when a removal is judged (`ruleContext` is built with the group flows below).
      const vanishedMembers: VanishedMembersPort = {
        judgeViaGroups: (tx, userId, st, links) =>
          judgeVanishViaGroups(
            { store: groupLogStore, nowMs: () => serverClock.nowMs() },
            tx,
            userId,
            st,
            links,
          ),
        queueVanishedRemovals: (tx, userId, groups) =>
          queueVanishedRemovals(
            {
              outbox: outboxRepo,
              store: groupLogStore,
              selfUserId: deliveryUserId,
              ruleContext: () => ruleContext(),
              now: () => serverClock.nowMs(),
            },
            tx,
            userId,
            groups,
          ),
      };
      const peerVanished = makePeerVanished({
        ...relation,
        rosters: heldRosters,
        rosterAt: (userId, links, version) => servedRosters.rosterAt(userId, links, version),
        vanishedMembers,
      });
      profilePeerVanished = peerVanished;
      const contactDeps: ContactDeliveryDeps = {
        ...relation,
        vanishedMembers,
        codec: dmEventCodec,
        doors: keeper,
        ownSeal: ownSealOf(directCrypto),
        historyOpen: () => historyVaultOf(signedInRootIdOf(deliveryUserId)).isOpen(),
        profile: profileDistribution,
        // The `account.vanishing` judge's roster: what a purge on the server's word kept for it
        // (`findRosterForVanish`), never the server's word itself.
        rosters: {
          heldRoster: (userId: string, tx: Tx) => peerTrustRepo.findRosterForVanish(userId, tx),
        },
        wallets: localWalletFacts(deliveryUserId, { deviceId, ownRoster: ownRosterRepo }),
        retry,
        privacyExceptions: privacyExceptionRepo,
        forgetTier: (userId: string) => subscriptionService.forgetTier(userId),
      };
      registerContactDelivery(deliveryRegistrar, contactDeps);
      // A request that never left this phone: the profile publish it waited behind was refused
      // for good (or is gone). It is closed as a refused request is, and the friend QR's screen
      // that follows it is told.
      // MUTATION: not closed — the request stays "sent" here for a month and nobody ever got it.
      profileRelationOffs.push(
        emitter.on("outbox_op_failed", payload => {
          const p = payload as { op?: string; code?: string; outboxId?: string } | undefined;
          if (p?.op !== DM_REQUEST_OP || !p.outboxId) return;
          if (p.code !== "PARENT_FAILED" && p.code !== "PARENT_MISSING") return;
          const outboxId = p.outboxId;
          lifetime.run(
            "dm_request.parent_failed_close",
            async () => {
              const row = await outboxRepo.findById(outboxId);
              if (!row) return;
              const closed = await db.runInTransaction(async tx => {
                const done = await closeRequestThatDidNotStand(contactDeps, row, tx);
                if (done) {
                  const body = JSON.parse(row.payload) as { body?: { conversation_id?: string } };
                  tx.emit("dm_request_settled", {
                    outboxId,
                    conversationId: body.body?.conversation_id,
                    outcome: "refused",
                  });
                }
                return done;
              });
              logger.info("dm_request.closed_with_its_parent", { closed });
            },
            err => logStepFailure("dm_request.parent_failed_close_failed", err),
          );
        }),
      );
      // A file's fresh fetch caps, asked of its author and answered after the
      // deposit committed (the mint is a network call: `capsWant.ts`).
      registerAttachmentCapsDelivery(deliveryRegistrar, {
        selfUserId: deliveryUserId,
        attachmentRepo,
      });
      // A part of the history keys an own device handed this one (`archiveKeysDelivery.ts`).
      registerArchiveKeysDelivery(deliveryRegistrar, {
        selfUserId: deliveryUserId,
        archiveKeys: archiveKeyRepo,
        handover: ownHandoverRepo,
        // The signed-in seed's wrap key: the one `groupCrypto` seals archive keys under.
        sealKey: async key => sealArchiveKeyBytes(key, await wrapKeyForProfiles()),
        now: () => new Date(),
      });
      // The account's missed calls seen on another of its devices (`missedCallsSeen.ts`).
      registerCallsSeenDelivery(deliveryRegistrar, {
        selfUserId: deliveryUserId,
        callHistoryRepo,
        groupCallRepo,
      });
      // A ring another device of this account answered or declined (`ownRingWord.ts`).
      registerOwnRingWordDelivery(deliveryRegistrar, {
        selfUserId: deliveryUserId,
        callHistoryRepo,
      });
      const answerCapsWant = capsAnswerer({
        db,
        outbox: outboxRepo,
        mintCaps: queuedUploads.caps.mintCaps,
        attachmentRepo,
        selfUserId: deliveryUserId,
        now: Date.now,
      });
      profileRelationOffs.push(
        emitter.on(CAPS_WANTED, payload =>
          lifetime.run(
            "attachment.caps_answer",
            async () => {
              const outcome = await answerCapsWant(
                payload as { attachmentId: string; askerUserId: string; refused: boolean },
              );
              logger.info("attachment.caps_answer", { outcome });
              outboxFlusher.kick();
            },
            err => logStepFailure("attachment.caps_answer_failed", err),
          ),
        ),
      );
      // A video's thumbnail is read when its row lands with caps, while they are good: a chat opened a week later draws it from here, and asks its author for
      // nothing (`prefetchThumbnail.ts`). One at a time: a pull that lands a page of videos
      // reads their frames one after another, never all at once.
      let thumbnailPrefetches: Promise<unknown> = Promise.resolve();
      // Read while the device was locked: kept here by id, and read again at the unlock.
      const thumbnailsAwaitingUnlock = new Set<string>();
      const prefetchThumbnailOf = (attachmentId: string, attempt = 0): void =>
        lifetime.run(
          "attachment.thumbnail_prefetch",
          async () => {
            // Loaded when a thumbnail is first read: the storage reader is not the stack's
            // to pull in at its build (the SDK client, NetInfo).
            const { heldVideoThumbnail, loadVideoThumbnail } =
              await import("@/services/videoThumbnail");
            const turn = thumbnailPrefetches.then(() =>
              prefetchThumbnail(attachmentId, {
                // On the write connection: the row was committed a moment ago.
                findById: id => db.runInTransaction(tx => attachmentRepo.findById(id, tx)),
                selfUserId: deliveryUserId,
                authorOf: async messageId =>
                  (await db.runInTransaction(tx => messageRepo.findById(messageId, tx)))
                    ?.sender_id ?? null,
                held: heldVideoThumbnail,
                load: a =>
                  loadVideoThumbnail(a, {
                    openAttachmentKey: k => directCrypto.openAttachmentKey(k),
                  }),
              }),
            );
            thumbnailPrefetches = turn.catch(() => undefined);
            try {
              logger.info("attachment.thumbnail_prefetch", { outcome: await turn });
            } catch (err) {
              // Locked (its key or its file is history): kept for the unlock, said by name.
              if (
                err instanceof HistoryLockedError ||
                (err instanceof PlainMediaError && err.code === "media.locked")
              ) {
                thumbnailsAwaitingUnlock.add(attachmentId);
                armReopenJob(REOPEN_JOBS.thumbnails);
                logger.info("attachment.thumbnail_prefetch", { outcome: "locked" });
                return;
              }
              // The storage's wait (a pin that has not reached this node yet): asked
              // again after the downloads' own waits, outside the one-at-a-time line; once they
              // are spent, the bubble reads it when it draws. Never an error.
              // MUTATION: thrown — a fresh video's thumbnail logs an ERROR for a wait.
              if (isStorageNotYetAvailable(err)) {
                const delayMs = NOT_YET_AVAILABLE_DELAYS_MS[attempt];
                logger.info("attachment.thumbnail_prefetch", {
                  outcome: "not_yet_available",
                  attempt: attempt + 1,
                  retryInMs: delayMs ?? null,
                });
                if (delayMs !== undefined)
                  lifetime.after(delayMs, () => prefetchThumbnailOf(attachmentId, attempt + 1));
                return;
              }
              throw err;
            }
          },
          // Waited out by the bubble when it draws: transport down, caps refused, a row erased.
          err =>
            logStepFailure("attachment.thumbnail_prefetch_failed", err, {
              transportDown: isTransportDown(err),
            }),
        );
      // A command, never coalesced: a sync batch flushes an
      // ordinary topic once with no payload, so a thumbnail made readable inside a
      // snapshot or an applied page reached this handler with no attachment id (a
      // TypeError, and every id after the first in the batch lost).
      // MUTATION: not declared — a batched readable thumbnail is never prefetched.
      emitter.declareCommand(ATTACHMENT_THUMBNAIL_READABLE);
      const thumbnailVault = historyVaultOf(signedInRootIdOf(deliveryUserId));
      const readThumbnailsAwaitingUnlock = () => {
        const waiting = [...thumbnailsAwaitingUnlock];
        thumbnailsAwaitingUnlock.clear();
        for (const attachmentId of waiting) prefetchThumbnailOf(attachmentId);
      };
      profileRelationOffs.push(
        emitter.on(ATTACHMENT_THUMBNAIL_READABLE, payload =>
          prefetchThumbnailOf((payload as { attachmentId: string }).attachmentId),
        ),
        // The thumbnails a locked phone could not read (their key and their file are history) are
        // read at the opening, while their caps are good: armed when one waits.
        registerReopenJob(REOPEN_JOBS.thumbnails, {
          run: readThumbnailsAwaitingUnlock,
          stillOpen: () => thumbnailVault.isOpen(),
        }),
      );

      // THE PRIVATE GROUPS: the flows over the group log, the sender-key carrier and
      // the tier certificates, registered in ONE place (`groupPlane.ts`) with the account's
      // identity, which exists from here on.
      const groupRootId = authStore.getState().rootId;
      if (!groupRootId) {
        throw new Error("[CompositionRoot] the private groups need the signed-in seed");
      }
      // The account identity's SIGNER, never its key pair: the plane lives
      // as long as the stack, and the identity's secret opens only unlocked. Every entry
      // the log signs unseals it at the signature and zeroes it; while the device is locked
      // a signing step waits by name (`AccountIdentityLockedError`: the writer holds its row
      // `HISTORY_LOCKED`, a rejoin waits for the unlock, a rejoin box is owed again).
      const groupAccountIdentity = await accountSignerOf(groupRootId);
      if (!groupAccountIdentity) {
        throw new Error(
          "[CompositionRoot] the private groups need this account's identity to sign",
        );
      }
      const groupWrapKey = await getWrapKey(groupRootId);
      const tierCertRepo = new TierCertRepository(dbHandle);
      const tierCerts = new TierCertService({
        rpc,
        repo: tierCertRepo,
        selfUserId: () => deliveryUserId,
        tierKey: () => pinnedTierKey(ENV.NAMESPACE_ID),
        now: () => serverClock.nowMs(),
        jobs: lifetime,
        // The service listens for `subscription_changed` payloads it narrows itself.
        emitter: {
          on: <P>(topic: string, handler: (payload: P) => void) =>
            emitter.on(topic, payload => handler(payload as P)),
        },
      });
      tierCertService = tierCerts;
      const stopTierCerts = tierCerts.start();
      // THE RULES' OUTSIDE FACTS. A private group's log admits no succession (the owner
      // deletes or hands over first), so the vanish check holds for no account: a succession
      // or a member's delete with a vanish proof is refused by every reader.
      const pinnedKeyOf = (userId: string): Uint8Array | null =>
        userId === deliveryUserId ? groupAccountIdentity.publicKey : null;
      const ruleContext = () => ({
        // A build with no tier key pinned (`pnpm tier-keys` not run): the rules that need a
        // certificate refuse by name; every other rule is judged as always.
        tierKey: tierKeyOrNull(),
        vanishProofHolds: makeVanishProofCheck(pinnedKeyOf),
      });
      // THE PAIR DOORS of the group log: over this account's door keeper, built here
      // so the flows can prove an invitee's roster through its 1:1 door.
      const pairDoors = new PairDoors({
        selfUserId: deliveryUserId,
        deviceId,
        doors: keeper,
        records: accountRecords,
        outbox: outboxRepo,
        // A group's reach, rejoin and leave proofs; a pair door's token came from a co-member.
        callWithToken: doorCallerFor(delivery.pool, "background", "carried").callWithToken,
        verifier: servedRosters,
        db,
        nowMs: () => serverClock.nowMs(),
        random: secureUnitRandom,
      });
      installGroupFlows({
        db,
        selfUserId: deliveryUserId,
        accountPublicKey: groupAccountIdentity.publicKey,
        store: groupLogStore,
        outbox: outboxRepo,
        log: async () => {
          const stack = await whenGroupLogWired();
          if (!stack) throw new GroupFlowsNotWiredError();
          return stack;
        },
        ruleContext,
        accountKeyOf: async userId => {
          if (userId === deliveryUserId) return groupAccountIdentity.publicKey;
          const pin = await peerTrustRepo.findAccountIdentity(userId, "fresh");
          if (!pin) throw new AccountKeyUnknownError(userId);
          return fromBase64(pin.account_public_key);
        },
        // The roster this device holds verified for the contact (refreshed through
        // the pair's door), else a `door.keys` read through that door now.
        verifiedRosterHead: async userId => {
          const held = await localMemberTrust(
            userId,
            {
              selfUserId: deliveryUserId,
              selfAccountPublicKey: groupAccountIdentity.publicKey,
              peerTrust: peerTrustRepo,
              ownRoster: ownRosterRepo,
            },
            "fresh",
          );
          if (held) {
            return { version: held.roster.rosterVersion, hash: rosterLinkHash(held.roster) };
          }
          return (await pairDoors.proveDoor(null, userId)).rosterHead;
        },
        certOf: async (userId, tx): Promise<TierCert | null> => {
          const row = await tierCertRepo.get(userId, tx);
          if (!row) return null;
          const key = tierKeyOrNull();
          if (!key) return null;
          const cert = decodeTierCertB64(row.blob);
          return verifyTierCert(cert, key, serverClock.nowMs()).ok ? cert : null;
        },
        records: accountRecords,
      });
      const groupSenderKeys = new SenderKeyStore(senderKeyRepo, groupRootId);
      const groupSealerConfig = await sharedDirectConfig();
      const groupBodySealerDeps: GroupBodySealerDeps = {
        keys: groupSenderKeys,
        selfUserId: deliveryUserId,
        selfDeviceId: deviceId,
        refuseIfStopped: tx => refuseIfThisDeviceStopped(ownRosterRepo, deliveryUserId, tx),
        chainFor: (conversationId, tx) =>
          privateChainVerdict({ store: groupLogStore }, conversationId, tx),
        serverClock,
        nowIso: () => new Date(serverClock.nowMs()).toISOString(),
        trust: {
          selfAccountPublicKey: groupSealerConfig.selfAccountPublicKey,
          peerTrust: peerTrustRepo,
          ownRoster: ownRosterRepo,
        },
        senderKeyRecipients: senderKeyRecipientRepo,
        groupMessageKeys: groupMessageKeyRepo,
        outbox: outboxRepo,
        sealKeyBytes: key => sealArchiveKeyBytes(key, groupWrapKey),
        sealSenderKeyCopy: copy => sealSenderKeyCopy(copy, groupWrapKey),
        freshChainMaterial: () => {
          requireHealthyRng();
          return { chainKey: randomBytes(32), signingSeed: randomBytes(32) };
        },
        newDistributionId: generateUUID,
        // A key recipient with no roster here: its trust is asked for once this transaction
        // has committed; what lands re-hands the key (`senderKeyRehander`, PEER_ROSTER_ADVANCED).
        // A private group's co-member this device holds no door from is reached through the
        // group's own pair doors (`groupKeyTrustWanted`); the rest by the
        // relation road.
        trustWanted: groupKeyTrustWanted({
          afterCommit: afterCommit.afterCommit,
          runtime: async () => (await whenGroupLogWired())?.runtime ?? null,
          relationRoad: async userId => {
            const { refreshPeerTrustCoalesced } =
              await import("@/presentation/hooks/peerTrustRefreshGate");
            await refreshPeerTrustCoalesced(userId);
          },
          run: (label, work, onError) => lifetime.run(label, work, onError),
        }),
      };
      groupBodySealer = makeGroupBodySealer(groupBodySealerDeps);
      const rehander = makeSenderKeyRehander({
        ...groupBodySealerDeps,
        // The whole repository: a roster review forgets the refusals it settles (`peerReviewed`).
        senderKeyRecipients: senderKeyRecipientRepo,
        db,
        conversationIds: () => senderKeyRepo.listOwnConversationIds(deliveryUserId, deviceId),
      });
      senderKeyRehander = rehander;
      // A door arrived for a user, or its roster landed: a member who was not addressable (no
      // roster) or whose copy waited for a contact door is handed the key now, with no send.
      const stopRehand = wireSenderKeyRehand({
        emitter,
        rehander,
        run: (label, work) =>
          lifetime.run(label, work, err =>
            logStepFailure("groupCrypto.rehand_failed", err, { label }),
          ),
      });
      heldCopyKeysPort = makeHeldCopyKeys({
        selfUserId: deliveryUserId,
        selfDeviceId: deviceId,
        chainFor: (conversationId, tx) =>
          privateChainVerdict({ store: groupLogStore }, conversationId, tx),
        trustOf: (userId, tx) =>
          localMemberTrust(
            userId,
            { selfUserId: deliveryUserId, ...groupBodySealerDeps.trust },
            tx,
          ),
        keys: groupSenderKeys,
        recipients: senderKeyRecipientRepo,
        messageKeys: groupMessageKeyRepo,
        entitlements: groupCopyKeyRepo,
        outbox: outboxRepo,
        nowMs: () => serverClock.nowMs(),
      });
      const oneShotKeys = new GroupMessageOneShotKeyRepository();
      groupDepositOpener = makeGroupDepositOpener({
        selfUserId: deliveryUserId,
        selfDeviceId: deviceId,
        groups: {
          sealer: groupSealerPort,
          opener: makeGroupPayloadOpener({
            keys: groupSenderKeys,
            nowIso: () => new Date(serverClock.nowMs()).toISOString(),
            // A message behind a re-handed chain opens with its author's one-shot key.
            oneShot: oneShotKeys,
            openKey: sealed => openArchiveKeyBytes(sealed, groupWrapKey),
          }),
          membership: groupMembership,
        },
        servedKeys,
        clock: serverClock,
        heldRosterVersion: heldRosterVersionOf,
        onRosterBehind: onSenderRosterBehind,
        ownSeal: ownSealOf(directCrypto),
      });
      const groupLogInbox = new GroupLogControlInbox({
        db,
        nowMs: () => serverClock.nowMs(),
        noteHeldNotice: (c, tx) =>
          noteHeldNoticeReceipt(
            { store: groupLogStore, receiptKeys: () => pinnedGlogReceiptKeys(ENV.NAMESPACE_ID) },
            c,
            tx,
          ),
        // The serving run's first page starts the group log; a push wake's pull has none behind.
        attachFollows: () => servingBegun,
      });
      const keyParks = new DepositWaitingRepository(dbHandle);
      registerGroupControlPlane({
        carrier: {
          openSelfSealed: sealed => openSenderKeyCopy(sealed, groupWrapKey),
          openMessageKey: sealed => openArchiveKeyBytes(sealed, groupWrapKey),
          recipients: senderKeyRecipientRepo,
          nowIso: () => new Date().toISOString(),
          keys: groupSenderKeys,
          selfUserId: deliveryUserId,
          // The group log's LOCAL membership, never the server's: this runs inside the
          // deposit's transaction.
          chainFor: (conversationId, tx) =>
            privateChainVerdict({ store: groupLogStore }, conversationId, tx),
          // A key that came before the group's first read is parked, not refused.
          noStateYet: (conversationId, tx) =>
            privateNoStateYet({ store: groupLogStore }, conversationId, tx),
          noStateParks: {
            count: (senderUserId, except, tx) =>
              keyParks.countNoStateKeyParks(tx, senderUserId, except),
            drop: (conversationId, sender, epoch, tx) =>
              keyParks.dropNoStateKeyPark(tx, conversationId, sender, epoch),
          },
          onProfileGrant: (bytes, session, tx) =>
            profileDistribution.receiveDistributedGrant(bytes, session, tx, deviceId),
          // A key bound to a membership this device has not read yet: the log is read once the
          // deposit's transaction commits; the kept key is applied again when the
          // head moves (`GROUP_LOG_HEAD_MOVED`, `wireDelivery.ts`).
          askForState: async (conversationId, _from, tx) => {
            const room = await tx.get<{ parent_group_id: string }>(
              `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
              [conversationId],
            );
            const group = room?.parent_group_id ?? conversationId;
            afterCommit.afterCommit(
              tx,
              async () => {
                const stack = groupLogStack;
                if (!stack) return;
                lifetime.run(
                  "glog.read_for_key",
                  () => stack.runtime.readForKey(group),
                  err => logStepFailure("glog.read_for_key_failed", err),
                );
              },
              "glog.read_for_key",
            );
          },
          keyLanded: conversationId => {
            keyAsker.collected(conversationId);
            requestKeyReconcile(conversationId, { immediate: true });
          },
          afterCommit: (tx, work) =>
            afterCommit.afterCommit(tx, async () => work(), "group.sender_key_landed"),
          // A member device asking for this device's current key (`group.key-want`, Part B).
          keyWant: {
            selfUserId: deliveryUserId,
            selfDeviceId: deviceId,
            chainFor: (conversationId, tx) =>
              privateChainVerdict({ store: groupLogStore }, conversationId, tx),
            trustOf: (userId, tx) =>
              localMemberTrust(
                userId,
                { selfUserId: deliveryUserId, ...groupBodySealerDeps.trust },
                tx,
              ),
            keys: groupSenderKeys,
            recipients: senderKeyRecipientRepo,
            nowMs: () => serverClock.nowMs(),
            afterCommit: (tx, work) => afterCommit.afterCommit(tx, work, "group.key_want_answer"),
            rehandAnswering: (conversationId, device) =>
              rehander.rehandAnswering(conversationId, device),
            messageKeys: groupMessageKeyRepo,
            answers: groupCopyKeyRepo,
            outbox: outboxRepo,
          },
          // The author's answer: the keys of the messages that waited, stored one-shot; and
          // a held copy's keys, unasked, from an accepted member's own device.
          messageKeys: {
            oneShot: oneShotKeys,
            chainFor: (conversationId, tx) =>
              privateChainVerdict({ store: groupLogStore }, conversationId, tx),
            sealKey: key => sealArchiveKeyBytes(key, groupWrapKey),
            nowMs: () => serverClock.nowMs(),
          },
        },
        flows: {
          rt: () => groupFlowsOf(),
          privacyExceptions: privacyExceptionRepo,
        },
        contactPlanner: contactRowPlanner(contactDeps),
        // The group log's controls: held by the inbox until the account's group-log
        // runtime is attached (`startGroupLog`, once this device's own roster chain is read).
        groupLog: groupLogInbox,
      });
      // Whether a contact is still there: one read through its contact doors (`contactLiveness.ts`).
      // Two: the person about to pay a contact waits on one; the vanished members' pass does not.
      const contactLivenessAs = (cls: DoorClass) =>
        makeContactLiveness({
          doors: keeper,
          callWithToken: doorCallerFor(delivery.pool, cls, "contact").callWithToken,
          vanished: input => peerVanished.vanished(input),
        });
      const askContactLiveness = contactLivenessAs("background");
      const askContactLivenessNow = contactLivenessAs("interactive");
      // THE GROUP LOG, built here because every part of it acts for
      // the account: the pair doors over this keeper, the deposits, the rekey duties, the
      // token issuance. Nothing here touches the network; `startGroupLog` (run when the
      // device serves the account, beside the door pass) reads this account's own roster
      // chain, then attaches the runtime to the controls and the writer to the outbox, and
      // starts the daily rhythm. A failure there is the group log's alone: DMs run on.
      const ownRosterChain = new OwnRosterChain({
        selfUserId: deliveryUserId,
        deviceId,
        fetchLinks: async after =>
          (await fetchRosterChain(deliveryUserId, after, { rpc, clock: serverClock }))?.links ?? [],
        accountPublicKey: groupAccountIdentity.publicKey,
        recorded: async () => {
          const row = await ownRosterRepo.find(deliveryUserId, "fresh");
          return row?.roster_blob && row.account_sig
            ? {
                rosterBlob: row.roster_blob,
                accountSig: row.account_sig,
                cosig: row.cosig,
                rootHash: row.root_hash,
              }
            : null;
        },
        nowMs: () => serverClock.nowMs(),
      });
      let groupLogDuties: GroupLogDuties | null = null;
      startGroupLog = async () => {
        if (groupLogStack) return;
        const cosigner = await thisDeviceCosigner();
        await ownRosterChain.refresh();
        await groupKeysSource.reload();
        const stack = buildGroupLogStack({
          db: labelledDb(db, "glog"),
          store: groupLogStore,
          outbox: outboxRepo,
          transport: makeRpcGroupLogTransport(rpc, planeCount),
          tokens: glogWallet,
          identity: groupAccountIdentity,
          selfUserId: deliveryUserId,
          claims: new RosterClaimVerifier({ nowMs: () => serverClock.nowMs() }),
          roster: ownRosterChain,
          device: deviceSignerOf(cosigner),
          groupKeys: groupKeysSource,
          peers: pairDoors,
          ruleContext,
          receiptKeys: () => pinnedGlogReceiptKeys(ENV.NAMESPACE_ID),
          // The slot carries this account's profile key for that group — the FULL tier, or
          // the card while a block lies between this account and a co-member of it
          // (`ProfileDistribution.slotProfile`) — and a co-member's accepted slot hands its
          // key over as a grant would.
          profile: conv => profileDistribution.slotProfile(conv),
          // A sibling's slot is counted only under the key this account's verified roster
          // commits its device to: the resolver the profile's own signatures are checked with.
          ownDeviceKey: ownDeviceKeyResolver({
            roster: ownRosterChain,
            signerKey: id => accountSignerKey(deliveryUserId, id),
            onFailure: err => logStepFailure("glog.own_device_key_unread", err),
          }),
          onPeerProfile: (accountId, profile, tx) =>
            profileDistribution.receiveSlotProfile(accountId, profile, tx),
          nowMs: () => serverClock.nowMs(),
          random: secureUnitRandom,
          afterCommit: afterCommit.afterCommit,
          // A sibling's group secret is kept sealed under it until followed.
          ownSeal: ownSealOf(directCrypto),
          // A departure, a co-member's revoked device, a correction or a restate rotates
          // this device's own chains in the group and its rooms at their next send, marked in
          // the transaction of the page that applied it.
          senderKeys: senderKeyRepo,
          // What this device sealed between a joiner's invite and its accept is owed.
          // A re-invitation judged real after its read is told by the teller's post.
          tellInvitation: async (conversationId, inviterUserId) => {
            openedTeller.invitationLaidIn(conversationId, inviterUserId);
            await openedTeller.before();
            await openedTeller.after("invitation");
          },
          readdress: async (conversationId, joined) => {
            await runOwedReaddress(
              {
                db,
                selfUserId: deliveryUserId,
                store: groupLogStore,
                outbox: outboxRepo,
                now: () => serverClock.nowMs(),
              },
              conversationId,
              joined,
            );
          },
          run: (label, work) =>
            lifetime.run(label, work, err => logStepFailure("glog.job_failed", err, { label })),
          after: (ms, fn) => lifetime.after(ms, fn),
          // The write loop settles its own rows, so it says its refusals and parks itself, in
          // the shape every other write's are said (`emitOpFailed`): a refused create is
          // taken back and a refused leave told there (`useOutboxFailureHandler`).
          onFailed: f => emitter.emitImmediate("outbox_op_failed", outboxOpFailedOf(f)),
          // A co-member's re-announce arrived; the way back reads its index again.
          onWayBackNews: () => groupLogDuties?.wayBackNews(),
        });
        groupLogStack = stack;
        heldInvitationsOnWipe = () =>
          lifetime.run(
            "glog.held_invitations_on_wipe",
            () => stack.runtime.wipesCarriedOut(),
            err =>
              logStepFailure("glog.job_failed", err, { label: "glog.held_invitations_on_wipe" }),
          );
        // A deliberate Forget flushes the owed index entries through this stack's index.
        groupLogFacade.attachIndex(stack.index);
        // The controls held while the runtime was not attached are handed to it now.
        lifetime.run(
          "glog.controls_held",
          async () => {
            const handed = await groupLogInbox.attach(stack.runtime);
            if (handed > 0) logger.info("glog.controls_held_released", { handed });
          },
          err => logStepFailure("glog.controls_held_failed", err),
        );
        settleGroupLogWaiters(stack);
        // A sibling's kept group secret is history, and a rejoin request is the account's
        // signature: what the locked phone could not open or sign runs at the opening, armed by
        // the log meeting the lock (`historyReopenWork.ts`). Armed at this attach too, for what
        // an earlier process owed (`group_log_rejoin_owed`, migration 0322): run now when the
        // vault is open, else at its first opening.
        const glogVault = historyVaultOf(signedInRootIdOf(deliveryUserId));
        const followAfterUnlock = () =>
          lifetime.job(
            "glog.sibling_follows_unlocked",
            async () => {
              await stack.runtime.afterUnlock();
            },
            err => logStepFailure("glog.sibling_follows_unlocked_failed", err),
          );
        profileRelationOffs.push(
          registerReopenJob(REOPEN_JOBS.groupLog, {
            run: followAfterUnlock,
            stillOpen: () => glogVault.isOpen(),
            armed: true,
          }),
        );
        // A log never opened owed its judgement and its one ask by an earlier process
        // (`group_log_secret_wants`, migration 0327): nothing of it waits for the
        // unlock, so it runs at this attach.
        lifetime.run(
          "glog.secret_wants_owed_at_attach",
          async () => {
            await stack.runtime.secretWantsOwed();
          },
          err => logStepFailure("glog.secret_wants_owed_at_attach_failed", err),
        );
        groupLogDuties = new GroupLogDuties({
          db,
          store: groupLogStore,
          stack,
          wallet: glogWallet,
          wayBack: new GroupLogWayBack({
            db,
            store: groupLogStore,
            keys: glogWayBackStore,
            stack,
            transport: makeRpcGroupLogTransport(rpc, planeCount),
            tokens: glogWallet,
            peers: pairDoors,
            selfUserId: deliveryUserId,
            nowMs: () => serverClock.nowMs(),
          }),
          peers: pairDoors,
          // A verified vanish's removal queued again; an unproved one's door asked.
          vanishedMembers: {
            pass: () =>
              vanishedMembersPass({
                db,
                store: groupLogStore,
                selfUserId: deliveryUserId,
                queueRemovals: (tx, userId, groups) =>
                  vanishedMembers.queueVanishedRemovals(tx, userId, groups),
                // Reachable: a verified roster held that lists a device live now. A roster
                // whose every entry ended reaches nothing, as no roster does.
                rosterHeld: async (tx, userId) => {
                  const roster = await heldRosterOf(heldRosters, userId, tx);
                  return roster !== null && liveDevices(roster, Date.now()).length > 0;
                },
                // One `door.keys` read through the account's contact doors (`askContactLiveness`).
                askDoor: askContactLiveness,
              }),
          },
          roster: ownRosterChain,
          selfDeviceId: deviceId,
          // A sibling serves once its own door pool is laid here.
          ownDeviceServes: async (id, tx) => {
            const pool = await accountRecordRepo.findByKindKey("door-pool", id, tx);
            return !!pool && !pool.deleted;
          },
          selfUserId: deliveryUserId,
          // The root mail and the count of groups ride the groups' hand-over, in its transaction:
          // the root's arrival reads the own-device keyring.
          handOverProfile: (id, tx) => profileDistribution.queueHandoverRoot(id, tx),
          // The account's history keys, in one package after the root (`queueArchiveKeyPackage`).
          handOverArchiveKeys: (id, prefix, tx) =>
            queueArchiveKeyPackage(
              tx,
              { selfUserId: deliveryUserId, deviceId: id, prefix },
              {
                outbox: outboxRepo,
                heldKeys: t => archiveKeyRepo.listHeldForPackage(t),
                // The signed-in seed's wrap key, as `groupCrypto` opens them with.
                openKeyBytes: async sealed =>
                  openArchiveKeyBytes(sealed, await wrapKeyForProfiles()),
                ownSeal: ownSealOf(directCrypto),
                randomBytes: n => {
                  requireHealthyRng();
                  return randomBytes(n);
                },
                newEventId,
              },
            ),
          nowMs: () => serverClock.nowMs(),
          random: secureUnitRandom,
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: t => clearTimeout(t as ReturnType<typeof setTimeout>),
          run: (label, work) =>
            lifetime.run(label, work, err => logStepFailure("glog.job_failed", err, { label })),
        });
        groupLogDuties.start();
        const duties = groupLogDuties;
        siblingAskedByHandover = id => duties.onSiblingAsked(id);
        // Off the write lane: asked on every want of an own device.
        ownSiblingPaidHere = id =>
          duties.paysNow(id, { getAll: (sql, args) => db.getAllFresh(sql, args) });
        rewriteStaleGroupSlots = reason =>
          lifetime.run(
            "glog.slot_profile",
            () => stack.runtime.rewriteStaleSlots(reason),
            err => logStepFailure("glog.job_failed", err, { label: "glog.slot_profile" }),
          );
        groupLogInvitationPass = reason =>
          lifetime.run(
            "glog.held_invitations",
            () => stack.runtime.heldInvitationsPass(reason),
            err => logStepFailure("glog.held_invitations_failed", err, { reason }),
          );
      };
      // A new head of this account's roster: the chain the log's claims carry is read again,
      // and a head with fewer devices makes a member-secret draw due in every group.
      const onOwnRoster = (lostDevice: boolean) => () => {
        const duties = groupLogDuties;
        if (!duties) return;
        lifetime.run(
          "glog.own_roster",
          () => duties.onOwnRosterRecorded(lostDevice),
          err => logStepFailure("glog.own_roster_failed", err),
        );
      };
      const stopGlogRosterRecorded = emitter.on(OWN_ROSTER_RECORDED, onOwnRoster(false));
      const stopGlogRosterLost = emitter.on(OWN_ROSTER_LOST_DEVICE, onOwnRoster(true));
      // A sibling's door pool laid here: it serves now, so a hand-over owed to it can go
      // (a device added to the account was never handed its groups).
      const stopGlogOwnDoors = emitter.on(OWN_DEVICE_DOORS_LAID, () => {
        const duties = groupLogDuties;
        if (!duties) return;
        lifetime.run(
          "glog.sibling_handover",
          () => duties.onOwnDeviceDoors(),
          err => logStepFailure("glog.sibling_handover_failed", err),
        );
      });
      // A co-member's roster advanced by a RECOVERY link above the head this device
      // held (judged under its pinned key, `judgeServedChain`, which recorded the debt in the
      // same commit): the owed re-announces are paid now; the daily pass pays what is left.
      const stopGlogRecoveryAnnounce = emitter.on(PEER_ROSTER_ADVANCED, payload => {
        const p = payload as { recoveryLink?: string } | undefined;
        const stack = groupLogStack;
        if (!stack || !p?.recoveryLink) return;
        lifetime.run(
          "glog.recovery_announce",
          () => stack.runtime.announceOwed(),
          err => logStepFailure("glog.recovery_announce_failed", err),
        );
      });
      // A hand-over refused for "not yet" was put back: tried again after its backoff.
      const stopGlogSiblingReowed = emitter.on(OWN_SIBLING_REOWED, () => {
        const duties = groupLogDuties;
        if (!duties) return;
        lifetime.run(
          "glog.sibling_retry",
          () => duties.scheduleSiblingRetry(),
          err => logStepFailure("glog.sibling_retry_failed", err),
        );
      });
      // A door from a co-member arrived by any road: its awaiting-door follow-ups end and the
      // own entries' notices owed it are paid.
      const stopGlogDoorArrived = emitter.on(DOORS_CHANGED, payload => {
        const userId = (payload as { userId?: unknown } | undefined)?.userId;
        const stack = groupLogStack;
        if (!stack || typeof userId !== "string" || userId === "") return;
        lifetime.run(
          "glog.door_arrived",
          () => stack.runtime.doorArrived(userId),
          err => logStepFailure("glog.door_arrived_failed", err),
        );
      });
      stopGroupLog = () => {
        stopGlogDoorArrived();
        stopGlogRosterRecorded();
        stopGlogRosterLost();
        stopGlogOwnDoors();
        stopGlogSiblingReowed();
        stopGlogRecoveryAnnounce();
        groupLogFacade.attachIndex(null);
        siblingAskedByHandover = null;
        rewriteStaleGroupSlots = null;
        groupLogDuties?.stop();
        groupLogDuties = null;
        ownSiblingPaidHere = null;
        heldInvitationsOnWipe = null;
        groupLogStack?.runtime.stop();
        groupLogInvitationPass = null;
        void groupLogInbox.attach(null);
        groupLogStack = null;
        startGroupLog = null;
      };
      // This account's tier moved (its own subscription events and
      // `user.tier_changed`) — the primary tells every active contact, whose
      // devices ask its door again. One device sends, so a contact is told once.
      const stopTierSignal = emitter.on("subscription_changed", payload => {
        if (payload?.userId !== deliveryUserId) return;
        void (async () => {
          if (!(await isPrimary())) return;
          const told = await announceTierChanged({ db, outbox: outboxRepo, doors: keeper });
          logger.info("tier_changed.announced", { contacts: told });
        })().catch(err => logger.error("tier_changed.announce_failed", err));
      });
      // A contact that answered is never asked again, so
      // what this account shows each contact is announced when it changes — its
      // tier, its settings (Wallet Cloak), its addresses — by the primary, to the
      // contacts it changed for (`announceWallets` compares with what it last
      // sent), and once at start for a change made while it was not running.
      const walletFacts = localWalletFacts(deliveryUserId, { deviceId, ownRoster: ownRosterRepo });
      // A job of the stack: the teardown waits for a pass in flight,
      // none starts once it closes, and the answer is the job itself (`lifetime.job`,
      // `run` answering its job), so the CONTACTS_CHANGED coalescer's single flight
      // waits for the pass it started.
      const announceOwnWallets = (why: string): Promise<void> =>
        lifetime.job(
          "wallets.announce",
          async () => {
            if (!(await isPrimary())) return;
            const outcome = await announceWallets({
              db,
              outbox: outboxRepo,
              doors: keeper,
              selfUserId: deliveryUserId,
              own: walletFacts,
            });
            logger.info("wallets.announced", { why, ...outcome });
          },
          err => logger.error("wallets.announce_failed", err),
        );
      // The facts it announces on, a contact that became active included: `onWalletAnnounceFacts`.
      const stopWalletSignals = onWalletAnnounceFacts(emitter, deliveryUserId, announceOwnWallets);
      void announceOwnWallets("start");
      // A contact's keys read through its door, outside a deposit: a door the contact closed is
      // recorded closed by the keeper's one rule, and the next contact door read.
      const contactDoorKeys = {
        ...doorKeys,
        doors: transportDoorSource(keeper),
        closeDoorNow: (peerUserId: string, doorId: string) =>
          keeper.markClosedNow(peerUserId, doorId),
      };
      const built: AccountRelations = {
        runtime: {
          doors: keeper,
          presence: new PresenceByDoor({ doors: keeper, caller: doorCalls, db }),
          profiles: new DoorProfiles({ doors: keeper, caller: doorCalls, certs: tierCerts }),
          relationOf,
          contactLiveness: askContactLivenessNow,
          rosterViaDoor: makeDoorRosterRefresh(contactDoorKeys),
          relation,
          friendQr: {
            ownFingerprint: async () => {
              const self = await selfIdentity();
              return self ? friendQrFingerprint(self) : null;
            },
            check: qr =>
              checkFriendQr(qr, {
                // The person pressed "Add friend" and waits on it.
                readQrDoor: token =>
                  rosters.readReplyDoor(token, { cls: "interactive", door: "qr" }),
                peerTrust: peerTrustRepo,
                serverNowMs: () => serverClock.nowMs(),
                serverTimeMeasured: () => serverClock.measured(),
              }),
            markVerified: markFriendVerified,
          },
          block: {
            db,
            records: accountRecords,
            doors: keeper,
            selfUserId: deliveryUserId,
            now: () => Date.now(),
            senderKeys: senderKeyRepo,
            endCallsOnBlock,
            // An unblocked contact with nothing of theirs open is reached again at once.
            reach: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow),
          },
          // A friend this device holds no open door of, reached again at once: a search or a
          // pair code of them, the Verify screen. The relation and its chat are kept.
          reconnect: peerUserId => reachWhenReady(keeper, peerUserId, findIntroDoorNow),
        },
        ports: {
          doors: transportDoorSource(keeper),
          targets: makeDeliveryTargets(doorKeys),
          sealer: depositSealer(
            directCrypto,
            // A handshake to a contact carries the chain segment it lacks.
            makeRosterProofSource({
              records: dbHandle,
              ownChain: () => ownRosterChain.current(),
              nowMin: () => Math.floor(Date.now() / 60_000),
            }),
          ),
          vanished: peerVanished,
          opener: makeDepositOpener({
            selfUserId: deliveryUserId,
            selfDeviceId: deviceId,
            openEnvelope: input => directCrypto.openEnvelopeRaw(input),
            cache: servedKeys,
            heldRosterVersion: heldRosterVersionOf,
            onRosterBehind: onSenderRosterBehind,
            afterCommit: afterCommit.labelled("delivery.anchor_raise"),
            ownSeal: ownSealOf(directCrypto),
            clock: serverClock,
          }),
          rosters,
        },
        callPrekeyBundle: makeDoorPrekeyBundle({ ...doorKeys, doors: transportDoorSource(keeper) }),
        profileSignerKey: makeDoorSignerKey(contactDoorKeys),
        sealPrekeyBundle: makeDoorSealBundle(contactDoorKeys),
        prekeyClaimOnly:
          devInfra.prekeyClaimOnly?.({
            caller: delivery.pool,
            doors: transportDoorSource(keeper),
          }) ?? null,
        servedSignedPrekey: makeDoorServedSignedPrekey(contactDoorKeys),
        publisher,
        stopPublisher: (() => {
          const stop = publisher.start();
          return () => {
            stop();
            stopTierSignal();
            for (const off of stopWalletSignals) off();
            stopTierCerts();
            stopRehand();
            stopGroupLog?.();
            stopGroupLog = null;
            senderKeyRehander = null;
            // Nothing of this account's groups outlives its stack: a flow asked for after
            // this says so by name (`GroupFlowsNotWiredError`).
            installGroupFlows(null);
            tierCertService = null;
          };
        })(),
      };
      accountRelations = built;
      startupMark("relations_wired");
      settleRelationsWaiters(true);
      // The profile pass and the wants that met "relations not wired" run now.
      profileDistribution.relationsWired();
      return built;
    })();
    return relationsBuilding;
  };
  // THE PRIVATE DIRECTORY: the account's lookup tokens, the read of
  // an intro door and a contact's username tag, registered for this stack; the
  // wallet refilled when the account goes live.
  const unwireDirectory = wireDirectory({
    tokens: tokenWallet,
    introDoors: makeIntroDoorReader({
      // The person searched a name or a code.
      caller: {
        callWithToken: <Res>(token: string, op: DoorOp, payload: Record<string, unknown>) =>
          delivery.pool.callWithToken(token, op, payload, {
            cls: "interactive",
            door: "intro",
          }) as Promise<Res>,
      },
      introTokens: { take: () => tokenWallet.take("intro") },
      roster: servedRosters,
    }),
    usernameTags: makeUsernameTagReader({
      profiles: { read: async peer => (await wiredRelationsOf()).profiles.read(peer) },
    }),
  });
  const directory = {
    start: () => tokenWallet.refillAll(),
    stop: async () => {
      accountRelations?.stopPublisher();
      afterCommit.dispose();
      introTokenLedger.clear();
    },
  };
  // THE DOOR KEEPER'S PASS: what keeps
  // this account reachable. Each step reads what it holds first and asks the
  // server only when something is due, so the pass is cheap to run often:
  //   - the pool of contact doors this device hands out (refilled below 8);
  //   - the own doors and the intro door (the primary's);
  //   - the epoch hand-over to every active contact (the primary's);
  //   - a re-hand-over to every contact still holding a door of a device of
  //     ours that was removed (the primary's). A reconcile from the records,
  //     not a step of the roster review's transaction: a crash between the
  //     removal and the hand-over is healed by the next pass, and the hand-over
  //     prunes the removed device's doors, so a done one is never done twice.
  // Run when the device starts serving, on every foreground, when a device of
  // ours is lost, and every DOOR_PASS_INTERVAL_MS while running. A step that
  // fails is said by name; the others still run (they do not depend on it,
  // except the own doors on the pool, which waits for the next pass).
  // Nothing ran the pass, so no account ever had an intro
  // door and no lookup found anyone.
  // Two: the person who unblocked, searched or scanned a friend waits on one; the door pass's
  // reach of doorless contacts does not.
  const introDoorFinderAs = (cls: DoorClass) =>
    makeIntroDoorFinder({
      lookup: () => ({
        tokens: directoryWiring().tokens,
        namespace: ENV.NAMESPACE_ID,
        invoke: anonymousDirectoryInvoke,
        db,
        selfUserId: () => opts.currentUserId ?? null,
      }),
      caller: {
        callWithToken: <Res>(token: string, op: DoorOp, payload: Record<string, unknown>) =>
          delivery.pool.callWithToken(token, op, payload, { cls, door: "intro" }) as Promise<Res>,
      },
      introTokens: { take: () => tokenWallet.take("intro") },
      roster: servedRosters,
      tokenCount: purpose => tokenWallet.count(purpose),
    });
  const findIntroDoorByName = introDoorFinderAs("background");
  const findIntroDoorNow = introDoorFinderAs("interactive");
  let doorPassRun: Promise<void> | null = null;
  let doorPassRerun = false;
  // Each step that judges by them is handed the pass's standing facts (`DoorPassFacts`), read once at its start: who is
  // the primary, the own roster's devices, whether the records are current. A step that acts
  // re-reads what it acts on through its own transaction; nothing is kept past the pass.
  const doorPassSteps: ReadonlyArray<DoorPassStep<DoorKeeper>> = [
    {
      step: "pool",
      needsFacts: false,
      work: async doors => {
        await doors.ensurePool();
        poolFill.succeeded();
      },
    },
    // The device's call caps, refilled to eight unused whenever fewer are held.
    { step: "call_caps", needsFacts: false, work: () => callCapPool.refill() },
    { step: "own_doors", needsFacts: true, work: (doors, facts) => doors.ensureOwnDoors(facts) },
    { step: "intro", needsFacts: true, work: (doors, facts) => doors.rotateIntroIfDue(facts) },
    // A removed own device's doors pruned, BEFORE the hand-overs: the pass re-hands each once.
    {
      step: "prune_removed_own",
      needsFacts: true,
      work: async (doors, facts) => {
        const self = opts.currentUserId;
        if (!self || !facts.primary) return;
        await doors.pruneRemovedOwnDoors(await rosterRevokedIdRepo.list(self, "fresh"));
      },
    },
    // What each contact is owed: a new door, or a statement of the door held.
    { step: "handovers", needsFacts: true, work: (doors, facts) => doors.handoverPass(facts) },
    // A rotation's revoke the outbox rule released: the record's mark ended with it, before
    // the unlisted doors are judged by that mark.
    { step: "revoke_deferred", needsFacts: false, work: doors => doors.settleDeferredRevokes() },
    // A door this device handed that a sibling's revocation left out of the record.
    {
      step: "revoke_unlisted",
      needsFacts: false,
      work: doors => doors.revokeUnlistedIssuedDoors(),
    },
    // An `active` contact with no door at all (a recovery after its doors expired): looked up by
    // name and handed a door through its intro door.
    // What a restored account needs to reach a doorless contact, kept in its record.
    {
      step: "contact_identities",
      needsFacts: false,
      work: doors => doors.recordContactIdentities(),
    },
    // A request of ours whose reply door died is asked again; one unanswered thirty days is
    // closed as expired.
    {
      step: "reask_requests",
      needsFacts: true,
      work: async (doors, facts) => {
        const relations = accountRelations;
        if (!relations) return;
        await doors.reaskUnansweredRequests(
          findIntroDoorByName,
          {
            expire: (tx, peerUserId, contact) =>
              expireRequestWithin(tx, relations.runtime.relation, peerUserId, contact),
          },
          facts,
        );
      },
    },
    {
      step: "reach_doorless",
      needsFacts: true,
      work: (doors, facts) => doors.reachDoorlessContacts(findIntroDoorByName, facts),
    },
    // A contact's removed devices hold the doors handed it: rotated.
    {
      step: "rotate_for_removed",
      needsFacts: true,
      work: (doors, facts) => doors.rotateForRemovedDevices(facts),
    },
  ];
  const doorPass = (reason: string): void => {
    if (!membership.isMember() || !accountRelations) return;
    if (doorPassRun) {
      doorPassRerun = true;
      return;
    }
    if (lifetime.closing) return;
    const doors = accountRelations.runtime.doors;
    const run = async (): Promise<void> => {
      do {
        doorPassRerun = false;
        const startedAt = Date.now();
        const turnsAtStart = { ...doorTurns };
        // The facts are read once for this pass (a pass asked while this one runs reads them
        // again); a step that fails, or a failed read of the facts, is said by name and the
        // steps that do not depend on it still run.
        const ran = await runDoorPassSteps(doors, doorPassSteps, {
          closing: () => lifetime.closing,
          isStop: isStopError,
          failed: (step, err) =>
            logger.error(
              "doors.pass_step_failed",
              err instanceof Error ? err : new Error(String(err)),
              { step, reason },
            ),
        });
        if (ran === "ended") return;
        if (__DEV__) {
          logger.debug("doors.pass_counts", {
            reason,
            own_roster_reads: doorTurns.ownRoster - turnsAtStart.ownRoster,
            fresh_reads: doorTurns.fresh - turnsAtStart.fresh,
            transactions: doorTurns.transactions - turnsAtStart.transactions,
            ms: Date.now() - startedAt,
          });
        }
      } while (doorPassRerun);
    };
    doorPassRun = run().finally(() => {
      doorPassRun = null;
    });
    lifetime.run(
      "doors.pass",
      () => doorPassRun ?? Promise.resolve(),
      err => logStepFailure("doors.pass_failed", err, { reason }),
    );
  };
  // The device serves the account (live, and a member of its roster, its
  // session bound to it): the relations are built (its identity exists now),
  // then its mailbox is registered and read; before that, nobody deposits to
  // it. What the server refuses to a session bound to no device starts here
  // too, never at go-live (at go-live a new account's device
  // is still on its recovery words, and every one of these was refused
  // DEVICE_SESSION_REQUIRED and never asked again): the account records, the
  // day's tokens (the directory's start), then the door pass, whose intro door
  // has the private directory published.
  // This device's push topic: attached while the device serves the account.
  let detachPushTopics: (() => void) | null = null;
  const unwireMailboxServing = membership.onAdmitted(() => {
    startupMark("admitted");
    lifetime.run(
      "mailbox.serving",
      async () => {
        // A fill of the pool is coming from this run: a person's request asked before it lands
        // waits for it. Set here, never when the relations are built: a push wake builds them
        // too, and no fill follows that.
        // MUTATION: set inside `buildRelations` — a push wake's first page waits for a fill
        // nobody starts.
        poolFill.servingStarted();
        servingBegun = true;
        await buildRelations();
        // The account records' first listing commits BEFORE the mailbox is registered and
        // first pulled: it lays the DM chats, and a deposit for a DM this device
        // does not hold yet is dropped for good. A failed listing fails this run (no
        // register, no pull); the next serving run lists again. The pool's fill starts
        // once the mailbox is registered, beside the first pull. Why, in `servingOrder.ts`.
        await serveInOrder({
          records: accountRecords,
          delivery,
          doors: { fill: () => poolFill.fill("serving") },
        });
        mailboxServed = true;
        // The wake's timeline (`wakeMark`).
        wakeMark("mailbox_serving");
        requestTierPass();
        for (const served of [...mailboxServedWaiters]) served();
        accountRecords.start();
        // TURN credentials on their own schedule, never at a call's ring or answer: the invocation log would otherwise time this account's calls.
        turnService.start();
        // The mailbox is registered: its row names this phone's push topic, with the account's
        // own tag, and the account's calls-off is said again on every mailbox.
        if (opts.currentUserId) {
          detachPushTopics?.();
          detachPushTopics = pushTopicKeeper().attach({
            accountId: opts.currentUserId,
            mailboxId: async () =>
              (await new MailboxStateRepository(dbHandle).current())?.mailbox_id ?? null,
            pushTopic: async (payload: MailboxPushTopicPayload) => {
              await rpc.invoke("mailbox.push-topic", payload as unknown as Record<string, unknown>);
            },
            // A sign-out's clear: the row names no topic of this phone.
            clearPushTopic: async () => {
              await rpc.invoke("mailbox.push-topic", { clear: true });
            },
          }).detach;
        }
        lifetime.run(
          "calls_off.reassert",
          async () => {
            await reassertCallsOff({ db, records: accountRecords, outbox: outboxRepo });
          },
          err => logStepFailure("calls_off.reassert_failed", err),
        );
        // Upkeep of local rows nobody waits on, after the arrived messages, never awaited here.
        // MUTATION: awaited in the serving run — TURN, the push topic and the door pass wait
        //   behind two clean-ups.
        arrivals.after(() =>
          lifetime.run(
            "delivery.local_upkeep",
            () => delivery.localUpkeep(),
            err => logStepFailure("delivery.local_upkeep_failed", err),
          ),
        );
        await directory.start();
        doorPass("serving");
        // The group log is not started here: the register's pull starts it once its first page
        // is stored (`firstRoundEnded`), its own job, so a failure to read the own roster chain
        // or the device's credential is the log's alone (said by name), never the mailbox's.
        // Keys owed to members that got no copy (no roster then, a door that could not carry it).
        lifetime.run(
          "group.rehand_boot",
          async () => {
            await senderKeyRehander?.rehand();
          },
          err => logStepFailure("groupCrypto.rehand_failed", err, { label: "boot" }),
        );
      },
      err => {
        logStepFailure("mailbox.serving_failed", err);
        // A `dm.*` row waiting for the relations will not get them from this
        // run: it is told so, and hands its row back (`deliveries.run`).
        settleRelationsWaiters(false);
        // No fill comes from a run that failed before it: a person's gate stops waiting.
        poolFill.servingFailed();
        servingBegun = false;
      },
    );
  });
  const unwireDoorPassOnLostDevice = emitter.on(OWN_ROSTER_LOST_DEVICE, () =>
    doorPass("lost_device"),
  );
  // The own roster recorded (a recovery's included): own and intro doors of a device it no
  // longer lists are dead, and the primary mints new ones now.
  // A door it makes live again wakes the own copies waiting for one (DOORS_CHANGED for self).
  const unwireDoorPassOnOwnRoster = emitter.on(OWN_ROSTER_RECORDED, () => {
    doorPass("own_roster");
    if (opts.currentUserId) emitter.emit(DOORS_CHANGED, { userId: opts.currentUserId });
  });
  const doorPassTimer = setInterval(() => doorPass("interval"), DOOR_PASS_INTERVAL_MS);
  // A contact's doors changed (a hand-over or a statement merged, a box adopted): what the pass
  // owes for it (a statement, a hand-over) is decided once for the burst.
  let doorPassSoon: (() => void) | null = null;
  const doorPassDebounced = (reason: string) => {
    if (doorPassSoon) return;
    doorPassSoon = lifetime.after(DOOR_PASS_DEBOUNCE_MS, () => {
      doorPassSoon = null;
      doorPass(reason);
    });
  };
  const unwireDoorPassOnDoors = emitter.on(DOORS_CHANGED, () => doorPassDebounced("doors_changed"));
  // Something waits on a contact's door (a held deposit, a copy): the pass asks for one, once
  // for the burst. Never DOORS_CHANGED: that wakes the waiting rows, which would wait again.
  const unwireDoorPassOnWait = emitter.on(DOOR_PASS_WANTED, payload =>
    doorPassDebounced(String((payload as { reason?: string } | undefined)?.reason ?? "wait")),
  );
  // The account's records became current: a sibling of the primary may keep the doors now.
  const unwireDoorPassOnRecords = emitter.on(ACCOUNT_RECORDS_CURRENT, () =>
    doorPassDebounced("records_current"),
  );
  // The account's Ghost Trail moved: every door we handed is flagged as it says
  // now. Raised by every writer of the own flag (`profileRows`): this
  // device's toggle, and another device's arriving in the own profile — the
  // doors this device handed before that sync landed are flagged then. A change
  // that lands before the relations stand (the own profile synced at start, a
  // device still being admitted) waits for them, as the outbox's rows do: dropped,
  // the flags kept the old value until the next toggle. The relations are built
  // only for an admitted device; ended with `false` when the stack stops.
  const unwireGhostTrailFlags = emitter.on(PROFILE_INCOGNITO_CHANGED, () => {
    lifetime.run(
      "doors.presence_flags",
      async () => {
        // MUTATION: the wait replaced by a return while the relations are missing — a
        //   toggle that lands before them is lost.
        if (!(await whenRelationsWired()) || !accountRelations) return;
        await accountRelations.runtime.doors.syncPresenceFlags();
      },
      err => logStepFailure("doors.presence_flags_failed", err),
    );
  });
  // Doors an earlier build left showing presence to an excepted contact are hidden again
  // under Ghost Trail: once per account on this device, when it first acts for the account
  // and its relations stand (`presenceFlagsReconcile`).
  onceActing(() =>
    lifetime.run(
      "doors.presence_flags_reconcile",
      async () => {
        const userId = opts.currentUserId;
        if (!userId || !(await whenRelationsWired()) || !accountRelations) return;
        await reconcilePresenceFlagsOnce({ userId, doors: accountRelations.runtime.doors });
      },
      err => logStepFailure("doors.presence_flags_reconcile_failed", err),
    ),
  );
  const unwireMailboxConnect = rpc.onStateChange(state => {
    // The own copies held while the socket was down go on now, whatever the session's standing
    // (a no-op before the runner started): a session briefly unbound held them too.
    // MUTATION: not woken, or only while acting — they wait for their next due time.
    if (state === "connected") delivery.scheduler.connectionBack();
    // `acting`: a push wake pulls by its own way; the door and group-log passes wait
    // for its release, whose serving run pulls and asks again.
    if (state === "connected" && membership.acting()) {
      void delivery.puller.pullSaid("connect");
      // Copies still waiting a door (one from before a restart included) are reached again.
      void delivery.scheduler.askForWaitingPeers("connect");
      groupLogInvitationPass?.("connect");
    }
  });
  // The door pass runs on a return from the BACKGROUND only. A system alert (a
  // permission prompt, Face ID) moves the app to `inactive` and back; each
  // return ran the pass again, and three prompts at signup spent the socket's
  // four `door.mint` frames a minute (`door_mint_socket`).
  // A request held hidden until the requester's tier is proved (the recipient half):
  // judged on a verified tier certificate read through the request's reply door
  // (`requestTierJudge.ts`). Run when the device starts serving, on each return to the
  // foreground, and when a request is laid hidden.
  const requestTierPass = (): void => {
    lifetime.run(
      "dm_request.tier_pass",
      async () => {
        const runtime = await wiredRelationsOf();
        const certs = tierCertService;
        if (!certs) throw new Error("[CompositionRoot] the tier pass needs the tier certificates");
        await judgeRequestTiers({
          ...runtime.relation,
          profiles: runtime.profiles,
          verifyCert: cert => certs.remember(cert),
        });
      },
      err => logStepFailure("dm_request.tier_pass_failed", err),
    );
  };
  const unwireRequestTierWake = emitter.on(REQUEST_TIER_CHECK_WANTED, () => requestTierPass());
  // The user's leave and return (`onAppStanding`), never a held excursion: a photo picked on
  // Android ran the whole return (a pull, the door pass, the push topic pass, the tier pass) and
  // the photo's send waited behind it.
  // MUTATION: on the raw `AppState` — every photo picked pulls, passes and registers again.
  const unwireMailboxForeground = onAppStanding(edge => {
    if (edge === "leave") {
      takeAwayMark("background");
      delivery.puller.setForeground(false);
      return;
    }
    delivery.puller.setForeground(membership.isMember());
    if (!membership.isMember()) return;
    void delivery.puller.pullSaid("foreground");
    doorPass("foreground");
    void delivery.scheduler.askForWaitingPeers("foreground");
    // A day-old registration is registered again, a token that moved is registered.
    void pushTopicKeeper().refreshSaid("foreground");
    requestTierPass();
    groupLogInvitationPass?.("foreground");
    // A TURN refresh due while the app was away is done now, never at a ring.
    turnService.foregrounded();
    // A certificate with under two days left is asked for again.
    tierCertService?.renewInBackground();
  });
  let deliveriesStopped = false;
  const outboxFlusher = OutboxFlusher.create(
    {
      deliveries: {
        run: async row => {
          if (await whenRelationsWired()) {
            await delivery.scheduler.run(row);
            return;
          }
          // Shutdown leaves the row INFLIGHT for the boot to revive (the
          // database may be closing). A failed `mailbox.serving` leaves it no
          // such boot while this stack runs: it goes back to PENDING, so the
          // next start sends it, instead of sitting claimed for ever.
          if (deliveriesStopped) return;
          try {
            await outboxRepo.resetToPending(row.outbox_id, "relations_not_wired");
          } catch (err) {
            logger.error(
              "outbox.release_unwired_failed",
              err instanceof Error ? err : new Error(String(err)),
              { outbox_id: row.outbox_id },
            );
          }
        },
        // The own copies apart from their settled rows count as work in the drain before the
        // app is suspended (`DepositScheduler.ownCopiesGoing`).
        // MUTATION: not passed — leaving the app right after a send suspends it before they go.
        ownCopiesGoing: () => delivery.scheduler.ownCopiesGoing(),
        stop: () => {
          deliveriesStopped = true;
          settleRelationsWaiters(false);
          settleGroupLogWaiters(null);
          return delivery.scheduler.stop();
        },
      },
      accountRecords: { send: row => accountRecords.send(row) },
      // The group log's write loop: run once the log is started for this account.
      // A row claimed before waits; at shutdown it stays INFLIGHT for the boot to revive.
      groupLog: {
        run: async row => {
          const stack = await whenGroupLogWired();
          if (stack) {
            await stack.writer.run(row);
            return;
          }
          // Shutdown leaves the row INFLIGHT for the boot; a start that failed hands it back.
          if (deliveriesStopped) return;
          await outboxRepo.resetToPending(row.outbox_id, "group_log_not_started");
        },
      },
      publishProfile: row => profilePublisher.publish(row),
      // What goes on after a publish that ended for good, in the transaction that closes it: the
      // rest queued again, a lost root's edit under the new root, and the waiting requests moved.
      settleEndedPublish: async (row, end, tx) => {
        const settled = await settleEndedPublish(tx, row, end, {
          outbox: outboxRepo,
          keys: profileKeyRepo,
          restoreOwnFields: restoreOwnProfileFields,
        });
        logger.info("profile.publish_end_settled", {
          end: end.kind,
          requeued: settled.requeued,
          moved: settled.moved,
        });
      },
      publishKeyring: row => profileKeyring.publish(row),
      publishGroupCard: row => groupCards.publish(row),
      // The links between a conversation's archive keys, sealed as the row is sent.
      linkArchiveKeys: row =>
        groupCrypto.linkArchiveKeys(archiveKeyLinkConversationOf(row), row.idempotency_key),
      // A report's sealed file: the attachments' stored-file upload.
      uploadReport: async input =>
        (await import("@/data/attachments/AttachmentManager"))
          .getAttachmentManager()
          .uploadSealedReport(input),
      discardReportFile: discardReportFile,
      runQueuedUpload: input => runQueuedUpload(input, queuedUploads),
      failQueuedUpload: input => failQueuedUpload(input, queuedUploads),
      runAvatarUpload: input => runAvatarUpload(input, avatarUploads),
      failAvatarUpload: input => failAvatarUpload(input, avatarUploads),
      outbox: outboxRepo,
      rpc,
      sentCallCount: () => resilientRpc.sentCallCount(),
      emitter,
      db,
      messageRepo,
      blockRepo,
      groupBanRepo,
      roomRepo,
      // "" before provisioning: the server answers "not registered yet", which
      // is retryable, and the op goes through once the identity exists.
      selfDeviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
      outboxHold: currentHold,
      // The banner says the chats stay on this phone: what was written waits.
      appRefused: () => appRefusalStore.get() !== null,
      // A membership change that lost its chain position, signed again on the
      // head that won; our next send binds to the head that includes it.
      rebaseGroupStateLink: async payload => {
        const outcome = await rebaseLostLinkAsThisAccount(payload, {
          db,
          groupState: groupStateRepo,
          vanishProofHolds: chainVanishProofHolds,
          peerTrust: peerTrustRepo,
          sessions: ratchetSessionRepo,
          revokedIds: rosterRevokedIdRepo,
          outbox: outboxRepo,
          clock: serverClock,
          rpc,
        });
        if (outcome.kind === "rebased" && typeof payload.conversation_id === "string") {
          groupCrypto.markChainStale(payload.conversation_id);
        }
        return outcome;
      },
      // An archive key hand-over is sealed as it is sent.
      prepareArchiveHandOver: (input, store) => groupCrypto.prepareArchiveHandOver(input, store),
      // The key a refused message minted is taken back with its hand-over.
      discardUnsentArchiveKey: ({ conversationId, keyId }) =>
        db.runInTransaction(async tx => {
          await archiveKeyRepo.discardUnsent(conversationId, keyId, tx);
        }),
      // A message is sealed for its recipients as it is sent, not at the tap: the roster and prekey fetches wait for the network here.
      sealQueuedSend: input =>
        sealQueuedSend(input, {
          db,
          outbox: outboxRepo,
          messageRepo,
          directCrypto,
          groupCrypto,
        }),
      // The admins a join request was told about: who the requester shows itself to.
      recordJoinRequestAdmins: (input, tx) => settleJoinRequestAdmins(profileKeyRepo, input, tx),
      // An accepted pair-code write: the code is the server's at the ack's seq.
      settlePairCodeWrite: (input, tx) => settlePairCodeWrite(userSettingsRepo, input, tx),
      // A grant whose mail is closed undelivered was never given.
      forgetProfileGrant: (request, tx) => profileDistribution.forgetGrant(request, tx),
      // A profile mail refused for good, or closed with its parent, takes its record with it.
      profileMailRefused: (mail, tx) => profileDistribution.mailRefused(mail, tx),
      // Profile mail to an account it is no longer owed to on the account plane is closed, not
      // sealed or sent: judged on the write connection, from everything committed.
      profileMailCarried: userId => profileMailCarried(userId),
      // A grant already sealed that is owed no more (another epoch, an audience that gives the
      // recipient nothing now, a record replaced) is closed, not sent.
      mootOfSealedProfileMail: request => {
        const selfUserId = opts.currentUserId;
        if (!selfUserId) throw new Error("[CompositionRoot] profile mail needs an account");
        return mootOfSealedProfileMail(request, {
          selfUserId,
          keys: profileKeyRepo,
          audienceOf: async userId =>
            (await readAudience({ getAll: dbHandle.getAllFresh }, selfUserId, [userId])).get(
              userId,
            ) ?? null,
        });
      },
      // A profile grant, want or key bundle is sealed as it is sent.
      prepareProfileMail: (request, store) => {
        const selfUserId = opts.currentUserId;
        if (!selfUserId) throw new Error("[CompositionRoot] profile mail needs an account");
        return prepareProfileMail(request, store, {
          selfUserId,
          selfDeviceId: async () => (await devicePrekeySecretRepo.findIdentity())?.device_id ?? "",
          keys: profileKeyRepo,
          audienceOf: async userId =>
            (await readAudience({ getAll: dbHandle.getAllFresh }, selfUserId, [userId])).get(
              userId,
            ) ?? null,
          pairCode: async () =>
            pairCodeAtSeq(
              await db.getFresh<PairCodeRow>(
                `SELECT invite_code, invite_code_seq, invite_code_awaited FROM user_settings WHERE user_id = ?`,
                [selfUserId],
              ),
            ),
          // Read outside any transaction: the seal is not in one yet.
          isIncognito: () => ownGhostTrailOn({ get: db.getFresh.bind(db) }, selfUserId),
          directCrypto,
          db,
          deviceNowMs: () => Date.now(),
        });
      },
      // A confirmation owed on a session a handshake made.
      prepareSessionConfirm: (input, store) => directCrypto.prepareSessionConfirm(input, store, db),
      // An admission is signed as it is sent (admissionSigning).
      signAdmission: (conversationId, add) =>
        signAdmissionAsThisAccount(conversationId, add, {
          db,
          groupState: groupStateRepo,
          vanishProofHolds: chainVanishProofHolds,
          peerTrust: peerTrustRepo,
          sessions: ratchetSessionRepo,
          revokedIds: rosterRevokedIdRepo,
          outbox: outboxRepo,
          clock: serverClock,
          rpc,
        }),
      // A promotion, a demotion, a hand-over: signed as sent, never sent without
      // its link (roleChangeSigning).
      signRoleChange: (conversationId, change) =>
        signRoleChangeAsThisAccount(conversationId, change, {
          db,
          groupState: groupStateRepo,
          vanishProofHolds: chainVanishProofHolds,
          peerTrust: peerTrustRepo,
          sessions: ratchetSessionRepo,
          revokedIds: rosterRevokedIdRepo,
          outbox: outboxRepo,
          clock: serverClock,
          rpc,
        }),
      // An acknowledged admission's link becomes the local chain's head.
      recordOwnAdmissionLink: (conversationId, link, ack) =>
        recordOwnAdmissionLinkAsThisAccount(conversationId, link, ack, {
          db,
          groupState: groupStateRepo,
          vanishProofHolds: chainVanishProofHolds,
          peerTrust: peerTrustRepo,
        }),
      // A signed prekey the server accepted: its moment is recorded and the
      // older pairs retire from it, with SYNCED, in one transaction.
      settlePrekeysPublished: (input, tx) =>
        settlePrekeysPublished(signedPrekeyMarkRepo, input, tx).then(outcome => {
          // A pair retired just now: look at it when its grace has passed. The
          // look is later than this transaction, whatever it does.
          if (outcome && outcome.kind !== "unknown" && outcome.retired > 0) {
            signedPrekeyKeeper?.lookAfterGrace();
          }
        }),
      // A write refused as stale: the value the refusal sent back,
      // when it sent one, then the topic whose newer decision it names.
      convergeStaleWrite: convergeStaleWriteThrough(syncEngine),
      // An edit refused for a fact of its own that handed the value back: laid over the row the edit was written to.
      restoreRefused: restoreRefusedThrough(syncEngine),
      // A departure is signed as it is sent (departureSigning).
      signDeparture: conversationId =>
        signDepartureAsThisAccount(conversationId, {
          db,
          groupState: groupStateRepo,
          vanishProofHolds: chainVanishProofHolds,
          peerTrust: peerTrustRepo,
          sessions: ratchetSessionRepo,
          revokedIds: rosterRevokedIdRepo,
          outbox: outboxRepo,
          clock: serverClock,
          rpc,
        }),
    },
    {},
  );
  // The signed prekey's two jobs while the app runs: a forced
  // rotation when a peer's bootstrap names a pair this device cannot open, and
  // the purge of retired pairs once the proof holds.
  signedPrekeyKeeper = new SignedPrekeyKeeper({
    db,
    prekeySecrets: devicePrekeySecretRepo,
    marks: signedPrekeyMarkRepo,
    outbox: outboxRepo,
    heldHandshakes: () =>
      new DepositWaitingRepository(dbHandle).heldSignedPrekeys(HANDSHAKE_DEPOSIT_KINDS),
    barrier: retryBarrierRepo,
    rpc,
    clock: serverClock,
    policy: SPK_POLICY,
    signedTimeQuantumMs: LIFETIME_POLICY.signedTimeQuantumMs,
    identity: async () => {
      const userId = opts.currentUserId;
      const rootId = authStore.getState().rootId;
      if (!userId || !rootId) return null;
      const deviceId = await readDeviceInstallId(devicePrekeySecretRepo);
      if (!deviceId) return null;
      return { userId, deviceId, wrapKey: await getWrapKey(rootId) };
    },
    // The groups whose shares the SERVER serves: a private group lives on devices only,
    // its pull is refused "not a participant", and its sender keys reach this device by
    // deposit, which `drainMailbox` already proves.
    activeGroupIds: async () => {
      const userId = opts.currentUserId;
      return userId ? conversationRepo.listActiveServerGroupIdsForUser(userId) : [];
    },
    drains: {
      fullSync: () => catchUp(),
      // The mailbox read to its end: what was deposited for this device before the pass is
      // here, opened or waiting by name (the fact `mailbox-drained`).
      drainMailbox: () => delivery.puller.pull("purge"),
      pullShares: async conversationId => {
        await groupCrypto.reconcile(conversationId);
      },
    },
    membershipRefused: conversationId => convergeRefusedMembership(conversationId),
    schedule: (ms, fn) => lifetime.after(ms, fn),
    isRunning: () => !shutdownPromise,
  });
  // A PEER's retired sender-key epochs — and the last chain of a member who left
  // or a device the roster revoked — deleted once nothing can still need them: kicked when a full sync or an owed drain
  // finishes — the facts the deletion waits for — never by a timer. One pass at
  // a time; a kick during a pass asks for one more, since the facts moved.
  let peerEpochPruneRunning = false;
  let peerEpochPruneAgain = false;
  kickPeerEpochPrune = () => {
    if (shutdownPromise || lifetime.closing) return;
    if (peerEpochPruneRunning) {
      peerEpochPruneAgain = true;
      return;
    }
    peerEpochPruneRunning = true;
    lifetime.run(
      "senderKey.peer_epoch_prune",
      async () => {
        try {
          do {
            peerEpochPruneAgain = false;
            const outcome = await prunePeerEpochs({
              db,
              senderKeys: senderKeyRepo,
              messages: messageRepo,
              barrier: retryBarrierRepo,
              clock: serverClock,
              self: async () => {
                const userId = opts.currentUserId;
                const identity = await devicePrekeySecretRepo.findIdentity();
                return userId && identity ? { userId, deviceId: identity.device_id } : null;
              },
            });
            if (outcome.kind === "pruned") {
              if (outcome.deleted > 0 || outcome.kept.length > 0) {
                logger.info("senderKey.peer_epochs_pruned", {
                  deleted: outcome.deleted,
                  superseded: outcome.deletedBy.superseded,
                  memberLeft: outcome.deletedBy["member-left"],
                  deviceRevoked: outcome.deletedBy["device-revoked"],
                  kept: outcome.kept.map(k => `${k.conversationId}:${k.chains}:${k.why}`).join(","),
                });
              }
            } else if (outcome.kind === "deferred") {
              logger.debug("senderKey.peer_epoch_prune_deferred", { why: outcome.why });
            }
          } while (peerEpochPruneAgain && !shutdownPromise && !lifetime.closing);
        } finally {
          peerEpochPruneRunning = false;
        }
      },
      err => logStepFailure("senderKey.peer_epoch_prune_failed", err),
    );
  };
  // The skipped message keys of EVERY pairwise session and peer sender chain past
  // `SKIP_TTL`, deleted on the server's clock.
  // A session or chain drops them only when it is next opened; one nobody opens
  // again kept them for ever. Kicked when a full sync or an owed drain finishes,
  // like the prune above, never by a timer; one pass at a time, and a kick during
  // a pass asks for one more.
  let skippedKeySweepRunning = false;
  let skippedKeySweepAgain = false;
  kickSkippedKeySweep = () => {
    if (shutdownPromise || lifetime.closing) return;
    if (skippedKeySweepRunning) {
      skippedKeySweepAgain = true;
      return;
    }
    skippedKeySweepRunning = true;
    lifetime.run(
      "crypto.skipped_key_sweep",
      async () => {
        try {
          do {
            skippedKeySweepAgain = false;
            const rootId = authStore.getState().rootId;
            if (!rootId) break;
            const outcome = await sweepSkippedKeys({
              db,
              sessions: new RatchetSessionStore(ratchetSessionRepo, rootId, suiteFloorRepo),
              senderKeys: new SenderKeyStore(senderKeyRepo, rootId),
              clock: serverClock,
              self: async () => {
                const userId = opts.currentUserId;
                const identity = await devicePrekeySecretRepo.findIdentity();
                return userId && identity ? { userId, deviceId: identity.device_id } : null;
              },
            });
            if (outcome.kind === "swept") {
              // What the pass cost the write connection: a session is read again fresh only
              // when the listing showed a key past the bound.
              if (__DEV__) {
                logger.debug("crypto.skipped_key_sweep_counts", {
                  sessions: outcome.sessions.examined,
                  sessionsReread: outcome.sessionsReread,
                  chains: outcome.chains.examined,
                });
              }
              if (outcome.sessions.keys > 0 || outcome.chains.keys > 0) {
                logger.info("crypto.skipped_keys_swept", {
                  sessions: outcome.sessions.swept,
                  sessionKeys: outcome.sessions.keys,
                  chains: outcome.chains.swept,
                  chainKeys: outcome.chains.keys,
                  raced: outcome.sessions.raced + outcome.chains.raced,
                });
              }
            } else if (outcome.kind === "deferred") {
              logger.debug("crypto.skipped_key_sweep_deferred", { why: outcome.why });
            }
          } while (skippedKeySweepAgain && !shutdownPromise && !lifetime.closing);
        } finally {
          skippedKeySweepRunning = false;
        }
      },
      err => logStepFailure("crypto.skipped_key_sweep_failed", err),
    );
  };
  const unwireSpkRefused = devicePrekeySecretRepo.onSignedPrekeyRefused(
    (spkId, kind) => void signedPrekeyKeeper?.requestForced(spkId, kind),
  );
  // The one-time prekey pool, counted on the SERVER and topped up:
  // at every connect of a device that acts for its account, when the app comes
  // to the foreground, and when a handshake used a key up. The boot pass
  // (`ensureDeviceIdentity`) makes the same look once per launch.
  const oneTimePrekeyKeeper = new OneTimePrekeyKeeper({
    // Not during a push wake's hold: its connect look would run beside the pull; the
    // release's admission kicks it (`unwireOpkAdmitted`).
    acts: () => membership.acting(),
    identity: async () => {
      const userId = opts.currentUserId;
      if (!userId) return null;
      const deviceId = await readDeviceInstallId(devicePrekeySecretRepo);
      return deviceId ? { userId, deviceId } : null;
    },
    replenish: async ({ userId, deviceId }) => {
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("[CompositionRoot] topping up prekeys needs the signed-in seed");
      return replenishOneTimePrekeys(
        {
          userId,
          deviceId,
          createdAt: roundDownToStep(new Date().toISOString(), LIFETIME_POLICY.signedTimeQuantumMs),
        },
        {
          db: labelledDb(db, "prekeys"),
          prekeySecrets: devicePrekeySecretRepo,
          signedPrekeyMarks: signedPrekeyMarkRepo,
          outbox: outboxRepo,
          wrapKey: await getWrapKey(rootId),
          rpc,
        },
      );
    },
    run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    isRunning: () => !shutdownPromise && !lifetime.closing,
  });
  const unwireOpkConnect = rpc.onStateChange((state: string) => {
    if (state === "connected") arrivals.after(() => oneTimePrekeyKeeper.kick("connect"));
  });
  // The namespace gateway's version, for the About row: asked
  // once per connection, held in a store the row reads, never fetched from a
  // render. A stack built when the socket is already up has missed the
  // transition, so it asks once at once.
  const gatewayVersionReader = makeGatewayVersionReader({
    gatewayUrl: SDK_CONFIG.gatewayURLs[0],
    fetch: noStoreFetch,
    deadlineMs: SDK_CONFIG.timeout,
    logWarn: (msg, fields) => logger.warn(msg, fields),
    store: gatewayVersionStore,
  });
  const stopGatewayVersionWatch = rpc.onStateChange((state: string) => {
    if (state === "connected") gatewayVersionReader.onConnected();
  });
  if (rpc.getConnectionState() === "connected") gatewayVersionReader.onConnected();
  const unwireGatewayVersion = () => {
    stopGatewayVersionWatch();
    gatewayVersionReader.stop();
  };
  // A device that starts to act AFTER its connection came up (a new phone, a
  // binding made again) has had its connect skipped: this is its look.
  const unwireOpkAdmitted = membership.onAdmitted(() =>
    arrivals.after(() => oneTimePrekeyKeeper.kick("admitted")),
  );
  const unwireOpkConsumed = emitter.on(ONE_TIME_PREKEY_CONSUMED, () =>
    oneTimePrekeyKeeper.kick("consumed"),
  );
  const unwireOpkForeground = onAppStanding(edge => {
    if (edge === "return") oneTimePrekeyKeeper.kick("foreground");
  });
  // The server's wake for a low pool with the app in front: the native
  // ntfy service hands it to this listener only then. Behind, it starts the
  // headless task instead, which looks through this stack after proving its
  // connection (`runHeadlessPrekeyLook`): this stack's timers are stopped there.
  const unwireOpkPushed = addNtfyPrekeysLowListener(wake => oneTimePrekeyKeeper.pushed(wake));
  // The deposit wake with the app in front: this account's mailbox
  // is pulled. Behind, the native side starts the headless task instead, which
  // pulls through this stack (`runHeadlessMailboxPull`).
  const unwireDepositWake = addNtfyDepositWakeListener(wake => {
    if (wake.userId !== deliveryUserId || !membership.isMember()) return;
    pullForWake("push");
  });
  // A key just landed: a hand-over waiting for it is due now, not at its next
  // backoff — and so is a message waiting for its group's key, which the flusher also remembers for an attempt in flight.
  const unwireKeysCollected = emitter.on(ARCHIVE_KEYS_COLLECTED, payload => {
    const conversationId = payload?.conversationId;
    if (typeof conversationId !== "string") return;
    // What still waits there waits on another key now, and may ask for it (`keyAsker`).
    keyAsker.collected(conversationId);
    // A member's card sealed under that key opens now, and this account's own row
    // may be sealed under it.
    groupCards.keyArrived(conversationId);
    // A key that arrived may be the newer or the older of a pair this device can
    // now link for the group: one row, read and decided when it is sent.
    void db
      .runInTransaction(tx => queueArchiveKeyLink(tx, conversationId, outboxRepo))
      .catch(err => logStepFailure("archive_key_link.queue_failed", err, { conversationId }));
    outboxFlusher.releaseOnNextPass({
      reason: HANDOVER_RELEASED_BY.keyArrived,
      op: ARCHIVE_HANDOVER_OP,
      conversationId,
    });
    void outboxFlusher
      .noteArchiveKeysCollected(conversationId)
      .catch(err =>
        logStepFailure("outbox.archive_key_wait_release_failed", err, { conversationId }),
      );
  });
  // Onboarding's own writes (the profile steps) are queued in the outbox from
  // the start, and SENT once the account is live (`goLive`): the server refuses
  // every write of an account whose recovery words are not confirmed yet
  // (`ACCOUNT_UNFINISHED`), so a send before then was a call known to
  // be refused, said as a failure.
  //
  // The namespace takes this build and device again: what waited goes now,
  // and the topics a refused subscribe held are asked for again.
  const unwireAppRefusal = appRefusalStore.subscribe(() => {
    if (appRefusalStore.get() !== null) return;
    rpc.retakeHeldSubscriptions?.();
    void outboxRepo
      .clearBackoffForCurrentUser()
      .then(() => outboxFlusher.kick())
      .catch(err => logger.error("outbox.app_admitted_release_failed", err));
  });

  // This device's own Ed25519 key, opened for one signature and let go.
  const signAsThisDevice = async (message: Uint8Array): Promise<Uint8Array> => {
    const rootId = authStore.getState().rootId;
    if (!rootId) throw new Error("[CompositionRoot] signing as this device needs an account");
    const identityRow = await devicePrekeySecretRepo.findIdentity();
    if (!identityRow) throw new DeviceIdentityPendingError("sign as this device");
    const identity = openDeviceIdentitySecret(identityRow.sealed_secret, await getWrapKey(rootId));
    return ed25519SignDetached(message, ed25519FromSeed(identity.ed25519Seed).secretKey);
  };
  // THIS SESSION, BOUND TO THIS DEVICE (DeviceSessionBinder, serverless/
  // device-bind): the server takes this device's word only from the session
  // it bound, so a device the account removed cannot name this one. Bound
  // once the account is live and the device stands on its roster, and again
  // whenever the server says this session is not this device's — a write, a
  // call or a subscribe; what waited for it goes the moment it lands.
  // Bound at least once in this process: what the UI starts for the account
  // waits for it (`useDeviceServing`) and is not torn down by a binding made
  // again — a call in progress outlives a session's rebind.
  let sessionBoundOnce = false;
  // The session's `did` (the access token's), or null for a session bound to no device.
  const thisSessionDid = async (): Promise<string | null> => {
    const jwt = await getAuthToken();
    const did = jwt ? (decodeJwtPayload(jwt) as Record<string, unknown> | null)?.did : null;
    return typeof did === "string" && did !== "" ? did : null;
  };
  // An AnChat device and its gateway key, born together: the gate
  // every identity, binding, join and recovery asks first.
  const sessionKey = createSessionKeyGate({
    // The key of THIS stack's account only: in a switch window the signed-in
    // store names the next account, whose key is not this database's to take.
    address: () => {
      const auth = authStore.getState();
      return auth.userId === opts.currentUserId ? auth.walletAddress : null;
    },
    sessionDid: thisSessionDid,
    signInAgain: async () => {
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      await getJwtSessionManager().requestRefresh();
    },
    // The retired key's own session, ended at the gateway with that key before
    // the key goes: never left active there with no key.
    endSession: async did => {
      const auth = authStore.getState();
      if (auth.userId !== opts.currentUserId || !auth.walletAddress) {
        throw new Error("[CompositionRoot] ending a retired key's session needs this account");
      }
      return endOwnGatewaySession(getConnectionLayer().getClient().auth, auth.walletAddress, did);
    },
  });
  const sessionBinder = new DeviceSessionBinder({
    rpc,
    userId: () => opts.currentUserId ?? null,
    // This install's identity, not its copy of the roster: a device approved a
    // moment ago is listed on the server before its own copy says so, and
    // binding is how its first calls get through (device-bind decides).
    device: async () => {
      const identity = await devicePrekeySecretRepo.findIdentity();
      return identity ? { deviceId: identity.device_id } : { deferred: "no-identity" };
    },
    sessionDid: thisSessionDid,
    sessionKey,
    sign: message => signAsThisDevice(message),
    // The pair the server last answered, kept across processes (local 0334).
    stored: (() => {
      const repo = new DeviceSessionBindingRepository(dbHandle);
      return {
        find: () => repo.find(),
        save: (binding: { deviceId: string; did: string }) => repo.save(binding, Date.now()),
        clear: () => repo.clear(),
      };
    })(),
    onBound: () => {
      // What acts for the account starts now, not on the roster listing this
      // device a round trip earlier: everything sent in between was refused
      // (push, presence, reconciles, TURN). The same on a
      // binding made again after a refusal: the connect-time work runs again
      // (`membership.onAdmitted`), on the connection it has.
      membership.setSessionBound(true);
      // The wake's timeline (`wakeMark`).
      wakeMark("session_bound");
      startupMark("session_bound");
      if (!sessionBoundOnce) {
        sessionBoundOnce = true;
        emitter.emit(DEVICE_SESSION_BOUND);
      }
      syncEngine.sessionBound();
      // A push wake's binding: the outbox's release (a write turn) and the ends of
      // removed sessions (a round trip) wait for the wake's release, beside the admission.
      membership.afterHold(() => {
        lifetime.run(
          "outbox.session_bound_release",
          async () => {
            await outboxRepo.clearBackoffForCurrentUser();
            outboxFlusher.kick();
          },
          err => logStepFailure("outbox.session_bound_release_failed", err),
        );
        endRevokedSessions("bound");
      });
    },
  });
  // THE SESSIONS OF THE DEVICES THIS ACCOUNT REMOVED, ended at the gateway
  // (RevokedSessionEnder): refused by every function that asks for the device,
  // a removed device's session could still reach one that does not over the
  // gateway's own routes until it is ended there. Any device of the account
  // finishes what another began; the server records what is done.
  const sessionEnder = new RevokedSessionEnder({
    rpc,
    userId: () => opts.currentUserId ?? null,
    sign: signAsThisDevice,
    device: retryDevice,
    // This install's own session, which no removed device's is.
    sessionDid: thisSessionDid,
    // What this device's own verified roster holds of a device the server
    // says it removed — the head it recorded, and the keys its walk recorded
    // the device under when a link took it off. Fresh:
    // the review that recorded the removal is what asked.
    removalListing: async deviceId => {
      const userId = opts.currentUserId;
      if (!userId) throw new Error("[CompositionRoot] judging a removed session needs an account");
      const head = await ownRosterRepo.find(userId, "fresh");
      if (!head?.roster_blob || !head.account_sig) {
        throw new Error(
          "[CompositionRoot] judging a removed session needs the recorded roster link",
        );
      }
      // The head says whether the device stands or is still listed as revoked;
      // a device cleared from "Removed" is in neither, and its removal is the
      // cumulative revoked set's to say.
      const link = parseRosterBlob(head.roster_blob, head.account_sig, head.cosig);
      return removalListingOf(
        {
          stands: link.devices.some(d => d.deviceId === deviceId),
          revoked: link.revoked.some(r => r.deviceId === deviceId),
        },
        await rosterRevokedIdRepo.revokedRecord(userId, deviceId, "fresh"),
      );
    },
    removalEvidence: async (sessionDeviceId, removedDeviceId, removal) => {
      const userId = opts.currentUserId;
      if (!userId) throw new Error("[CompositionRoot] ending a session needs the account");
      // The account's signed statement that this install — the gateway device
      // `sessionDeviceId`, the AnChat device `removedDeviceId` — was removed,
      // sent with `device.session-ended`, whose function attaches it to the
      // gateway's revoke (`revoke_device`): the removed phone checks
      // it against the account key its own seed derives, with no database,
      // before it erases itself. Signed only for a
      // removal this device's own verified chain records — its head's revoked
      // set, or the cumulative one once the device was cleared from "Removed"
      // (`removal`) — and signed cold:
      // `I_acct` is opened under the history key for this one signature and zeroed.
      const rootId = authStore.getState().rootId;
      if (!rootId) throw new Error("[CompositionRoot] ending a session needs the signed-in root");
      const head = await ownRosterRepo.find(userId, "fresh");
      if (!head?.roster_blob || !head.account_sig || !head.cosig) {
        throw new Error("[CompositionRoot] ending a session needs the recorded roster link");
      }
      const link = {
        roster_blob: head.roster_blob,
        account_sig: head.account_sig,
        cosig: head.cosig,
      };
      // The identity opens only unlocked: locked, this throws
      // `AccountIdentityLockedError` before anything is sent, the session stays owed,
      // and the unlock asks the ender again (`HISTORY_UNLOCKED`).
      return withAccountIdentity(rootId, accountIdentity =>
        encodeRemovalEvidence(
          {
            namespace: ENV.NAMESPACE,
            userId,
            gatewayDeviceId: sessionDeviceId,
            deviceId: removedDeviceId,
            head: link,
            removal,
            signedAt: formatStrictTime(serverClock.nowMs()),
          },
          accountIdentity,
        ),
      );
    },
  });
  const endRevokedSessions = (reason: string): Promise<void> =>
    lifetime.job(
      "device_session.end_owed",
      () => sessionEnder.endOwed(reason),
      err => {
        // The removal's evidence is the account's signature: locked, it waits for the
        // unlock, which asks again. Not a failure.
        if (err instanceof AccountIdentityLockedError) {
          logger.info("device_session.end_waits_unlock", { reason });
          armReopenJob(REOPEN_JOBS.sessionEnds);
          return;
        }
        logStepFailure("device_session.end_failed", err, { reason });
      },
    );
  // WHAT THE ACCOUNT'S SIGNATURE WAITED FOR: the account identity's
  // secret opens only unlocked, so every signer that met the lock left its work owed —
  // the re-key and departure debts in their tables, the lost roster changes in theirs,
  // the sessions the server still owes an end. The opening runs them again, one after another,
  // each armed by its signer meeting the lock (`historyReopenWork.ts`), and once per process.
  const rekeysOwedAtUnlock = () =>
    lifetime.job(
      "groupState.rekey_drain_unlocked",
      () => drainGroupRekeysNow(),
      err => logStepFailure("groupState.rekey_drain_failed", err),
    );
  const departuresOwedAtUnlock = () =>
    lifetime.job(
      "groupState.departure_drain_unlocked",
      () => drainGroupDeparturesNow(),
      err => logStepFailure("groupState.departure_drain_failed", err),
    );
  const rosterRebuildsAtUnlock = () => runOwedRosterRebuilds("history_unlocked");
  const sessionEndsAtUnlock = () => endRevokedSessions("history_unlocked");
  // Armed for an earlier process's debts once the account is live (`goLive`), never before.
  const signerJobs = [
    registerReopenJob(REOPEN_JOBS.groupRekeys, {
      run: rekeysOwedAtUnlock,
      stillOpen: () => historyOpen(),
    }),
    registerReopenJob(REOPEN_JOBS.groupDepartures, {
      run: departuresOwedAtUnlock,
      stillOpen: () => historyOpen(),
    }),
    registerReopenJob(REOPEN_JOBS.rosterRebuilds, {
      run: rosterRebuildsAtUnlock,
      stillOpen: () => historyOpen(),
    }),
    registerReopenJob(REOPEN_JOBS.sessionEnds, {
      run: sessionEndsAtUnlock,
      stillOpen: () => historyOpen(),
    }),
  ];
  const unwireSignersOnUnlock = () => signerJobs.forEach(off => off());
  // Asked once the review RECORDED a new head, never on the ack of a link of
  // ours nor on the tap that queued it: the ender proves each session against
  // what this device's verified head records, and before the review writes it
  // the removed device still stands there — the ender said so at error level
  // and ended nothing. It also covers a removal
  // another device of ours signed.
  const unwireRosterWrittenEnd = emitter.on(OWN_ROSTER_RECORDED, () =>
    endRevokedSessions("roster_recorded"),
  );
  const bindSession = (reason: string, refusedCode?: string): void => {
    lifetime.run(
      "device_session.bind",
      () =>
        refusedCode === undefined
          ? sessionBinder.ensureBound(reason)
          : sessionBinder.refused(refusedCode),
      err => logStepFailure("device_session.bind_failed", err, { reason }),
    );
  };
  // The server says this session is not this device's: nothing more acts for
  // the account until it is bound again — it would only be refused.
  const unwireSessionUnbound = emitter.on(DEVICE_SESSION_UNBOUND, payload => {
    const code = (payload as { code?: unknown } | undefined)?.code;
    membership.setSessionBound(false);
    bindSession("refused", typeof code === "string" ? code : "DEVICE_UNBOUND");
  });
  const unwireRegisteredBind = emitter.on("own_device_registered", () => bindSession("registered"));
  // A row held for this device's identity or registration is due the moment the
  // device stands: released here rather than at its 30-second floor.
  const unwireRegisteredRelease = emitter.on("own_device_registered", () => {
    lifetime.run(
      "outbox.registered_release",
      async () => {
        for (const reason of [DEVICE_IDENTITY_PENDING, "DEVICE_NOT_REGISTERED"]) {
          await outboxRepo.releaseWaiting({ reason });
        }
        outboxFlusher.kick();
      },
      err => logStepFailure("outbox.registered_release_failed", err),
    );
  });
  // On every connection of a live account: the session's token is the one the
  // connection was opened with, and the first ask (`goLive`) can come before
  // there is one at all (a cold start refreshing its token) — nothing else
  // asks again for a binding the server already holds. Answered from this
  // process's memory when nothing changed.
  const unwireConnectedBind = rpc.onStateChange((state: string) => {
    if (state === "connected" && liveStart.current() !== null) bindSession("connected");
  });
  const unwireHeldBind =
    rpc.onSubscriptionHeld?.(code => {
      if (!isSessionBindingRefusal(code)) return;
      membership.setSessionBound(false);
      bindSession("subscribe_held", code);
    }) ?? (() => {});

  // A subscribe the gateway held for its restricted token: one
  // session refresh; the socket retakes the held topics itself once its token swap is acknowledged.
  const restrictedRetake = new RestrictedSubscribeRetake({
    isMember: membership.isMember,
    requestRefresh: async () => {
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      await getJwtSessionManager().requestRefresh();
    },
  });
  const unwireRestrictedHeld = rpc.onSubscriptionHeld?.(restrictedRetake.held) ?? (() => {});

  // THIS DEVICE WAS REMOVED, as our own roster records it (`self_revoked_at`):
  // it applies nothing more, live or caught up, and sends nothing it had
  // queued — the router would refuse every write, and each refusal would
  // only mark another row FAILED behind the removed-device screen. The
  // roster review runs at boot, on every roster change, and whenever the
  // server refuses this device (`server_refused_device`), so it is the answer
  // that arrives. After both have started, so neither restarts what this
  // stopped.
  //
  // And it comes off push. `device-revoke` deleted its rows, but push
  // registration goes to the gateway directly, not through the router that
  // refuses this device — so a phone offline when it was removed re-registers
  // on its next launch, before its roster review has run, and would go on
  // showing every sender and conversation in its banners (security review).
  // The push registration hook does it — the one writer of this device's push
  // rows, after a fresh JWT and until it settled — woken by the standing
  // topic `refreshStanding` emits on this very change.
  // Once per session: the roster topic fires on every change.
  // Each stop logged as itself: a deleted account, a removed device and a
  // device whose place another key took are three facts, not one.
  // THE NOTIFICATION DIRECTORY: the names the push composers read,
  // since a push carries ids only. Written from the local database once the
  // account is live (`goLive`), erased with the account's files, and stopped and
  // erased when this device is removed.
  const notificationDirectory = opts.currentUserId
    ? new NotificationDirectoryWriter({
        accountId: opts.currentUserId,
        readSnapshot: userId => new NotificationDirectoryRepository(dbHandle).readSnapshot(userId),
        write: writeNotificationDirectory,
        // iOS only (the extension's badge): the same number the app sets on the icon.
        badge:
          Platform.OS === "ios"
            ? {
                unreadCount: userId => messageRepo.getTotalUnreadCount(userId),
                now: () => Date.now(),
              }
            : undefined,
        subscribe: (topic, handler) => emitter.on(topic, handler),
        schedule: (ms, fn) => lifetime.after(ms, fn),
        run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
        // The keys a ring push is opened with, re-derived only when the active
        // contacts or the mailbox changed (`ringDirectory.ts`); the writer writes only new bytes.
        ring: {
          read: () => ringDirectory.read(),
          topics: [CONTACTS_CHANGED, MAILBOX_STATE_CHANGED],
        },
      })
    : null;
  // WHAT THE IPHONE'S NOTIFICATION EXTENSION IS SHARED: the delivery key ring, the
  // peek seed, the mailbox, `told_through`. iOS only: Android's headless task opens the deposits
  // itself. Started and stopped with the directory; erased with it (`eraseNotificationDirectory`).
  const peekShare =
    opts.currentUserId && Platform.OS === "ios"
      ? new PeekShareWriter({
          accountId: opts.currentUserId,
          rosterTopic: ownRosterTopic(opts.currentUserId),
          readMailbox: () => new MailboxStateRepository(dbHandle).current(),
          readRing: readDeliveryKeys,
          peekSeed: async () => (await peekKeeper.ensure()).seed,
          peekUrl: peekFunctionUrl(),
          writeShare: writePeekShare,
          advanceToldThrough,
          subscribe: (topic, handler) => emitter.on(topic, handler),
          run: (label, work, onFailure) => lifetime.run(label, work, onFailure),
        })
      : null;
  const QUIESCED_EVENT: Record<ThisDeviceStop["kind"], string> = {
    vanished: "account.vanished_quiesced",
    removed: "device.removed_quiesced",
    displaced: "device.displaced_quiesced",
    lapsed: "device.lapsed_quiesced",
  };
  const quiesceIfRemoved = makeQuiesceOnStop({
    userId: () => opts.currentUserId ?? null,
    stop: userId => thisDeviceStop(ownRosterRepo, userId, "fresh"),
    // Removed (not lapsed, displaced or vanished): the gateway has revoked this
    // device's session, so every reconnect would be refused. The connection
    // stays down, as a state of its own.
    endConnection: () => rpc.markDeviceRemoved(),
    // ROOT CAUSE of the 34 s this device once took to quiesce: a stop
    // that had to FETCH its code when it ran. `await import("anchat-ntfy")` is a
    // lazy bundle request to Metro in a development build, and it took 32 s.
    // So nothing in here imports at run time: `stopNtfySubscription` is a static
    // import, as in every other module that uses the ntfy facade, and safe on
    // iOS (the facade finds no native module there and returns at once). The
    // budget these stops run under is the backstop, not the fix.
    quiesce: stoppedDeviceQuiesce({
      begin: () => {
        membership.set(false);
        syncEngine.markDeviceRemoved();
        outboxFlusher.markDeviceRemoved();
      },
      stops: {
        "outbox flusher": () => outboxFlusher.stop(),
        "turn schedule": async () => turnService.stop(),
        "ntfy subscription": () => stopNtfySubscription(),
        // Stopped first and waited for, so a write in flight cannot put the
        // names back behind the erase.
        "notification directory": async () => {
          await notificationDirectory?.stop();
          await peekShare?.stop();
          // The declines its notification kept to send (Android) are erased whatever becomes
          // of the directory's erase (whose failure the quiesce says).
          const declines = () =>
            opts.currentUserId
              ? eraseCallDeclinesOf(opts.currentUserId).catch((err: unknown) =>
                  logger.warn("teardown.call_declines_not_erased", {
                    error: err instanceof Error ? err.name : "unknown",
                  }),
                )
              : Promise.resolve();
          // And what its rings, taps and pushes left in the phone's sealed records (Android).
          const records = () =>
            opts.currentUserId
              ? erasePhoneRecordsOf(opts.currentUserId).catch((err: unknown) =>
                  logger.warn("teardown.phone_records_not_erased", {
                    error: err instanceof Error ? err.name : "unknown",
                  }),
                )
              : Promise.resolve();
          try {
            if (opts.currentUserId) await eraseNotificationDirectory(opts.currentUserId);
          } finally {
            await declines();
            await records();
          }
        },
      },
      // Two facts, two shapes: every stop settled, or these outlived / failed.
      said: (stop, userId, { outlived, failed }) =>
        logger.warn(
          QUIESCED_EVENT[stop.kind],
          outlived.length === 0 && failed.length === 0
            ? { userId, settled: true }
            : { userId, settled: false, outlived, failed },
        ),
    }),
  });
  const logQuiesceFailure = (err: unknown) => logStepFailure("device.removed_check_failed", err);
  const checkRemoved = (): void =>
    lifetime.run("device.removed_check", () => quiesceIfRemoved(), logQuiesceFailure);
  const unwireRemovedSync = opts.currentUserId
    ? emitter.on(ownRosterTopic(opts.currentUserId), checkRemoved)
    : () => undefined;
  checkRemoved();

  // The standing moves on our own roster (an approval or a recovery listed
  // this device) and on the admission row (a request sent, answered, expired).
  // Admitted: the sync engine pulls what it was refused while waiting, and the
  // outbox sends what it held.
  /**
   * `fromRefusal`: read because the server refused this device. Then a still
   * "member" verdict does not restart sync — that would ask the server again
   * at round-trip rate; only a real move to member does.
   */
  const { makeRefusedMemberResume } = await import("@/infrastructure/sync/refusedMemberResume");
  // The standing is read again when the wait ends: a credential can lapse on
  // time alone during it, and only a device still a member resumes.
  const refusedMemberResume = makeRefusedMemberResume(() => checkStanding());
  /** The refusal code of a read that was overtaken, for the read that overtook it. */
  let carriedRefusal: string | null = null;
  /** `refusal`: the code of the server refusal that asked for this read, or null. */
  const refreshStanding = async (
    refusal: string | null = null,
  ): Promise<ThisDeviceStanding | null> => {
    const ticket = standingPublisher.beginRead();
    const standing = await readStanding();
    if (!standing) return null;
    // Overlapping reads: an older one that finishes late is dropped whole (it
    // applies nothing a newer reading has not). The refusal that asked for it is
    // not lost: the newest read answers it.
    if (!standingPublisher.isLatestRead(ticket)) {
      if (refusal !== null) carriedRefusal = refusal;
      return standingPublisher.current();
    }
    const why = refusal ?? carriedRefusal;
    carriedRefusal = null;
    const fromRefusal = why !== null;
    const wasHeld = currentHold();
    const wasInactive = lastStandingKind === "inactive";
    const moved = lastStandingKind !== standing.kind;
    lastStandingKind = standing.kind;
    // Published before it is announced (the publisher), and announced on every
    // change of the FULL value (an expiry, an admission row's state), not only
    // of its kind: the screens render from this value. A first reading after
    // boot is also a move, so a companion already inactive takes itself off push.
    const changed = standingPublisher.publish(standing);
    if (moved && !changed && opts.currentUserId) {
      emitter.emit(thisDeviceStandingTopic(opts.currentUserId));
    }
    // An inactive COMPANION leaves push — done by the push
    // registration hook, the one writer of this device's push rows, which the
    // standing topic just emitted wakes (`useOramaPushRegistration`).
    membership.set(standing.kind === "member");
    if (standing.kind === "member" && (moved || !fromRefusal)) {
      restrictedRetake.rearm();
      refusedMemberResume.cancel();
      syncEngine.admitted();
    } else if (standing.kind === "member" && why !== null) {
      // Refused, and still a member by our own roster: resume once, later.
      refusedMemberResume.stillMember(why);
    } else {
      refusedMemberResume.cancel();
    }
    if (wasHeld !== currentHold()) outboxFlusher.kick();
    // Revived: what waited on DEVICE_EXPIRED goes now, not at its
    // next deferred attempt.
    if (wasInactive && standing.kind === "member") {
      await outboxRepo.clearBackoffForCurrentUser();
      outboxFlusher.kick();
    }
    return standing;
  };
  const logStandingFailure = (err: unknown) => logStepFailure("device.standing_check_failed", err);
  /** Read the standing as a job of this stack: shutdown waits for it. */
  const checkStanding = (refusal: string | null = null): void =>
    lifetime.run("device.standing_check", () => refreshStanding(refusal), logStandingFailure);
  /**
   * Run `work` as a job of this stack and hand its value back. A closing stack
   * starts nothing and answers null: the caller's screen is going away with it.
   * The job's own handler is told only of real faults.
   */
  const jobResult = <T>(
    label: string,
    work: () => Promise<T>,
    onFailure: (err: unknown) => void,
  ): Promise<T | null> =>
    new Promise((resolve, reject) => {
      if (lifetime.closing) return resolve(null);
      lifetime.run(
        label,
        async () => {
          try {
            resolve(await work());
          } catch (err) {
            if (lifetime.closing) resolve(null);
            else reject(err);
            throw err;
          }
        },
        onFailure,
      );
    });
  /**
   * Read the standing now, as a job of this stack, and hand it back: for the
   * one caller that just wrote the records and needs the verdict (the
   * admission gate after the identity bootstrap). Shutdown waits for it.
   */
  const refreshDeviceStanding = (): Promise<ThisDeviceStanding | null> =>
    jobResult("device.standing_refresh", refreshStanding, logStandingFailure);
  const unwireStanding = opts.currentUserId
    ? (() => {
        const userId = opts.currentUserId;
        const offRoster = emitter.on(ownRosterTopic(userId), () => checkStanding());
        const offAdmission = emitter.on(ownAdmissionTopic(userId), () => checkStanding());
        // A restore begun, ended or continued past: the member's `restore`
        // is what "Restoring your account…" covers the app for, so it is read again here.
        const offRestore = emitter.on(GROUP_RESTORE_CHANGED, () => checkStanding());
        // A device lapses by time alone, so no roster event marks it: the
        // server's first DEVICE_EXPIRED is the signal to read the standing
        // again — it becomes `inactive`, membership gating stops the refused
        // passes, and the banner shows.
        const offRefused = emitter.on("server_refused_device", payload =>
          checkStanding(refusalCode(payload, "server_refused_device")),
        );
        // Sync waits on an admission refusal too (PENDING / DENIED / EXPIRED),
        // which no RPC wrapper reports: without this, a node behind an
        // approval left an approved device syncing nothing until relaunch.
        const offAwaiting = emitter.on(SYNC_AWAITING_ADMISSION, payload =>
          checkStanding(refusalCode(payload, SYNC_AWAITING_ADMISSION)),
        );
        // Once at boot: the standing the outbox and membership started from is
        // also the one push and the banner start from.
        checkStanding();
        return () => {
          offRoster();
          offAdmission();
          offRestore();
          offRefused();
          offAwaiting();
          refusedMemberResume.cancel();
        };
      })()
    : () => undefined;

  // The roster facts the device screens show: read here, as jobs of
  // this stack, and published on their own topics. The hooks only subscribe.
  const emitOwn = (topic: (userId: string) => string) => () => {
    if (opts.currentUserId) emitter.emit(topic(opts.currentUserId));
  };
  // Null until the first read: "not read yet" and "no devices" are two facts.
  const pendingDevicesPublisher = makePublishedValue<PendingDevice[] | null>(
    null,
    emitOwn(pendingDevicesTopic),
  );
  const unwirePendingDevices = opts.currentUserId
    ? (() => {
        const userId = opts.currentUserId;
        const check = () =>
          lifetime.run(
            "devices.pending_check",
            async () => {
              const ticket = pendingDevicesPublisher.beginRead();
              const read = await readPendingDevices({ ownRosterRepo, outboxRepo }, userId);
              pendingDevicesPublisher.publishRead(ticket, read);
            },
            err => logStepFailure("pendingDevices.read_failed", err),
          );
        const offs = subscribeRosterOrRemovalMoved(emitter, userId, check);
        check();
        return () => offs.forEach(off => off());
      })()
    : () => undefined;

  const ownDevicesPublisher = makePublishedValue<OwnDevicesView>(
    OWN_DEVICES_LOADING,
    emitOwn(ownDevicesTopic),
  );
  const loadOwnDevices = async (): Promise<void> => {
    const userId = opts.currentUserId;
    if (!userId) return;
    const ticket = ownDevicesPublisher.beginRead();
    try {
      const read = await readOwnDevices(
        {
          devicePrekeySecretRepo,
          rpc,
          ownRosterRepo,
          rosterRevokedIdRepo,
          ownDeviceCredentialRepo,
          serverClock,
          outboxRepo,
        },
        userId,
        signedInRootIdOf(userId),
      );
      ownDevicesPublisher.publishRead(ticket, { ...read, loading: false, error: null });
    } catch (err) {
      // A stack that is closing ended this read: the job's classification says so.
      if (lifetime.closing) throw err;
      // Surfaced, not swallowed: "could not read the roster" and "the roster
      // says you have one device" must never look the same. A list already on
      // screen stays WITH the error above it; a first read that fails shows none.
      const reason = err instanceof Error ? err.message : String(err);
      logStepFailure("ownDevices.load_failed", err);
      ownDevicesPublisher.publishRead(ticket, {
        ...ownDevicesPublisher.current(),
        loading: false,
        error: reason,
      });
    }
  };
  const logOwnDevicesFailure = (err: unknown) => logStepFailure("ownDevices.job_failed", err);
  const reloadOwnDevices = () =>
    lifetime.run("devices.own_load", loadOwnDevices, logOwnDevicesFailure);
  /** Read the list now, as a job of the stack; resolves when it is published. */
  const refreshOwnDevices = async (): Promise<void> => {
    await jobResult("devices.own_load", loadOwnDevices, logOwnDevicesFailure);
  };
  // The list is a SERVER document read over the network, so it is read only
  // while a screen watches it: the first watcher starts the read and the topics,
  // the last one ends them.
  const ownDevicesWatch = makeOwnDevicesWatch({
    closing: () => lifetime.closing,
    start: () => {
      ownDevicesPublisher.publish(OWN_DEVICES_LOADING);
      const offs = subscribeRosterOrRemovalMoved(
        emitter,
        opts.currentUserId ?? "",
        reloadOwnDevices,
      );
      reloadOwnDevices();
      return () => offs.forEach(off => off());
    },
  });
  const stopOwnDevicesWatch = ownDevicesWatch.stopAll;
  const watchOwnDevices = (): (() => void) =>
    opts.currentUserId ? ownDevicesWatch.watch() : () => undefined;

  // OutboxLifecycleGuard — drains pending rows on AppState active→background
  // so iOS doesn't suspend mid-flight. Critical defense-in-depth: the user
  // pattern "send + immediately swipe home" was previously dropping the row
  // because the 50ms outbox debounce missed the iOS suspend window. See
  // src/infrastructure/lifecycle/OutboxLifecycleGuard.ts comment.
  const { OutboxLifecycleGuard } = await import("@/infrastructure/lifecycle/OutboxLifecycleGuard");
  const outboxLifecycleGuard = new OutboxLifecycleGuard(outboxFlusher);
  outboxLifecycleGuard.start();
  holdWhilePreparing = (name, work) => outboxLifecycleGuard.holdWhilePreparing(name, work);

  // ── The account goes live ──────────────────────────────────────────────
  //
  // Everything below runs for an account that FINISHED signup on this device
  // (authStore `authenticated`), never during onboarding: the infra is built
  // as soon as a userId exists, because the onboarding steps write through the
  // local db and the outbox, but an account in the middle of its signup is not
  // live — it syncs nothing, subscribes to nothing, reconciles nothing, and
  // the server would refuse it anyway. `infraLifecycle` calls this
  // once the status says so; it is idempotent.
  let hasSyncedOnce = false;
  let unwireReconnectFloor: (() => void) | undefined;
  let unwireForegroundSync: (() => void) | undefined;
  let unwireConversationReconcile: (() => void) | undefined;
  let unwireOwedDrain: (() => void) | undefined;
  let unwireBlocksReconcile: (() => void) | undefined;
  // Which live attempt is current; an undone one stops what it left running.
  let liveAttempt = 0;
  // Set by `shutdown` (below); `goLive` reads it.
  let shutdownPromise: Promise<void> | null = null;
  // What going live wired, undone together: on a failed start (so a retry
  // begins from nothing) and at shutdown.
  const undoLive = (): void => {
    liveAttempt += 1;
    // Each undone whatever the one before it did: a disposer that throws must
    // not leave the rest wired into a closing stack (and `quiesce` calls this).
    attemptEach({
      conversationReconcile: () => unwireConversationReconcile?.(),
      owedDrain: () => unwireOwedDrain?.(),
      blocksReconcile: () => unwireBlocksReconcile?.(),
      reconnectFloor: () => unwireReconnectFloor?.(),
      foregroundSync: () => unwireForegroundSync?.(),
      profileSync: () => profileSync.stop(),
      notificationDirectory: () => void notificationDirectory?.stop(),
      peekShare: () => void peekShare?.stop(),
    });
    unwireConversationReconcile = undefined;
    unwireOwedDrain = undefined;
    unwireBlocksReconcile = undefined;
    unwireReconnectFloor = undefined;
    unwireForegroundSync = undefined;
  };
  // How the stack goes live, a push wake's way included (`liveStart.ts`). `startFull`
  // (below) is the whole start; a wake holds the admission and binds, nothing else.
  const liveStart = makeLiveStart({
    closing: () => shutdownPromise !== null,
    holdAdmissions: () => membership.holdAdmissions(),
    bindSession: () => {
      // The session bound to this device, from the pair an earlier process kept when it can
      // (`DeviceSessionBinder`): the router takes nothing from a device that has not.
      bindSession("live");
      logger.info("infra.live_wake");
    },
    startFull: () => startFull(),
  });
  const goLive = liveStart.goLive;
  const endWakeProfile = liveStart.endWakeProfile;
  const startFull = (): Promise<void> =>
    (async () => {
      const attempt = ++liveAttempt;
      startSocket.begin(rpc.getConnectionState());
      poolReadyMarked = false;
      // The start's timeline (`startupMark`), where the write connection's time goes from here
      // (`db.lane_summary`), and what this phone asks of its address in its first minutes.
      startupMark("live");
      if (planeCount) {
        db.summaryBegin();
        planeCount.begin();
        lifetime.after(60_000, () => planeCount.say());
        lifetime.after(180_000, () => planeCount.say());
      }
      // An app killed with "Vanish didn't confirm" on screen: what has not left
      // is taken back BEFORE the outbox sends anything; what may have left is kept for Settings
      // to show again. A failure is said by name and the start goes on.
      if (opts.currentUserId) {
        const uid = opts.currentUserId;
        try {
          await settleUnconfirmedVanishAtBoot(uid, {
            db,
            outbox: outboxRepo,
            jobs: new DepositJobRepository({
              execute: (sql, args) => db.execute(sql, args as readonly SqlArg[] | undefined),
              getAllFresh: <T>(sql: string, args?: readonly unknown[]) =>
                db.getAllFresh<T>(sql, args as readonly SqlArg[] | undefined),
            }),
            groupOverlays: groupLogStore,
            record: {
              read: id => readUnconfirmedVanish(db, id),
              hold: id => holdUnconfirmedVanish(db, id),
              clear: id => clearUnconfirmedVanish(db, id),
              noteOutcome: (id, outcome) => noteUnconfirmedVanishOutcome(db, id, outcome),
            },
          });
        } catch (err) {
          // The vanish and its notices stay held (`vanish_unconfirmed.held`): the outbox below
          // sends neither; the next start settles it again. A hold that cannot be written
          // stops the start here, by name, rather than send the vanish.
          logger.error("settings.vanish_unconfirmed_settle_failed", err);
          await holdUnconfirmedVanish(db, uid);
        }
      }
      // A device that has registered a mailbox before has messages to read at this start:
      // upkeep waits for them from now (the pull's own hold takes over). The hold is taken at
      // once and the mailbox's row read beside it, nothing awaited: a device with no mailbox
      // yet (or whose read fails) ends it when the read answers.
      // MUTATION: the read awaited here — the outbox's start waits for a database turn.
      const endExpected = arrivals.hold("expected");
      void new MailboxStateRepository(dbHandle).current().then(
        state => {
          if (state === null) endExpected();
        },
        err => {
          endExpected();
          logStepFailure("startup.mailbox_state_unread", err);
        },
      );
      // What onboarding queued goes now, in its order (see the bootstrap above).
      await outboxFlusher.start();
      // This account's own copies that outlived their rows' settle go on beside the outbox, once
      // the relations (the doors they go through) stand: never behind the arrivals, a second
      // phone's copy is something a person sees.
      // MUTATION: not started — a copy left by a kill reaches the other phone only when a door
      //   arrives.
      lifetime.run(
        "delivery.own_copies_start",
        async () => {
          if (await whenRelationsWired()) await delivery.scheduler.startOwnCopies();
        },
        err => logStepFailure("delivery.own_copies_start_failed", err),
      );
      await syncEngine.start();
      // What the account's signature owed the unlock in an earlier process (a lost roster
      // change, re-keys, departures, session ends, migration 0322): the account is live now.
      // Run at this process's first opening of the vault: now, when it is open already.
      owedRosterRebuildsLive = true;
      for (const job of [
        REOPEN_JOBS.rosterRebuilds,
        REOPEN_JOBS.groupRekeys,
        REOPEN_JOBS.groupDepartures,
        REOPEN_JOBS.sessionEnds,
      ]) {
        armReopenJob(job);
      }
      if (opts.currentUserId && historyVaultOf(signedInRootIdOf(opts.currentUserId)).isOpen()) {
        void runArmedReopenJobs();
      }
      // The account is live: the profile reads begin (they act only while the
      // device serves it). A stub row's bare profile is asked for at once.
      profileSync.start();
      // The names its pushes are composed from (a push carries ids only).
      notificationDirectory?.start();
      peekShare?.start();
      // What the account's other devices put in the keyring while this one was away.
      profileKeyring.request("boot");
      groupCards.requestReconcile("boot");
      // The escrow's opening key is held to its bound at every start: 30
      // days, a root held, a recovery that ended. A failure is said and the next start retries.
      lifetime.run(
        "profile.escrow_settle_boot",
        () => profileEscrow.settleOpeningKey("boot"),
        err => logStepFailure("profile.escrow_opening_key_settle_failed", err, { why: "boot" }),
      );
      // The account records, the day's tokens and the door pass start when the
      // device SERVES the account (`mailbox.serving`), not here: the server
      // refuses each to a session bound to no device.
      // What was owed before the app last closed is derived from the rows again.
      profileDistribution.requestReconcile("live");
      // The session bound to this device before anything else it sends: the
      // router takes nothing else from a device that has not (DEVICE_UNBOUND).
      // Its release (`onBound`) ends what an earlier run left of a removal.
      bindSession("live");
      // Auto-subscribe to the user's canonical idle topics so wake-ups arrive
      // even when no chat screen is open. The
      // user/{uid}/feed topic is the Layer-3 digest — subscribing to just this
      // one topic gives the chat list its updates without N per-conversation
      // subscriptions when idle.
      //
      // Must run AFTER `syncEngine.start()` — `subscribeTopic` short-circuits
      // when the engine isn't running. The previous ordering silently dropped
      // every subscription at boot, which on HTTP transport (where `subscribe`
      // is a no-op anyway) compounded into "test never sees new conversations
      // until they pull-to-refresh".
      // Reconnect pull-floor state. `hasSyncedOnce` latches true after
      // the FIRST successful boot fullSync so the floor never replays a fresh device's
      // feed from cursor 0 (the boot path owns that first sync). `unwireReconnectFloor`
      // is assigned inside the per-user block below and torn down in shutdown.

      if (opts.currentUserId) {
        const uid = opts.currentUserId;
        const idleTopics = [
          `user/${uid}/feed`,
          `user/${uid}/profile`,
          `user/${uid}/account`,
          `user/${uid}/requests`,
          `user/${uid}/blocks`,
          `user/${uid}/settings`,
          // No `user/<uid>/calls`: nothing has written it since the calls left the
          // server (no call rows, history on each device), so it is not subscribed.
          // A deposit reached one of this account's mailboxes: a wake
          // only, routed to the mailbox puller and never read as deltas.
          delivery.wakeTopic,
          // The account records: record.changed {record_id, version}.
          recordsTopic(uid),
          // No `users/global`: nothing publishes a
          // profile any more, and a peer's profile reaches this device only by
          // ProfileSync's pull, for an account it is related to.
        ];
        for (const t of idleTopics) syncEngine.subscribeTopic(t);
        // The admins' topics of the groups this account owns or administers: where their ban lists and join requests arrive,
        // readable by those alone. Registered by
        // a snapshot, a promotion or the opened list (startAdminTopic); dropped when the
        // role ends (endAdminTopic).
        void db
          .getAll<{ topic: string }>(
            `SELECT topic FROM local_sync_state WHERE topic LIKE 'group/%/admins'`,
          )
          .then(rows => {
            for (const r of rows) syncEngine.subscribeTopic(r.topic, { catchUp: true });
          })
          .catch(err =>
            logger.error(
              "group_admin_topics.subscribe_failed",
              err instanceof Error ? err : new Error(String(err)),
            ),
          );
        emitter.on(GROUP_ADMIN_TOPIC_STARTED, payload =>
          syncEngine.subscribeTopic((payload as { topic: string }).topic, { catchUp: true }),
        );
        emitter.on(GROUP_ADMIN_TOPIC_ENDED, payload =>
          syncEngine.unsubscribeTopic((payload as { topic: string }).topic),
        );
        // A promotion this device applied: the group's open join
        // requests as the server holds them now, beside the admins' topic's replay,
        // which keeps a week. A failure is said; the replay still runs. The
        // requesters it holds are now this account's to decide on: their profiles
        // are asked for afresh, past a want sent under the old relation.
        emitter.on(GROUP_JOIN_REQUESTS_WANTED, payload => {
          const conversationId = (payload as { conversationId: string }).conversationId;
          lifetime.run(
            "group_join_requests.reconcile",
            async () => {
              const requesters = await reconcileGroupJoinRequests(
                { rpc, db, participantRepo, selfUserId: uid },
                conversationId,
              );
              profileDistribution.requestsNowAdministered(requesters);
            },
            err => logStepFailure("group_join_requests.reconcile_failed", err, { conversationId }),
          );
        });
        // Every group this account owns or administers follows its admins' topic,
        // whatever registered it or not (on a phone, an
        // owner of a group it created received no join request). Once per boot,
        // after the listeners above so the topics it registers are subscribed and
        // their open requests read as the server holds them.
        lifetime.run(
          "group_admin_topics.follow_held",
          async () => {
            const started = await db.runInTransaction(tx => followHeldAdminTopics(tx, uid));
            for (const conversationId of started) {
              emitter.emit(GROUP_JOIN_REQUESTS_WANTED, { conversationId });
            }
            if (started.length > 0) {
              logger.info("group_admin_topics.followed_held", { count: started.length });
            }
          },
          err => logStepFailure("group_admin_topics.follow_held_failed", err),
        );
        // Initial pull, to catch up on events that arrived while the app was
        // closed (subscribe handles future events, not the gap since last session).
        //
        // Gate the initial fullSync on the transport reaching "connected" so we
        // don't fire sync.deltas into a still-handshaking WS — those requests
        // queue up and time out at 15s while the JWT refresh / SIWE cycle runs,
        // producing noisy "RPC sync.deltas timed out after 15000ms" errors at
        // every cold boot.
        // An erase a previous run could not finish (killed half-way, offline since
        // the leave landed) — before anything waits on the network. The stack is
        // published (`self`) before `goLive` can be called, so the drain reads it.
        void drainWipes();
        // A room delete the server refused while nothing listened (an app
        // killed after the mark, the boot flush): the room comes back (0136).
        lifetime.run(
          "room.restore_refused",
          () => restoreRefusedRoomDeletes({ db, roomRepo }),
          err => logStepFailure("room.restore_refused_failed", err),
        );
        // A room create the server refused while nothing listened: the room goes.
        lifetime.run(
          "room.rollback_refused_create",
          () => rollbackRefusedRoomCreates({ db, outbox: outboxRepo, groupLog: groupLogStore }),
          err => logStepFailure("room.rollback_refused_create_failed", err),
        );
        // A JOB OF THIS STACK, AND ITS WAITS END WITH IT. It was a bare `void (async …)` with timers of its own: a stack
        // torn down while it waited for the connection or the backfill had it
        // wake 12 or 15 seconds later and read the closed database
        // (`backfill-seed wait failed (non-fatal): [LocalDb] not initialized`).
        // `shutdown()` ends the waits and waits for the job. A failure of the
        // job itself is no longer swallowed as "non-fatal": it is reported.
        const initialSync = async (): Promise<void> => {
          if (rpc.getConnectionState() !== "connected") {
            // Cap the wait. If we never connect, fall through and let fullSync
            // queue + timeout via the regular path so we don't hang bootstrap.
            await lifetime.wait(
              done =>
                rpc.onStateChange(s => {
                  if (s === "connected") done();
                }),
              12_000,
            );
          }
          // NOTE: the one-time per-namespace rate-limit bump used to
          // run here. Removed: the gateway default is already 10000/min, so the PUT
          // was redundant, AND `PUT /v1/namespace/rate-limit` is a control-plane
          // call that must NOT ship in the client bundle (AnChat security: scoped
          // keys — the runtime key won't be allowed this endpoint).
          //
          // Ordering, now the catch-up's: on a FRESH
          // device the per-user topic cursors are 0, so a bare fullSync would
          // replay the ENTIRE feed/calls history from 0. `catchUp` runs the
          // initial backfill first (or joins the run AuthProvider started) and
          // pulls only post-snapshot deltas after it; on a re-login the done
          // marker is set and it goes straight to the delta pass.
          // A stack that closed during the wait reads nothing more.
          if (lifetime.closing) return;
          // An attempt that was undone (failed, or the stack is closing) does
          // not sync on after it.
          if (attempt !== liveAttempt || lifetime.closing) return;
          try {
            await catchUp();
            // Enable the reconnect pull-floor only after a SUCCESSFUL first sync
            // — at which point every idle-topic cursor is seeded (>0), so a later
            // reconnect fullSync pulls deltas, never a from-0 replay. If this failed,
            // the ungated foreground (AppState) fullSync still covers catch-up.
            hasSyncedOnce = true;
            // Once per device after the update that converges departed members: a whole
            // snapshot, so the members this device still holds after they left are closed
            // without anyone opening the group.
            // MUTATION: not run — a phone that missed a departure keeps the member, and the
            //   group's safety check reads them as someone nobody added.
            const membersUser = opts.currentUserId;
            if (membersUser) {
              lifetime.run(
                "sync.members_snapshot_once",
                async () => {
                  const { runMembersSnapshotOnce } =
                    await import("@/infrastructure/sync/backfillSnapshot");
                  const { reconcileConversationParticipants } =
                    await import("@/infrastructure/sync/reconcileConversations");
                  const live = ownInfra();
                  await runMembersSnapshotOnce(live, membersUser, cid =>
                    reconcileConversationParticipants(live, cid),
                  );
                },
                err => logStepFailure("sync.members_snapshot_once_failed", err),
              );
            }
          } catch (err) {
            // Offline at boot is the ordinary way for this to fail, and the
            // foreground sync covers it. A stack that closed under it is not a
            // failed sync: the job's owner says so.
            if (lifetime.closing) throw err;
            logStepFailure("sync.initial_full_sync_failed", err);
          }
        };
        lifetime.run("sync.initial", initialSync, err =>
          logStepFailure("sync.initial_failed", err),
        );

        // Foreground re-sync. On HTTP transport `rpc.subscribe` is a no-op so
        // there's no push mechanism — without this, a user who backgrounds the
        // app and returns has stale state until they pull-to-refresh. We trigger
        // a fullSync whenever the user comes back (`onAppStanding`: a held excursion such
        // as a photo picker is no return). SyncEngine.syncTopic
        // already de-dupes per topic so concurrent boots + foreground transitions
        // are safe.
        let lastForegroundSync = Date.now();
        unwireForegroundSync = onAppStanding(edge => {
          if (edge !== "return") return;
          void drainWipes();
          // Peers not looked at in 24 hours: cheap when
          // nothing changed (`up_to_date`), and a throttle of its own.
          profileSync.requestStale();
          // And every row that holds no profile yet (a requester read before its first publish
          // landed), each at most once per retry window — with this account's own read, which
          // queues its publish again when the server holds none.
          // MUTATION: not asked — a requester read as "nobody" stays so until a new row sweeps.
          profileSync.requestBare();
          profileKeyring.request("foreground");
          profileDistribution.requestReconcile("foreground");
          groupCards.requestReconcile("foreground");
          // Skip the immediate-after-boot transition; the initial fullSync above
          // already covers it.
          if (Date.now() - lastForegroundSync < 5_000) return;
          lastForegroundSync = Date.now();
          lifetime.run(
            "sync.foreground_full",
            () => catchUp(),
            err => logStepFailure("sync.foreground_full_sync_failed", err),
          );
        });

        // Connect-time pull-floor. A pure WS
        // RECONNECT — a network blip while the app stays FOREGROUNDED — previously
        // re-ran only the conversation reconcile (wireConversationReconcile); the idle
        // `user/<uid>/*` topics (feed, requests, account, settings, calls) were NOT
        // re-pulled. So a wake missed while briefly disconnected (a new group invite,
        // a subscription grant, a settings change from another device) stayed invisible
        // until the next foreground transition. Re-run fullSync on every reconnect.
        //
        // Gated on `hasSyncedOnce` so a FRESH device (cursors still 0, boot backfill
        // possibly mid-flight) never replays the whole feed from 0 — the boot path
        // owns the first sync. Throttled so a flapping connection doesn't hammer the
        // gateway. Also RESUMES an interrupted initial backfill from its resume point in
        // the account's database, so an account that never finished its snapshot converges
        // on this very connect.
        let lastFloorAt = 0;
        const FLOOR_THROTTLE_MS = 15_000;
        unwireReconnectFloor = rpc.onStateChange((state: string) => {
          if (state !== "connected") return;
          if (!hasSyncedOnce) return; // first connect handled by the boot fullSync
          const now = Date.now();
          if (now - lastFloorAt < FLOOR_THROTTLE_MS) return;
          lastFloorAt = now;
          // Resume an interrupted/partial initial backfill FIRST, so its durable
          // rows (the possibly-missing group) land before the delta pull: the
          // catch-up's order.
          lifetime.run(
            "sync.reconnect_floor",
            () => catchUp(),
            err => logStepFailure("sync.reconnect_floor_failed", err),
          );
        });
      }

      // On every WS (re)connect, reconcile each conversation's newest
      // message against the server (conversation.sync-summary) and recover any tail
      // this device silently dropped — the phantom-badge root. Lazy so THIS infra is
      // read at run time, once assembled; the getter throws until then, and the
      // reconcile already treats that as "not ready, the next connect retries".
      unwireConversationReconcile = wireConversationReconcile(
        rpc,
        ownInfra,
        membership.isMember,
        membership.onAdmitted,
        lifetime,
      );
      // What the server still keeps for this device, on every connect.
      unwireOwedDrain = wireOwedDrain(
        rpc,
        ownInfra,
        membership.isMember,
        membership.onAdmitted,
        lifetime,
        // A sender left "unlisted" is asked about once per connection.
        userId => senderTrust.recheck(userId),
      );
      // The blocks reconcile: the one authoritative writer of this account's
      // blocks, on every connect (tickets 3173, 3179).
      unwireBlocksReconcile = opts.currentUserId
        ? wireBlocksReconcile(
            rpc,
            ownInfra,
            opts.currentUserId,
            membership.isMember,
            membership.onAdmitted,
            lifetime,
          )
        : () => {};
      // The account is live: what a key package left owed is asked again.
      owedArchiveOpens.requeue("live");
      logger.info("infra.live");
    })().catch(err => {
      // Nothing half-wired is left behind, and the next attempt starts afresh
      // instead of being answered from this failure. The sync engine is NOT
      // stopped: its subscriptions (a chat opened before the account went
      // live) are kept, and the retry's start() finds it running.
      undoLive();
      throw err;
    });

  console.log(`[bootstrap] TOTAL ${Date.now() - t0}ms`);

  // Mail for a device of this account reached the server: fetched
  // after the batch that carried the wake, outside its transaction, and not
  // once this infra is torn down.
  let mailWakeLive = true;
  // Ids only, on this account's topic — a hint to read, never a write.
  syncEngine.registerHandler(DEVICE_MAIL_WAKE, async () => {
    lifetime.after(0, () => {
      if (!mailWakeLive || !membership.isMember()) return;
      let infra: LocalFirstInfra;
      try {
        infra = ownInfra();
      } catch {
        return; // not assembled yet — the connect drain takes it
      }
      lifetime.run(
        "device_mail.drain",
        () => drainDeviceMail(infra, () => mailWakeLive),
        (err: unknown) => logStepFailure("device_mail.drain_failed", err, { after: "wake" }),
      );
    });
  });
  // A fetch left a pool of one of this account's devices below its low-water
  // mark: a live frame, in no log. The device it names looks at its
  // pool. After the batch that carried the frame, outside its transaction — the
  // look reads the database, and inside the transaction that read would wait for
  // the transaction that is waiting for it.
  syncEngine.registerHandler(PREKEYS_LOW_WAKE, async data => {
    lifetime.after(0, () => oneTimePrekeyKeeper.wake(data.device_id));
  });
  logger.info("infra.ready");

  // 7. Shutdown handler
  //
  // Idempotent: callers may invoke this multiple times (e.g. `performLogout`
  // quiesces explicitly to satisfy the `clearAllCaches`-before-DB-wipe
  // contract, and then `useLocalFirstBootstrap.teardown` re-invokes on
  // userId=undefined). The first call does the real work; subsequent calls
  // return the same promise so the chain serializes cleanly.
  //
  // Step order is load-bearing — rpc.stop() FIRST so every in-flight WS
  // request rejects with NOT_CONNECTED immediately. That makes
  // outboxFlusher.stop() + syncEngine.stop() drain in milliseconds instead
  // of waiting up to 30s for slow gateway responses (devnet's sync.deltas
  // p99 hits ~22s under load). Pre-fix the inverse order (stops before rpc)
  // produced 15-25s logout latency every time the WS was mid-poll.
  //
  // quiesce() is the part of this the ERASE paths run BEFORE they close the
  // database themselves: `db.wipeAccount()` closes it, while `shutdown()` runs
  // only later, from `infraLifecycle`, after `authStore.clearSession()`. It ends
  // everything this stack runs in the background and waits for it, under one
  // budget, and is idempotent. It never rejects (`quiesceStack`): each step is
  // attempted whatever an earlier one did, and a failing step is named.
  let quiescePromise: Promise<void> | null = null;
  const quiesce = (): Promise<void> => {
    quiescePromise ??= quiesceStack({
      // First, before any await: nothing that belongs to this stack may act on
      // it from here on, no job starts, and the timers and waits pending end now.
      begin: () => {
        self = null;
        lifetime.close();
        arrivals.dispose();
        mailWakeLive = false;
      },
      // Started in this order, all before any is waited for. Each stop returns
      // when its running pass has ended. The RPC goes last: it cancels every
      // in-flight WS request (each rejects with NOT_CONNECTED), which unblocks
      // what is waited for below.
      start: {
        senderTrust: () => senderTrust.stop(),
        retryEvaluator: () => retryEvaluator.stop(),
        rpc: () => rpc.stop(),
      },
      // One budget for all of them: a piece that outlives it is named and left,
      // so a stalled native or file call cannot hold the next account's build.
      wait: {
        // A live start still running finishes before it is torn down, so
        // nothing it wires outlives the stack. Waited for, not judged: if it
        // failed, `goLive`'s caller (infraLifecycle) already got the rejection
        // and reported it, and reporting it here too would say it twice.
        "live start": () =>
          liveStart.current()?.then(
            () => undefined,
            () => undefined,
          ),
        "lifetime jobs": () => lifetime.idle(QUIESCE_BUDGET_MS),
        "wipe drain": () => wipeDrainInFlight,
        // The delivery plane: its rows stop at their next step, its sockets
        // close, its pull ends — before the database closes under them.
        delivery: () => stopDelivery(),
        directory: () => directory.stop(),
        "settle pass": () => settleInFlight,
      },
      // What going live wired (presence seeding, reconcile handlers, the
      // foreground listener) comes off, so a reconnect cannot fire into a
      // closing stack.
      undo: { live: undoLive },
    }).then(() => undefined);
    return quiescePromise;
  };

  const shutdown = async (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    // `closeStack` runs the disposers synchronously and then the closes in
    // order; the database close follows whatever any step before it does.
    shutdownPromise = closeStack({
      quiesced: quiesce(),
      disposers: {
        mediaAccount: () => {
          releaseMediaAccount(opts.currentUserId ?? null);
          dropMediaKey(opts.currentUserId ?? null);
          // The vault's keys are zeroed and it is forgotten: nothing seals blind.
          unwireHistory();
        },
        appRefusal: unwireAppRefusal,
        sessionBinder: () => sessionBinder.stop(),
        sessionUnbound: unwireSessionUnbound,
        registeredBind: unwireRegisteredBind,
        registeredRelease: unwireRegisteredRelease,
        heldBind: unwireHeldBind,
        restrictedHeld: unwireRestrictedHeld,
        connectedBind: unwireConnectedBind,
        rosterWrittenEnd: unwireRosterWrittenEnd,
        signersOnUnlock: unwireSignersOnUnlock,
        sessionWake: unwireSessionWake,
        trustForgotten: unwireTrustForgotten,
        trustDoors: unwireTrustDoors,
        trustRelations: unwireTrustRelations,
        // The join requests this account's lists drew, and when: nothing of them outlives it.
        requesterCardsDrawn: forgetDrawnRequests,
        trustConnect: unwireTrustConnect,
        signedPrekeyRefused: unwireSpkRefused,
        opkConnect: unwireOpkConnect,
        gatewayVersion: unwireGatewayVersion,
        opkAdmitted: unwireOpkAdmitted,
        opkConsumed: unwireOpkConsumed,
        profileWanted: unwireProfileWanted,
        profileSibling: unwireProfileSibling,
        keyringUpdated: unwireKeyringUpdated,
        profileAdmitted: unwireProfileAdmitted,
        actingNews: unwireActingNews,
        ownRootReconnect: unwireOwnRootReconnect,
        ownRootForeground: unwireOwnRootForeground,
        groupKeysRecord: unwireGroupKeysRecord,
        invitationLaidIn: unwireInvitationLaidIn,
        callBlockLaid: unwireCallBlockLaid,
        pushTopics: () => detachPushTopics?.(),
        openedTellerPeople: unwireOpenedTellerPeople,
        deliveryKeyRenewed: unwireDeliveryKeyRenewed,
        // The memoised delivery-key ring ends with the stack that read it.
        deliveryKeyMemo: () => deliveryKeyMemo.invalidate("stack-ended"),
        ownReadLanded: unwireOwnReadLanded,
        missedCallsSeen: unwireMissedCallsSeen,
        ownRingWord: unwireOwnRingWord,
        profileRelations: unwireProfileRelations,
        profileSync: () => profileSync.stop(),
        opkForeground: unwireOpkForeground,
        opkPushed: unwireOpkPushed,
        depositWake: unwireDepositWake,
        registeredReconcile: unwireRegisteredReconcile,
        owedArchiveOpens: unwireOwedArchiveOpens,
        registeredRetries: unwireRegisteredRetries,
        deviceRevoked: unwireDeviceRevoked,
        accountMissing: unwireAccountMissing,
        accountEnded: unwireAccountEnded,
        vanishAnnounced: unwireVanishAnnounced,
        wipeArmed: unwireWipeArmed,
        keysCollected: unwireKeysCollected,
        messagesPurged: unwireMessagesPurged,
        attachmentStillNamed: () => setAttachmentStillNamed(null),
        soleCopyReader: unwireSoleCopyReader,
        rosterWritten: unwireRosterWritten,
        rosterConflict: unwireRosterConflict,
        removedSync: unwireRemovedSync,
        standing: unwireStanding,
        pendingDevices: unwirePendingDevices,
        ownDevices: stopOwnDevicesWatch,
        pendingWantsOnConnect: unwirePendingWantsOnConnect,
        keyAsksConnect: unwireKeyAsksConnect,
        keyAsksForeground: unwireKeyAsksForeground,
        // The wake set for the next departure debt that falls due.
        departureDrainWake: () => departureDrain.stop(),
        // No foreground/background transition re-kicks the flusher from here.
        outboxLifecycleGuard: () => outboxLifecycleGuard.stop(),
        accountRecords: () => accountRecords.dispose(),
        mailboxServing: unwireMailboxServing,
        startSocket: unwireStartSocket,
        doorPassOnLostDevice: unwireDoorPassOnLostDevice,
        doorPassOnOwnRoster: unwireDoorPassOnOwnRoster,
        doorPassTimer: () => clearInterval(doorPassTimer),
        doorPassOnDoors: unwireDoorPassOnDoors,
        doorPassOnWait: unwireDoorPassOnWait,
        doorPassOnRecords: unwireDoorPassOnRecords,
        // The debounced door pass a DOORS_CHANGED scheduled ends with the stack.
        doorPassDebounce: () => doorPassSoon?.(),
        ghostTrailFlags: unwireGhostTrailFlags,
        directoryWiring: unwireDirectory,
        mailboxConnect: unwireMailboxConnect,
        mailboxForeground: unwireMailboxForeground,
        requestTierWake: unwireRequestTierWake,
        // The TURN schedule ends with the stack, not only with a stopped device.
        turnSchedule: () => turnService.stop(),
        // The wallet's relay pauses are this account's: they end with its stack.
        walletRelayPauses: () => clearRelayPauses(opts.currentUserId ?? null),
        // The composer's link previews are this account's:
        // every fetch on its way is aborted and every answer dropped with its stack.
        linkPreviews: () => abandonLinkPreviews(),
        // The reconnect's reopen of conversations awaiting a key.
        awaitingKeyReconnect: unwireAwaitingKeyReconnect,
      },
      // The flusher's RPCs are already rejected, so its stop is quick.
      flusher: () => outboxFlusher.stop(),
      sync: () => syncEngine.stop(),
      // Releases the per-instance DB ref; the shared SQLite handle stays open in
      // the process-wide cache (see LocalDb.ts).
      db: () => db.close(),
    });
    return shutdownPromise;
  };

  const infra: LocalFirstInfra = {
    db,
    emitter,
    historyOpen,
    logger,
    encryption,
    directCrypto,
    holdWrapKey: holdDeliveryWrapKey,
    groupCrypto,
    callCrypto,
    callDoors,
    doorPrekeyClaimOnly: (peerUserId, deviceId, pool) => {
      if (!accountRelations) throw new RelationsNotWiredError();
      const claim = accountRelations.prekeyClaimOnly;
      // The production app has no drain, and no screen that would call this.
      if (!claim) throw new Error("the prekey claim-only read is in the development app only");
      return claim(peerUserId, deviceId, pool);
    },
    callInbox,
    groupCalls,
    enqueueSenderKeyPull: (conversationId: string) => senderKeyPullQueue.enqueue(conversationId),
    onMessageCardKey: (senderUserId, key, tx) => storeMessageCardKey(senderUserId, key, tx),
    directoryBadgeSet: (count: number) => notificationDirectory?.badgeSet(count),
    /**
     * Ask for a missing key from a READ, not from an apply.
     *
     * The apply path records intent for a row that just arrived; this is for a
     * row already stored and waiting, which is the ordinary case for a member
     * reading a public group's history. Debounced and self-limiting — see the
     * definition.
     */
    requestKeyReconcile,
    requestKeyReconcileFor: (conversationId: string, key: string) =>
      keyAsker.ask(conversationId, key),
    sessionKey,
    devicePrekeySecretRepo,
    signedPrekeyMarkRepo,
    requestsSeenRepo,
    noticesSeenRepo,
    accountSuspensionRepo,
    walletKnownRecipientRepo,
    signedPrekeyKeeper,
    ratchetSessionRepo,
    peerTrustRepo,
    rosterRevokedIdRepo,
    ownDeviceAdmissionRepo,
    ownDeviceListedRepo,
    ownHandoverRepo,
    accountJoinRequestRepo,
    accountRecoveryStateRepo,
    groupStateRepo,
    ownRosterRepo,
    ownDeviceCredentialRepo,
    messageOpenStateRepo,
    messageAddressedDeviceRepo,
    groupMessageKeyRepo,
    messageRetryRepo,
    noteRetryFact,
    retryEvaluator,
    groupRekeyOwedRepo,
    archiveKeyRepo,
    answerPendingArchiveWants: async () => {
      // A wants wake: a holder answered, or will. Every awaiting row may ask again (`keyAsker`).
      keyAsker.releaseAll();
      const queued = await readPendingWants();
      // The answers go from the reconcile itself; a background run waits for them before
      // its process is suspended.
      if (queued) await drainKeyReconciles();
      return queued;
    },
    drainGroupRekeys: drainGroupRekeysNow,
    deviceStanding: standingPublisher.current,
    refreshDeviceStanding,
    pendingDevices: pendingDevicesPublisher.current,
    ownDevices: ownDevicesPublisher.current,
    watchOwnDevices,
    refreshOwnDevices,
    featureFlags: flags,
    isThisDeviceMember: membership.isMember,
    runJob: (label, work, onFailure) => lifetime.run(label, work, onFailure),
    // A member the SERVER has confirmed, the same rule the sender-key reconcile
    // and the history read wait for: an Accept still in the outbox is
    // ACCEPTED here and not yet there, and the room ping it sent was refused
    // "only members of the conversation say they are in it".
    isConversationMember: async (conversationId: string, userId: string) =>
      (
        await senderKeyReconcileGate(
          { get: (sql, args) => db.getFresh(sql, args) },
          conversationId,
          userId,
        )
      ).start,
    hasBoundSession: () => sessionBoundOnce,
    lookAtOneTimePrekeys: () => oneTimePrekeyKeeper.lookNow("woken"),
    mailboxNotifications,
    serverClock,
    rpc,
    signaling,
    outboxFlusher,
    syncEngine,
    catchUp,
    turnService,
    outboxRepo,
    syncStateRepo,
    messageRepo,
    messageRangeRepo,
    messageFetchesOwedRepo,
    receiptRepo,
    reactionRepo,
    messagePinRepo,
    conversationRepo,
    muteRepo,
    pinRepo,
    backgroundRepo,
    privacyExceptionRepo,
    folderRepo,
    blockRepo,
    get relations(): RelationsRuntime {
      return relationsOf();
    },
    whenRelationsWired,
    whenRelationsComing: whenRelationsComingNow,
    groupBanRepo,
    participantRepo,
    roomRepo,
    userRepo,
    userSettingsRepo,
    profileKeyRepo,
    profileSync,
    profileKeyring,
    accountRecords,
    groupLog: groupLogFacade,
    profileEscrow,
    profileRemovalCommitment,
    groupLogStore,
    accountRecordList: accountRecordRepo,
    // A DIRECT delete closes the relation (C3's close).
    closeDm: input => closeDm(input, relationsOf().relation),
    profileDistribution,
    callHistoryRepo,
    noticeLateMissedCall: (input, opts) => lateNotices.notice(input, opts),
    holdMissedNotice: work => lateNotices.hold(work),
    lateMissedNoticesSettled: () => lateNotices.settled(),
    groupCallRepo,
    spaceRepo,
    userDeviceRepo,
    attachmentRepo,
    // Bound to THIS infra's account, which is the one that owns its jobs.
    discardSealedAttachments: ids => {
      if (!opts.currentUserId) throw new Error("[CompositionRoot] sealed files need an account");
      return discardSealedFiles(ids, opts.currentUserId);
    },
    selfUserId: () => opts.currentUserId ?? null,
    endWakeProfile,
    goLive,
    quiesce,
    shutdown,
  };
  // A ring a headless pull kept, found past its window at the attach, is settled as the headless
  // judge settles one: a missed call here when it was a contact's 1:1 ring.
  callInbox.servePastRings(headlessCallJudgeFor(infra, deliveryUserId));
  self = infra;
  return infra;
}

/** Accounts whose earlier sends' plaintext scratch this process swept (`sweepSendScratch`). */
const sendScratchSwept = new Set<string>();

// -----------------------------------------------------------------------------
// Module-level singleton (initialized lazily by AuthProvider during bootstrap)
// -----------------------------------------------------------------------------

// The reference itself and its listeners live in `infraSingleton` (no native
// graph, so a spec can run them for real); everything keeps importing
// them from here.
export {
  getLocalFirstInfra,
  tryGetLocalFirstInfra,
  subscribeInfraChange,
  setLocalFirstInfra,
} from "./infraSingleton";

/**
 * BOOTSTRAP RECIPE (paste into AuthProvider when ready to integrate):
 *
 *   import { createLocalFirstInfra, setLocalFirstInfra } from "@/infrastructure/CompositionRoot";
 *
 *   useEffect(() => {
 *     if (!authState.userId) return;
 *     let infra: LocalFirstInfra | null = null;
 *     (async () => {
 *       infra = await createLocalFirstInfra({
 *         ws: { url: `${ENV.GATEWAY_URL.replace(/^http/, "ws")}/v1/functions/rpc-router/ws` },
 *         getAuthToken: () => authStore.getJwt(),
 *       });
 *       setLocalFirstInfra(infra);
 *     })();
 *     return () => {
 *       if (infra) {
 *         infra.shutdown().catch(console.error);
 *         setLocalFirstInfra(null);
 *       }
 *     };
 *   }, [authState.userId]);
 */
