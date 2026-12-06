/**
 * The wallet balance hook's fetch lifecycle: which fetch is current, and
 * whether the spinner (`loading`) is up.
 *
 * The rule: `loading` is true only while a fetch that raised it, and is still the
 * current one, is in flight. Every exit lowers it or hands it to the fetch that
 * superseded it:
 *  - a fetch that ends lowers it only if it is still current — a superseded one
 *    finishing late must neither land its rows (`isCurrent`) nor take the spinner
 *    down under the fetch that replaced it;
 *  - an address set with nothing in it (`noAddresses`) starts no fetch: it lowers
 *    the spinner, and moves the epoch so a fetch still in flight for the OLD
 *    addresses lands nothing. It is logged by name (`wallet.balance.no_addresses`)
 *    with how each chain was absent and whether a fetch was in flight, so a set that
 *    keeps blanking is visible instead of hidden behind a spinner that went away.
 *
 * Before this, the empty-set exit returned without touching `loading`, and the
 * finishing fetch lowered it whether or not it was still current.
 */

/** How a chain's address was absent: never a guess at why. */
export type AbsentAddress = "null" | "undefined" | "empty";

export interface BalanceAddresses {
  sol?: string | null;
  evm?: string | null;
  btc?: string | null;
}

/** Each chain's absence, or null when at least one address is present. */
export function absentAddresses(
  addresses: BalanceAddresses,
): Record<keyof BalanceAddresses, AbsentAddress> | null {
  const kind = (v: string | null | undefined): AbsentAddress | null =>
    v === undefined ? "undefined" : v === null ? "null" : v === "" ? "empty" : null;
  const sol = kind(addresses.sol);
  const evm = kind(addresses.evm);
  const btc = kind(addresses.btc);
  if (sol === null || evm === null || btc === null) return null;
  return { sol, evm, btc };
}

export interface BalanceFetch {
  /** Still the fetch whose results may land. */
  isCurrent(): boolean;
  /** The fetch settled (every chain answered or failed). */
  end(): void;
}

export class BalanceFetchGate {
  private epoch = 0;
  /** The current epoch's fetch has begun and not ended. */
  private currentInFlight = false;
  /** Some fetch has begun: an empty set after it is a set that went blank. */
  private everBegun = false;

  constructor(
    private readonly setLoading: (loading: boolean) => void,
    private readonly log: {
      info: (event: string, fields: Record<string, unknown>) => void;
      warn: (event: string, fields: Record<string, unknown>) => void;
    },
  ) {}

  /** A fetch for a non-empty address set; `raiseLoading` on a first load. */
  begin(raiseLoading: boolean): BalanceFetch {
    const mine = ++this.epoch;
    this.currentInFlight = true;
    this.everBegun = true;
    if (raiseLoading) this.setLoading(true);
    const isCurrent = () => mine === this.epoch;
    let ended = false;
    return {
      isCurrent,
      end: () => {
        if (ended) return;
        ended = true;
        if (!isCurrent()) return;
        this.currentInFlight = false;
        this.setLoading(false);
      },
    };
  }

  /** The address set is empty: no fetch, nothing in flight lands, the spinner goes. */
  noAddresses(absent: Record<keyof BalanceAddresses, AbsentAddress>): void {
    const fetchWasInFlight = this.currentInFlight;
    this.epoch++;
    this.currentInFlight = false;
    this.setLoading(false);
    // Before any fetch, an empty set is the screen still waiting for its first
    // addresses (they arrive after the tier resolves): said quietly. After one, the
    // set went blank, which is what a loop would look like: a warning.
    const fields = { absent, fetchWasInFlight, wentBlank: this.everBegun };
    if (this.everBegun) this.log.warn("wallet.balance.no_addresses", fields);
    else this.log.info("wallet.balance.no_addresses", fields);
  }
}
