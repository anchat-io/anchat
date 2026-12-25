/**
 * The delivery plane's timing, as configuration ("jitter is configuration").
 *
 * Every number here is a choice somebody may want to tune without reading the
 * code that obeys it, and each is read by exactly one mechanism. None of them is
 * a protocol constant: two builds with different values still talk to each
 * other. The protocol's own bounds (`ACCEPT_WINDOW_MS`, the door TTL Orama caps)
 * live with the wire they bound.
 */

/** A uniform range, in milliseconds, `[min, max]`. */
export type MsRange = readonly [number, number];

/**
 * How long a deposit waits before it is sealed and sent: NOTHING ("remove the delay on requests and messages"). It used to be drawn per (outbox row,
 * recipient account) from the CSPRNG so a send and the deposit it causes were not the same
 * instant; the owner judged the delay worse than what it hid. The table stays the one place
 * the delay is set, so a range here is again the whole change.
 */
export const JITTER_MS = {
  dmPeer: [0, 0],
  ownDevices: [0, 0],
  groupMember: [0, 0],
} as const satisfies Record<string, MsRange>;

/** How often doors are renewed both ways for an active contact. */
export const DOOR_EPOCH_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * How often the door keeper's pass runs while the app runs, besides serving,
 * foreground and a lost device (CompositionRoot `doorPass`). Every step reads
 * what it holds first, so a pass with nothing due asks the server nothing; an
 * hour keeps a phone left in the foreground for days within an epoch's renewal.
 */
export const DOOR_PASS_INTERVAL_MS = 60 * 60 * 1000;

/**
 * A burst of door changes (`DOORS_CHANGED`: hand-overs merged, a box adopted, a page of them)
 * runs ONE door pass, this long after the first change: what the pass owes for them (a
 * statement of the door now held, a hand-over) is decided once for the burst.
 */
export const DOOR_PASS_DEBOUNCE_MS = 5_000;

/**
 * How long the door of ours the peer last named as held must still run for a hand-over to go
 * without a roster proof, and below which the door pass hands a new door when nothing was
 * handed since the peer's word: 12 hours, a day of delivery for the
 * hand-over with room to spare. An on-time renewal (`DOOR_EPOCH_MS` after a door handed with at
 * least 4 days of its 7-day life left — the pool hands its longest-lived doors first and keeps
 * only those with `POOL_MIN_LIFE_MS` at a refill) leaves at least 23 h on the stated door: it
 * seals plain, no session and no one-time prekey spent.
 */
export const STATED_DOOR_MARGIN_MS = 12 * 60 * 60 * 1000;

/**
 * The most live hand-over doors of the current generation a contact record keeps: a door lives
 * 7 days and the pass renews once per 3-day epoch, so on-time renewals keep at most three
 * alive at once; the fourth is one renewal off the epoch (a lapsed coverage, a refusal waited
 * out). Past it the oldest door the peer has not named is revoked, so no word of the peer's
 * grows the record or the doors open on the server.
 */
export const HANDED_DOORS_KEPT_PER_PEER = 4;

/**
 * The most hand-overs to `co_member` peers this device queues while nothing covers them, i.e.
 * that will seal FORCED (6f V5), per `windowMs`, counted from the
 * contact records (a door this device handed a co-member within the window, not sealed plain), so
 * the passes a burst of `DOORS_CHANGED` runs every few seconds share it: each may start a session
 * and spend one of the peer's one-time prekeys, and asks a `door.keys` read on the DM lane
 * (`DOOR_SOCKETS.upgradesPerMinute` 15). Sixteen an hour is about a minute of that lane, and a
 * 256-member join's 255 co-members are handed within 16 hours, well inside the door epoch their
 * boxes cover meanwhile. The rest wait.
 */
export const FORCED_CO_MEMBER_HANDOVERS = {
  perWindow: 16,
  windowMs: 60 * 60 * 1000,
} as const;

/**
 * How long a queued hand-over not yet sealed holds the contact's next hand-over:
 * one door epoch. `handoverDue` already allows one renewal per epoch, so a row that never seals
 * nor settles (parked, its parent refused, queued by a device that is no longer the primary)
 * costs at most one door an epoch, as an idle contact does, instead of holding renewal for the
 * door's whole life.
 */
export const HANDOVER_SEAL_WAIT_MS = DOOR_EPOCH_MS;

/**
 * The unhanded doors the door pass's hand-overs leave in the pool: an accept, an
 * unblock and a group's box each take one at the person's tap or the group's write, between two
 * passes. Under the pool's refill mark (`POOL_LOW_WATER`, 8), so a pass that reaches it has already
 * asked a refill, and the next pass hands on.
 */
export const HANDOVER_POOL_RESERVE = 4;

/**
 * How long a device that is not the primary waits, after the peer's door reached it, before it
 * states that door: the sibling that stated it first records `named`, and the record
 * reaches this device by the records topic's wake within seconds while both serve. Five minutes is
 * many times that and still under the hourly pass, so every device of the account stating the same
 * door at once is not the price of a door change.
 */
export const NON_PRIMARY_STATEMENT_DELAY_MS = 5 * 60 * 1000;

/**
 * How long a duty of the account's doors (a renewal, the intro door, the own doors) must have been
 * due and still undone before a device that is not the primary does it: the primary goes first,
 * and what a sibling did first is heard through the records before this device acts. One figure,
 * one reason, with `NON_PRIMARY_STATEMENT_DELAY_MS`. An order of turns, not a bound: a primary
 * left closed for days makes no contact wait longer than this.
 */
export const NON_PRIMARY_DUTY_DELAY_MS = NON_PRIMARY_STATEMENT_DELAY_MS;

/**
 * A device that is not the primary keeps the account's intro door and own doors once the one held
 * has this long or less left: a phone opened once a day keeps the account reachable while the
 * primary is closed. The primary keeps its own epoch rule.
 */
export const STAND_IN_DOOR_MARGIN_MS = 24 * 60 * 60 * 1000;

/**
 * How long a fresh hand-over of the current generation stands in for a group's door box while
 * the peer has named none of ours: the hand-over carries its own door
 * and, uncovered, its roster proof, so the peer can open it without the box. It is the delivery
 * time the stated-door margin already allows a hand-over (`STATED_DOOR_MARGIN_MS`); past it, a
 * hand-over not yet opened is no road and the box is minted.
 */
export const HANDOVER_SPARES_BOX_MS = STATED_DOOR_MARGIN_MS;

/**
 * Refused door-form reads (a `0x06` naming a door that is no door of the hinted account's) that
 * one hinted account may cost INSIDE A PAGE per window, before its next `0x06` is filed for the
 * retry pass instead of read. The hint is unauthenticated, so the budget only moves
 * a read out of the page: the retry pass reads every proof it holds, unbudgeted, bounded by its
 * own `heldReadsPerPass × heldReadBatch` deposits a pass, and a token refused once is not read
 * again for the hour its answer stands. The window is shorter than the retry period, so a burst
 * of junk holds a genuine proof out of the page for two minutes at most, never out of the pass.
 */
export const DOOR_FORM_PAGE_BUDGET = {
  refusedReads: 4,
  windowMs: 2 * 60 * 1000,
} as const;

/** A door's life, seconds: the server's constant (`oh.DoorTTLSeconds`), Orama's cap. */
export const DOOR_TTL_S = 604_800;

/** A job waiting for a door this long is parked: the peer has been away for a month. */
export const AWAITING_DOOR_PARK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A sealed deposit not accepted by `sealed_at + ACCEPT_WINDOW_MS - this` is
 * sealed again: a minute of margin for the round trip and the
 * clock between the two ends.
 */
export const RESEAL_MARGIN_MS = 60_000;

/**
 * The group fan-out lane (sized from the Orama gateway's
 * `ws_capability.go`): an upgrade that names the namespace with a genuine, live capability is
 * counted against that capability (60 a minute, burst 20) and a ceiling per ADDRESS of 1200 a
 * minute with a burst of 400; an upgrade that names no namespace is counted against the address
 * alone, at 60 a minute with a burst of 20, shared by every phone behind it. The door sockets
 * name the namespace for every door one holder alone presents (`DoorSocketPool`), which a
 * group's member doors are, so a group send opens its sockets in parallel and a 256-member send
 * takes seconds, bounded by the phone's link.
 *
 * Sized under the figures with room for everyone else behind the address:
 * - `maxOpen` 32 sockets at once: 12x under the 400 in flight, and a bound a
 *   phone's radio carries;
 * - a budget refilled at `upgradesPerMinute` 300 up to `upgradeBurst` 300: a whole
 *   256-member send needs no refill, and no 60 s holds more than 600 upgrades (the burst and a
 *   minute's refill) — half the 1200, so a shared address keeps the other half;
 * - `idleCloseMs` 3 s: a pair door carries one message and is used again only by
 *   the next, so a socket is freed as soon as its deposits are answered.
 * `jobsInFlight` is how many ACCOUNTS (one door socket each) the scheduler works
 * at once; it equals `maxOpen` so no job waits on the pool for room.
 * Measured on phones, not asserted.
 */
export const GROUP_FANOUT = {
  maxOpen: 32,
  upgradesPerMinute: 300,
  upgradeBurst: 300,
  idleCloseMs: 3_000,
  jobsInFlight: 32,
} as const;

/**
 * The delivery steps' writes share transactions (`DeliveryWriteBatch`): a copy's
 * seal (its session step and its sealed row), the membership floor before it and the "deposited"
 * after it each used to be a turn of its own on the one write connection, so a rotation in a
 * large private group (one row per device, ~20 rows of a pass at once, each four turns and
 * more) queued tens of turns ahead of every other write (waits to 6.5 s).
 * Now the writes waiting when a turn comes run in that ONE transaction, each under its own
 * SAVEPOINT (a failure takes back its own writes alone).
 * - `maxWrites` 64: two per worker of a full fan-out (`GROUP_FANOUT.jobsInFlight`), so one
 *   round's seals and marks fit one turn;
 * - `holdMs` 1 s: no write is taken into a turn that has run this long — the next waits its
 *   own turn behind whoever queued meanwhile. A turn is thus at most 1 s plus one write (a seal:
 *   a ratchet step and a hybrid seal, milliseconds), 30x under `LANE_TURN_BOUND_MS` (30 s).
 * - `turnRetries` 2: a seal whose turn did not commit for the turn's own reason runs again on the
 *   target it already read (no second one-time prekey claim, no attempt spent); a database that
 *   refuses three turns in a row is not a passing moment, and the row waits it out by name.
 *
 * One-time prekeys at risk: a seal claims one (`targetOf`, before its write) only when it starts
 * a session — rare for a group copy, whose sessions stand. A turn that fails retries without a new
 * claim, so only a KILL (or three failed turns) loses claims, and then only those of the seals
 * already read and waiting: at most the seals in flight, `GROUP_FANOUT.jobsInFlight` +
 * `PAIRWISE_STEPS_IN_FLIGHT` = 36, exactly as many as waited on the lane one transaction each
 * before the batch. No separate cap on claim-bearing seals: the batch adds none to that risk.
 */
export const SEAL_BATCH = {
  maxWrites: 64,
  holdMs: 1_000,
  turnRetries: 2,
} as const;

/**
 * The pairwise delivery steps the DepositScheduler runs at once, across all its rows: a plan's
 * device read, a copy's seal, a copy's deposit. The flusher starts every due `dm.*` row of a pass
 * at once (a row mostly waits: its jitter, a door); each started row used to do its
 * network and crypto at once, so a burst of forty texts ran forty plans and forty seals side by
 * side and every step of each slowed 3-10x (measured on a Seeker: seal 4-12 s, a row
 * 15-29 s, against ~1.2 s and ~4 s alone). Four: a plan reads the peer's and the own list
 * together (two door sockets), so two rows' plans fill half of `DOOR_SOCKETS.maxOpen`, and the
 * seals queue on the one write connection anyway. A group fan-out has its own bound
 * (`GROUP_FANOUT.jobsInFlight`) and is not counted here.
 */
export const PAIRWISE_STEPS_IN_FLIGHT = 4;

/** The door sockets. */
export const DOOR_SOCKETS = {
  /** A socket with nothing in flight for this long is closed. */
  idleCloseMs: 20_000,
  /** At most this many open at once. */
  maxOpen: 8,
  /**
   * The upgrade budget: at most `upgradeBurst` at once, refilled at `upgradesPerMinute`, so no
   * 60 s holds more than the two together (45). The burst is the 15 the lane always had at once;
   * the refill, one every 2 s, is what naming the namespace leaves room for (`GROUP_FANOUT`: 45 is
   * under 4% of the address's 1200). A refill, not a window: under a window a burst spent the
   * minute and the next upgrade was up to 60 s away for whoever asked; under a refill it is at
   * most 2 s away, so the order the pool grants in is worth something.
   */
  upgradesPerMinute: 30,
  upgradeBurst: 15,
  /**
   * The upgrades the gateway counts against the phone's address (an intro door, a call or relay
   * capability: they name no namespace), on any lane: never more than the 15 in any 60 s the pool
   * always kept — under Orama's 60 a minute with a burst of 20, which every phone behind the
   * address shares.
   */
  addressUpgradesPerMinute: 15,
  /**
   * A gateway that answers an upgrade naming the namespace with 4429 does not count it per
   * capability: every upgrade of the phone is held to the address's 15 from then until this long
   * passes with no other such answer.
   */
  addressFallbackMs: 60_000,
  /**
   * The waiting upgrades are opened the person's first, but never more than this many in a row
   * while another class waits: what can wait (`background`) gets at least one upgrade in every
   * `interactiveRun + 1`, and what lets messages show (`arrival`) one in every
   * `interactiveRun + 2` (the person's run, and the background's one), however busy the person is.
   */
  interactiveRun: 3,
  /** One request's round trip on a door socket. */
  requestTimeoutMs: 30_000,
  /**
   * A door whose upgrade failed with no answer the pool can read (an HTTP refusal before the
   * socket opened, an upgrade that never completed) is not asked again before a backoff of its
   * own: `unopenedBackoffBaseMs` after the first failure, doubling, at most
   * `unopenedBackoffMaxMs`. The base is a second: a cut radio comes back within it, and one
   * retry a second for one door is far under the upgrade budget above. The cap is the held
   * deposits' own sweep (`DEPOSITS_WAITING.retryEveryMs`, ten minutes): what waits on the door
   * is asked again at that pace anyway, so a longer backoff would only leave it unasked.
   */
  unopenedBackoffBaseMs: 1_000,
  unopenedBackoffMaxMs: 10 * 60 * 1000,
  /**
   * A door whose upgrade failed this many times in a row is CLOSED when another contact door of
   * the same peer opens (`makeSenderRosters`' contact-door read): the network is up, the peer is
   * reachable, and only that capability is refused. Three: the backoff spaces them 1 s and 2 s
   * apart, so a radio flap (which fails every door, the sibling included) cannot make three in a
   * row while a sibling opens; two would close a door on one flap between two attempts.
   */
  deadAfterUnopened: 3,
} as const;

/** The mailbox puller. */
export const MAILBOX_PULL = {
  /** Deposits asked for per page: the server's own bound (`mailbox-pull`). */
  pageLimit: 64,
  /** While in the foreground with no wake, a pull this often: a missed wake costs at most this. */
  foregroundIntervalMs: 60_000,
  /**
   * Acks a pull sends at most: a window with more held seqs than one ack lists
   * (`ACK_MAX_LISTED`) is cut, and releases go 128 an ack. Past it the rest wait for the next pull.
   */
  acksPerPull: 8,
  /**
   * Releases ride an ack of a window, EXCEPT when they pile up:
   * a pull that acknowledged no window sends a releases-only ack once `releasesAloneAtCount` are
   * owed, or the oldest owed is `releasesAloneAfterMs` old. Otherwise a door kept full by
   * deposits this device has since settled stays full on a quiet device (its own sender is
   * refused MAILBOX_FULL, so it brings no window) until other traffic or the 30-day prune. The
   * count is one full ack list (a release alone then leaves among a hundred others); the age
   * keeps the moment a release leaves hours away from the review that settled it, which is what
   * N5 withholds. Within `acksPerPull`, so at most 1,024 releases a pull this way too.
   */
  releasesAloneAtCount: 128,
  releasesAloneAfterMs: 6 * 60 * 60 * 1000,
} as const;

/** Deposits kept waiting. */
export const DEPOSITS_WAITING = {
  /** Asked again this often, besides the sender's roster or doors changing. */
  retryEveryMs: 10 * 60 * 1000,
  /**
   * A wait for a PIN (`anchor-unpinned`: a roster proof of an account never pinned here, no door
   * of it held) is woken by the pin or a door, read every pass; the sweep reaches it only this
   * often, so an account nothing here knows is still asked `unknownSenderGiveUpAsks` times and
   * given up within days, while a contact's wait costs no read until its pin can change it.
   */
  pinWaitEveryMs: 24 * 60 * 60 * 1000,
  /** Dropped after this long: the server's deposit retention. */
  expireAfterMs: 30 * 24 * 60 * 60 * 1000,
  /**
   * A held deposit (selective acknowledgement) lives on the server; its bytes are read
   * back by seq when it is asked again (`mailbox.pull {seqs}`). A pass reads at most
   * `heldReadsPerPass` × `heldReadBatch` = 64 held deposits, sorted by seq and cut into reads of
   * 16, each read mixing what the lanes picked: HALF the 64 is the woken lane's
   * (the senders whose events woke their rows, in turn) and the rest the sweep's (least recently
   * asked first), each taking what the other left. So a pass costs at most 64 downloads whatever
   * is held, and every held row is reached within a bounded number of PASSES: a woken one within
   * (woken senders × its place in its sender's turn) / 32, any one within (held rows) / 32. How
   * much TIME that is depends on how often passes run, which nothing fixes (the ten-minute timer
   * runs only while the app does; a phone mostly in the background runs few), so the bound in
   * time is the device's own cap on held waits (`heldTotal`): at most 16,384 / 32 = 512 passes.
   */
  heldReadBatch: 16,
  heldReadsPerPass: 4,
  /**
   * Held waits whose sender this device holds no roster of (`why` `no-roster`, or its door out
   * of reads, `roster-rate-limited`) are judged again WITHOUT their bytes: nothing about the
   * deposit can change until a roster or a door of that account is here, which is asked locally
   * (and through a held door). At most this many a pass, least recently asked first; they cost no
   * read. A flood naming accounts nobody knows therefore never takes a read from anyone.
   */
  prejudgePerPass: 512,
  /** Opened rows (local, nothing read) asked a pass; past it one more round takes the rest. */
  openedPerPass: 256,
  /**
   * A held wait whose sender is an account this device has NO RECORD OF AT ALL (no contact record,
   * no conversation or group that names it, no roster or identity ever read, no profile row) is
   * released by name (`mailbox.held_unjudgeable`) once it was asked `unknownSenderGiveUpAsks`
   * times WHILE CONNECTED (`connectedWithinMs`) and is older than `unknownSenderGiveUpAfterMs`.
   * Nothing here can judge such a deposit, and the only roads that could (a door, a roster, a
   * group reaching the sender) need a record this device would already hold. A known contact
   * without an open door, a co-member, or any wait asked while offline is never released by this
   * rule: those wait for their event, the sweep, or the 30-day expiry. The sender
   * is the deposit's unauthenticated hint, so this is what keeps a flood naming random accounts
   * from staying for the retention.
   */
  unknownSenderGiveUpAsks: 3,
  unknownSenderGiveUpAfterMs: 24 * 60 * 60 * 1000,
  /**
   * An ask counts toward `unknownSenderGiveUpAsks` only when the server answered this device
   * (a page pulled, a held read) at most this long before: an ask with no network proves
   * nothing about the sender.
   */
  connectedWithinMs: 2 * 60 * 1000,
  /**
   * The held waits this device keeps: at most
   * `heldPerSender` under one hinted sender and `heldTotal` in all, so a present device never
   * carries held deposits toward the server's bounds. Past `heldPerSender` the hint's own OLDEST
   * wait is released. Past `heldTotal`, first the waits of hints this device has NO RECORD of
   * (`accountOnRecord`), the one holding the most first, its oldest first; only when every held
   * wait names an account on record, the oldest of the hint holding the most. A known sender's
   * wait is never released to make room for an unknown hint (`keepHeldBound`). Each by name
   * (`mailbox.held_cap_released`, release `held-cap`).
   *
   * `heldPerSender` is HALF a door's own server bound (`oh.DoorStoredMax`, 4,096), never equal to
   * it: a door's count in a mailbox is what that door holds unjudged on the device plus what is
   * read and not yet acked (a pull's windows) plus what is still arriving. Equal, a present device
   * holding one sender's 4,096 unjudged deposits left that sender's door exactly full and refused
   * MAILBOX_FULL the very deposits (a session, a roster's device) that would settle them. Half
   * keeps 2,048 places of the door free for the sender's new deposits whatever this device holds
   * under its name, and still holds more of one sender's unjudged messages than any wait for one
   * session realistically gathers. 16,384 in all is eight such hints.
   */
  heldPerSender: 2_048,
  heldTotal: 16_384,
  /**
   * Events of a direct conversation not held here yet, kept for its laying (`dm-pending`), at
   * most this many under one sender: the bound a sender's held deposits already have. Past it
   * that sender's oldest kept event is dropped by name.
   */
  dmPendingPerSender: 2_048,
} as const;

/** Control events seen, kept past the deposit retention so a replay is known. */
export const DM_EVENTS_SEEN_RETENTION_MS = 31 * 24 * 60 * 60 * 1000;

/**
 * A device's own pool of contact doors, read by the door keeper: minted
 * in batches of `batch`, refilled when fewer than `refillBelow` unhanded doors
 * are left or the oldest unhanded one has less than `refillWhenLifeBelowMs`.
 */
export const DOOR_POOL = {
  batch: 32,
  refillBelow: 8,
  refillWhenLifeBelowMs: 4 * 24 * 60 * 60 * 1000,
} as const;

/** A contact's doors this device keeps: the newest two open ones. */
export const DOORS_KEPT_PER_PEER = 2;

/** Presence read on the door socket: polled, never pushed. */
export const PRESENCE_POLL = {
  /** The peer of the chat on screen. */
  openChatMs: 20_000,
  /** The visible rows of the chat list, at most `chatListRows` of them. */
  chatListMs: 60_000,
  chatListRows: 8,
} as const;

/**
 * A read receipt waits this long before it is planned, and a newer one for the
 * same conversation replaces it meanwhile: scrolling through a chat
 * sends the last position read, not every one.
 */
export const RECEIPT_DEBOUNCE_MS = 2_000;

/**
 * How long a person's request, accept or unblock waits for this device's first doors when the
 * account has just opened and its pool is still being filled. The fill is one answer after the
 * mailbox's register, normally under two seconds; past this the person is told the app is still
 * getting ready, and nothing was sent.
 */
export const DOOR_READY_WAIT_MS = 15_000;

/**
 * When a pool fill that met no answer (offline, a timeout, the socket closed) is tried again,
 * from the serving run's fill: 5 s, 15 s, a minute, then every five minutes while it fails. A
 * refusal by name is not tried on this clock: the server's own "come back in N s" is waited out
 * as it says, and any other refusal waits for the door pass's own pool step.
 */
export const POOL_FILL_RETRY_MS = [5_000, 15_000, 60_000, 300_000] as const;

/**
 * The longest "come back in N s" a pool fill waits out on its own: the socket's mints a minute
 * and the gateway's own limit name seconds. A longer wait is a budget (the day's mints), and the
 * door pass's pool step asks again on its own schedule.
 */
export const POOL_FILL_RATE_LIMIT_WAIT_MAX_MS = 120_000;

/**
 * The longest start-up upkeep waits for the arrived messages to be read and stored
 * (`ArrivalsFirst`): thirty seconds. A first pull normally ends in a few seconds; a long backlog
 * shows "Updating…" and upkeep runs beside it after this, so a pull that never ends cannot hold
 * upkeep for the session.
 */
export const ARRIVALS_FIRST_BOUND_MS = 30_000;
