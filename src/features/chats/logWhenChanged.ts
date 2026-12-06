/**
 * A log line written only when what it reports changed.
 *
 * `[Chats] A-2 centres` is written on every centres write, and a sync writes
 * them dozens of times a minute with the same values: the line that proved a bug
 * drowned the log. The gate compares the line's own fields with the last ones it
 * let through, so a line is written once per distinct value and never dropped
 * when a value moves.
 */
export function whenChanged<T extends Record<string, unknown>>(): (fields: T) => T | null {
  let last: string | null = null;
  return fields => {
    const key = JSON.stringify(fields);
    if (key === last) return null;
    last = key;
    return fields;
  };
}
