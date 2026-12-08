/**
 * Recovery phrases anyone could guess.
 *
 * A phrase typed into Restore can pass the BIP-39 checksum and still be one an
 * attacker tries first: "tree" twelve times, a published test vector. An
 * account on such a phrase belongs to whoever types it next. So a phrase is
 * refused on IMPORT when it is guessable — never a phrase this app generated
 * (those come from the gated CSPRNG and are never judged here).
 *
 * A phrase is guessable when:
 *   (a) all its words are the same;
 *   (b) it has fewer distinct words than a random phrase of its length has,
 *       except with probability below 1e-9 (below);
 *   (c) it is one of the BIP-39 reference test-vector mnemonics.
 *
 * THE THRESHOLD. Model the words of a random phrase as independent and
 * uniform over the 2048-word list (the first 11 of 12, or 23 of 24, are
 * exactly that; the last carries the SHA-256 checksum, modelled as random).
 * With N = 2048 words, n words drawn and S(n, k) the Stirling number of the
 * second kind, the chance of exactly k distinct words is
 *
 *   P(k) = S(n, k) · N·(N−1)·…·(N−k+1) / N^n
 *
 * Summed from k = 1 up:
 *   n = 12:  P(distinct ≤ 7)  ≈ 1.73e-11   P(distinct ≤ 8)  ≈ 8.93e-9
 *   n = 24:  P(distinct ≤ 17) ≈ 1.00e-11   P(distinct ≤ 18) ≈ 1.17e-9
 * So a 12-word phrase needs at least 8 distinct words and a 24-word phrase at
 * least 18: the largest thresholds at which a random phrase is refused with
 * probability below 1e-9 (one more, and it is above).
 */

/** The fewest distinct words a phrase of this length may have (see the arithmetic above). */
export const MIN_DISTINCT_WORDS: Readonly<Record<12 | 24, number>> = { 12: 8, 24: 18 };

/**
 * The 12- and 24-word English mnemonics of the BIP-39 reference test vectors
 * (each checked against its vector's entropy).
 */
const TEST_VECTOR_PHRASES: ReadonlyArray<string> = [
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  "legal winner thank year wave sausage worth useful legal winner thank yellow",
  "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
  "ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic",
  "scheme spot photo card baby mountain device kick cradle pact join borrow",
  "cat swing flag economy stadium alone churn speed unique patch report train",
  "vessel ladder alter error federal sibling chat ability sun glass valve picture",
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
  "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
  "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless",
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote",
  "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length",
  "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside",
  "all hour make first leader extend hole alien behind guard gospel lava path output census museum junior mass reopen famous sing advance salt reform",
  "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold",
];

const TEST_VECTORS = new Set(TEST_VECTOR_PHRASES);

function wordsOf(text: string): string[] {
  return text.normalize("NFKD").trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Is this typed phrase one anyone could guess? Asked of a finished 12- or
 * 24-word entry when Restore is pressed, before any key is derived; any other
 * length is not a phrase and is not judged here (false).
 */
export function isGuessablePhrase(text: string): boolean {
  const words = wordsOf(text);
  if (words.length !== 12 && words.length !== 24) return false;
  const distinct = new Set(words).size;
  if (distinct === 1) return true;
  if (distinct < MIN_DISTINCT_WORDS[words.length]) return true;
  return TEST_VECTORS.has(words.join(" "));
}
