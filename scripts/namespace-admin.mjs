/**
 * namespace-admin — what the admin scripts read from and write to a
 * namespace beyond its functions: the minimum builds (`app-min-build`), the device attestation policy, the WebRTC
 * policy of its rooms (Orama 0.3.8) and the trial offer (`subscription-trial-
 * offer`), the gift codes (`subscription-gift-admin`), AnChat's notices (`system-notice-admin`), the takedowns of public
 * groups (`group-takedown-admin`) and the reserved names
 * (`reserved-name-admin`). Every call runs with the admin key in ORAMA_TOKEN
 * (orama-target.mjs), and the target is checked again before each write.
 */

import attestLib from "./attest-policy-lib.cjs";
import minLib from "./min-build-lib.cjs";
import { adminBearer, gatewayCall } from "./gateway-session.mjs";
import { oramaSync } from "./orama-cli.mjs";
import { recheckTarget } from "./orama-target.mjs";

/** The minimum builds the namespace holds: `{ ios, android }`. */
export function readMinimums(root) {
  const out = oramaSync(["function", "invoke", "app-min-build", "--data", "{}"], { cwd: root });
  return minLib.heldMinimums(minLib.invokeAnswer(out));
}

/** Set both minimums in one commit; what the namespace holds after it. */
export function setMinimums(target, tag, root, minimums) {
  recheckTarget(target, tag, root);
  const out = oramaSync(
    ["function", "invoke", "app-min-build", "--data", JSON.stringify({ set: minimums })],
    { cwd: root },
  );
  return minLib.heldMinimums(minLib.invokeAnswer(out));
}

const policyUrl = target => `${target.namespaceGateway}/v1/namespace/attestation-policy`;

/** The attestation policy the gateway holds now. */
export async function heldPolicy(target) {
  const token = await adminBearer(target.namespaceGateway, target.namespace);
  return gatewayCall("GET", policyUrl(target), token);
}

/** PUT `body`, read it back; the fields the gateway does not hold as sent. */
export async function applyPolicy(target, tag, root, body) {
  const token = await adminBearer(target.namespaceGateway, target.namespace);
  recheckTarget(target, tag, root);
  await gatewayCall("PUT", policyUrl(target), token, body);
  const held = await gatewayCall("GET", policyUrl(target), token);
  return { held, wrong: attestLib.storedProblems(held, body) };
}

const webrtcUrl = target => `${target.namespaceGateway}/v1/webrtc/config`;

/** The WebRTC policy the namespace's rooms hold now: `{ require_admission }`. */
export async function heldWebRTC(target) {
  const token = await adminBearer(target.namespaceGateway, target.namespace);
  return gatewayCall("GET", webrtcUrl(target), token);
}

/** PUT `body`; what the gateway answers it holds after it. */
export async function applyWebRTC(target, tag, root, body) {
  const token = await adminBearer(target.namespaceGateway, target.namespace);
  recheckTarget(target, tag, root);
  const answer = await gatewayCall("PUT", webrtcUrl(target), token, body);
  if (answer === null) {
    throw new Error(
      "the gateway answered the WebRTC policy PUT with nothing: what it holds is not known",
    );
  }
  return answer;
}

/** One call to the admin-only `subscription-trial-offer`: what it answers. */
function invokeTrial(root, data) {
  const out = oramaSync(
    ["function", "invoke", "subscription-trial-offer", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/**
 * What the namespace holds of the trial: `{ offer, devices_marked }`, the offer
 * as `{ enabled, tier, days, one_per_device, updated_at }` and the number of
 * phones that were given a trial (`trial_devices`).
 */
export function readTrial(root) {
  return invokeTrial(root, {});
}

/** Set the whole trial offer in one write; what the namespace holds after it. */
export function setTrialOffer(target, tag, root, offer) {
  recheckTarget(target, tag, root);
  return invokeTrial(root, { set: offer }).offer;
}

/** Empty `trial_devices`; `{ devices_forgotten, devices_marked }`: what went, and what is held now. */
export function forgetTrialDevices(target, tag, root) {
  recheckTarget(target, tag, root);
  return invokeTrial(root, { forget_devices: true });
}

/** One call to the admin-only `subscription-gift-admin`: what it answers. */
function invokeGift(root, data) {
  const out = oramaSync(
    ["function", "invoke", "subscription-gift-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/**
 * Create a gift code from its hash (the server never sees the code): the row
 * as the namespace holds it. A hash held already is refused by the function.
 */
export function createGiftCode(target, tag, root, fields) {
  recheckTarget(target, tag, root);
  return invokeGift(root, { action: "create", ...fields }).code;
}

/** Every gift code the namespace holds, newest first, and the namespace's clock: `{ codes, now }`. */
export function listGiftCodes(root) {
  return invokeGift(root, { action: "list" });
}

/** Revoke a code by its hash: `{ code, revoked_now }`. */
export function revokeGiftCode(target, tag, root, codeHash) {
  recheckTarget(target, tag, root);
  return invokeGift(root, { action: "revoke", code_hash: codeHash });
}

/** Who redeemed a code: `{ code, redemptions }`. */
export function giftRedemptions(root, codeHash) {
  return invokeGift(root, { action: "redemptions", code_hash: codeHash });
}

/** One call to the admin-only `system-notice-admin`: what it answers. */
function invokeNotice(root, data) {
  const out = oramaSync(
    ["function", "invoke", "system-notice-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/** How many accounts an audience reaches now: `{ recipients }`. Nothing is written. */
export function countNoticeAudience(root, audience) {
  return invokeNotice(root, { action: "count", audience });
}

/** Publish a notice (`request` from system-notice-lib's publishRequest): `{ notice, wakes_pending }`. */
export function publishNotice(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeNotice(root, request);
}

/** The notices, newest first, and the namespace's clock: `{ notices, now }`. */
export function listNotices(root) {
  return invokeNotice(root, { action: "list" });
}

/** Withdraw a notice: `{ notice, withdrawn_now }`. */
export function withdrawNotice(target, tag, root, noticeId) {
  recheckTarget(target, tag, root);
  return invokeNotice(root, { action: "withdraw", notice_id: noticeId });
}

/** One call to the admin-only `group-takedown-admin`: what it answers. */
function invokeTakedown(root, data) {
  const out = oramaSync(
    ["function", "invoke", "group-takedown-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/** Public, live groups by slug or name: `{ groups }`, naming nobody. Nothing written. */
export function findGroups(root, by) {
  return invokeTakedown(root, { action: "find", ...by });
}

/** Take a public group down (`request` from group-takedown-lib's takedownRequest). */
export function takeDownGroup(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeTakedown(root, request);
}

/** Past takedowns, newest first: `{ takedowns }`. */
export function listTakedowns(root) {
  return invokeTakedown(root, { action: "list" });
}

/** One call to the admin-only `reserved-name-admin`: what it answers. */
function invokeReserved(root, data) {
  const out = oramaSync(
    ["function", "invoke", "reserved-name-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/** A write to the reserved names (`request` from reserved-names-lib): what it answers. */
export function changeReservedNames(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeReserved(root, request);
}

/** The holds and the live grants: `{ holds, grants, now }`. */
export function listReservedNames(root) {
  return invokeReserved(root, { action: "list" });
}

/** One call to the admin-only `account-suspend-admin`: what it answers. */
function invokeSuspend(root, data) {
  const out = oramaSync(
    ["function", "invoke", "account-suspend-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/** An account by username or id, and its suspension: `{ user_id, suspension }`. Nothing written. */
export function findAccount(root, by) {
  return invokeSuspend(root, { action: "find", ...by });
}

/** Suspend or lift (`request` from suspend-lib): what it answers. */
export function changeSuspension(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeSuspend(root, request);
}

/** The suspensions that hold: `{ suspensions }`. */
export function listSuspensions(root) {
  return invokeSuspend(root, { action: "list" });
}

/** One call to the admin-only `abuse-report-admin`: what it answers. */
function invokeReports(root, data) {
  const out = oramaSync(
    ["function", "invoke", "abuse-report-admin", "--data", JSON.stringify(data)],
    { cwd: root },
  );
  return minLib.invokeAnswer(out);
}

/** The reports, open first: `{ reports }` (no plaintext: rows and file ids). */
export function listReports(root, openOnly) {
  return invokeReports(root, { action: "list", open_only: !!openOnly });
}

/** One report's row: `{ report }`. */
export function getReport(root, reportId) {
  return invokeReports(root, { action: "get", report_id: reportId });
}

/** Close a report, the reporter told or not (`request` from reports-lib). */
export function closeReport(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeReports(root, request);
}

/** Add or remove a reviewer (`request` from reports-lib). */
export function changeReviewer(target, tag, root, request) {
  recheckTarget(target, tag, root);
  return invokeReports(root, request);
}

/** The reviewers: `{ reviewers }`. */
export function listReviewers(root) {
  return invokeReports(root, { action: "reviewer-list" });
}

/**
 * The sealed report a row names, read from the namespace's stored files under
 * the admin session (`GET /v1/storage/files/{id}/content`): its bytes, in memory
 * only. https only, no redirect, a deadline; the session is never printed.
 */
export async function fetchSealedReport(target, fileId) {
  if (!/^[0-9a-f]{32}$/.test(fileId)) throw new Error("not a stored file id");
  const token = await adminBearer(target.namespaceGateway, target.namespace);
  const url = `${target.namespaceGateway}/v1/storage/files/${fileId}/content`;
  if (!url.startsWith("https://")) throw new Error("the namespace gateway is not https");
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  if (res.status !== 200)
    throw new Error(`the sealed report could not be read (HTTP ${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}
