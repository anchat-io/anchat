/**
 * Master apply-handler registration.
 *
 * Single entry point called once from CompositionRoot during bootstrap to
 * wire every event type the SyncEngine should know about. Adding a new
 * entity? Register it here so the engine routes the events correctly.
 */

import type { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { registerMessageApplyHandlers, type MessageApplyDeps } from "./messages";
import { registerMessageNoticeHandlers, type MessageNoticeDeps } from "./messageNotices";
import { registerConversationApplyHandlers, type ConversationApplyDeps } from "./conversations";
import { registerRequestBlockApplyHandlers, type RequestBlockApplyDeps } from "./requestsBlocks";
import { registerGroupsRoomsApplyHandlers, type GroupsRoomsApplyDeps } from "./groupsRooms";
import { registerGroupBanApplyHandlers, type GroupBanApplyDeps } from "./groupBans";
import { registerJoinRequestApplyHandlers, type JoinRequestApplyDeps } from "./joinRequests";
import {
  registerSettingsBackgroundApplyHandlers,
  type SettingsBackgroundApplyDeps,
} from "./settingsBackground";
import { registerSpaceApplyHandlers, type SpaceApplyDeps } from "./spaces";
import { registerAccountApplyHandlers, type AccountApplyDeps } from "./account";
import { registerSystemNoticeApplyHandlers, type SystemNoticeApplyDeps } from "./systemNotices";
import {
  registerAccountSuspensionApplyHandlers,
  type AccountSuspensionApplyDeps,
} from "./accountSuspension";
import {
  registerDeviceAdmissionApplyHandlers,
  type DeviceAdmissionApplyDeps,
} from "./deviceAdmission";

type AllApplyDeps = MessageApplyDeps &
  MessageNoticeDeps &
  ConversationApplyDeps &
  RequestBlockApplyDeps &
  GroupsRoomsApplyDeps &
  GroupBanApplyDeps &
  JoinRequestApplyDeps &
  SettingsBackgroundApplyDeps &
  SpaceApplyDeps &
  AccountApplyDeps &
  SystemNoticeApplyDeps &
  AccountSuspensionApplyDeps &
  DeviceAdmissionApplyDeps;

export function registerAllApplyHandlers(engine: SyncEngine, deps: AllApplyDeps): void {
  registerMessageApplyHandlers(engine, deps);
  registerMessageNoticeHandlers(engine, deps);
  registerConversationApplyHandlers(engine, deps);
  registerRequestBlockApplyHandlers(engine, deps);
  registerGroupsRoomsApplyHandlers(engine, deps);
  registerGroupBanApplyHandlers(engine, deps);
  registerJoinRequestApplyHandlers(engine, deps);
  registerSettingsBackgroundApplyHandlers(engine, deps);
  registerSpaceApplyHandlers(engine, deps);
  registerAccountApplyHandlers(engine, deps);
  registerSystemNoticeApplyHandlers(engine, deps);
  registerAccountSuspensionApplyHandlers(engine, deps);
  registerDeviceAdmissionApplyHandlers(engine, deps);
}
