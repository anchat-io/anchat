/**
 * AnChat's notices to this account as the Notices list shows them.
 *
 * Pure: a function of the stored rows (`system_notices`, SystemNoticeRepository)
 * and the moment, so the list never disagrees with them. A notice is listed
 * while it has not expired and was not withdrawn; newest first.
 *
 * Its button opens a place IN the app: one of a fixed list (the Plans screen on
 * a tier) or a public group by its slug (`group:<slug> <label>`); or it
 * announces a new build (`update:<build>`), whose button is the build's own way
 * to update (updateOffer.ts), never an address from the notice. By the same
 * rules as the server's (`oh.SystemNoticeActionProblem`), held equal by one case
 * table (serverless/oramahost/testdata/system_notice_actions.json,
 * tests/specs/system-notices.test.ts). A notice never links out of the app, so a
 * card marked "From AnChat" cannot send anyone to a page that asks for their
 * words: the group form names a slug, and the button opens the app's own group
 * route. A place this build does not know, or an action out of shape, draws no
 * button.
 */

import type { SystemNoticeRow } from "@/data/repositories/SystemNoticeRepository";
import { validateSlug } from "@/shared/slug";
import type { NoticeAction, PlansNoticeAction, SystemNotice } from "./notices";

/** The fixed places a notice's button may open, and what the button says. */
export const SYSTEM_NOTICE_TARGETS: Readonly<Record<string, PlansNoticeAction>> = {
  "plans:PREMIUM": { kind: "plans", label: "Get Premium", prompt: "", tier: "PREMIUM" },
  "plans:VIP": { kind: "plans", label: "Get VIP", prompt: "", tier: "VIP" },
};

const GROUP_PREFIX = "group:";
/** A new build: `update:<build>`, 1-9 digits, no leading zero (oh.SystemNoticeUpdatePrefix). */
const UPDATE = /^update:([1-9][0-9]{0,8})$/;
/** A group button's text, in characters (oh.SystemNoticeLabelMax). */
export const SYSTEM_NOTICE_LABEL_MAX = 32;
/** Go's unicode.IsControl: every C0 and C1 control. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Go's unicode.Cf: the invisible format characters. */
const FORMAT = /\p{Cf}/u;
/** Go's unicode.Z: every space and separator (U+0020 allowed apart). */
const SEPARATOR = /\p{Z}/u;
/** Go's unicode.L and unicode.N: a label holds at least one. */
const WORDY = /[\p{L}\p{N}]/u;
/**
 * Letters and symbols that draw nothing (the Hangul fillers, the blank Braille
 * pattern; oh.systemNoticeBlankRunes): a button of them reads as blank.
 */
const BLANK = ["\u115f", "\u1160", "\u3164", "\uffa0", "\u2800"];
/** Go's unicode.IsSpace, spelled out (JavaScript's \s also takes U+FEFF; the server does not). */
const SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/;

/**
 * The button a stored action draws, or undefined for none: the server took it,
 * but a row is read as it came (an older server, a newer form), so the rules are
 * checked again here rather than trusted.
 */
export function systemNoticeActionOf(action: string | null): NoticeAction | undefined {
  if (action === null) return undefined;
  // Own keys only: "toString" is no place in the app.
  if (Object.prototype.hasOwnProperty.call(SYSTEM_NOTICE_TARGETS, action)) {
    return SYSTEM_NOTICE_TARGETS[action];
  }
  const update = UPDATE.exec(action);
  if (update) return { kind: "update", build: Number(update[1]) };
  if (!action.startsWith(GROUP_PREFIX)) return undefined;
  const rest = action.slice(GROUP_PREFIX.length);
  const space = rest.indexOf(" ");
  if (space < 0) return undefined;
  const slug = rest.slice(0, space);
  if (validateSlug(slug) !== null) return undefined;
  const label = rest.slice(space + 1);
  // Characters as the server counts them (code points, not UTF-16 units).
  const chars = [...label];
  if (chars.length === 0 || chars.length > SYSTEM_NOTICE_LABEL_MAX) return undefined;
  if (chars.some(c => CONTROL.test(c))) return undefined;
  // The button sits on a card marked "From AnChat", so its text must read as what
  // it is: an invisible format character (Cf: a bidi override or isolate, a
  // zero-width space or joiner) could reorder or hide its words.
  if (chars.some(c => FORMAT.test(c))) return undefined;
  // For the same reason the one space a label holds is U+0020: another separator
  // (a line or paragraph separator, a no-break or wide space) breaks or stretches
  // the button's words where the operator saw none.
  if (chars.some(c => c !== " " && SEPARATOR.test(c))) return undefined;
  if (chars.some(c => BLANK.includes(c))) return undefined;
  // And it says something: a label of only punctuation or symbols is no words.
  if (!chars.some(c => WORDY.test(c))) return undefined;
  if (SPACE.test(chars[0]) || SPACE.test(chars[chars.length - 1])) return undefined;
  return { kind: "group", slug, label };
}

/** The seen set's key of a system notice. */
export function systemNoticeKey(noticeId: string): string {
  return `system:${noticeId}`;
}

export function systemNoticesOf(rows: readonly SystemNoticeRow[], nowMs: number): SystemNotice[] {
  return rows
    .filter(r => r.withdrawn_at === null && r.expires_at > nowMs)
    .sort((a, b) => b.published_at - a.published_at || a.notice_id.localeCompare(b.notice_id))
    .map(r => {
      const action = systemNoticeActionOf(r.action);
      return {
        source: "system" as const,
        key: systemNoticeKey(r.notice_id),
        kind: "system" as const,
        endsAt: r.expires_at,
        title: r.title,
        body: r.body,
        publishedAt: r.published_at,
        ...(action ? { action } : {}),
      };
    });
}
