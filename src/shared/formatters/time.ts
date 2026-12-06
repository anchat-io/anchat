// Time formatting utilities
//
// No `toLocale*String` on a render path (profiled): Hermes builds a formatter
// on every call, and a chat's bubbles, date separators and the chat list called it on every
// render (~1.6 s of a 50 s trace). A clock time is two numbers; a weekday or a date with options
// goes through a formatter made once per option set.

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** "HH:MM", 24-hour, local time: what `toLocaleTimeString(…, {2-digit, hour12: false})` drew. */
export function formatTime(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** A message's clock time from its `sent_at` (an ISO time; now when absent, as the bubble drew). */
export function clockTimeOf(sentAt: string | null | undefined): string {
  return formatTime(new Date(sentAt || Date.now()));
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One `Intl.DateTimeFormat` per locale and options, made once (Hermes makes one per call). */
export function cachedDateFormat(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, f);
  }
  return f;
}

/** dd/mm (current year) or dd/mm/yyyy (previous years). */
function formatShortDateDDMM(date: Date): string {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return yyyy !== new Date().getFullYear() ? `${dd}/${mm}/${yyyy}` : `${dd}/${mm}`;
}

/**
 * Industry-standard chat/calls list timestamp:
 *   - just now  →  nowLabel ("now" / "Just now" depending on caller)
 *   - today     →  time of day (e.g. "3:45 PM")
 *   - yesterday →  "Yesterday"
 *   - last week →  weekday name (e.g. "Tuesday")
 *   - older     →  dd/mm  (or dd/mm/yyyy for previous years)
 *
 * Uses calendar-day boundaries (not 24h windows) so "Yesterday" honours the
 * actual local date even when the message was at 11pm last night.
 */
export function formatChatTimestamp(date: Date, options?: { nowLabel?: string }): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  if (diffMs < 60_000) return options?.nowLabel ?? "now";

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const dateDay = new Date(date);
  dateDay.setHours(0, 0, 0, 0);
  const calDays = Math.floor((today.getTime() - dateDay.getTime()) / 86_400_000);

  if (calDays === 0) return formatTime(date);
  if (calDays === 1) return "Yesterday";
  if (calDays < 7) return cachedDateFormat("en-US", { weekday: "long" }).format(date);
  return formatShortDateDDMM(date);
}
