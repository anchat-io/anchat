/**
 * A share of a balance as an amount to send (the 25% / 50% shortcuts).
 *
 * Worked in the token's smallest unit (`balanceRaw`, an integer string) and
 * rounded down, never through a float: 25% of 0.3 SOL must be 0.075 exactly,
 * not 0.07500000000000001, and never a hair more than the share. The result
 * carries at most `decimals` fraction digits, so the SDK reads it back as the
 * same raw amount.
 *
 * Max is not here: on a native coin the most that can be sent is the balance
 * net of the fee, which the wallet SDK decides.
 *
 * Pure — tested in tests/specs/send-amount.test.ts.
 */
export function shareOfBalance(balanceRaw: string, decimals: number, percent: number): string {
  if (!/^\d+$/.test(balanceRaw) || !Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`not a raw balance: ${balanceRaw} (decimals ${decimals})`);
  }
  if (!Number.isInteger(percent) || percent <= 0 || percent > 100) {
    throw new Error(`not a share: ${percent}%`);
  }
  const share = (BigInt(balanceRaw) * BigInt(percent)) / 100n;
  return exactAmount(share.toString(), decimals);
}

/**
 * An amount in the token's smallest unit as the decimal string it stands for,
 * with every digit it has: 100 of a 0-decimal token is "100", 2500 is "2500",
 * and 1500000000000000000 of an 18-decimal one is "1.5". Integer digits are
 * never touched (a pattern that trimmed "trailing zeros" turned
 * "100" into "1"); only the fraction loses its trailing zeros.
 */
export function exactAmount(raw: string, decimals: number): string {
  if (!/^\d+$/.test(raw) || !Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`not a raw balance: ${raw} (decimals ${decimals})`);
  }
  if (decimals === 0) return BigInt(raw).toString();
  const value = BigInt(raw);
  const unit = 10n ** BigInt(decimals);
  const whole = value / unit;
  const fraction = (value % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/**
 * Whether `amount` (a canonical decimal as `amountToSend` gives it) is more than
 * the raw balance holds, compared in the smallest unit — never through the
 * rounded figure a screen draws. A token's Max is its whole `balanceRaw`, which
 * the six-digit display can be a hair under; comparing against the display would
 * refuse the exact amount. A digit past the token's decimals that is not zero
 * counts as one more unit of the smallest, so it can only ever be refused.
 */
export function amountExceedsBalance(
  amount: string,
  balanceRaw: string,
  decimals: number,
): boolean {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!m || !/^\d+$/.test(balanceRaw) || !Number.isInteger(decimals) || decimals < 0) {
    throw new Error(
      `not an amount to compare: ${amount} against ${balanceRaw} (decimals ${decimals})`,
    );
  }
  const fraction = m[2] ?? "";
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  let raw = BigInt(m[1] + kept);
  if (/[1-9]/.test(fraction.slice(decimals))) raw += 1n;
  return raw > BigInt(balanceRaw);
}

/**
 * A balance as the screens show it: the exact amount from `balanceRaw` and
 * `decimals` (the same digits `shareOfBalance` works with), its fraction cut —
 * rounded DOWN, never up — to `maxFraction` digits, so what is drawn is never
 * more than what is held. The integer part is always whole.
 */
export function formatTokenAmount(balanceRaw: string, decimals: number, maxFraction = 6): string {
  const exact = exactAmount(balanceRaw, decimals);
  const dot = exact.indexOf(".");
  if (dot === -1) return exact;
  return withoutFractionZeros(exact.slice(0, dot + 1 + maxFraction));
}

/**
 * A decimal string with its FRACTION's trailing zeros dropped: "100.50" is
 * "100.5", "100.00" is "100", and "100" — no point — is "100", unchanged. The
 * one trim every balance formatter uses: a pattern run over the whole
 * string (`.replace(/\.?0+$/, "")`) ate the integer's own zeros when there was
 * no point, and a 0-decimal token's 100 read "1".
 */
export function withoutFractionZeros(decimal: string): string {
  const dot = decimal.indexOf(".");
  if (dot === -1) return decimal;
  const fraction = decimal.slice(dot + 1).replace(/0+$/, "");
  return fraction ? `${decimal.slice(0, dot)}.${fraction}` : decimal.slice(0, dot);
}

/**
 * What the amount field holds after a keystroke: digits and one decimal point,
 * a comma read as the point (locale keyboards), and no more fraction digits
 * than the token has — a digit past them is not taken, rather than sent and
 * cut (wallet SDK 0.200 refuses such an amount with INVALID_AMOUNT; 0.107
 * silently truncated it, so "0.0000001" of a 6-decimal token sent 0).
 *
 * Unfinished forms ("5.", ".") stay as typed; `amountToSend` decides.
 */
export function typedAmount(text: string, decimals: number): string {
  const normalized = text.replace(/,/g, ".").replace(/[^0-9.]/g, "");
  const dot = normalized.indexOf(".");
  if (dot === -1) return normalized;
  const fraction = normalized
    .slice(dot + 1)
    .replace(/\./g, "")
    .slice(0, decimals);
  return decimals === 0 ? normalized.slice(0, dot) : `${normalized.slice(0, dot)}.${fraction}`;
}

/**
 * The amount as the wallet SDK takes it — `^\d+(\.\d+)?$`, more than zero — or
 * null when the field does not hold one yet. "5." is 5 and ".5" is 0.5: the
 * user's meaning is plain, and the SDK refuses both forms as written.
 */
export function amountToSend(amount: string): string | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(amount.trim());
  if (!m) return null;
  const whole = (m[1] ?? "").replace(/^0+(?=\d)/, "") || "0";
  const fraction = (m[2] ?? "").replace(/0+$/, "");
  if (!m[1] && !m[2]) return null;
  const canonical = fraction ? `${whole}.${fraction}` : whole;
  return /[1-9]/.test(canonical) ? canonical : null;
}

/**
 * Where the amount field's cursor is put. While the field is being edited (focused, the keyboard
 * up) it is never forced: the person puts it where they want, and an amount a button wrote (25%,
 * 50%, Max) lands with the cursor at its end, as a text field puts it. Only an amount a button
 * wrote while the field is NOT being edited is shown from its start, so a long one (an 18-decimal
 * Max) reads from its first digit.
 *
 * What the person typed is judged against the latest text they typed, not the value the field
 * last rendered: on iOS a keystroke's selection event arrives after its text and before the
 * re-render, and a rule that took the rendered (older) value as typed read every deletion as a
 * button's write and threw the cursor to the start, where backspace deletes nothing.
 *
 * Pure: the component calls `render` with the amount it draws, `typed` with what the person
 * typed, `focus` / `blur` with the field's focus, and `selectionMoved` on a selection change.
 */
export function amountCursor(initial: string) {
  let shown = initial;
  let typedValue = initial;
  let focused = false;
  return {
    /** The selection to force for `amount`, or undefined to leave the cursor where it is. */
    render(amount: string): { start: number; end: number } | undefined {
      shown = amount;
      // MUTATION: forced while focused — the person cannot move the cursor, and backspace after
      // 25% deletes nothing.
      if (focused) return undefined;
      return amount === typedValue ? undefined : { start: 0, end: 0 };
    },
    typed(next: string): void {
      typedValue = next;
      // MUTATION: not recorded as shown — a deletion's selection event, which arrives before the
      // re-render, marks the older value typed and the cursor jumps.
      shown = next;
    },
    focus(): void {
      focused = true;
      // Whatever is shown is the person's to edit from here.
      typedValue = shown;
    },
    blur(): void {
      focused = false;
    },
    /** A selection change while the field is edited: what is shown is the person's now. */
    selectionMoved(): void {
      if (focused) typedValue = shown;
    },
  };
}
